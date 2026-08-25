/* Claude Sessions — Mirabox Stream Dock plugin (Node.js runtime, v1 protocol).
 * Actions:
 *   .counter — number of Claude Code sessions actively working
 *   .waiting — number of agents blocked on a permission prompt / question
 *   .latency — avg ping latency to a configured IP over the last 15 seconds
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const WebSocket = require("ws");
const { collectCounts } = require("./counts.cjs");

const ACTION_COUNTER = "com.tt.claude-sessions.counter";
const ACTION_WAITING = "com.tt.claude-sessions.waiting";
const ACTION_LATENCY = "com.tt.claude-sessions.latency";

const POLL_MS = 4000;        // counter/waiting refresh
const PING_INTERVAL_MS = 1000;
const PING_WINDOW_MS = 15_000;
const DEFAULT_TARGET = "1.1.1.1";

const logFile = path.join(__dirname, "log", "claude-sessions.ndjson");
fs.mkdirSync(path.dirname(logFile), { recursive: true });
function logEvent(entry) {
  try {
    fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch {}
}

function parseStartupArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^-+/, "").toLowerCase();
    if (key === "port") out.port = argv[++i];
    else if (key === "pluginuuid") out.pluginUuid = argv[++i];
    else if (key === "registerevent") out.registerEvent = argv[++i];
    else if (key === "info") out.info = argv[++i];
  }
  return out;
}

const startup = parseStartupArgs(process.argv);
const ws = new WebSocket(`ws://127.0.0.1:${startup.port}`);
const visible = new Map(); // context -> { act, settings }
const pingers = new Map(); // context -> { timer, samples: [{t, ms|null}] }
let timer;

function send(obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ---------------------------------------------------------------- rendering

function renderKey(digit, sub, color, digitColor = "#f5f0ea") {
  const digitStr = String(digit);
  const size = digitStr.length <= 2 ? 96 : digitStr.length === 3 ? 72 : 56;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144">
  <rect width="144" height="144" rx="24" fill="#1a1a1e"/>
  <text x="72" y="102" text-anchor="middle" font-family="Helvetica,Arial,sans-serif"
        font-size="${size}" font-weight="700" fill="${digitColor}">${digitStr}</text>
  <text x="72" y="132" text-anchor="middle" font-family="Helvetica,Arial,sans-serif"
        font-size="18" fill="${color}">${sub}</text>
</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function counterImage({ working, blocked }) {
  const busy = working > 0;
  const color = blocked > 0 ? "#e5484d" : busy ? "#46a758" : "#5a5a5a";
  const sub = blocked > 0 ? `${blocked} blocked` : busy ? "working" : "idle";
  return renderKey(working, sub, color);
}

function waitingImage({ blocked }) {
  const color = blocked > 0 ? "#e5484d" : "#5a5a5a";
  return renderKey(blocked, blocked > 0 ? "need input" : "clear", color,
    blocked > 0 ? "#e5484d" : "#f5f0ea");
}

function latencyImage(samples, target) {
  const ok = samples.filter((s) => s.ms != null);
  if (!samples.length) return renderKey("…", target, "#5a5a5a");
  if (!ok.length) return renderKey("✕", `${target} · timeout`, "#e5484d", "#e5484d");
  const avg = ok.reduce((a, s) => a + s.ms, 0) / ok.length;
  const digit = avg < 10 ? avg.toFixed(1) : Math.round(avg);
  const loss = samples.length - ok.length;
  const color = avg < 50 ? "#46a758" : avg < 150 ? "#f5a623" : "#e5484d";
  const sub = loss > 0 ? `ms · ${target} · ${loss} lost` : `ms · ${target}`;
  return renderKey(digit, sub, color);
}

// ---------------------------------------------------------------- counters

async function refreshCounters() {
  const targets = [...visible].filter(([, v]) => v.act !== ACTION_LATENCY);
  if (!targets.length) return;
  let counts;
  try {
    counts = await collectCounts();
  } catch (e) {
    logEvent({ event: "refresh-error", error: String(e) });
    return;
  }
  for (const [context, { act }] of targets) {
    const image = act === ACTION_WAITING ? waitingImage(counts) : counterImage(counts);
    send({ event: "setImage", context, payload: { image, target: 0 } });
    send({ event: "setTitle", context, payload: { title: "", target: 0 } });
  }
}

// Bring the Ghostty window running herdr to the front (macOS Accessibility).
function focusHerdr() {
  const script = `tell application "System Events"
  tell process "Ghostty"
    set frontmost to true
    repeat with w in windows
      if title of w contains "herdr" then
        perform action "AXRaise" of w
        exit repeat
      end if
    end repeat
  end tell
end tell`;
  execFile("/usr/bin/osascript", ["-e", script], { timeout: 5000 }, (err) => {
    if (err) logEvent({ event: "focus-herdr-error", error: String(err) });
  });
}

// ---------------------------------------------------------------- latency

function pingOnce(target) {
  return new Promise((resolve) => {
    execFile("/sbin/ping", ["-c", "1", "-W", "900", "-n", target], { timeout: 2000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const m = /time=([\d.]+) ms/.exec(stdout);
        resolve(m ? parseFloat(m[1]) : null);
      });
  });
}

function startPinger(context) {
  stopPinger(context);
  const state = { samples: [], timer: null };
  pingers.set(context, state);
  const tick = async () => {
    const v = visible.get(context);
    if (!v) return;
    const target = (v.settings.target || DEFAULT_TARGET).trim();
    const ms = await pingOnce(target);
    const now = Date.now();
    state.samples.push({ t: now, ms });
    state.samples = state.samples.filter((s) => now - s.t <= PING_WINDOW_MS);
    send({ event: "setImage", context, payload: { image: latencyImage(state.samples, target), target: 0 } });
    send({ event: "setTitle", context, payload: { title: "", target: 0 } });
  };
  state.timer = setInterval(tick, PING_INTERVAL_MS);
  tick();
}

function stopPinger(context) {
  const p = pingers.get(context);
  if (p) {
    clearInterval(p.timer);
    pingers.delete(context);
  }
}

// ---------------------------------------------------------------- websocket

ws.on("open", () => {
  send({ uuid: startup.pluginUuid, event: startup.registerEvent });
  logEvent({ event: "registered", port: startup.port });
});

ws.on("message", (raw) => {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return;
  }
  const { context, event, action, payload = {} } = msg;

  if (event === "willAppear") {
    visible.set(context, { act: action, settings: payload.settings || {} });
    if (action === ACTION_LATENCY) {
      startPinger(context);
    } else {
      if (!timer) timer = setInterval(refreshCounters, POLL_MS);
      refreshCounters();
    }
  } else if (event === "willDisappear") {
    visible.delete(context);
    stopPinger(context);
    const counterKeys = [...visible.values()].some((v) => v.act !== ACTION_LATENCY);
    if (!counterKeys && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  } else if (event === "didReceiveSettings") {
    const v = visible.get(context);
    if (v) {
      v.settings = payload.settings || {};
      if (v.act === ACTION_LATENCY) startPinger(context); // restart with new target
    }
  } else if (event === "keyUp") {
    const v = visible.get(context);
    if (v && (v.act === ACTION_COUNTER || v.act === ACTION_WAITING)) {
      focusHerdr();
      refreshCounters();
    }
  }
});

ws.on("error", (e) => logEvent({ event: "ws-error", error: String(e) }));
ws.on("close", () => process.exit(0));

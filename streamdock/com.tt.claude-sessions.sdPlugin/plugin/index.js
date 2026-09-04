/* Claude Sessions — Mirabox Stream Dock plugin (Node.js runtime, v1 protocol).
 * Actions:
 *   .counter — number of Claude Code sessions actively working
 *   .waiting — number of agents blocked on a permission prompt / question
 *   .latency — avg ping latency to a configured IP over the last 15 seconds
 *   .quota   — % of the weekly (7-day) Claude subscription quota used
 */
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const WebSocket = require("ws");
const { collectCounts } = require("./counts.cjs");

const ACTION_COUNTER = "com.tt.claude-sessions.counter";
const ACTION_WAITING = "com.tt.claude-sessions.waiting";
const ACTION_LATENCY = "com.tt.claude-sessions.latency";
const ACTION_QUOTA = "com.tt.claude-sessions.quota";

const POLL_MS = 4000;        // counter/waiting refresh
const PING_INTERVAL_MS = 1000;
const PING_WINDOW_MS = 15_000;
const DEFAULT_TARGET = "1.1.1.1";
const QUOTA_POLL_MS = 30_000;
// Written by ~/.claude/hooks/rate-limits-statusline.sh on every status-line render.
const QUOTA_FILE = path.join(os.homedir(), ".claude", "rate-limits.json");
const QUOTA_STALE_MS = 6 * 60 * 60 * 1000; // no Claude Code activity for 6h → show as stale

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

function renderKey(digit, sub, color, digitColor = "#f5f0ea", unit = "") {
  const digitStr = String(digit);
  const size = digitStr.length <= 2 ? 96 : digitStr.length === 3 ? 72 : 56;
  // A trailing unit (e.g. "%") is drawn at ~45% size, baseline-aligned after the number.
  const unitSvg = unit
    ? `<tspan font-size="${Math.round(size * 0.45)}" font-weight="600" fill="${color}">${unit}</tspan>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144">
  <rect width="144" height="144" rx="24" fill="#1a1a1e"/>
  <text x="72" y="102" text-anchor="middle" font-family="Helvetica,Arial,sans-serif"
        font-size="${size}" font-weight="700" fill="${digitColor}">${digitStr}${unitSvg}</text>
  <text x="72" y="132" text-anchor="middle" font-family="Helvetica,Arial,sans-serif"
        font-size="18" fill="${color}">${sub}</text>
</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function counterImage({ working, blocked }) {
  // Any blocked task takes over the key: show the blocked count in red.
  if (blocked > 0) return renderKey(blocked, "blocked", "#e5484d", "#e5484d");
  const busy = working > 0;
  const color = busy ? "#46a758" : "#5a5a5a";
  return renderKey(working, busy ? "working" : "idle", color);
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

function quotaImage(q) {
  if (!q) return renderKey("—", "weekly · no data", "#5a5a5a", "#8a8a8a");
  const pct = Math.round(q.used);
  const color = pct >= 90 ? "#e5484d" : pct >= 70 ? "#f5a623" : "#46a758";
  let sub = "weekly";
  if (q.resetsAt) {
    const left = q.resetsAt - Date.now();
    if (left > 0) {
      const h = Math.round(left / 3.6e6);
      sub += h >= 48 ? ` · ${Math.round(h / 24)}d left` : ` · ${h}h left`;
    }
  }
  if (q.stale) sub += " · stale";
  return renderKey(pct, sub, q.stale ? "#8a8a8a" : color, q.stale ? "#8a8a8a" : "#f5f0ea", "%");
}

// ---------------------------------------------------------------- quota

function readQuota() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(QUOTA_FILE, "utf8"));
  } catch {
    return null;
  }
  const w = raw.rate_limits && raw.rate_limits.seven_day;
  if (!w || w.used_percentage == null) return null;
  let resetsAt = Number(w.resets_at) || 0;
  if (resetsAt && resetsAt < 1e12) resetsAt *= 1000; // seconds → ms
  const updatedAt = (Number(raw.updated_at) || 0) * 1000;
  return { used: Number(w.used_percentage), resetsAt, stale: Date.now() - updatedAt > QUOTA_STALE_MS };
}

let quotaTimer;
function refreshQuota() {
  const targets = [...visible].filter(([, v]) => v.act === ACTION_QUOTA);
  if (!targets.length) return;
  const image = quotaImage(readQuota());
  for (const [context] of targets) {
    send({ event: "setImage", context, payload: { image, target: 0 } });
    send({ event: "setTitle", context, payload: { title: "", target: 0 } });
  }
}

// ---------------------------------------------------------------- counters

async function refreshCounters() {
  const targets = [...visible].filter(([, v]) => v.act === ACTION_COUNTER || v.act === ACTION_WAITING);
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
    } else if (action === ACTION_QUOTA) {
      if (!quotaTimer) quotaTimer = setInterval(refreshQuota, QUOTA_POLL_MS);
      refreshQuota();
    } else {
      if (!timer) timer = setInterval(refreshCounters, POLL_MS);
      refreshCounters();
    }
  } else if (event === "willDisappear") {
    visible.delete(context);
    stopPinger(context);
    const counterKeys = [...visible.values()].some((v) => v.act === ACTION_COUNTER || v.act === ACTION_WAITING);
    if (!counterKeys && timer) {
      clearInterval(timer);
      timer = undefined;
    }
    const quotaKeys = [...visible.values()].some((v) => v.act === ACTION_QUOTA);
    if (!quotaKeys && quotaTimer) {
      clearInterval(quotaTimer);
      quotaTimer = undefined;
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
    } else if (v && v.act === ACTION_QUOTA) {
      refreshQuota();
    }
  }
});

ws.on("error", (e) => logEvent({ event: "ws-error", error: String(e) }));
ws.on("close", () => process.exit(0));

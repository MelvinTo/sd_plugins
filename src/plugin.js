import streamDeck, { action, SingletonAction } from "@elgato/streamdeck";
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const HERDR_CANDIDATES = [join(homedir(), ".local/bin/herdr"), "herdr"];
const PROJECTS_DIR = join(homedir(), ".claude", "projects");
const ACTIVE_WINDOW_MS = 60_000; // transcript written within this window = working
const POLL_MS = 4_000;

/** Herdr view: authoritative lifecycle state for claude agents in herdr panes. */
async function herdrCounts() {
  for (const bin of HERDR_CANDIDATES) {
    try {
      const { stdout } = await execFileP(bin, ["agent", "list"], { timeout: 3000 });
      const agents = JSON.parse(stdout)?.result?.agents ?? [];
      const tracked = new Set();
      let working = 0, blocked = 0;
      for (const a of agents) {
        if (a.agent !== "claude") continue;
        const sid = a.agent_session?.value;
        if (!sid) continue; // mirror panes of remote machines — not local sessions
        tracked.add(sid);
        if (a.agent_status === "working") working++;
        else if (a.agent_status === "blocked") blocked++;
      }
      return { ok: true, tracked, working, blocked };
    } catch {
      // try next candidate
    }
  }
  return { ok: false, tracked: new Set(), working: 0, blocked: 0 };
}

/** Fallback view: session transcripts freshly written = session actively working. */
async function mtimeActive() {
  const active = new Set();
  const now = Date.now();
  let dirs = [];
  try {
    dirs = await readdir(PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return active;
  }
  await Promise.all(
    dirs.filter((d) => d.isDirectory()).map(async (d) => {
      let files = [];
      try {
        files = await readdir(join(PROJECTS_DIR, d.name), { withFileTypes: true });
      } catch {
        return;
      }
      await Promise.all(
        files
          .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
          .map(async (f) => {
            try {
              const s = await stat(join(PROJECTS_DIR, d.name, f.name));
              if (now - s.mtimeMs < ACTIVE_WINDOW_MS) active.add(basename(f.name, ".jsonl"));
            } catch {}
          }),
      );
    }),
  );
  return active;
}

async function collectCounts() {
  const [h, fresh] = await Promise.all([herdrCounts(), mtimeActive()]);
  // Herdr is authoritative for panes it tracks; mtime covers everything else.
  let working = h.working;
  for (const sid of fresh) if (!h.tracked.has(sid)) working++;
  return { working, blocked: h.blocked, herdr: h.ok };
}

function renderKey(digit, sub, color, digitColor = "#f5f0ea") {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144">
  <rect width="144" height="144" rx="24" fill="#1a1a1e"/>
  <text x="72" y="102" text-anchor="middle" font-family="-apple-system,Helvetica,Arial"
        font-size="96" font-weight="700" fill="${digitColor}">${digit}</text>
  <text x="72" y="132" text-anchor="middle" font-family="-apple-system,Helvetica,Arial"
        font-size="19" fill="${color}">${sub}</text>
</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function keyImage({ working, blocked }) {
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

class PollingAction extends SingletonAction {
  #timer;

  image(counts) {
    return keyImage(counts);
  }

  async #refresh() {
    let counts;
    try {
      counts = await collectCounts();
    } catch (e) {
      streamDeck.logger.error(`refresh failed: ${e}`);
      return;
    }
    for (const visible of this.actions) {
      await visible.setImage(this.image(counts));
      await visible.setTitle("");
    }
  }

  onWillAppear() {
    if (!this.#timer) this.#timer = setInterval(() => this.#refresh(), POLL_MS);
    return this.#refresh();
  }

  onWillDisappear() {
    // Stop polling once no keys are visible.
    if ([...this.actions].length <= 1 && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  onKeyDown() {
    return this.#refresh();
  }
}

@action({ UUID: "com.tt.claude-sessions.counter" })
class ClaudeSessionCounter extends PollingAction {}

@action({ UUID: "com.tt.claude-sessions.waiting" })
class ClaudeWaitingCounter extends PollingAction {
  image(counts) {
    return waitingImage(counts);
  }
}

streamDeck.actions.registerAction(new ClaudeSessionCounter());
streamDeck.actions.registerAction(new ClaudeWaitingCounter());
streamDeck.connect();

/* Counting logic shared by the plugin and the CLI (scripts/count.mjs).
 *
 * Two signals, merged:
 *  1. herdr (authoritative when available): `herdr agent list` lifecycle state
 *     per claude agent. Remote mirror panes (no agent_session) are excluded.
 *  2. transcript freshness: session .jsonl under ~/.claude/projects written in
 *     the last 60s counts as working, for sessions running outside herdr.
 *     Sessions herdr already tracks are never double-counted.
 */
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const execFileP = promisify(execFile);

const HERDR_CANDIDATES = [path.join(os.homedir(), ".local/bin/herdr"), "herdr"];
const PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");
const ACTIVE_WINDOW_MS = 60_000;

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
        if (!sid) continue;
        tracked.add(sid);
        if (a.agent_status === "working") working++;
        else if (a.agent_status === "blocked") blocked++;
      }
      return { ok: true, tracked, working, blocked };
    } catch {
      /* try next candidate */
    }
  }
  return { ok: false, tracked: new Set(), working: 0, blocked: 0 };
}

async function mtimeActive() {
  const active = new Set();
  const now = Date.now();
  let dirs = [];
  try {
    dirs = await fs.readdir(PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return active;
  }
  await Promise.all(
    dirs.filter((d) => d.isDirectory()).map(async (d) => {
      let files = [];
      try {
        files = await fs.readdir(path.join(PROJECTS_DIR, d.name), { withFileTypes: true });
      } catch {
        return;
      }
      await Promise.all(
        files
          .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
          .map(async (f) => {
            try {
              const s = await fs.stat(path.join(PROJECTS_DIR, d.name, f.name));
              if (now - s.mtimeMs < ACTIVE_WINDOW_MS)
                active.add(path.basename(f.name, ".jsonl"));
            } catch {}
          }),
      );
    }),
  );
  return active;
}

async function collectCounts() {
  const [h, fresh] = await Promise.all([herdrCounts(), mtimeActive()]);
  let working = h.working;
  const extras = [];
  for (const sid of fresh) {
    if (!h.tracked.has(sid)) {
      working++;
      extras.push(sid);
    }
  }
  return {
    working,
    blocked: h.blocked,
    herdrAvailable: h.ok,
    herdrWorking: h.working,
    herdrTracked: h.tracked.size,
    mtimeExtra: extras,
  };
}

module.exports = { collectCounts };

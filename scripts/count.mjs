#!/usr/bin/env node
// CLI: print the exact counts the Stream Dock key displays.
//   node scripts/count.mjs          # human-readable
//   node scripts/count.mjs --json   # raw JSON
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { collectCounts } = require(
  "../streamdock/com.tt.claude-sessions.sdPlugin/plugin/counts.cjs",
);

const c = await collectCounts();
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(c, null, 2));
} else {
  console.log(`working: ${c.working}   blocked: ${c.blocked}`);
  console.log(
    `  via herdr: ${c.herdrWorking} working of ${c.herdrTracked} tracked` +
      (c.herdrAvailable ? "" : "  (herdr UNAVAILABLE — mtime only)"),
  );
  console.log(
    `  outside herdr (fresh transcripts): ${c.mtimeExtra.length}` +
      (c.mtimeExtra.length ? ` → ${c.mtimeExtra.join(", ")}` : ""),
  );
}

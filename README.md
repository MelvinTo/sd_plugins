# Claude Sessions — Stream Deck plugin

A Stream Deck key that shows how many local Claude Code sessions are **actively
working** right now. Green number = sessions working; red = at least one session
is **blocked** waiting for your input; gray 0 = everything idle.

## How it counts

Two signals, merged (see `src/plugin.js`):

1. **herdr (authoritative when available)** — `herdr agent list` reports each
   claude agent's lifecycle state (`working` / `idle` / `blocked`) with its
   session ID. Remote mirror panes are excluded.
2. **Transcript freshness (fallback)** — any session transcript under
   `~/.claude/projects/*/` written within the last 60 s counts as working, for
   sessions running outside herdr. Session IDs already tracked by herdr are not
   double-counted.

Polls every 4 s while the key is visible; pressing the key refreshes instantly.

## Weekly Quota key (Mirabox StreamDock plugin)

Shows the % of your weekly (7-day) Claude subscription quota used, green → amber
(≥70%) → red (≥90%), with time until the window resets. No API calls or
credentials: Claude Code passes `rate_limits` to the status-line hook on every
render, and `~/.claude/hooks/rate-limits-statusline.sh` (registered as
`statusLine` in `~/.claude/settings.json`) caches it to
`~/.claude/rate-limits.json`. The key polls that file every 30 s (press to
refresh) and shows `—` until a Claude Code session has rendered its status
line; "stale" appears if there has been no Claude Code activity for 6 h.

## Install

Requires the Elgato Stream Deck app (v6.5+). Then either:

- double-click `com.tt.claude-sessions.streamDeckPlugin`, or
- for development: `npx streamdeck link com.tt.claude-sessions.sdPlugin`

Drag the **Claude Sessions → Active Sessions** action onto a key.

## Develop

```sh
npm install
npm run build                                  # bundle src/plugin.js → sdPlugin/bin/plugin.mjs
node scripts/make-icons.mjs                    # regenerate PNG icons (no image tools needed)
npx streamdeck validate com.tt.claude-sessions.sdPlugin
npx streamdeck restart com.tt.claude-sessions  # reload after a rebuild
```

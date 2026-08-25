#!/bin/sh
# Install/update the StreamDock (Mirabox) variant of the plugin, then restart
# the StreamDock app so it picks the plugin up.
set -e
SRC="$(cd "$(dirname "$0")/../streamdock/com.tt.claude-sessions.sdPlugin" && pwd)"
DST="$HOME/Library/Application Support/HotSpot/StreamDock/plugins/com.tt.claude-sessions.sdPlugin"

rm -rf "$DST"
cp -R "$SRC" "$DST"
echo "installed -> $DST"

APP=$(osascript -e 'try' -e 'tell application "System Events" to get name of (first process whose name contains "StreamDock" or name contains "Stream Dock")' -e 'end try' 2>/dev/null || true)
if [ -n "$APP" ]; then
  echo "restarting $APP ..."
  osascript -e "tell application \"$APP\" to quit" 2>/dev/null || pkill -f "$APP" || true
  sleep 2
  open -a "$APP" 2>/dev/null || true
else
  echo "StreamDock app not running — start it manually to load the plugin."
fi

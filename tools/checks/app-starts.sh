#!/bin/sh
# A packed app starts and is still there after 15 seconds, with empty settings of its own: app-starts.sh <the program>
# Finds a missing file and a signature that macOS refuses. For a machine without a person at it, as on GitHub.
set -eu
log=$(mktemp) home=$(mktemp -d)
if [ "$(uname)" = Linux ]; then
  # Chromium cannot make its sandbox there without rights of root. Without the second flag the app starts itself once more
  HOME=$home XDG_CONFIG_HOME=$home/.config xvfb-run -a "$1" --no-sandbox --ozone-platform=x11 > "$log" 2>&1 &
else
  "$1" --user-data-dir="$home" > "$log" 2>&1 &
fi
app=$!
n=0
while [ $n -lt 15 ]; do
  sleep 1
  n=$((n + 1))
  kill -0 $app 2> /dev/null || { cat "$log"; echo "FAILED: the app is gone after $n seconds"; exit 1; }
done
kill $(pgrep -P $app) $app 2> /dev/null || true # under xvfb-run the app is its child
grep -E 'Error: |Cannot find|dyld' "$log" && { echo 'FAILED: see above'; exit 1; }
echo 'OK, it runs'

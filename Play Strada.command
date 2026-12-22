#!/bin/sh
# Double-click this file to play the game (working title: Tornante).
# It builds the game, starts a local server, and opens it in Google Chrome.
# Close this Terminal window to stop the game.

cd "$(dirname "$0")" || exit 1
export PATH="$PWD/tools/node/bin:$PATH"
PORT=4173
URL="http://localhost:$PORT/"
# A snapshot of its own, so other builds in this folder never change the game while it is open.
OUT="tools/state/play"

open_browser() {
  open -a "Google Chrome" "$URL" 2>/dev/null || open "$URL"
}

# Already running (for example started earlier)? Then just open it.
if curl -s -o /dev/null --max-time 2 "$URL"; then
  echo "The game is already running at $URL"
  open_browser
  exit 0
fi

echo "Building the game (usually under a minute)…"
if ! npx vite build --outDir "$OUT" --emptyOutDir; then
  echo
  echo "The build failed. Scroll up for the error."
  printf "Press Return to close."
  read -r _
  exit 1
fi

# Open the browser once the server has had a moment to start.
(
  sleep 2
  open_browser
) &

echo
echo "The game is running at $URL  (close this window to stop)"
exec npx vite preview --outDir "$OUT" --port "$PORT" --strictPort

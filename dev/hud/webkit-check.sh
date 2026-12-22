#!/bin/bash
# Renders every state of the HUD dev page in the system WebKit — Safari's engine — and reports
# console errors and what the page looks like there. macOS only (needs the Swift compiler from
# the command line tools); nothing is installed and Safari itself is not opened.
#
#   npx vite --config dev/hud/vite.config.ts --port 5178 --strictPort     # in another terminal
#   dev/hud/webkit-check.sh [output-folder]                               # default: a new temp folder
#
# For each state it writes <state>.png (the page as WebKit paints it, at the display's pixel
# ratio) and <state>.json (console errors and warnings under "log"). It ends with one line per
# state: "ok" when the page loaded, reached its state and logged nothing.
#
# The pictures are WebKit's own page snapshots, which paint in software and so leave out the
# compositor's backdrop blur: glass panels come out un-blurred. `--composited` (see
# webkit-shot.swift) captures the real thing, but only from a terminal that already has
# screen-recording permission.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$(mktemp -d "${TMPDIR:-/tmp}/hud-webkit.XXXXXX")}"
mkdir -p "$out"
base="http://localhost:5178/dev/hud/index.html"

echo "compiling webkit-shot (about a minute the first time)…"
swiftc -swift-version 5 -O "$here/webkit-shot.swift" -o "$out/webkit-shot" -module-cache-path "$out/module-cache" || exit 1

# the state reached is read back from the page: screen, title state, and what is showing
cat > "$out/state.js" <<'JS'
const hud = document.querySelector('.hud2');
const shown = (selector) => {
  const node = document.querySelector(selector);
  if (!node) return false;
  const style = getComputedStyle(node);
  return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.01;
};
return {
  screen: hud.dataset.screen,
  title: document.querySelector('.hud2-title').dataset.state,
  glass: hud.dataset.glass + '/' + (hud.dataset.tier || '-'),
  showing: ['.hud2-cluster', '.hud2-route', '.hud2-journey', '.hud2-pause__panel', '.hud2-lost__card', '.hud2-hint', '.hud2-recover', '.hud2-flash', '.hud2-load', '.hud2-prompt', '.hud2-error'].filter(shown).map((s) => s.replace('.hud2-', '')),
  canvases: [...document.querySelectorAll('.hud2 canvas')].map((c) => c.width + 'x' + c.height),
  commands: window.__hudDev.commands.map((c) => c.type),
  gameKeys: [...window.__hudDev.gameKeys],
};
JS

states=(
  "drive|scene=drive&t=29&freeze=1"
  "title|scene=title&t=9&freeze=1&bg=roadside"
  "pause|scene=pause&t=29&freeze=1"
  "damage|scene=damage&t=52&freeze=1"
  "loading|scene=loading&p=0.62&freeze=1"
  "error|scene=error&freeze=1"
  "lost|scene=lost&t=29&freeze=1"
  "hint|scene=hint&t=20&freeze=1"
  "flash|scene=flash&t=64&freeze=1&units=mph"
  "solid|scene=drive&t=29&freeze=1&tier=low"
)
failed=0
for entry in "${states[@]}"; do
  name="${entry%%|*}"
  query="${entry#*|}"
  if "$out/webkit-shot" "$base?$query" "$out/$name.png" --settle 1800 --eval "$out/state.js" --compact > "$out/$name.json" 2> "$out/$name.err"; then
    if grep -q '"log":\[\]' "$out/$name.json"; then
      echo "ok      $name"
    else
      echo "LOGGED  $name   (see $out/$name.json)"
      failed=1
    fi
  else
    echo "FAILED  $name   (see $out/$name.json and $out/$name.err)"
    failed=1
  fi
done
# the key that dismisses the title must not reach the game (a synthetic key-down on the page)
"$out/webkit-shot" "$base?scene=title&t=9" "$out/key-title.png" --settle 600 --key KeyP --eval "$out/state.js" --compact > "$out/key-title.json" 2> "$out/key-title.err"
if grep -q '"commands":\["startDrive"\]' "$out/key-title.json" && grep -q '"gameKeys":\[\]' "$out/key-title.json"; then
  echo "ok      key-title (P starts the drive and goes no further)"
else
  echo "CHECK   key-title   (see $out/key-title.json)"
  failed=1
fi
echo "output: $out"
exit $failed

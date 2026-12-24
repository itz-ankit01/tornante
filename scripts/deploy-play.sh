#!/bin/sh
# Publishes the built game (no source maps) to the public repository itz-ankit01/tornante-play,
# which GitHub Pages serves at https://itz-ankit01.github.io/tornante-play/.
# The source code stays in the private repository. Run from the project folder:
#   sh scripts/deploy-play.sh
set -eu
cd "$(dirname "$0")/.."
export PATH="$PWD/tools/node/bin:$PATH"
OUT=tools/state/deploy-play
REPO=https://github.com/itz-ankit01/tornante-play.git
SOURCE_REV=$(git rev-parse --short HEAD)
[ -z "$(git status --porcelain -- src public index.html package.json vite.config.ts)" ] || echo "note: the game's files have uncommitted changes; they are published as they are on disk"
TOKEN=$(gh auth token --user itz-ankit01)
# keep the published repository's history: rebuild into a fresh folder and move its .git over
TMP=tools/state/deploy-play.new
rm -rf "$TMP"
SITE_URL=https://itz-ankit01.github.io/tornante-play/ npx vite build --base /tornante-play/ --sourcemap false --outDir "$TMP" --emptyOutDir
touch "$TMP/.nojekyll"
if [ -d "$OUT/.git" ]; then mv "$OUT/.git" "$TMP/.git"; else git -C "$TMP" init -q -b main && git -C "$TMP" remote add origin "$REPO"; fi
rm -rf "$OUT" && mv "$TMP" "$OUT"
cd "$OUT"
git add -A
git -c user.name="$(git -C ../../.. config --get user.name)" -c user.email="$(git -C ../../.. config --get user.email)" commit -q -m "Tornante build from tornante@$SOURCE_REV" || { echo "nothing changed"; exit 0; }
GH_TOKEN="$TOKEN" git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' -c http.postBuffer=524288000 push origin main
echo "pushed; GitHub Pages publishes https://itz-ankit01.github.io/tornante-play/ in about a minute"

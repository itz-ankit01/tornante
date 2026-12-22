#!/bin/sh
# Scout B: list the model files of public GitHub repositories without the rate-limited REST API.
# A bare, blob-less, depth-1 clone gives the file tree; nothing is checked out and nothing is run.
#
#   sh scripts/car-m4/scout-b/gh-list.sh owner/repo [owner/repo ...]
#
# Output: work/car-m4/scout-b/_leads/trees/<owner>__<repo>.txt (every path) and a summary on stdout.
# No credentials or user identity are sent: global and system git config are disabled.
set -u
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT="$ROOT/work/car-m4/scout-b/_leads"
mkdir -p "$OUT/trees" "$OUT/bare"
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ASKPASS=true
for repo in "$@"; do
  key="$(printf '%s' "$repo" | sed 's#/#__#')"
  dir="$OUT/bare/$key.git"
  if [ ! -d "$dir" ]; then
    git -c credential.helper= -c http.userAgent=asset-fetch/1.0 clone --quiet --bare --depth 1 --filter=blob:none \
      "https://github.com/$repo.git" "$dir" 2>"$OUT/trees/$key.err" || { echo "## $repo: CLONE FAILED: $(head -c 200 "$OUT/trees/$key.err")"; continue; }
  fi
  branch="$(git --git-dir="$dir" symbolic-ref --short HEAD 2>/dev/null || echo HEAD)"
  git --git-dir="$dir" ls-tree -r --name-only HEAD > "$OUT/trees/$key.txt" 2>/dev/null
  n="$(wc -l < "$OUT/trees/$key.txt" | tr -d ' ')"
  echo "## $repo  branch=$branch  files=$n"
  grep -iE '\.(glb|gltf|fbx|obj|blend|usdz|usd|dae|3ds|max|c4d|stl|ply|zip|rar|7z)$' "$OUT/trees/$key.txt" | grep -v node_modules | sed 's/^/   model: /' | head -40
  grep -iE '(^|/)(licen[sc]e|credits?|attribution|notice|readme|assets?-?licen[sc]es?)[^/]*$' "$OUT/trees/$key.txt" | grep -v node_modules | sed 's/^/   doc:   /' | head -12
  grep -E '(^|/)\.gitattributes$' "$OUT/trees/$key.txt" | sed 's/^/   lfs?:  /' | head -3
done

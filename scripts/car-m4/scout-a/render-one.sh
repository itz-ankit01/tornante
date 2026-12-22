#!/bin/sh
# Scout A: render the review sheet of one downloaded glb.
#   sh scripts/car-m4/scout-a/render-one.sh <glb> <out-dir-name> [extra render_preview.py args]
R="$(cd "$(dirname "$0")/../../.." && pwd)"
B="$R/tools/blender/Blender.app/Contents/MacOS/Blender"
A="$R/work/car-m4/scout-a"
glb="$1"; name="$2"; shift 2
mkdir -p "$A/renders/$name" "$A/logs"
cd "$A/logs" || exit 1
"$B" -b --factory-startup -P "$R/scripts/car-m4/scout-a/render_preview.py" -- "$glb" "$A/renders/$name" "$@" > "$A/logs/render-$name.log" 2>&1
grep -E 'SHEET_OK|PREVIEW front|retrying on CPU|Traceback' "$A/logs/render-$name.log" | sed "s|$A/||" | head -6

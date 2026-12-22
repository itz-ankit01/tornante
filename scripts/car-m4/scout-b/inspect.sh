#!/bin/sh
# Scout B: run inspect_model.py on one downloaded model; log to <folder>/inspect.log.
#   sh scripts/car-m4/scout-b/inspect.sh work/car-m4/<slug>/<file> [extra inspect_model.py args]
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
f="$1"; shift
d="$(dirname "$f")"
"$ROOT/tools/blender/Blender.app/Contents/MacOS/Blender" -b --factory-startup --disable-autoexec \
  -P "$ROOT/scripts/car-m4/scout-b/inspect_model.py" -- --in "$f" "$@" > "$d/inspect.log" 2>&1
echo "exit $? $f"
sed -n '/^====/,$p' "$d/inspect.log" | grep -vE "^(Fra:|Saved|[0-9:. ]+render)" | head -60

#!/bin/sh
# Scout B: larger views (front 3/4, driver's seat, wheel detail, rear 3/4) of shortlisted models, one after another.
#   sh scripts/car-m4/scout-b/closeups.sh "<file> [extra args]" ...
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
for spec in "$@"; do
  set -- $spec
  f="$1"; shift
  d="$(dirname "$f")"
  "$ROOT/tools/blender/Blender.app/Contents/MacOS/Blender" -b --factory-startup --disable-autoexec \
    -P "$ROOT/scripts/car-m4/scout-b/inspect_model.py" -- --in "$f" --closeups --closeups-only "$@" > "$d/closeups.log" 2>&1
  echo "exit $? $f"; grep -E "CLOSEUP|Traceback|Error:" "$d/closeups.log" | cut -c1-200
done

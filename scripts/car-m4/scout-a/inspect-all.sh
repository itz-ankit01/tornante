#!/bin/sh
# Scout A: measure every downloaded glb that has no report yet. Run from anywhere:
#   sh scripts/car-m4/scout-a/inspect-all.sh
# Blender runs with --factory-startup from a neutral working directory; the glb path is passed as an argument.
R="$(cd "$(dirname "$0")/../../.." && pwd)"
B="$R/tools/blender/Blender.app/Contents/MacOS/Blender"
A="$R/work/car-m4/scout-a"
mkdir -p "$A/reports" "$A/logs"
cd "$A/logs" || exit 1
for f in "$A"/dl/*/*.glb "$A"/dl-tv/*/*.glb "$A"/dl-gh/*/*.glb "$A"/dl-gh/*/*.gltf; do
  [ -f "$f" ] || continue
  uid="$(basename "$(dirname "$f")")"
  [ -f "$A/reports/$uid.json" ] && continue
  "$B" -b --factory-startup -P "$R/scripts/car-m4/scout-a/inspect_glb.py" -- "$f" "$A/reports/$uid.json" > "$A/logs/inspect-$uid.log" 2>&1
  grep -E 'INSPECT_OK' "$A/logs/inspect-$uid.log" | sed "s|$A/||" || { echo "FAILED $uid"; tail -5 "$A/logs/inspect-$uid.log"; }
done

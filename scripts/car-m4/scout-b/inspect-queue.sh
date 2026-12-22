#!/bin/sh
# Scout B: inspect a list of downloaded models one after another (the GPU is shared with other jobs).
#   sh scripts/car-m4/scout-b/inspect-queue.sh work/car-m4/<slug>/<file> [...]
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
for f in "$@"; do
  sh "$ROOT/scripts/car-m4/scout-b/inspect.sh" "$f" --samples 32
done

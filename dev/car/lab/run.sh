#!/bin/sh
# Runs one lab experiment and prints only its console output:  dev/car/lab/run.sh <name>
cd "$(dirname "$0")/../../.." || exit 1
export PATH="$PWD/tools/node/bin:$PATH"
npx vitest run --config dev/car/lab/vitest.lab.config.ts "$@" --reporter=verbose 2>&1 | grep -v "^$" | grep -v "^stdout |" | grep -v "^ RUN \|^   Start at\|^   Duration"

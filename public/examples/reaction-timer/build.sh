#!/usr/bin/env bash
# Rebuilds reaction-timer.perfboard.json from nothing: new stripboard, parts and connections in setup.txt, strip cuts + jumper routing, Arduino sketch.
set -euo pipefail
cd "$(dirname "$0")/../../.."
D=public/examples/reaction-timer
F=${PB_OUT:-$D/reaction-timer.perfboard.json}
pb() { node tools/perfboard.ts "$@" --quiet > /dev/null; }
pb new "$F" --cols 40 --rows 27 --stripboard --name "Reaction timer" --force
pb batch "$F" --from "$D/setup.txt"
pb wire "$F"
pb code "$F" "$D/reaction-timer.ino"
node tools/perfboard.ts check "$F" | grep -q '"done": true'
echo "built $F"

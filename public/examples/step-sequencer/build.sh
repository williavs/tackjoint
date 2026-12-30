#!/usr/bin/env bash
# Rebuilds step-sequencer.perfboard.json from nothing: new board, the parts and connections in setup.txt, auto wiring, the program.
set -euo pipefail
cd "$(dirname "$0")/../../.."
D=public/examples/step-sequencer
F=$D/step-sequencer.perfboard.json
pb() { node tools/perfboard.ts "$@" --quiet > /dev/null; }
pb new "$F" --cols 56 --rows 34 --plated --name "Step sequencer" --force
pb batch "$F" --from "$D/setup.txt"
pb wire "$F"
pb code "$F" "$D/main.py"
node tools/perfboard.ts check "$F" | grep -q '"done": true'
echo "built $F"

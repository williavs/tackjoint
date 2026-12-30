#!/usr/bin/env bash
# Rebuilds synth-workstation.perfboard.json from nothing: new board, the parts and connections in setup.txt, auto wiring, the program.
set -euo pipefail
cd "$(dirname "$0")/../../.."
D=public/examples/synth-workstation
F=${PB_OUT:-$D/synth-workstation.perfboard.json}
pb() { node tools/perfboard.ts "$@" --quiet > /dev/null; }
pb new "$F" --cols 76 --rows 56 --plated --name "Synth workstation" --force
pb batch "$F" --from "$D/setup.txt"
pb wire "$F"
pb code "$F" "$D/main.py"
node tools/perfboard.ts check "$F" | grep -q '"done": true'
echo "built $F"

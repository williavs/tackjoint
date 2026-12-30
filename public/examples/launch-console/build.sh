#!/usr/bin/env bash
# Rebuilds launch-console.perfboard.json from nothing: new board, the parts and connections in setup.txt, auto wiring, the program.
set -euo pipefail
cd "$(dirname "$0")/../../.."
D=public/examples/launch-console
F=${PB_OUT:-$D/launch-console.perfboard.json}
pb() { node tools/perfboard.ts "$@" --quiet > /dev/null; }
pb new "$F" --cols 68 --rows 45 --plated --name "Launch console" --force
pb batch "$F" --from "$D/setup.txt"
pb wire "$F"
pb code "$F" "$D/main.py"
node tools/perfboard.ts check "$F" | grep -q '"done": true'
echo "built $F"

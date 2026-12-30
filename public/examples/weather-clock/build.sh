#!/usr/bin/env bash
# Rebuilds weather-clock.perfboard.json from nothing: new board, the parts and connections in setup.txt, auto wiring, the program.
set -euo pipefail
cd "$(dirname "$0")/../../.."
D=public/examples/weather-clock
F=$D/weather-clock.perfboard.json
pb() { node tools/perfboard.ts "$@" --quiet > /dev/null; }
pb new "$F" --board 7x9 --plated --name "Desk weather clock" --force
pb batch "$F" --from "$D/setup.txt"
pb wire "$F"
pb code "$F" "$D/main.py"
node tools/perfboard.ts check "$F" | grep -q '"done": true'
echo "built $F"

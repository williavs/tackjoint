#!/usr/bin/env bash
# Rebuilds message-marquee.perfboard.json from nothing: new board, the parts and connections in setup.txt, auto wiring, the program.
set -euo pipefail
cd "$(dirname "$0")/../../.."
D=public/examples/message-marquee
F=$D/message-marquee.perfboard.json
pb() { node tools/perfboard.ts "$@" --quiet > /dev/null; }
pb new "$F" --cols 54 --rows 28 --plated --name "Message marquee" --force
pb batch "$F" --from "$D/setup.txt"
pb wire "$F"
pb code "$F" "$D/main.py"
node tools/perfboard.ts check "$F" | grep -q '"done": true'
echo "built $F"

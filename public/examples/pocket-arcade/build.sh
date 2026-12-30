#!/usr/bin/env bash
# Rebuilds pocket-arcade.perfboard.json from nothing. The firmware .bin is prebuilt (see README).
set -euo pipefail
cd "$(dirname "$0")/../../.."
D=public/examples/pocket-arcade
F=$D/pocket-arcade.perfboard.json
pb() { node tools/perfboard.ts "$@" --quiet > /dev/null; }
pb new "$F" --board 7x9 --plated --name "Pocket arcade" --force
pb batch "$F" --from "$D/setup.txt"
pb wire "$F"
pb code "$F" "$D/pocket-arcade.ino"
node tools/perfboard.ts check "$F" | grep -q '"done": true'
echo "built $F"

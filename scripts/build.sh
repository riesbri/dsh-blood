#!/bin/sh
# Builds build/dshblood. Optimising for size makes it almost half as big, and just as fast on screen.
set -eu
cd "$(dirname "$0")/.."
node scripts/embed.mjs
exec ./blood build --release --opt z --lto full -o build/dshblood

#!/bin/sh
# Build the SQLite console into public/. Requires Blood and no npm packages.
set -eu
cd "$(dirname "$0")"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Optimize for speed, not size: queries scan hundreds of thousands of rows.
blood build console.run \
  -o "$tmp/app.wasm" \
  --emit cdylib \
  --target wasm32-unknown-unknown

cp "$tmp/app.wasm" public/app.wasm
cp ../../example/vendor/blood-dom.min.js public/blood-dom.js
cp ../../src/opfs.blood.js public/opfs.blood.js

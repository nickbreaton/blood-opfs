#!/bin/sh
# Build the Blood Web preview into public/. Requires Blood and no npm packages.
set -eu
cd "$(dirname "$0")"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

blood build viewer.bw_open \
  -o "$tmp/app.wasm" \
  --emit cdylib \
  --target wasm32-unknown-unknown \
  --opt z
blood build preview_server.main -o "$tmp/serve"

cp "$tmp/app.wasm" public/app.wasm
cp "$tmp/serve" serve
cp vendor/blood-dom.min.js public/blood-dom.js
cp ../src/opfs.blood.js public/opfs.blood.js

set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
blood build viewer.view_read -o "$tmp/read.wasm" --emit cdylib --target wasm32-unknown-unknown --opt z
bunx esbuild worker.js --bundle --outfile="$tmp/worker.js"
cp "$tmp/read.wasm" "$tmp/worker.js" public/

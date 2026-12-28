set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
blood build viewer.view_read -o "$tmp/raw.wasm" --emit cdylib --target wasm32-unknown-unknown --opt z
node_modules/.bin/wasm-opt "$tmp/raw.wasm" --enable-simd --enable-bulk-memory --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int --asyncify --pass-arg=asyncify-imports@env.opfs_request -o "$tmp/read.wasm"
bunx esbuild worker.js --bundle --alias:opfs="${OPFS_PATH:-..}" --outfile="$tmp/worker.js"
cp "$tmp/read.wasm" "$tmp/worker.js" public/

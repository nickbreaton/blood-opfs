#!/bin/sh
# Render cover.jpg next to this script. Requires an Apple Silicon Mac.
# Bloodshot is downloaded into .bloodshot/ the first time, along with its own Blood compiler.
set -eu
cd "$(dirname "$0")"
here=$(pwd)

studio=${BLOODSHOT_DIR:-$here/.bloodshot}
revision=7dec58757738042c4b33634b6d11501bbe21af03

if [ ! -d "$studio" ]; then
  git clone --quiet https://github.com/anomalyco/bloodshot.git "$studio"
  git -C "$studio" checkout --quiet "$revision"
fi

# Keep the denoiser here too, instead of in ~/.local.
export BLOODSHOT_OIDN_PREFIX="$studio/denoiser"
export BLOODSHOT_OIDN_LIB="$studio/denoiser/oidn/lib/libOpenImageDenoise.dylib"
export BLOODSHOT_DENOISE=oidn
[ -e "$BLOODSHOT_OIDN_LIB" ] || "$studio/scripts/bloodshot" setup

film="$studio/src/examples/studies/opfs_cover"
rm -rf "$film"
mkdir -p "$film"
cp ./*.blood "$film/"

cd "$studio"
./scripts/bloodshot build opfs_cover
./target/opfs_cover --stills target/opfs_cover_frames --at f0

# GitHub accepts pictures up to 1 MB, and the PNG is close to that.
sips -s format jpeg -s formatOptions 95 target/opfs_cover_frames/f0.png --out "$here/cover.jpg" >/dev/null

#!/bin/sh
# Downloads and verifies the pinned Blood toolchain into .toolchain/ (macOS and Linux, arm64).
set -eu
cd "$(dirname "$0")/.."
version=0.0.26
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=macos-arm64 sha=d057a989731a975d68da322a5cee546b72dff5a0553ae9a7df0bf3cdbe2bf028 ;;
  Linux-aarch64) platform=linux-arm64 sha=5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870 ;;
  *) echo "No pinned toolchain for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
archive=blood-$version-$platform.tar.gz
verify() {
  if command -v sha256sum > /dev/null; then sum=$(sha256sum "$1"); else sum=$(shasum -a 256 "$1"); fi
  [ "${sum%% *}" = "$sha" ] || { echo "$1 is not the pinned toolchain (wrong checksum); delete it and try again" >&2; exit 1; }
}
mkdir -p .toolchain
if [ ! -f ".toolchain/$archive" ]; then
  # Under its own name only once it is whole and right, so a broken download is not kept.
  part=$(mktemp ".toolchain/$archive.XXXXXX")
  trap 'rm -f "$part"' EXIT
  curl -fL "https://github.com/anomalyco/blood/releases/download/v$version/$archive" -o "$part"
  verify "$part"
  mv "$part" ".toolchain/$archive"
fi
verify ".toolchain/$archive"
if [ ! -x ".toolchain/$version/blood" ]; then
  # In place only once all of it is unpacked.
  rm -rf ".toolchain/$version.part"
  mkdir -p ".toolchain/$version.part"
  tar -xzf ".toolchain/$archive" -C ".toolchain/$version.part"
  rm -rf ".toolchain/$version"
  mv ".toolchain/$version.part" ".toolchain/$version"
fi
./blood --version

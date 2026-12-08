#!/bin/sh
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
output_dir="$repo_root/dist/helpers"
mkdir -p "$output_dir"
cd "$repo_root"

build_one() {
	goos=$1
	goarch=$2
	name="nemo-tsnet-helper-$goos-$goarch"
	if [ "$goos" = windows ]; then name="$name.exe"; fi
	CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -buildvcs=false -trimpath -ldflags="-s -w -buildid=" -o "$output_dir/$name" ./cmd/nemo-tsnet-helper
}

build_one darwin arm64
build_one darwin amd64
build_one windows amd64

if command -v shasum >/dev/null 2>&1; then
	shasum -a 256 "$output_dir"/nemo-tsnet-helper-*
else
	sha256sum "$output_dir"/nemo-tsnet-helper-*
fi

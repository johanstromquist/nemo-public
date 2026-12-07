#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
: "${NEMO_HEADSCALE_TAG:?Set NEMO_HEADSCALE_TAG to the release tag to publish}"
headscale_version=${HEADSCALE_VERSION:-0.29.8}

case "$NEMO_HEADSCALE_TAG" in
	*[!A-Za-z0-9._-]*|"") echo "NEMO_HEADSCALE_TAG contains unsupported characters" >&2; exit 2 ;;
esac
case "$headscale_version" in
	*[!A-Za-z0-9._-]*|"") echo "HEADSCALE_VERSION contains unsupported characters" >&2; exit 2 ;;
esac

docker buildx build \
	--platform linux/arm64,linux/amd64 \
	--build-arg "HEADSCALE_VERSION=$headscale_version" \
	--tag "ghcr.io/johanstromquist/nemo-headscale:$NEMO_HEADSCALE_TAG" \
	--push \
	"$script_dir"

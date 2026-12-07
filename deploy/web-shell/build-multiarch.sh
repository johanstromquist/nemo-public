#!/bin/sh
set -eu

: "${NEMO_WEB_SHELL_TAG:?Set NEMO_WEB_SHELL_TAG to an immutable release tag}"
: "${IMAGEBUILDER_TOKEN:?Set IMAGEBUILDER_TOKEN from the approved secret store}"
repo=${NEMO_WEB_SHELL_REPO:-johanstromquist/nemo-public}
image=${NEMO_WEB_SHELL_IMAGE:-ghcr.io/johanstromquist/nemo-web-shell}
ref=${NEMO_WEB_SHELL_REF:-$(git -C "$(dirname "$0")/../.." rev-parse HEAD)}
api=${IMAGEBUILDER_API:-https://praxisnow.cc/imagebuilder}

case "$NEMO_WEB_SHELL_TAG" in *[!A-Za-z0-9._-]*|"") echo "Invalid NEMO_WEB_SHELL_TAG" >&2; exit 2 ;; esac
case "$ref" in *[!A-Za-z0-9._/-]*|"") echo "Invalid NEMO_WEB_SHELL_REF" >&2; exit 2 ;; esac

docker buildx build --platform linux/arm64,linux/amd64 --tag "$image:$NEMO_WEB_SHELL_TAG" --push "$(dirname "$0")"

payload=$(jq -n --arg repo "$repo" --arg ref "$ref" --arg image "$image" --arg tag "$NEMO_WEB_SHELL_TAG-armv7" '{repo:$repo,ref:$ref,dockerfile:"Dockerfile",context:"deploy/web-shell",image:$image,platform:"linux/arm/v7",tags:[$tag]}')
submitted=$(curl --silent --show-error --fail --config - --data "$payload" <<EOF
url = "$api/build"
request = "POST"
header = "Authorization: Bearer $IMAGEBUILDER_TOKEN"
header = "Content-Type: application/json"
EOF
)
job_id=$(printf '%s' "$submitted" | jq -er '.job_id')
unset submitted payload
printf 'Submitted ARMv7 ImageBuilder job %s\n' "$job_id"

while :; do
  result=$(curl --silent --show-error --fail --config - "$api/build/$job_id" <<EOF
header = "Authorization: Bearer $IMAGEBUILDER_TOKEN"
EOF
)
  status=$(printf '%s' "$result" | jq -er '.status')
  unset result
  case "$status" in
    success) break ;;
    error) echo "ImageBuilder ARMv7 build failed" >&2; exit 1 ;;
    queued|building) sleep 10 ;;
    *) echo "ImageBuilder returned an unknown status" >&2; exit 1 ;;
  esac
done

docker buildx imagetools create --append --tag "$image:$NEMO_WEB_SHELL_TAG" "$image:$NEMO_WEB_SHELL_TAG-armv7"
docker buildx imagetools inspect "$image:$NEMO_WEB_SHELL_TAG"

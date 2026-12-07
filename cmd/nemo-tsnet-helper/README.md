# Nemo `tsnet` helper

The helper accepts one JSON object on stdin (up to 64 KiB). The parent process
must keep stdin open while the helper is running. Closing stdin,
`SIGTERM`, or `SIGINT` requests a graceful shutdown. Configuration is never
passed through command-line arguments.

Required fields are `controlUrl`, `hostname`, `stateDir`, `bridgeUrl`, and
`bridgeToken`. `authKey` is optional for an already-authenticated persistent
state directory. `allowedPeerTags` is optional; when supplied (including an
empty list), every request
must resolve to a Tailscale peer with at least one exact matching tag.
`bridgeUrl` must use HTTP or HTTPS and point to literal `127.0.0.1` or `::1`
with an explicit port. The helper replaces any incoming bridge-token header
with the configured token while forwarding Nemo's signed device headers.

Stdout contains JSON status lines. The helper listens on overlay TCP port 443,
uses persistent state below `stateDir`, and does not advertise routes or exit
nodes. Runtime error messages are intentionally generic so configuration
credentials are not echoed.

Run `go test ./...` from the repository root. To build the supported native
targets without committing binaries, run `scripts/build-tsnet-helper.sh`.
The script writes ignored outputs under `dist/helpers/` and prints each
binary's SHA-256 digest.

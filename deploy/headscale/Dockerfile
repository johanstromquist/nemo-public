# syntax=docker/dockerfile:1
ARG HEADSCALE_VERSION=0.29.8

FROM --platform=$BUILDPLATFORM golang:1.25.5-alpine3.22 AS renderer
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY entrypoint.go ./entrypoint.go
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/nemo-headscale-entrypoint ./entrypoint.go

FROM ghcr.io/juanfont/headscale:${HEADSCALE_VERSION}
COPY --from=renderer --chmod=0555 /out/nemo-headscale-entrypoint /usr/local/bin/nemo-headscale-entrypoint
COPY --chmod=0444 config.yaml.template /etc/headscale/config.yaml.template
COPY --chmod=0444 acl.hujson /etc/headscale/acl.hujson

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["/ko-app/headscale", "--config", "/tmp/nemo-headscale-config.yaml", "health"]
ENTRYPOINT ["/usr/local/bin/nemo-headscale-entrypoint"]
CMD ["serve"]

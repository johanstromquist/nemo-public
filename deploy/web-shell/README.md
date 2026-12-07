# Nemo web shell

This standalone Node service authenticates a browser with OIDC, stores revocable sessions in PostgreSQL, lists only Nemos paired to the authenticated account, and streams HTTP and server-sent events to an owner-checked overlay origin. It never logs request URLs, query strings, headers, or bodies.

## Runtime configuration

Use Node 22.23.5 for local development. Production runs the pinned Node image in `Dockerfile` and requires a PostgreSQL service reachable through `DATABASE_URL_FILE`. Use TLS when connecting to PostgreSQL across a non-private network. For PostgreSQL on a private container-only network, `sslmode=disable` is accepted only when `NEMO_DATABASE_PRIVATE_CONTAINER_NETWORK=true` is explicitly set and the database URL uses a single-label service hostname or loopback address. Dotted hostnames and private LAN addresses are rejected even with the opt-in. The service stores only hashes of session cookie IDs and one-time OIDC states. Session cookies are `HttpOnly`, `Secure`, and `SameSite=Lax`, expire after eight hours idle, and have a 24-hour absolute limit.

1. Copy `.env.example` to a deployment-specific environment file. Set `NEMO_WEB_PUBLIC_ORIGIN` to the exact HTTPS origin and select `porter` or `entra`.
2. Set `NEMO_OIDC_ISSUER` to the exact `issuer` value in the provider's discovery document and configure the same exact `/auth/callback` URI at the identity provider.
3. Store the client secret and PostgreSQL connection URL in protected files. Set the `*_SOURCE` variables to those host paths. Do not commit the files or values.
4. For Entra ID, set the exact tenant GUID and a comma-separated allowlist of security-group object IDs. Group overage is resolved only through Microsoft Graph's fixed `transitiveMemberOf` endpoint. Overage lookup fails closed if the access token's signature, issuer, tenant, or Graph audience is invalid, or if Graph pagination leaves `https://graph.microsoft.com/`.
5. To avoid public IdP server-side discovery restrictions, set `NEMO_OIDC_BACKCHANNEL_BASE_URL` to an HTTPS internal endpoint. Loopback HTTP is also accepted for a local development proxy. Browser redirects still use the public issuer and public callback.
6. Create the two Headscale enrollment credentials in the trusted deployment environment: a server API key for the web shell, and a single-use `tag:nemo-hub` pre-auth key for the Tailscale sidecar. Store each as a protected file at the paths configured by `HEADSCALE_API_KEY_SOURCE` and `HEADSCALE_HUB_AUTH_KEY_SOURCE`. Do not put secret values in `.env`.
7. Run `docker compose --env-file .env config`, then `docker compose --env-file .env up -d`. The pinned Tailscale sidecar joins Headscale as `tag:nemo-hub`, persists its node identity in a named volume, disables route acceptance, and shares its network namespace with the web shell. Docker publishes only the configured loopback port for Caddy or the selected reverse proxy.

## Pairing and overlay routing

The Headscale REST API is pinned to the `/api/v1` interface provided by the deployed Headscale v0.29.8 server. It authenticates with `HEADSCALE_API_KEY` from its protected secret file. This control-plane key is powerful, so scope its custody to the web-shell service and never expose it to browsers. For each signed-in account the service derives the namespace `u-<first-16-hex-of-sha256(issuer + "|" + stable_subject)>` and ensures that user exists. It lists Headscale nodes internally, then exposes only nodes whose recorded pre-auth key belongs to that namespace and whose assigned tag includes `tag:nemo-node`. This owner check matters because tagged nodes appear under Headscale's shared tagged-device user. `POST /api/enrollment-keys` returns a single-use, five-minute pre-auth key tagged `tag:nemo-node` for enrolling a desktop; display it only to the signed-in user and use it once.

For phone pairing, the browser creates a WebAuthn passkey with the hub hostname as its relying-party ID, required user verification, and no attestation requirement. It extracts the credential ID and COSE public key from the registration response and submits those with the pairing code, label, and enrolled-node ID to `POST /api/pairings`. The web shell resolves the node ID against Headscale nodes in that account's namespace and sends `{ pairingCode, ownerSub, deviceLabel, credentialId, cosePublicKey }` directly over overlay HTTP to `POST /api/remote/pair`. Desktop Nemo displays a six-character Short Authentication String (SAS) and persists the passkey only after local approval. The browser never supplies an IP address or upstream URL.

Selecting a paired Nemo requests a one-use challenge from `POST /api/remote/session/challenge`, prompts for a passkey assertion with `userVerification: "required"`, then submits the assertion to `POST /api/remote/session/open`. The web shell returns Nemo's `X-Nemo-Remote-Session` value to the page, which keeps it in JavaScript memory only. Page `fetch()` and SSE requests attach the header directly. For navigations and module or asset requests, the service worker asks the controlled page for the credential over a `MessageChannel` each time, so a worker restart does not require persistent browser storage or a new passkey prompt. The web shell proxies that credential and injects `X-Nemo-Owner-Sub` from the verified OIDC session.

On an active paired session, **Add device** requests a new one-time desktop pairing code. When the new passkey request appears, the approving browser displays its SAS and must complete a fresh passkey assertion over a challenge naming `new_device_id` before forwarding approval. The desktop continues to require matching SAS approval for new credentials.

The web-shell process shares a network namespace with the pinned Tailscale sidecar. The sidecar joins Headscale as `tag:nemo-hub` using a separately provisioned protected pre-auth key, and the default ACL permits hub-to-node traffic only on Nemo's remote port. Verify both the sidecar's connected status and overlay reachability before pairing. Proxy requests replace `X-Nemo-Owner-Sub` with the verified session subject, strip browser cookies and `X-Nemo-Bridge-Token`, and forward `X-Nemo-Remote-Session` to Nemo core. Streaming responses are piped directly without buffering. The API key and hub auth key are distinct credentials and must never be logged or included in browser data.

## Local checks

```sh
npm ci
npm test
```

`npm test` compiles the service and runs the focused OIDC, Headscale API, WebAuthn registration and session-open, worker credential-message, paired-device approval, ownership, logging, and streaming tests with Node's built-in test runner.

## Build one multi-architecture image

Use a trusted self-hosted builder with Docker Buildx, `jq`, `curl`, `docker login ghcr.io`, and the approved `IMAGEBUILDER_TOKEN` available in its environment. The script builds `linux/arm64` and `linux/amd64` with Buildx, asks Spark ImageBuilder to build `linux/arm/v7` from the exact committed ref under a temporary tag, then appends that platform to the same final manifest tag.

```sh
export NEMO_WEB_SHELL_TAG=0.1.0
export NEMO_WEB_SHELL_REF="$(git rev-parse HEAD)"
./deploy/web-shell/build-multiarch.sh
```

The script does not print the token or request bodies. It prints the ImageBuilder job ID and final manifest inspection. Keep intermediate ARMv7 tags only for the duration of manifest assembly, then remove them from GHCR after confirming the final manifest.

# Nemo Remote Access Design

Status: Design only (for review; no implementation until approved)
Milestone: `NEMO-REMOTE-ACCESS-DESIGN-20261207`
Target baseline: `johanstromquist/nemo-public` `main` (`dea90199`)

## Goal and architectural summary

Enable a Nemo user to reach their local Nemo dashboard from a phone browser with no Tailscale app and no Tailscale account.

The system has four parts:

1. **Headscale control plane**: a self-hosted Tailscale-compatible coordination server (one hosted instance operated for Nemo users, plus a container deployment package so an organisation can run its own instance on Azure or another container platform).
2. **Nemo plugin infrastructure**: a minimal, least-privilege extension surface in Nemo core that isolates optional capabilities from core runtime logic.
3. **Configurable Tailscale plugin**: a bundled Go helper built on `tsnet` (macOS and Windows) managed by Nemo. It joins the configured Headscale control plane (defaulting to our hosted Headscale server; configurable to an organisation's Headscale server or `https://controlplane.tailscale.com`) and bridges authenticated remote requests into Nemo core.
4. **Hosted web shell and pluggable OIDC sign-in**: a web proxy (for example `nemo.praxisnow.cc` on our hosted instance, or an organisation-hosted URL) that authenticates users via Porter (Authentik at `auth.praxisnow.cc`) or Microsoft Entra ID, lists their paired Nemo installs, and proxies HTTP and Server-Sent Events (SSE) traffic over the private Tailscale mesh to each paired Nemo node.

Because Nemo agents execute local commands on the user's desktop, remote access to Nemo is equivalent to remote code execution on that desktop. Security requirements therefore come first and govern every component below.

---

## 1. Security architecture

### 1.1 Threat model

Every Nemo seat can read and write files in its workspace and execute local shell or provider CLI commands under the desktop user's OS account. An attacker who can submit prompts, spawn agents, or change workspace permissions in Nemo achieves remote code execution on that machine.

| Adversary | Attack vector | Primary mitigations | Residual risk |
| --- | --- | --- | --- |
| Attacker on the public internet | Scans or exploits exposed desktop ports, web shell endpoints, or Headscale APIs | Desktop Nemo binds only to `127.0.0.1` (zero public desktop ports); `tsnet` opens outbound WireGuard/HTTPS only; web shell requires OIDC sign-in with MFA before proxying; strict host, origin, and CSP headers; rate limiting on pairing and auth endpoints | Zero-day vulnerability in Headscale, reverse proxy, or OIDC stack; mitigated by rapid patching and E2E device signing |
| Another Nemo user on the same hosted service | Attempts lateral movement over the mesh to another user's Nemo node, or guesses another user's node URL on the web shell | Headscale hub-and-spoke ACLs deny all node-to-node traffic (`default deny`); web shell enforces `owner_sub == authenticated_sub` on every request; Nemo verifies the paired device public key bound to that Nemo install | None if ACLs and device-key checks hold; a single bug in web-shell routing cannot bypass Nemo's per-device cryptographic check |
| Compromised web shell (`nemo.praxisnow.cc` or org hub) | Attacker gains root/memory access on the web shell, tries to drive paired Nemos offline, send prompts, or pair a rogue device | Every remote request to Nemo must carry an end-to-end cryptographic signature from a paired device key (Section 1.3); Nemo rejects unsigned or hub-forged requests, so the hub cannot drive any Nemo offline or exfiltrate non-extractable keys; pairing any new device requires explicit SAS confirmation on the desktop Nemo UI | While a paired user has a browser tab **actively open** on a compromised web shell, malicious same-origin JS served by the hub can read proxied HTTP/SSE plaintext and can call `SubtleCrypto.sign()` using the origin's `CryptoKey` to sign arbitrary requests for that active device (full control of that paired Nemo until revoked, unless WebAuthn request-bound user-presence signing with an independent trusted display is added; see Sections 1.3 and 1.5) |
| Compromised Headscale control server | Attacker alters ACLs, injects a rogue node into the mesh, or intercepts coordination traffic | WireGuard data-plane keys are negotiated end-to-end between `tsnet` nodes (Headscale never holds WireGuard session keys); even if Headscale adds a rogue node to the ACL, that rogue node still cannot drive any Nemo without a desktop-paired device private key | Attacker could disrupt connectivity (DoS) or observe node IP/connection metadata; cannot forge Nemo actions |
| Stolen phone or hijacked browser session | Attacker has unlocked phone or stolen web-shell session cookie | Bounded server-side web-shell sessions (HttpOnly, Secure, SameSite=Lax; never localStorage); mandatory MFA via Porter or Entra ID; desktop Nemo provides instant per-device revocation and global kill switch; IdP session revocation (Porter / Entra) | Until revoked, an attacker holding an unlocked phone with a paired browser key has full remote use of that paired Nemo |
| Malicious or tampered plugin | Trojanized plugin or helper binary tries to exfiltrate files, bypass auth, or execute arbitrary commands | No arbitrary code loading from the internet; v1 plugins are trusted first-party code compiled into Nemo releases (not untrusted third-party in-process JS); helper binary SHA-256 digests are embedded in Nemo's compiled release code and verified fail-closed before spawn; future third-party plugins require separate OS process isolation with narrow authenticated IPC (Section 1.7) | Compromise of the upstream Nemo release build pipeline; mitigated by signed releases and reproducible checksums |

### 1.2 Network isolation (Headscale ACLs)

The Tailscale overlay network uses a strict hub-and-spoke policy with default deny:

| Rule property | Design requirement |
| --- | --- |
| Default policy | Implicit and explicit default deny for all traffic not explicitly matched |
| Node tags | Web shell runs as `tag:nemo-hub`; each paired Nemo desktop runs as `tag:nemo-node` plus a deterministic per-user tag or user-owned namespace (`user:<oidc-subject-hash>`) |
| Allowed path | Only `tag:nemo-hub` may initiate TCP connections to `tag:nemo-node` on the single Nemo `tsnet` service port (for example TCP `443` inside the overlay) |
| Prohibited paths | `tag:nemo-node` to `tag:nemo-node` is denied; `tag:nemo-node` to `tag:nemo-hub` is denied (the hub initiates all connections to Nemos); `tag:nemo-node` to any hub internal admin or database port is denied |
| Routing restrictions | Subnet routers (`advertise-routes`) and exit nodes (`advertise-exit-node`) are forbidden in ACLs and disabled in the `tsnet` helper |
| Node enrollment keys | Pre-auth keys minted during pairing are single-use, non-reusable, scoped to the target user/tag, and expire within 5 minutes |

### 1.3 End-to-end device authorization (hub cannot drive Nemo alone)

Network ACLs allow the web shell to reach a user's Nemo node, so the hub alone must never be sufficient to control Nemo. Nemo enforces a second, end-to-end cryptographic authorization layer verified by Nemo core on the desktop.

#### Device key lifecycle

1. **Key generation (on the user's phone browser)**: When a user pairs a browser with a Nemo install, the browser generates an ECDSA P-256 keypair via WebCrypto with `extractable: false` and stores the `CryptoKey` handle in IndexedDB. The private key cannot be exported or exfiltrated off the device for offline use by the web shell.
2. **Pairing with desktop confirmation**:
   - Desktop Nemo generates a single-use, 8-character pairing code valid for 5 minutes and displays it in the desktop UI.
   - The user signs in to the web shell and enters the pairing code. The web shell mints a single-use Headscale pre-auth key for that Nemo node, establishes mesh reachability, and forwards the phone browser's public key, `owner_sub`, and device label to desktop Nemo.
   - Desktop Nemo computes a 6-character Short Authentication String (SAS) from `SHA-256(device_public_key || pairing_code || nemo_install_id)` and displays the device label, `owner_sub`, and SAS on the desktop screen.
   - The user explicitly clicks **Approve device** on desktop Nemo (verifying the SAS shown on the phone matches the desktop). Only then does Nemo persist `(device_id, owner_sub, device_public_key, label, created_at)` in its local SQLite `remote_devices` table. That local row is the sole authoritative principal binding. A paired device has full dashboard use (subject only to the desktop-only administration boundary in Section 1.4).
3. **Per-request signing (HTTP and SSE)**:
   - For every remote API request and SSE connection handshake, the phone browser signs a canonical payload that binds the principal and request: `method + "\n" + path_and_query + "\n" + sha256_hex(body) + "\n" + timestamp_unix_ms + "\n" + nonce + "\n" + device_id + "\n" + owner_sub`.
   - Because browser `EventSource` cannot send custom headers, the remote dashboard client **does not use `EventSource`** for `GET /events`. Instead, it uses `fetch()` with `ReadableStream` SSE parsing, sending the exact same four `X-Nemo-*` signed headers on every initial connect and reconnect (with bounded exponential backoff and a fresh timestamp and nonce per attempt). No authentication token or signature is ever placed in a URL query string.
   - The browser sends `X-Nemo-Device-Id`, `X-Nemo-Timestamp`, `X-Nemo-Nonce`, and `X-Nemo-Signature` through the web shell to Nemo.
   - Nemo core verifies before dispatching any handler, in this exact order: (a) the `device_id` exists and is not revoked in SQLite; (b) if the proxy forwarded `X-Nemo-Owner-Sub`, it matches the stored `remote_devices.owner_sub` (Nemo never authorizes from the unsigned proxy header alone); (c) `timestamp_unix_ms` is within +/- 60 seconds of the desktop clock; (d) the ECDSA signature matches the stored `device_public_key` and stored `owner_sub` (verified **before** any SQLite write so unauthenticated or invalid-signature requests cannot cause write amplification or fill the nonce table); and (e) `nonce` is admitted atomically via `INSERT OR IGNORE` into a bounded SQLite table `remote_seen_nonces(nonce PRIMARY KEY, expires_at INTEGER)` before dispatching the route handler (surviving desktop restarts, expired rows pruned on sweep, capped at 10,000 unexpired rows; unexpired rows are never evicted, and capacity exhaustion fails closed with `HTTP 429` alongside per-device rate limiting).
   - If any check fails, Nemo core returns `HTTP 401` (or `HTTP 403` on principal mismatch) and records the failure in `remote_audit_log`.
4. **Honest browser-origin trust boundary**: Non-extractability prevents the web shell from exporting the private key or driving a paired Nemo **offline** (when the user's browser is not connected to the shell). However, because the phone browser loads its JavaScript from the web shell's origin, **a compromised web shell can invoke `SubtleCrypto.sign()` inside an actively open paired browser tab** and therefore has full control of that active session until revoked. Mitigation scope: (a) desktop SAS confirmation prevents silent registration of new devices; (b) the desktop-only administration boundary still blocks remote changes to remote-access settings or device pairings; and (c) optional WebAuthn user-presence signing (`navigator.credentials.get()` with `userVerification: "required"`) prevents silent background signing only when bound to a Nemo-issued one-use challenge covering the exact `(method, path, sha256(body))` and paired with an independent trusted display of the action being approved (for example desktop confirmation), because a compromised page can otherwise misrepresent what the user is confirming.

#### Multi-device, revocation, and lost-phone recovery

| Scenario | Behavior |
| --- | --- |
| Multiple devices (phone, tablet, second browser) | Each browser/device pairs independently and gets its own `device_id` and non-extractable keypair. No shared secret is ever copied across devices. |
| Revoking one device | Clicking **Revoke** next to a device on desktop Nemo deletes its row from `remote_devices` and immediately terminates any open HTTP/SSE streams tagged with that `device_id`. Other paired devices continue working uninterrupted. |
| Lost or stolen phone | Step 1: On desktop Nemo, revoke that phone's `device_id` (or click the instant kill switch to disable remote access completely). Step 2: From any other device, revoke the user's web-shell session and central IdP session (Porter at `auth.praxisnow.cc` or Entra ID). Step 3: Pair a replacement phone using a new one-time pairing code on desktop Nemo. |

### 1.4 Nemo-side desktop controls

All remote-access safety controls are enforced in Nemo core on the desktop, never delegated to the plugin or the web shell:

| Control | Requirement |
| --- | --- |
| Off by default | Remote access is disabled on fresh installs and after upgrades. Nemo does not spawn the `tsnet` helper until the user explicitly enables remote access in desktop Settings. |
| Explicit enable and pairing | Enabling remote access and approving any new device can only be performed from the local desktop session (`source: "local"`). |
| Desktop-only administration boundary | Remote sessions (`source: "remote"`) are unconditionally blocked (`HTTP 403`) from enabling/disabling remote access, pairing/revoking devices, opening native OS folder pickers (`pickFolder`), or launching desktop browsers (`openExternalUrl`). |
| Visible active indicator | Whenever at least one remote device has an active SSE stream or made a request within the last 60 seconds, the desktop dashboard header renders a persistent high-contrast banner showing **Remote session active**, device label, and a one-click **Disconnect** button. |
| Append-only audit log | Nemo records remote events in a local SQLite table `remote_audit_log` (`id`, `occurred_at`, `device_id`, `owner_sub`, `event_type`, `method`, `pathname`, `outcome`, `detail`) covering enable/disable, pairing attempts, auth failures, revocations, and every mutating remote request. Only the normalized URL pathname is logged; query strings, pairing codes, nonces, and signatures are stripped before writing and covered by unit tests. |
| Instant desktop kill switch | A single **Kill remote access** control in the desktop header/Settings immediately closes all remote SSE/HTTP connections, terminates the `tsnet` helper process via `src/process.ts`, sets `remote_access_enabled = false` in SQLite, and logs the kill event. |

### 1.5 Headscale operations, DERP relays, and data-flow transparency

| Operational area | Design requirement |
| --- | --- |
| Public endpoint requirement | Headscale requires a direct public HTTPS/443 endpoint. **Cloudflare's HTTP Proxy (orange cloud) and Cloudflare Tunnel are not supported** because Headscale's control protocol uses WebSocket/HTTP2 upgrade behavior that Cloudflare's proxy layer rejects; **Cloudflare DNS-only (grey cloud) works**. For our hosted instance, `hs.praxisnow.cc` uses a Cloudflare DNS-only `A` record pointing to our fixed public IP, with UniFi forwarding **TCP `443` and UDP `3478`** strictly to the Mac mini web server running Headscale and its built-in DERP relay. Those forwarded ports expose **only** Headscale and its embedded DERP/STUN relay on the server VLAN and nothing else (no admin ports, no LAN reachability). The web shell (`nemo.praxisnow.cc`) runs under the existing Mac mini to QNAP failover stack behind Cloudflare Tunnel and Caddy with Porter MFA sign-in (not Cloudflare Access) and zero inbound ports. |
| Key management | Headscale's Noise private key, database credentials, and OIDC client secrets are stored only in the host's secret store (KOS / cloud Key Vault / container secrets), never in Git or container images. |
| Backups | Automated daily encrypted backups of Headscale's PostgreSQL/SQLite state and Noise private key (encrypted at rest, stored off-host with 30-day retention). Losing the Noise key forces all Nemo nodes to re-enroll cleanly; losing the web-shell pairing table only requires re-pairing. |
| Patching | OS security updates applied weekly; Headscale and web-shell container images rebuilt and rolled on upstream security releases. |
| Privacy-preserving logging | Headscale and reverse-proxy logs record only connection metadata (timestamps, status codes, normalized route pathname with query strings stripped, node IDs, latency) for operational diagnostics. Logs never record query parameters, request/response bodies, chat prompts, transcripts, pairing codes, or OIDC tokens. |
| DERP relays | Headscale runs with its **built-in embedded DERP relay** on the Mac mini (requiring UDP `3478` forwarded in addition to TCP `443`), with **Tailscale public DERP relays disabled**. The entire coordination and relay path is therefore self-hosted with no third-party relay dependency. Organisation self-hosted deployments can likewise run embedded or dedicated DERP on their own infrastructure. |
| Plain disclosure of data passing through the web shell | Because the phone browser connects via HTTPS to the hosted web shell (`nemo.praxisnow.cc`) with no Tailscale client on the phone, **decrypted HTTP and SSE dashboard traffic (chat prompts, agent responses, and artefact previews) passes in memory through the web-shell reverse proxy process**. The web shell does not write proxied payloads to disk or logs, and end-to-end device signing (Section 1.3) prevents the web shell from forging commands to Nemo without a paired device key. Organisations that do not want dashboard traffic passing through Johan's hosted web shell must deploy the self-hosted container package on their own infrastructure (Section 1.6). |

### 1.6 Organisational self-hosting trust boundary and instance separation

An organisation can deploy the Headscale service and web shell as a self-contained container package on its own infrastructure (for example Azure Container Apps, AKS, or a managed Linux VM).

| Security property | Requirement |
| --- | --- |
| Trust boundary | When an organisation runs its own instance, its administrators control its Headscale control plane, ACLs, web shell, and identity provider (for example Entra ID). Organisation administrators see only their own network map and proxied traffic, never Johan's hosted instance. Johan's hosted instance has zero network reachability and zero visibility into any organisation-hosted instance. |
| No shared keys across instances | Every deployment generates its own independent Headscale Noise private key, OIDC client ID/secret, web-shell session signing secret, TLS certificates, and pairing database. No key or credential is ever shared between Johan's hosted instance and an organisation's instance. |
| Single control plane per Nemo install | A Nemo desktop install joins at most one Headscale control plane at a time. Changing `controlUrl` or `hubUrl` in Nemo Settings requires explicit desktop confirmation, terminates the active `tsnet` helper, clears the previous `tsnet` node state, and revokes paired devices bound to the old hub. |

### 1.7 Plugin infrastructure security

| Control | Requirement |
| --- | --- |
| No arbitrary internet code loading | Nemo never downloads, updates, or executes plugin code from the internet at runtime. |
| Honest trust boundary (v1 vs future third-party) | In v1, plugins are **trusted first-party TypeScript modules compiled into Nemo's release**. In-process Node code cannot be sandboxed by a TypeScript capability object because any in-process module can import `node:fs` or `node:child_process`. The narrow capability object is an architectural seam and blast-radius convention for first-party code, not a security sandbox. If Nemo ever supports untrusted third-party plugins in the future, they must run in a **separate OS process over narrow authenticated IPC**, never in Nemo's Node process. |
| Helper binary provenance and integrity | SHA-256 digests for bundled native helper binaries (`nemo-tsnet-helper` for `darwin-arm64`, `darwin-amd64`, `windows-amd64`) are **embedded as compiled constants inside Nemo's release build** (or verified against a manifest signed by an embedded release public key), never trusted from an unsigned mutable JSON file on disk. Nemo verifies the helper binary's SHA-256 digest before spawning it and fails closed on any mismatch. Release builds sign helper binaries for macOS notarization and Windows Authenticode. |
| Core-enforced security pipeline | Security checks for remote requests (device signature, durable nonce replay check, desktop-only administration guard, and `remote_audit_log`) live exclusively in Nemo core's remote-ingress handler, never in plugin code. |
| Process containment | Native helpers are spawned via `src/process.ts` with `shell: false`, minimal environment variables (no inherited provider or OS secrets), and isolated state under `<NEMO_DATA_DIR>/plugins/<plugin-id>/`. |

---

## 2. Plugin infrastructure (minimal hook set)

Nemo's current `NemoDashboard` (`src/dashboard.ts`) binds strictly to `127.0.0.1`, enforces `isLocalHost(host)`, serves a nonce-protected CSP, and requires a per-run `sessionToken` on mutations. The plugin infrastructure preserves that boundary without turning Nemo into a generic plugin framework.

### Core architectural boundary

Instead of binding `NemoDashboard` to a non-loopback address or letting plugins register arbitrary Express-style middleware, Nemo core exposes a **dedicated loopback remote-ingress listener** (an ephemeral `127.0.0.1` port bound only when a transport plugin with the `transport.remote_ingress` capability is enabled) protected by a per-run `X-Nemo-Bridge-Token` passed to the helper over stdin/pipe at startup.

Every request arriving on the remote-ingress listener is tagged `source: "remote"` by Nemo core and passes through core's mandatory remote security pipeline (device signature check -> durable nonce replay check -> desktop-only admin guard -> `remote_audit_log`) before reaching the existing `NemoDashboard` route handlers.

### Minimal hook contract (designed to grow)

| Hook / capability | Purpose for Tailscale plugin | Future extensibility |
| --- | --- | --- |
| `lifecycle`: `start(ctx)`, `stop()`, `status()` | Starts and stops the `tsnet` helper cleanly alongside `NemoRunner.close()` and reports connection state (`disabled`, `starting`, `connected`, `error`) | Supports future transport, notification, or telemetry plugins without changing runner shutdown |
| `transport.remote_ingress` | Receives the internal loopback bridge URL and per-run `X-Nemo-Bridge-Token` so the plugin's transport helper can forward remote HTTP/SSE traffic into Nemo core's verified remote pipeline | Allows alternative remote transports (for example Cloudflare Tunnel or SSH reverse tunnel plugins) to reuse identical E2E device auth and audit controls |
| `config.namespace` | Reads and writes validated JSON config under `<NEMO_DATA_DIR>/plugins/<plugin-id>/config.json` | Gives future plugins isolated config without touching core SQLite tables |
| `ui.settings_panel` | Registers a declarative settings and status descriptor (fields, status badge, action buttons such as Enable, Pair Device, Revoke, Kill) rendered by `dashboard-settings.ts` | Keeps UI rendering inside Nemo's CSP without allowing plugins to inject arbitrary script tags |
| `audit.emit` | Appends structured lifecycle/transport events into Nemo core's `remote_audit_log` | Provides uniform security auditing across future plugins |

---

## 3. Configurable Tailscale plugin

### Components

| Component | Language / location | Responsibility |
| --- | --- | --- |
| Node plugin module | TypeScript in `src/plugins/tailscale/` | Validates config, verifies helper SHA-256, spawns/monitors helper via `src/process.ts` (`shell: false`), exchanges pairing/status JSON over stdin/stdout or loopback IPC, surfaces status to Nemo core |
| Bundled `tsnet` helper | Go binary (`nemo-tsnet-helper`, built on `tailscale.com/tsnet`) | Joins the configured Headscale or Tailscale control plane in userspace, listens on the overlay port, validates peer identity (`tag:nemo-hub` or configured hub IP/node), and reverse-proxies HTTP + SSE streams (with flush-on-write for `/events`) to Nemo core's loopback remote-ingress listener with `X-Nemo-Bridge-Token` attached |

### Configuration

| Setting | Default | Override / self-hosting behavior |
| --- | --- | --- |
| `enabled` | `false` | Must be explicitly enabled on desktop |
| `controlUrl` | Hosted Headscale URL (for example `https://hs.praxisnow.cc`) | Single configurable setting in Nemo's desktop Settings (for example an organisation's Headscale server `https://hs.nemo.<org-domain>` or `https://controlplane.tailscale.com`) |
| `hubUrl` | Hosted web shell URL (for example `https://nemo.praxisnow.cc`) | Single configurable setting in Nemo's desktop Settings; displayed during pairing |
| `stateDir` | `<NEMO_DATA_DIR>/plugins/tailscale/tsnet-state` | Stores encrypted/mode-600 `tsnet` machine identity; wiped automatically if `controlUrl` changes |

### Header and SSE handling

- The Go helper strips any client-supplied `X-Nemo-Bridge-Token`, attaches its own per-run bridge token, and forwards `X-Nemo-Device-Id`, `X-Nemo-Timestamp`, `X-Nemo-Nonce`, `X-Nemo-Signature`, and `X-Nemo-Owner-Sub` unchanged to Nemo core. Nemo core validates the signature against the locally stored `remote_devices` row (including `owner_sub`) and never authorizes solely from the unsigned `X-Nemo-Owner-Sub` header.
- For `GET /events` (SSE), the Go `httputil.ReverseProxy` sets `FlushInterval: -1` so dashboard state patches stream to the phone immediately without buffering, and the remote browser client connects using `fetch()` + `ReadableStream` (not `EventSource`) so the signed `X-Nemo-*` headers are sent on every connect and reconnect.

---

## 4. Headscale service and enterprise container package

### Deploy unit and single multi-architecture image set

Both Johan's hosted instance and every organisation-hosted deployment (for example on Azure) use **one container package and one set of multi-architecture images per release** — same image tag, same configuration schema, and same compose/deploy definition, with only config values and secrets differing per deployment (no per-platform variants):

| Container / component | Multi-arch image & build route | Persistent state | Exposed ports |
| --- | --- | --- | --- |
| `headscale` | Official pinned multi-arch `ghcr.io/juanfont/headscale:<version>` (or thin config-schema wrapper pushed to `ghcr.io/johanstromquist/nemo-headscale:<tag>`), manifest covering `linux/arm64` (Mac mini container runtime) and `linux/amd64` (Azure); built-in embedded DERP enabled, public DERP disabled | PostgreSQL database + mounted secret Noise private key + generated ACL policy file | Public HTTPS `443` and UDP `3478` directly (DNS-only / L4 TLS; NO Cloudflare Proxy or Tunnel) |
| `nemo-web-shell` | Single multi-arch OCI manifest pushed to `ghcr.io/johanstromquist/nemo-web-shell:<tag>` combining `linux/arm64` (Mac mini container runtime), `linux/amd64` (Azure), and `linux/arm/v7` (QNAP failover) | PostgreSQL tables (`users`, `paired_nemos`, `web_sessions`) + `tsnet` hub state volume | Public HTTPS `443` via existing Cloudflare Tunnel + Caddy route on our hosted Mac mini/QNAP failover stack (Porter MFA sign-in, not Cloudflare Access), or Azure Ingress / reverse proxy |
| `postgres` | Managed PostgreSQL (Azure Database for PostgreSQL Flexible Server, or local container/service on the hosted stack) | Encrypted disk + daily encrypted backups | Internal private network only |
| `reverse-proxy` | Caddy (on Mac mini / QNAP failover stack) or Azure Container Apps / AKS Ingress | Automatic TLS certs (Let's Encrypt / Azure Managed Certs) | Public HTTPS `443` (and UDP `3478` for Headscale embedded DERP) |

**Build and registry route**: One release workflow running on **self-hosted runners only** (zero GitHub-hosted or paid Actions minutes) builds and publishes the multi-architecture OCI manifests to **GitHub Container Registry (`ghcr.io/johanstromquist/...`)**: `linux/arm64` on a self-hosted `arm64` runner (an `arm64` Mac or Spark), `linux/amd64` via `buildx`/QEMU or a self-hosted `amd64` host, and `linux/arm/v7` for `nemo-web-shell` natively via Spark ImageBuilder, all combined into the same multi-arch manifest tag. Every host pulls the same tag and runs the matching architecture automatically.

### Hosted Headscale single-host decision and outage impact

On our hosted instance, **Headscale runs on the Mac mini web server only — with no QNAP failover**:

- The existing Mac mini to QNAP failover moves the Cloudflare Tunnel, which Headscale cannot use.
- The QNAP NAS is `armv7`, for which there is no official Headscale build.
- Running two-host Headscale failover would require a shared database, the same Noise private key, single-writer fencing, and separate ingress switching.
- **Outage impact**: if Headscale is temporarily unavailable, already-established WireGuard connections keep working; new pairings and new connections wait until Headscale is back.

### What an organisation configures

| Configuration item | Johan's hosted instance | Organisation self-hosted (Azure) example |
| --- | --- | --- |
| Public hostnames | `hs.praxisnow.cc` (Cloudflare DNS-only grey-cloud `A` record to fixed public IP; UniFi forwards TCP `443` + UDP `3478` strictly to Mac mini), `nemo.praxisnow.cc` (Mac mini + QNAP `armv7` failover via existing Cloudflare Tunnel + Caddy) | `hs.nemo.<org-domain>` (direct L4/TLS + UDP `3478`), `nemo.<org-domain>` |
| OIDC provider | Porter (Authentik at `auth.praxisnow.cc`, slug `nemo`, mandatory MFA; not Cloudflare Access) | Microsoft Entra ID (single-tenant `https://login.microsoftonline.com/<tenant-id>/v2.0`) |
| Access policy | Invitation-only Porter accounts; mandatory MFA enforced on `nemo` flow | Entra security-group allowlist (`NEMO_OIDC_REQUIRED_GROUPS`) + Conditional Access / MFA |
| DERP policy | Headscale built-in embedded DERP on Mac mini (UDP `3478` + TCP `443`); Tailscale public DERP disabled | Headscale built-in embedded DERP or dedicated internal Azure DERP (public DERP disabled) |
| Backup target | Encrypted off-host daily snapshot | Azure-managed PostgreSQL backup + Key Vault backup for Noise key |

### How an organisation's Nemo installs point at its server

Organisations do not need to fork or rebuild Nemo. Each user enters the organisation's `controlUrl` and `hubUrl` directly in Nemo's desktop Settings before enabling remote access. There is one configuration path and no environment-variable or defaults-file fallback.

---

## 5. Web shell and pluggable OIDC integration (Porter and Entra ID)

### Pluggable OIDC adapter

The web shell implements one standard OIDC adapter interface using Authorization Code + PKCE (S256) with a confidential server-side client (client secret stored server-side only; exact registered callback URI with no wildcards):

- Validates ID token signature against the issuer's JWKS plus `iss`, `aud`, `exp`, `sub`, `nonce`, and `state`.
- Stores sessions server-side in PostgreSQL referenced by an `HttpOnly`, `Secure`, `SameSite=Lax` cookie with a bounded lifetime (for example 8-hour idle timeout, 24-hour absolute max) and instant server-side revocation. Never stores tokens in `localStorage`.
- Maps every signed-in user deterministically to a Headscale user namespace: `u-<first-16-hex-of-sha256(issuer + "|" + stable_subject)>`.

| OIDC detail | Porter (Authentik at `auth.praxisnow.cc`) | Microsoft Entra ID (enterprise / organisation) |
| --- | --- | --- |
| Discovery URL | `https://auth.praxisnow.cc/application/o/nemo/.well-known/openid-configuration` | `https://login.microsoftonline.com/<tenant-id>/v2.0/.well-known/openid-configuration` |
| Client setup | Dedicated Authentik provider/application with slug `nemo`; exact callback `https://nemo.praxisnow.cc/auth/callback`; client secret in KOS | Single-tenant App Registration; exact callback `https://nemo.<org-domain>/auth/callback`; secret or federated credential in Azure Key Vault |
| Stable account key | `sub` claim (do not rely on `groups` unless explicitly mapped and verified in the `nemo` provider) | `oid` + `tid` claims; reject any token whose `tid` does not match the configured tenant ID |
| Group-based access | Optional once a dedicated Authentik group claim is explicitly configured; invitation-only by default | Enforced via `groups` security-group claim against `NEMO_OIDC_REQUIRED_GROUPS`. On group overage (`hasgroups: true` or `_claim_names.groups`), **never follow URLs from `_claim_sources`** (SSRF / legacy AAD Graph risk); instead call a fixed Microsoft Graph endpoint constructed from validated `tid` and `oid` (`https://graph.microsoft.com/v1.0/users/{oid}/transitiveMemberOf/microsoft.graph.group?$select=id` or `checkMemberGroups`), validate Graph tenant/audience, restrict `@odata.nextLink` pagination to `https://graph.microsoft.com/`, and **fail closed** (deny sign-in) if the Graph lookup fails or is unconfigured |
| MFA enforcement | **Required**: mandatory MFA (WebAuthn passkey or TOTP) must be enforced on the dedicated `nemo` Authentik provider flow before launch (the Dec 6 snapshot had `not_configured_action=skip`, so enforcing MFA on `nemo` is a hard launch prerequisite) | Inherited from organisation Conditional Access / Entra MFA policies |
| Logout and revocation | Configure `default-invalidation-flow` on the `nemo` provider plus web-shell server-side session delete; test end-to-end logout and session expiry before launch (do not assume refresh tokens or immediate global token revocation without verification) | Front/back-channel logout + web-shell server-side session delete + Entra token/session revocation |

### Pairing flow

| Step | Actor | Action |
| --- | --- | --- |
| 1 | User on desktop Nemo | Opens Settings -> Remote Access, clicks **Enable remote access**, then clicks **Pair a device**. Desktop Nemo generates a single-use 8-character pairing code (5-minute TTL) and displays it alongside the hub URL. |
| 2 | User on phone browser | Opens `https://nemo.praxisnow.cc` (or org hub URL), signs in via Porter or Entra ID, clicks **Pair a Nemo**, enters the pairing code and a device label (for example "Johan iPhone"). |
| 3 | Phone browser | Generates a non-extractable ECDSA P-256 keypair in WebCrypto, stores the private `CryptoKey` in IndexedDB, and submits `(pairing_code, device_label, device_public_key)` to the web shell. |
| 4 | Web shell + Headscale | Validates the user's OIDC session, mints a single-use tagged Headscale pre-auth key (5-minute TTL) scoped to the user's Headscale namespace, and completes the pairing handshake with desktop Nemo. |
| 5 | Desktop Nemo | Joins Headscale via `tsnet`, computes the 6-character SAS from `(device_public_key, pairing_code, nemo_install_id)`, and displays the device label + SAS on the desktop screen. |
| 6 | User on desktop Nemo | Confirms the SAS matches the phone screen and clicks **Approve device**. Nemo persists the device public key and grants full remote dashboard use (subject to the desktop-only administration boundary). |
| 7 | Phone browser | Lists the paired Nemo in the web shell; tapping it opens the proxied Nemo dashboard with every request signed by the device's non-extractable private key. |

### Reverse proxy behavior

- The web shell serves a lightweight landing page (`/`) listing only the signed-in user's paired Nemos and their online/offline status.
- Selecting a Nemo opens `/n/<nemo-id>/...`, which reverse-proxies HTTP and SSE (`/events`) over the hub's `tsnet` connection to that Nemo's overlay IP, injecting `X-Nemo-Owner-Sub` (from the verified server-side OIDC session) and forwarding the browser's `X-Nemo-Device-Id`, `X-Nemo-Timestamp`, `X-Nemo-Nonce`, and `X-Nemo-Signature` headers intact.
- Static dashboard JS/CSS is served directly from the paired Nemo instance through the proxy (preserving version parity between each user's Nemo version and its UI), with path-prefix awareness so asset URLs resolve cleanly under `/n/<nemo-id>/`.

---

## 6. Phone layout

No separate native mobile app or UI test framework is introduced. Nemo's existing dashboard (`src/dashboard-page.ts` and `src/dashboard-client.ts`) gets a responsive mobile breakpoint (`max-width: 768px`) that works identically on desktop narrow windows and phone browsers:

| UI area | Desktop layout | Phone layout (`<= 768px`) |
| --- | --- | --- |
| Conversations sidebar | Fixed left column | Collapsible slide-over drawer triggered by a top-left menu button (auto-closes when a conversation is selected) |
| Main conversation view | Center pane | Full-width primary view with sticky compact header (agent name, status dot, model) |
| Workspace inspector (Overview, Artefacts, Usage, Settings) | Right pane | Full-height slide-over sheet triggered by a top-right inspector button |
| Composer and actions | Bottom bar | Sticky bottom composer respecting mobile `env(safe-area-inset-bottom)` and virtual keyboard viewport height (`100dvh`), 44px minimum tap targets |
| Remote status indicator | Header banner | Compact top status pill showing `Remote session` and the connected Nemo name |

---

## 7. Windows parity

| Aspect | macOS (`darwin/arm64`, `darwin/amd64`) | Windows (`windows/amd64`) |
| --- | --- | --- |
| `tsnet` helper binary | `nemo-tsnet-helper-darwin-{arm64,amd64}` | `nemo-tsnet-helper-windows-amd64.exe` |
| Admin privileges & drivers | None (`tsnet` is 100% userspace) | None (`tsnet` is 100% userspace; no WinTun driver, no elevation, no Windows Service required) |
| Firewall rules | Outbound HTTPS/443 and UDP only; no inbound firewall rules | Outbound HTTPS/443 and UDP only; no inbound Windows Firewall prompt or rule needed |
| Process lifecycle | Spawned via `src/process.ts` (`shell: false`), stopped cleanly on `NemoRunner.close()` or kill switch | Spawned via `src/process.ts` (`shell: false`), stopped cleanly on `NemoRunner.close()` or kill switch; verified on Boulder |
| OS trust / Defender | Ad-hoc or Developer ID signed for release builds | Authenticode signing recommended for public releases to avoid SmartScreen warnings on `nemo-tsnet-helper-windows-amd64.exe` |
| Desktop-only admin guards | Blocks `pickFolder` and `openExternalUrl` on remote requests | Same core guard blocks PowerShell folder picker and `rundll32.exe` browser launch on remote requests |

---

## 8. Build order, effort sizes, and running cost

### Build order (matching Johan's four steps)

| Step | Deliverable | Dependencies | Estimated size |
| --- | --- | --- | --- |
| **Step 1: Headscale service + container package** | First confirm on the UniFi gateway that the WAN IP is the routable fixed public IP (older infra notes mention CGNAT) and that TCP `443` and UDP `3478` are not already forwarded. Then publish one multi-arch Headscale container package (`linux/arm64` + `linux/amd64` on `ghcr.io/johanstromquist/...`, same tag and config schema for every deployment) with built-in embedded DERP (Tailscale public DERP disabled), deploy on the Mac mini web server (no QNAP failover) behind Cloudflare DNS-only `hs.praxisnow.cc` with UniFi TCP `443` + UDP `3478` forwarded strictly to it, and configure hub-and-spoke default-deny ACLs and encrypted backups. **Acceptance**: the exact same image tag deploys and passes a health check on both the Mac mini (`linux/arm64`) and an Azure test deployment (Container Apps or small VM, `linux/amd64`) | UniFi WAN IP & port-forward check + Cloudflare DNS-only `A` record; Azure test deployment subscription/RG | **Medium** (1–2 PRs in infra repo + Mac mini & Azure health-check verification) |
| **Step 2: Nemo plugin infrastructure** | Add minimal plugin contract (`lifecycle`, `transport.remote_ingress`, `config.namespace`, `ui.settings_panel`, `audit.emit`), loopback remote-ingress listener with per-run bridge token, E2E device signature verification, `remote_devices` + `remote_seen_nonces` + `remote_audit_log` SQLite tables, desktop-only admin guards, desktop banner, and instant kill switch | Current Nemo `main` (`dea90199`) | **Medium-Large** (2–3 PRs in `nemo-public` with full unit/API tests) |
| **Step 3: Configurable Tailscale plugin** | Build Go `tsnet` helper (`darwin/arm64`, `darwin/amd64`, `windows/amd64`) with SHA-256 manifest verification, Node plugin wrapper, configurable `controlUrl`/`hubUrl` (defaulting to our Headscale), pairing code + SAS confirmation UI, and macOS + Windows (Boulder) acceptance | Steps 1 and 2 | **Medium-Large** (2 PRs + Boulder Windows acceptance) |
| **Step 4: Web shell, pluggable OIDC (Porter + Entra ID), and phone layout** | Build `nemo-web-shell` as one multi-arch OCI manifest on self-hosted runners only (zero paid GitHub Actions minutes: `linux/arm64` on an `arm64` Mac or Spark, `linux/amd64` via `buildx`/QEMU or a self-hosted `amd64` host, plus `linux/arm/v7` via Spark ImageBuilder, pushed to `ghcr.io/johanstromquist/nemo-web-shell:<tag>` with one config schema and no per-platform variants), with pluggable OIDC adapter (Porter `nemo` client with mandatory MFA enforcement + `default-invalidation-flow`, not Cloudflare Access; Entra ID single-tenant + group allowlist), pairing UI with WebCrypto non-extractable device keys, `fetch()` SSE/HTTP proxy over `tsnet`, and responsive phone layout in Nemo's dashboard. Deploy to the Mac mini + QNAP failover stack behind existing Cloudflare Tunnel + Caddy. **Acceptance**: the exact same image tag deploys and passes a health check on both the Mac mini (`linux/arm64`, plus QNAP `linux/arm/v7` failover) and an Azure test deployment (Container Apps or small VM, `linux/amd64`), plus end-to-end phone browser acceptance | Steps 1, 2, and 3; Porter `nemo` client + mandatory MFA flow verified with `porter` seat; Azure test deployment | **Large** (3–4 PRs + Mac mini, QNAP, Azure, and phone browser acceptance) |

### Estimated running cost

Actual monthly cost depends on the chosen VPS/cloud provider and region; figures below are order-of-magnitude estimates and unpriced items are marked explicitly.

| Deployment | Components | Estimated monthly cost | Notes |
| --- | --- | --- | --- |
| **Johan's hosted service** | Mac mini web server running Headscale + built-in embedded DERP (behind fixed public IP + Cloudflare DNS-only `A` record + UniFi TCP `443` & UDP `3478` forward; no QNAP failover for Headscale) and `nemo-web-shell` on Mac mini + QNAP (`armv7`) failover behind existing Cloudflare Tunnel + Caddy + encrypted off-host backups | **$0 / month** incremental VPS/server rent (electricity, off-host backup storage, and ops unpriced) | No VPS and no Tailscale public relays. Headscale availability is bounded by home-line and Mac mini uptime (established WireGuard sessions continue working during brief Headscale outages). |
| **Organisation self-hosted (Azure)** | Azure Container Apps (Headscale + built-in DERP + `nemo-web-shell`) or small Linux VM (B1s/B2s) + Azure Database for PostgreSQL Flexible Server (Burstable B1ms) + Key Vault + backups | ~$25–$60 / month | Runs entirely inside the organisation's Azure subscription and Entra ID tenant with zero dependency on Johan's infrastructure. Running embedded DERP on the Headscale host avoids third-party relays; a separate dedicated DERP VM adds ~$10–$15 / month if desired. |

---

## Open decisions

No open decisions.

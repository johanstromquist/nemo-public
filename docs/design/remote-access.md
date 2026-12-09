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
| Attacker on the public internet | Scans or exploits exposed desktop ports, web shell endpoints, or Headscale APIs | Desktop Nemo binds only to `127.0.0.1` (zero public desktop ports); `tsnet` opens outbound WireGuard/HTTPS only; web shell requires OIDC sign-in with MFA before proxying; strict host, origin, and CSP headers; rate limiting on pairing and auth endpoints | Zero-day vulnerability in Headscale, reverse proxy, or OIDC stack; mitigated by rapid patching and passkey session authorization |
| Another Nemo user on the same hosted service | Attempts lateral movement over the mesh to another user's Nemo node, or guesses another user's node URL on the web shell | Headscale hub-and-spoke ACLs deny all node-to-node traffic (`default deny`); web shell enforces `owner_sub == authenticated_sub` on every request; Nemo verifies the paired passkey public key and bound in-memory session credential | None if ACLs and passkey/session checks hold; a single bug in web-shell routing cannot bypass Nemo's per-device cryptographic check |
| Compromised web shell (`nemo.praxisnow.cc` or org hub) | Attacker gains root/memory access on the web shell, tries to drive paired Nemos offline, send prompts, or pair a rogue device | Opening a remote session requires a WebAuthn passkey assertion with biometric/PIN user verification (`userVerification: "required"`) over a one-use challenge issued by desktop Nemo (Section 1.3); Nemo rejects unauthenticated or hub-forged session requests, so the hub cannot open a session offline or silently in the background; pairing any new passkey requires explicit SAS confirmation on the desktop Nemo UI | Once a user has opened an active remote session, the web shell proxies the in-memory session credential and decrypted HTTP/SSE traffic in memory for the lifetime of that session (until idle timeout, revoke, or kill switch; see Sections 1.3 and 1.5) |
| Compromised Headscale control server | Attacker alters ACLs, injects a rogue node into the mesh, or intercepts coordination traffic | WireGuard data-plane keys are negotiated end-to-end between `tsnet` nodes (Headscale never holds WireGuard session keys); even if Headscale adds a rogue node to the ACL, that rogue node still cannot open a session on any Nemo without a desktop-paired passkey | Attacker could disrupt connectivity (DoS) or observe node IP/connection metadata; cannot forge Nemo actions |
| Stolen phone or hijacked browser session | Attacker has unlocked phone or stolen web-shell session cookie | Bounded server-side web-shell sessions (HttpOnly, Secure, SameSite=Lax; never localStorage); mandatory MFA via Porter or Entra ID; passkey user verification (`userVerification: "required"`) to open a Nemo session; short-lived in-memory Nemo session credential (idle expiry, never in `localStorage`); desktop Nemo instant per-device revocation and global kill switch; IdP session revocation (Porter / Entra) | Until revoked, an attacker who can pass the phone's biometric/PIN check or holds an already-open active tab has full remote use of that paired Nemo until idle timeout or revoke |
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

### 1.3 End-to-end device authorization (passkey session open and short-lived session credential)

Network ACLs allow the web shell to reach a user's Nemo node, so the hub alone must never be sufficient to open a session on Nemo. Every paired device (iPhone, Android, Mac, Windows) uses a **WebAuthn passkey** verified directly by Nemo core on the desktop, rather than an IndexedDB WebCrypto key.

#### Passkey pairing and remote session lifecycle

1. **Passkey registration during pairing (on the user's browser)**:
   - Desktop Nemo generates a single-use, 8-character pairing code from the OS CSPRNG (`crypto.randomInt`), valid for 5 minutes, with rate-limited redemption (`HTTP 429` fail-closed on excessive attempts), and displays it in the desktop UI alongside the hub URL.
   - The user signs in to the web shell (`nemo.praxisnow.cc` or org hub URL), selects their Nemo install, enters the pairing code and a device label, and creates a WebAuthn passkey via `navigator.credentials.create()` with `rp.id` set to the hub hostname (for example `nemo.praxisnow.cc`), `authenticatorSelection.userVerification: "required"`, and `attestation: "none"`. Synced passkeys (iCloud Keychain, Google Password Manager) are accepted; device-bound attestation is not required.
   - The browser submits `(pairing_code, owner_sub, device_label, credential_id, cose_public_key)` through the web shell to desktop Nemo (`POST /api/remote/pair`).
   - Desktop Nemo computes a 6-character Short Authentication String (SAS) from `SHA-256(cose_public_key || pairing_code || nemo_install_id)` and displays the device label, `owner_sub`, and SAS on the desktop screen.
   - The user explicitly clicks **Approve device** on desktop Nemo (confirming the SAS matches the browser screen). Only then does Nemo persist `(device_id, owner_sub, credential_id, device_public_key, sign_count, label, created_at)` in its local SQLite `remote_devices` table. That local row is the sole authoritative principal binding. A paired device has full dashboard use (subject only to the desktop-only administration boundary in Section 1.4).
   - **Approving a new device from an already-paired device**: A paired device with an active remote session can also click **Add device**, which requests a single-use 8-character CSPRNG pairing code (5-minute TTL) from desktop Nemo and displays it. The new device enters the code and registers its passkey; both the approving device and the new device display the 6-character SAS. Approving from the paired device requires: (a) a **fresh WebAuthn passkey assertion with `userVerification: "required"`** on the approving device over a one-use Nemo challenge that explicitly names `new_device_id` (the in-memory session credential alone cannot approve a new device); and (b) `new_device.owner_sub === approving_device.owner_sub`, verified by Nemo core against the approving device's stored `remote_devices` row (`HTTP 403` on mismatch). Desktop approval continues to work the same way. Every approval is recorded in `remote_audit_log` with the approving `device_id` (or `local-desktop`), and the newly approved device appears in the desktop Remote Access list and in the desktop active-session banner when connected.
2. **Passkey challenge to open a remote session (no biometric prompt per request)**:
   - WebAuthn signs a server challenge rather than arbitrary HTTP requests, and prompting for biometrics on every API call is not acceptable. Instead, the passkey opens a remote session with desktop Nemo:
   - The browser requests a one-use WebAuthn assertion challenge from desktop Nemo (`POST /api/remote/session/challenge`, 60-second TTL, 32 random bytes from `crypto.randomBytes`, single-use, rate-limited).
   - The browser calls `navigator.credentials.get()` with `rpId` matching the configured hub hostname (for example `nemo.praxisnow.cc`) and `userVerification: "required"`, triggering the OS biometric/PIN prompt.
   - The browser submits the assertion (`credential_id`, `authenticatorData`, `clientDataJSON`, `signature`) to desktop Nemo (`POST /api/remote/session/open`).
   - Desktop Nemo verifies **before** any SQLite write or session issuance: (a) the challenge exists, matches, and is unexpired (consumed atomically on verification); (b) `credential_id` matches a non-revoked `remote_devices` row; (c) if the proxy forwarded `X-Nemo-Owner-Sub`, it matches the stored `remote_devices.owner_sub` (`HTTP 403` on mismatch; Nemo never authorizes from the unsigned header alone); (d) `clientDataJSON.type === "webauthn.get"`, `clientDataJSON.origin` matches the configured `hubUrl` origin, and `authenticatorData` `rpIdHash` matches the configured `hubUrl` hostname; (e) both User Present (`UP`) and User Verified (`UV`) flags are set; and (f) the cryptographic signature verifies against the stored `device_public_key` (updating `sign_count` when non-zero; note synced passkeys may report `sign_count = 0`).
3. **Short-lived in-memory remote session credential**:
   - After WebAuthn verification succeeds, desktop Nemo issues a high-entropy random session credential (`randomBytes(32).toString("base64url")`) stored **in memory only** on desktop Nemo (never written to SQLite) and held in the **page's JavaScript memory** (never written to `localStorage`, `sessionStorage`, or IndexedDB). Because Chrome and Safari terminate idle Service Workers after roughly 30 seconds and discard Service Worker memory, the credential is never held solely in Service Worker memory: the page attaches `X-Nemo-Remote-Session` directly on its own `fetch()` and `fetch()` + `ReadableStream` SSE (`/events`) calls, and whenever the same-origin Service Worker restarts to intercept a same-origin navigation or static module/asset request, it requests the in-memory credential from the controlled page via `postMessage` (`MessageChannel`). Acceptance verifies that an idle phone tab survives at least 2 minutes without triggering a new passkey prompt.
   - The session credential is strictly bound to `(device_id, owner_sub)` and expires automatically on idle (default 30 minutes) and at an absolute cap (default 8 hours), as well as on desktop Nemo restart.
   - `X-Nemo-Remote-Session` is never placed in URL query strings and never forwarded to cross-origin URLs. Nemo core validates the credential in constant time against its in-memory session table (zero SQLite writes on invalid credentials), checks principal match if `X-Nemo-Owner-Sub` is present, and updates last-activity time.
   - Revoking `device_id` or clicking **Kill remote access** deletes the in-memory session credential(s) and destroys all open HTTP/SSE sockets for that device immediately.
4. **Honest browser-origin trust boundary**: Requiring a WebAuthn passkey with `userVerification: "required"` prevents a compromised web shell from opening a remote session offline or silently in the background (any session open triggers an OS biometric/PIN prompt on the user's device). However, once a user actively approves a passkey prompt and opens a session, the in-memory session credential and decrypted HTTP/SSE traffic pass through the web shell for that session until idle expiry, revoke, or kill. A compromised web shell can also show a misleading prompt and spend one user verification on a device approval; however, an open remote session already gives control of agents that run commands on the desktop, so this adds little beyond an active session compromise, and any device approved remotely appears immediately in the desktop Remote Access list and active banner. Desktop SAS confirmation prevents silent registration of new passkeys, and the desktop-only administration boundary blocks remote changes to remote-access settings or device revocations.

#### Multi-device, revocation, and lost-phone recovery

| Scenario | Behavior |
| --- | --- |
| Multiple devices and computers (phone, tablet, second browser/laptop) | One account can pair several browsers/devices (each gets its own `device_id` row in `remote_devices`). Synced passkeys (iCloud Keychain, Google Password Manager) are accepted; each paired browser registers its own `device_id` and desktop SAS approval so devices can be revoked independently. |
| Revoking one device | Clicking **Revoke** next to a device on desktop Nemo deletes its row from `remote_devices`, deletes every in-memory session credential bound to that `device_id`, and immediately terminates all open HTTP/SSE streams for that `device_id`. Other paired devices continue working uninterrupted. |
| Lost or stolen phone | Step 1: On desktop Nemo, revoke that phone's `device_id` (or click the instant kill switch to terminate all remote sessions and disable remote access). Step 2: From any other device, revoke the user's web-shell session and central IdP session (Porter at `auth.praxisnow.cc` or Entra ID) and remove the lost device from iCloud/Google account if synced passkeys were used. Step 3: Pair a replacement device using a new one-time pairing code on desktop Nemo. |

### 1.4 Nemo-side desktop controls

All remote-access safety controls are enforced in Nemo core on the desktop, never delegated to the plugin or the web shell:

| Control | Requirement |
| --- | --- |
| Off by default | Remote access is disabled on fresh installs and after upgrades. Nemo does not spawn the `tsnet` helper until the user explicitly enables remote access in desktop Settings. |
| Explicit enable and pairing | Enabling or disabling remote access, killing remote access, revoking devices, and changing `controlUrl`/`hubUrl` can only be performed from the local desktop session (`source: "local"`). Pairing a new device can be approved either from the local desktop session or from an already-paired device using a fresh WebAuthn passkey assertion (`userVerification: "required"`) over a Nemo challenge naming `new_device_id`. |
| Desktop-only administration boundary | Remote sessions (`source: "remote"`) are unconditionally blocked (`HTTP 403`) from enabling/disabling/killing remote access, revoking devices, changing `controlUrl`/`hubUrl`, opening native OS folder pickers (`pickFolder`), launching desktop browsers (`openExternalUrl`), or changing a seat's or role's **Startup turn on restart** default (`POST /api/agents/:id/startup-turn`, `POST /api/roles/:key/startup-turn`). Paired devices may read `GET /api/remote/pair/pending`, which returns only requests for the authenticated owner's paired device, and may use the pairing routes to issue a code (`POST /api/remote/pair/start`) or approve a pending device (`POST /api/remote/pair/approve`, gated on the fresh passkey assertion naming `new_device_id`). The local-only `/api/remote/tailscale/pair/pending` route and all other remote administration remain desktop-only. |
| Visible active indicator | Whenever at least one remote device has an active SSE stream or made a request within the last 60 seconds, the desktop dashboard header renders a persistent high-contrast banner showing **Remote session active**, device label, and a one-click **Disconnect** button. |
| Append-only audit log | Nemo records remote events in a local SQLite table `remote_audit_log` (`id`, `occurred_at`, `device_id`, `owner_sub`, `event_type`, `method`, `pathname`, `outcome`, `detail`) covering enable/disable, pairing attempts, auth failures, revocations, and every mutating remote request. Only the normalized URL pathname is logged; query strings, pairing codes, nonces, and signatures are stripped before writing and covered by unit tests. |
| Instant desktop kill switch | A single **Kill remote access** control in the desktop header/Settings immediately closes all remote SSE/HTTP connections, terminates the `tsnet` helper process via `src/process.ts`, sets `remote_access_enabled = false` in SQLite, and logs the kill event. |

### 1.5 Headscale operations, DERP relays, and data-flow transparency

| Operational area | Design requirement |
| --- | --- |
| Public endpoint requirement | Headscale requires a direct public HTTPS/443 endpoint. **Cloudflare's HTTP Proxy (orange cloud) and Cloudflare Tunnel are not supported** because Headscale's control protocol uses WebSocket/HTTP2 upgrade behavior that Cloudflare's proxy layer rejects; **Cloudflare DNS-only (grey cloud) works**. For our hosted instance, `hs.praxisnow.cc` uses a Cloudflare DNS-only `A` record pointing to our fixed public IP, with UniFi forwarding TCP `443` (and UDP `3478` configured on the gateway) strictly to the Mac mini web server running Headscale and its built-in DERP relay. Because Colima on the Mac mini uses an SSH TCP-only port forwarder, the hosted embedded DERP relays over **TCP `443` only** (UDP `3478` is not reachable through Colima's port forwarder). Those forwarded ports expose **only** Headscale and its embedded DERP relay on the server VLAN and nothing else (no admin ports, no LAN reachability). The web shell (`nemo.praxisnow.cc`) runs under the existing Mac mini to QNAP failover stack behind Cloudflare Tunnel and Caddy with Porter MFA sign-in (not Cloudflare Access) and zero inbound ports. |
| Key management | Headscale's Noise private key, database credentials, and OIDC client secrets are stored only in the host's secret store (KOS / cloud Key Vault / container secrets), never in Git or container images. |
| Backups | On our hosted Mac mini instance, backups are a **nightly copy to the QNAP of a consistent `db.sqlite` snapshot and the `0600` keys**. Losing the Noise key forces all Nemo nodes to re-enroll cleanly; losing the web-shell pairing table only requires re-pairing. |
| Patching | OS security updates applied weekly; Headscale and web-shell container images rebuilt and rolled on upstream security releases. |
| Privacy-preserving logging | Headscale and reverse-proxy logs record only connection metadata (timestamps, status codes, normalized route pathname with query strings stripped, node IDs, latency) for operational diagnostics. Logs never record query parameters, request/response bodies, chat prompts, transcripts, pairing codes, or OIDC tokens. |
| DERP relays | Headscale runs with its **built-in embedded DERP relay** on the Mac mini, with **Tailscale public DERP relays disabled**. As built on the Mac mini, embedded DERP relays over **TCP `443` only** because UDP `3478` is not reachable through Colima's port forwarder. The entire coordination and relay path is therefore self-hosted with no third-party relay dependency. Organisation self-hosted deployments can likewise run embedded or dedicated DERP on their own infrastructure. |
| Plain disclosure of data passing through the web shell | Because the phone browser connects via HTTPS to the hosted web shell (`nemo.praxisnow.cc`) with no Tailscale client on the phone, **decrypted HTTP and SSE dashboard traffic (chat prompts, agent responses, and artefact previews) passes in memory through the web-shell reverse proxy process**. The web shell does not write proxied payloads to disk or logs, and WebAuthn passkey session authorization (Section 1.3) prevents the web shell from opening a session on Nemo offline or without user biometric/PIN verification. Organisations that do not want dashboard traffic passing through Johan's hosted web shell must deploy the self-hosted container package on their own infrastructure (Section 1.6). |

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
| Core-enforced security pipeline | Security checks for remote requests (WebAuthn passkey session-open verification, in-memory session credential validation, desktop-only administration guard, and `remote_audit_log`) live exclusively in Nemo core's remote-ingress handler, never in plugin code. |
| Process containment | Native helpers are spawned via `src/process.ts` with `shell: false`, minimal environment variables (no inherited provider or OS secrets), and isolated state under `<NEMO_DATA_DIR>/plugins/<plugin-id>/`. |

---

## 2. Plugin infrastructure (minimal hook set)

Nemo's current `NemoDashboard` (`src/dashboard.ts`) binds strictly to `127.0.0.1`, enforces `isLocalHost(host)`, serves a nonce-protected CSP, and requires a per-run `sessionToken` on mutations. The plugin infrastructure preserves that boundary without turning Nemo into a generic plugin framework.

### Core architectural boundary

Instead of binding `NemoDashboard` to a non-loopback address or letting plugins register arbitrary Express-style middleware, Nemo core exposes a **dedicated loopback remote-ingress listener** (an ephemeral `127.0.0.1` port bound only when a transport plugin with the `transport.remote_ingress` capability is enabled) protected by a per-run `X-Nemo-Bridge-Token` passed to the helper over stdin/pipe at startup.

Every request arriving on the remote-ingress listener is tagged `source: "remote"` by Nemo core and passes through core's mandatory remote security pipeline (passkey session-open or in-memory session credential check -> desktop-only admin guard -> `remote_audit_log`) before reaching the existing `NemoDashboard` route handlers.

### Minimal hook contract (designed to grow)

| Hook / capability | Purpose for Tailscale plugin | Future extensibility |
| --- | --- | --- |
| `lifecycle`: `start(ctx)`, `stop()`, `status()` | Starts and stops the `tsnet` helper cleanly alongside `NemoRunner.close()`, reports `disabled`, `starting`, `reconnecting`, `connected`, or `error`, and retries unexpected helper exits with an increasing delay capped at 30 seconds. Explicit stop, disable, kill, or control-server change cancels pending retries. | Supports future transport, notification, or telemetry plugins without changing runner shutdown |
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

- The Go helper strips any client-supplied `X-Nemo-Bridge-Token`, attaches its own per-run bridge token, and forwards `X-Nemo-Remote-Session` and `X-Nemo-Owner-Sub` unchanged to Nemo core. Nemo core validates the session credential against its in-memory session table (bound to the locally stored `remote_devices` row and `owner_sub`) and never authorizes solely from the unsigned `X-Nemo-Owner-Sub` header.
- For `GET /events` (SSE), the Go `httputil.ReverseProxy` sets `FlushInterval: -1` so dashboard state patches stream to the phone immediately without buffering, and the remote browser client connects using `fetch()` + `ReadableStream` (not `EventSource`) so `X-Nemo-Remote-Session` is sent on every connect and reconnect without placing credentials in URL query strings.

---

## 4. External Headscale service and standalone web-shell repository

### Official Headscale image and web-shell image set

Headscale is an external service deployed separately from `nemo-public`. Johan's hosted service uses the official upstream `ghcr.io/juanfont/headscale:0.29.8` image with a mounted configuration, managed in `PraxisInfra/mini/headscale`. An organisation can run that same upstream image with its own mounted configuration and infrastructure. `nemo-public` does not build or publish a custom Headscale image. The web shell is maintained in its own standalone `nemo-web-shell` repository, separate from `nemo-public`:

| Container / component | Image and deployment | Persistent state | Exposed ports |
| --- | --- | --- | --- |
| `headscale` | Official upstream `ghcr.io/juanfont/headscale:0.29.8` image with a mounted config; hosted deployment is maintained in `PraxisInfra/mini/headscale`, while organisations manage their own deployment | PostgreSQL database or SQLite state, mounted secret Noise private key, and ACL policy file | Public HTTPS `443` and UDP `3478` directly (DNS-only / L4 TLS; no Cloudflare Proxy or Tunnel) |
| `nemo-web-shell` | Standalone `nemo-web-shell` repository builds and publishes the multi-architecture OCI image to `ghcr.io/johanstromquist/nemo-web-shell:<tag>` for `linux/arm64` (Mac mini container runtime), `linux/amd64` (Azure), and `linux/arm/v7` (QNAP failover) | PostgreSQL tables (`users`, `paired_nemos`, `web_sessions`) plus hub network state | Public HTTPS `443` via existing Cloudflare Tunnel + Caddy route on our hosted Mac mini/QNAP failover stack (Porter MFA sign-in, not Cloudflare Access), or Azure Ingress / reverse proxy |
| `postgres` | Managed PostgreSQL (Azure Database for PostgreSQL Flexible Server, or local container/service on the hosted stack) | Encrypted disk + daily encrypted backups | Internal private network only |
| `reverse-proxy` | Caddy (on Mac mini / QNAP failover stack) or Azure Container Apps / AKS Ingress | Automatic TLS certs (Let's Encrypt / Azure Managed Certs) | Public HTTPS `443` for the web shell |

**Web-shell build and registry route**: The standalone `nemo-web-shell` repository owns the web-shell source, build workflow, and publication of `ghcr.io/johanstromquist/nemo-web-shell:<tag>`. It builds with self-hosted runners only: `linux/arm64` on an `arm64` runner, `linux/amd64` with `buildx`/QEMU or an `amd64` runner, and `linux/arm/v7` natively with Spark ImageBuilder. The same tag and configuration schema are used on each deployment. `nemo-public` contains no web-shell source or image-build workflow.

### Hosted Headscale single-host decision and outage impact

On our hosted instance, **the official Headscale image runs on the Mac mini web server only — with no QNAP failover**. Its deployment is maintained in `PraxisInfra/mini/headscale`, outside `nemo-public`:

- The existing Mac mini to QNAP failover moves the Cloudflare Tunnel, which Headscale cannot use.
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
| 3 | User browser (phone or computer) | Creates a WebAuthn passkey (`navigator.credentials.create`, `rpId` = hub hostname, `userVerification: "required"`, `attestation: "none"`, synced passkeys accepted) and submits `(pairing_code, device_label, credential_id, cose_public_key)` to the web shell. |
| 4 | Web shell + Headscale | Validates the user's OIDC session, mints a single-use tagged Headscale pre-auth key (5-minute TTL) scoped to the user's Headscale namespace when enrolling a Nemo, and forwards the pairing request to desktop Nemo over the overlay. |
| 5 | Desktop Nemo | Computes the 6-character SAS from `(cose_public_key, pairing_code, nemo_install_id)` and displays the device label, `owner_sub`, and SAS on the desktop screen. |
| 6 | User on desktop Nemo | Confirms the SAS matches the browser screen and clicks **Approve device**. Nemo persists the passkey credential ID and public key in `remote_devices` and grants full remote dashboard use (subject to the desktop-only administration boundary). |
| 7 | User browser (phone or computer) | Lists all paired Nemo installs for the account in the web shell; selecting one opens a remote session via a single WebAuthn passkey prompt (`userVerification: "required"`) against a Nemo-issued one-use challenge, receives a short-lived in-memory session credential, and opens the proxied Nemo dashboard. |

### Reverse proxy behavior

- The web shell serves a lightweight landing page (`/`) listing all paired Nemo installs for the signed-in user and their online/offline status.
- Selecting a Nemo opens `/n/<nemo-id>/...`, which reverse-proxies HTTP and SSE (`/events`) over the hub's `tsnet` connection to that Nemo's overlay IP, injecting `X-Nemo-Owner-Sub` (from the verified server-side OIDC session) and forwarding the browser's `X-Nemo-Remote-Session` header intact (attached by the same-origin Service Worker for navigation, modules, assets, and API requests, and by the `fetch()` + `ReadableStream` SSE client for `/events`; never attached to cross-origin requests).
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
| **Step 1: Headscale service** | Deploy the official upstream `ghcr.io/juanfont/headscale:0.29.8` image with mounted configuration in `PraxisInfra/mini/headscale` for the hosted service and on an organisation's own infrastructure for self-hosting. Configure embedded DERP with Tailscale public DERP disabled (as built on the Mac mini, embedded DERP relays over **TCP `443` only** because UDP `3478` is not reachable through Colima's port forwarder). For the hosted instance, use Cloudflare DNS-only `hs.praxisnow.cc` and UniFi forwarding to the Mac mini, with no QNAP failover, hub-and-spoke default-deny ACLs, and a nightly copy to the QNAP of a consistent `db.sqlite` snapshot and the `0600` keys. `nemo-public` does not package or publish a custom Headscale image. **Acceptance**: the official image starts with the mounted configuration and passes a health check on the Mac mini (`https://hs.praxisnow.cc/health` 200) | External `PraxisInfra/mini/headscale` deployment and organisation's Headscale environment | **Medium** (Headscale deployment and health checks) |
| **Step 2: Nemo plugin infrastructure** | Add minimal plugin contract (`lifecycle`, `transport.remote_ingress`, `config.namespace`, `ui.settings_panel`, `audit.emit`), loopback remote-ingress listener with per-run bridge token, E2E device signature verification, `remote_devices` + `remote_seen_nonces` + `remote_audit_log` SQLite tables, desktop-only admin guards, desktop banner, and instant kill switch | Current Nemo `main` (`dea90199`) | **Medium-Large** (2–3 PRs in `nemo-public` with full unit/API tests) |
| **Step 3: Configurable Tailscale plugin** | Build Go `tsnet` helper (`darwin/arm64`, `darwin/amd64`, `windows/amd64`) with SHA-256 manifest verification, Node plugin wrapper, configurable `controlUrl`/`hubUrl` (defaulting to our Headscale), pairing code + SAS confirmation UI, and macOS + Windows (Boulder) acceptance | Steps 1 and 2 | **Medium-Large** (2 PRs + Boulder Windows acceptance) |
| **Step 4: Web shell, pluggable OIDC (Porter + Entra ID), and phone layout** | Build and maintain `nemo-web-shell` in its standalone repository, which owns its multi-architecture image and self-hosted build workflow (`linux/arm64` + `linux/arm/v7` via Spark ImageBuilder, pushed to `ghcr.io/johanstromquist/nemo-web-shell:<tag>` with one config schema and no per-platform variants; an organisation self-hosting on Azure `amd64` will need an `amd64` build added then — it is not part of this milestone). Include a pluggable OIDC adapter (Porter `nemo` client with mandatory MFA enforcement + `default-invalidation-flow`, not Cloudflare Access; Entra ID single-tenant + group allowlist), WebAuthn passkey pairing and session-open UI (`userVerification: "required"`, synced passkeys accepted, short-lived session credential held in page JS memory with `postMessage` to the Service Worker on restart), paired-device "Add device" + passkey-challenged approval flow (`new_device.owner_sub === approving_device.owner_sub`), same-origin Service Worker + `fetch()` SSE/HTTP proxy over `tsnet`, and responsive phone layout in Nemo's dashboard. Deploy to the Mac mini + QNAP failover stack in `PraxisInfra` behind existing Cloudflare Tunnel + Caddy. **Acceptance**: end-to-end phone-sized browser run signing in through Porter with MFA, pairing against a real desktop Nemo with a passkey, opening a session, verifying an idle phone tab survives 2+ minutes without a new passkey prompt, sending a prompt, approving a second device from the paired device (verifying fresh passkey assertion naming `new_device_id`, same-owner check, SAS on both devices, and `remote_audit_log` entry), and revoking | Steps 1, 2, and 3; Porter `nemo` client + mandatory MFA flow verified with `porter` seat | **Large** (3–4 PRs + end-to-end phone browser acceptance) |

### Estimated running cost

Actual monthly cost depends on the chosen VPS/cloud provider and region; figures below are order-of-magnitude estimates and unpriced items are marked explicitly.

| Deployment | Components | Estimated monthly cost | Notes |
| --- | --- | --- | --- |
| **Johan's hosted service** | Mac mini web server running Headscale + built-in embedded DERP (behind fixed public IP + Cloudflare DNS-only `A` record + UniFi TCP `443` & UDP `3478` forward; no QNAP failover for Headscale) and `nemo-web-shell` on Mac mini + QNAP (`armv7`) failover behind existing Cloudflare Tunnel + Caddy + encrypted off-host backups | **$0 / month** incremental VPS/server rent (electricity, off-host backup storage, and ops unpriced) | No VPS and no Tailscale public relays. Headscale availability is bounded by home-line and Mac mini uptime (established WireGuard sessions continue working during brief Headscale outages). |
| **Organisation self-hosted (Azure)** | Azure Container Apps (Headscale + built-in DERP + `nemo-web-shell`) or small Linux VM (B1s/B2s) + Azure Database for PostgreSQL Flexible Server (Burstable B1ms) + Key Vault + backups | ~$25–$60 / month | Runs entirely inside the organisation's Azure subscription and Entra ID tenant with zero dependency on Johan's infrastructure. Running embedded DERP on the Headscale host avoids third-party relays; a separate dedicated DERP VM adds ~$10–$15 / month if desired. |

---

## Open decisions

No open decisions.

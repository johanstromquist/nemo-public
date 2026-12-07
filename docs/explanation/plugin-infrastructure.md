# Nemo plugin infrastructure

Nemo uses a small first-party plugin contract for optional capabilities. Plugins are statically registered TypeScript modules; the manager does not load plugin code from disk or download code at runtime.

## Context

Plugin helpers can affect the desktop user's files and network access. The initial core layer therefore provides a narrow lifecycle contract, a plugin-specific configuration namespace, structured audit emission, and release-pinned helper verification.

## Design

`src/plugins/types.ts` describes lifecycle, remote-ingress, settings-panel, configuration, and audit capabilities. `src/plugins/manager.ts` validates plugin identifiers, scopes each plugin's JSON config below `<NEMO_DATA_DIR>/plugins/<id>/config.json`, and stops started plugins in reverse order. `verifyBinarySha256` rejects invalid expected digests and any helper whose bytes do not match the pinned SHA-256 value. The Tailscale plugin exposes its config through `config.namespace` and registers its Settings panel through `ui.settings_panel`.

The remote authorization core in `src/remote-access.ts` verifies a paired WebAuthn passkey against a one-use challenge before issuing a 32-byte session credential. Challenges and session credentials stay in process memory; SQLite stores each device's credential ID, COSE-derived public key, and signature counter. Sessions expire after 30 minutes without activity or eight hours from opening. Every later request requires the per-run bridge token and session credential, and an optional owner-subject header must match the stored device. Invalid session credentials do not write to SQLite. Authenticated audit paths contain only the URL pathname; query values are not persisted.

Existing remote-device rows receive empty credential IDs and a zero counter during the additive migration. Those older rows cannot open a passkey session; pair the device again before using remote access.

The dashboard exposes a dedicated ephemeral loopback listener only when remote access is enabled and a compiled remote-ingress plugin is registered. `POST /api/remote/session/challenge` accepts the hub's `credential_ids` list and owner subject, then issues a rate-limited, 60-second, single-use challenge with a `challengeId`; `POST /api/remote/session/open` resolves the submitted `credential_id` under that owner and checks the WebAuthn challenge, HTTPS origin, relying-party ID, user-presence and user-verification flags, and signature before storing a nonzero signature counter or returning the in-memory session credential in `X-Nemo-Remote-Session`. Paired-device approval accepts `new_device_id`, returns browser-native `publicKey` options and `challengeId`, and verifies the flattened assertion fields. The exact `POST /api/remote/pair` route accepts the hub's camel-case `pairingCode`, `ownerSub`, `deviceLabel`, `credentialId`, and `cosePublicKey` fields with only the per-run bridge token because the overlay hub must enroll a device before it has a Nemo session credential. Other remote requests require both the bridge token and the active session credential before route dispatch.

Remote access remains off by default. Local desktop controls use `GET /api/remote/status`, `POST /api/remote/enable`, `POST /api/remote/disable`, `POST /api/remote/kill`, and `DELETE /api/remote/devices/:id`. A paired device may also request a five-minute pairing code at `POST /api/remote/pair/start` and approve a pending device through `POST /api/remote/pair/approve/challenge` followed by `POST /api/remote/pair/approve`. Approval requires a fresh passkey assertion naming the new device and a matching owner subject; audit records identify the approving device. The Tailscale Settings panel edits the control and hub URLs and lists pending device requests for explicit desktop approval. Pair codes use Node's cryptographic random-number generator, are single-use, and redemption is limited to ten attempts per owner per minute with excess requests rejected as HTTP 429. Changing the control URL requires confirmation, stops the helper, clears its state directory, and revokes paired devices. The desktop header shows active remote sessions and offers a one-click disconnect. Remote sessions cannot use desktop administration routes, native folder selection, or opening external URLs.

## Trade-offs

The TypeScript capability object is an architectural boundary for trusted first-party modules, not a sandbox. Third-party plugins require a separate process and authenticated, narrow IPC before they can be treated as untrusted.

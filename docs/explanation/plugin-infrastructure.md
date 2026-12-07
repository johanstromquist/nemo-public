# Nemo plugin infrastructure

Nemo uses a small first-party plugin contract for optional capabilities. Plugins are statically registered TypeScript modules; the manager does not load plugin code from disk or download code at runtime.

## Context

Plugin helpers can affect the desktop user's files and network access. The initial core layer therefore provides a narrow lifecycle contract, a plugin-specific configuration namespace, structured audit emission, and release-pinned helper verification.

## Design

`src/plugins/types.ts` describes lifecycle, remote-ingress, settings-panel, configuration, and audit capabilities. `src/plugins/manager.ts` validates plugin identifiers, scopes each plugin's JSON config below `<NEMO_DATA_DIR>/plugins/<id>/config.json`, and stops started plugins in reverse order. `verifyBinarySha256` rejects invalid expected digests and any helper whose bytes do not match the pinned SHA-256 value. The Tailscale plugin exposes its config through `config.namespace` and registers its Settings panel through `ui.settings_panel`.

The remote authorization core in `src/remote-access.ts` binds a request to a stored device key and owner subject, checks timestamp and signature before consuming its nonce, and rejects replayed or over-capacity nonces. SQLite stores device records, nonce expirations, and audit events. Audit paths contain only the URL pathname; query values are not persisted.

The dashboard exposes a dedicated ephemeral loopback listener only when remote access is enabled and a compiled remote-ingress plugin is registered. Established device requests require the per-run bridge token, a stored device key, a valid signature, and a fresh unused nonce before route dispatch. The exact `POST /api/remote/pair` route instead accepts only the bridge token because the overlay hub must enroll a device before it has a Nemo signing key. Remote access remains off by default. Local desktop controls use `GET /api/remote/status`, `POST /api/remote/enable`, `POST /api/remote/disable`, `POST /api/remote/kill`, and `DELETE /api/remote/devices/:id`. The Tailscale Settings panel edits the control and hub URLs, starts a five-minute pairing code, and lists pending device requests for explicit desktop approval. Pair codes use Node's cryptographic random-number generator, are single-use, and redemption is limited to ten attempts per owner per minute with excess requests rejected as HTTP 429. Changing the control URL requires confirmation, stops the helper, clears its state directory, and revokes paired devices. The desktop header shows active remote sessions and offers a one-click disconnect. Remote sessions cannot see or use these desktop administration controls.

## Trade-offs

The TypeScript capability object is an architectural boundary for trusted first-party modules, not a sandbox. Third-party plugins require a separate process and authenticated, narrow IPC before they can be treated as untrusted.

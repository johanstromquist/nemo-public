# Nemo plugin infrastructure

Nemo uses a small first-party plugin contract for optional capabilities. Plugins are statically registered TypeScript modules; the manager does not load plugin code from disk or download code at runtime.

## Context

Plugin helpers can affect the desktop user's files and network access. The initial core layer therefore provides a narrow lifecycle contract, a plugin-specific configuration namespace, structured audit emission, and release-pinned helper verification.

## Design

`src/plugins/types.ts` describes lifecycle, remote-ingress, settings-panel, configuration, and audit capabilities. `src/plugins/manager.ts` validates plugin identifiers, scopes each plugin's JSON config below `<NEMO_DATA_DIR>/plugins/<id>/config.json`, and stops started plugins in reverse order. `verifyBinarySha256` rejects invalid expected digests and any helper whose bytes do not match the pinned SHA-256 value.

The remote authorization core in `src/remote-access.ts` binds a request to a stored device key and owner subject, checks timestamp and signature before consuming its nonce, and rejects replayed or over-capacity nonces. SQLite stores device records, nonce expirations, and audit events. Audit paths contain only the URL pathname; query values are not persisted.

The dashboard exposes a dedicated ephemeral loopback listener only when remote access is enabled and a compiled remote-ingress plugin is registered. The listener requires its per-run bridge token and sends every request through core signature, replay, and desktop-only administration checks before route dispatch. Remote access remains off by default. Local desktop controls use `GET /api/remote/status`, `POST /api/remote/enable`, `POST /api/remote/disable`, `POST /api/remote/kill`, and `DELETE /api/remote/devices/:id` to inspect status, enable or disable access, immediately kill remote access, and revoke a paired device. The Settings panel lists paired device labels and pairing times; the desktop header shows active remote sessions and offers a one-click disconnect. Remote sessions cannot see or use these desktop administration controls. All paired devices otherwise have the same dashboard access; there are no read-only or per-device modes and no per-session approval prompt.

## Trade-offs

The TypeScript capability object is an architectural boundary for trusted first-party modules, not a sandbox. Third-party plugins require a separate process and authenticated, narrow IPC before they can be treated as untrusted.

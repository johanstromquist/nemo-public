import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { headscaleUser, randomToken, tokenHash } from "./crypto.js";
import type { Config } from "./config.js";
import type { HeadscaleNode } from "./types.js";
import { OidcService } from "./oidc.js";
import type { HeadscaleClient, WebSession, WebShellStore } from "./types.js";
import { isOverlayOrigin, overlayOriginForNode } from "./pairing.js";

const cookieName = "nemo_web_session";
const stateCookie = "nemo_oidc_state";
const bodyLimit = 12 * 1024;
const hopByHop = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "cookie", "set-cookie", "x-nemo-bridge-token", "x-nemo-owner-sub"]);

function parseCookies(header = ""): Map<string, string> {
  return new Map(header.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const index = part.indexOf("=");
    return index < 0 ? [part, ""] : [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
  }));
}

function cookie(value: string, name: string, maxAge: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function clearCookie(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

function send(res: ServerResponse, status: number, body: string, contentType = "application/json; charset=utf-8"): void {
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
}

function json(res: ServerResponse, status: number, body: unknown): void { send(res, status, JSON.stringify(body)); }

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > bodyLimit) throw new Error("Request body too large");
    chunks.push(bytes);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}

function isSameOrigin(req: IncomingMessage, config: Config): boolean {
  return req.headers.origin === config.publicOrigin.origin;
}

async function sessionFor(req: IncomingMessage, store: WebShellStore, now: number): Promise<WebSession | null> {
  const raw = parseCookies(req.headers.cookie).get(cookieName);
  return raw ? store.getSession(tokenHash(raw), now) : null;
}

function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char] ?? char); }
function safeScriptJson(value: string): string { return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026"); }
function headerString(value: string | string[] | undefined): string { return Array.isArray(value) ? value[0] ?? "" : value ?? ""; }

function makeDocument(session: WebSession | null, nonce: string): string {
  const auth = session
    ? `<p>Signed in as ${escapeHtml(session.displayName)}</p><form method="post" action="/auth/logout"><button>Sign out</button></form>`
    : `<p><a href="/auth/login">Sign in</a></p>`;
  const content = session ? `<section><h2>Your paired Nemos</h2><ul id="nemos"></ul></section><section><h2>Enroll a Nemo desktop</h2><button id="enroll">Create single-use enrollment key</button><p id="enroll-status" aria-live="polite"></p></section><section><h2>Pair a phone browser</h2><form id="pair"><label>Nemo desktop <select name="nodeId" required><option value="">Loading your enrolled desktops…</option></select></label><label>Pairing code <input name="pairingCode" required minlength="8" maxlength="8" autocomplete="one-time-code"></label><label>Device label <input name="deviceLabel" required maxlength="80"></label><button>Pair device</button></form><p id="pair-status" aria-live="polite"></p></section>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Nemo remote access</title></head><body><main><h1>Nemo remote access</h1>${auth}${content}</main><script nonce="${nonce}" type="module" src="/app.js"></script></body></html>`;
}

/** Serves OIDC, passkey pairing/session bootstrap, owner-scoped Headscale enrollment, and the paired-Nemo proxy. */
export function createWebShellServer(options: { config: Config; store: WebShellStore; oidc?: Pick<OidcService, "beginLogin" | "completeLogin" | "logoutUrl">; headscale?: HeadscaleClient; fetcher?: typeof fetch; now?: () => number }): Server {
  const { config, store } = options;
  const oidc = options.oidc ?? new OidcService(config, store);
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;

  return createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      // Route names only are logged; URLs, query strings, cookies, headers, and bodies can contain credentials.
      console.error(JSON.stringify({ event: "request_failed", method: req.method, route: routeName(req.url), errorType: error instanceof Error ? error.name : "unknown" }));
      if (!res.headersSent) json(res, error instanceof HttpError ? error.status : error instanceof Error && error.message === "Request body too large" ? 413 : 400, { error: error instanceof Error ? error.message : "Request failed" });
      else res.destroy();
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", config.publicOrigin).pathname;
    if (path === "/healthz" && req.method === "GET") return json(res, 200, { ok: true });
    if (path === "/app.js" && req.method === "GET") return serveClient(res);
    if (path === "/nemo-client.js" && req.method === "GET") return serveNemoClient(res);
    if (path === "/browser-client.js" && req.method === "GET") return serveBrowserClient(res);
    if (path === "/sw.js" && req.method === "GET") return serveServiceWorker(res);
    if (path === "/auth/login" && req.method === "GET") {
      const login = await oidc.beginLogin();
      res.writeHead(302, { location: login.location, "set-cookie": cookie(login.state, stateCookie, 600), "cache-control": "no-store" });
      res.end();
      return;
    }
    if (path === "/auth/callback" && req.method === "GET") {
      const query = new URL(req.url ?? "/", config.publicOrigin).searchParams;
      const state = query.get("state");
      const code = query.get("code");
      const stateFromCookie = parseCookies(req.headers.cookie).get(stateCookie);
      if (!state || !code || !stateFromCookie) return json(res, 400, { error: "OIDC response is incomplete" });
      const identity = await oidc.completeLogin(code, state, stateFromCookie);
      const sessionId = randomToken(32);
      const createdAt = now();
      const session: WebSession = { ...identity, sessionHash: tokenHash(sessionId), createdAt, lastSeenAt: createdAt, absoluteExpiresAt: createdAt + config.sessionAbsoluteMs };
      await store.createSession(session);
      res.writeHead(303, { location: "/", "set-cookie": [cookie(sessionId, cookieName, config.sessionAbsoluteMs / 1000), clearCookie(stateCookie)], "cache-control": "no-store" });
      res.end();
      return;
    }
    if (path === "/auth/logout" && req.method === "POST") {
      if (!isSameOrigin(req, config)) return json(res, 403, { error: "Origin is not allowed" });
      const session = await sessionFor(req, store, now());
      if (session) await store.revokeSession(session.sessionHash);
      const discovery = await oidc.logoutUrl?.().catch(() => undefined);
      res.writeHead(303, { location: discovery ?? "/", "set-cookie": clearCookie(cookieName), "cache-control": "no-store" });
      res.end();
      return;
    }

    const session = await sessionFor(req, store, now());
    if (path === "/" && req.method === "GET") {
      const nonce = randomToken(18);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
        "content-security-policy": `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
        "referrer-policy": "no-referrer",
      });
      res.end(makeDocument(session, nonce));
      return;
    }
    if (!session) return json(res, 401, { error: "Sign in required" });
    if (path === "/api/nemos" && req.method === "GET") {
      const nemos = await store.listNemos(session.stableSubject);
      return json(res, 200, { nemos: nemos.map(({ id, label, online }) => ({ id, label, online })) });
    }
    if (path === "/api/enrolled-nemos" && req.method === "GET") {
      if (!options.headscale) return json(res, 503, { error: "Headscale is unavailable" });
      const username = headscaleUser(session.issuer, session.stableSubject);
      await options.headscale.ensureUser(username);
      const nodes = await options.headscale.listNodes(username);
      return json(res, 200, { nodes: nodes.flatMap((node) => {
        const overlayOrigin = overlayOriginForNode(node);
        return overlayOrigin ? [{ id: node.id, label: node.name, online: node.online }] : [];
      }) });
    }
    if (path === "/api/enrollment-keys" && req.method === "POST") {
      if (!isSameOrigin(req, config)) return json(res, 403, { error: "Origin is not allowed" });
      if (!options.headscale) return json(res, 503, { error: "Headscale is unavailable" });
      const username = headscaleUser(session.issuer, session.stableSubject);
      const user = await options.headscale.ensureUser(username);
      const expiresAt = new Date(now() + 5 * 60_000);
      const key = await options.headscale.createPreAuthKey(user.id, expiresAt);
      return json(res, 201, { username, key, expiresAt: expiresAt.toISOString(), reusable: false, tags: ["tag:nemo-node"] });
    }
    if (path === "/api/pairings" && req.method === "POST") {
      if (!isSameOrigin(req, config)) return json(res, 403, { error: "Origin is not allowed" });
      if (!options.headscale) return json(res, 503, { error: "Headscale is unavailable" });
      const body = await readJson(req);
      if (typeof body.nodeId !== "string" || typeof body.pairingCode !== "string" || !/^[A-HJ-NP-Z2-9]{8}$/.test(body.pairingCode)
        || typeof body.deviceLabel !== "string" || body.deviceLabel.trim().length < 1 || body.deviceLabel.length > 80
        || !validCredentialId(body.credentialId) || !validCosePublicKey(body.cosePublicKey)) return json(res, 400, { error: "Invalid passkey pairing request" });
      const username = headscaleUser(session.issuer, session.stableSubject);
      await options.headscale.ensureUser(username);
      const node = (await options.headscale.listNodes(username)).find((candidate) => candidate.id === body.nodeId);
      if (!node) return json(res, 404, { error: "Enrolled Nemo was not found in this account" });
      const overlayOrigin = overlayOriginForNode(node);
      if (!overlayOrigin || !isOverlayOrigin(overlayOrigin)) return json(res, 409, { error: "Enrolled Nemo has no valid overlay address" });
      const paired = await fetcher(new URL("/api/remote/pair", overlayOrigin), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ pairingCode: body.pairingCode, ownerSub: session.stableSubject, deviceLabel: body.deviceLabel.trim(), credentialId: body.credentialId, cosePublicKey: body.cosePublicKey }),
        redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!paired.ok) throw new Error(`Nemo pairing returned HTTP ${paired.status}`);
      const result = await paired.json() as { sas?: unknown; deviceId?: unknown };
      if (typeof result.sas !== "string" || !/^[A-Z0-9]{6}$/.test(result.sas) || typeof result.deviceId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(result.deviceId)) throw new Error("Nemo returned an invalid pairing response");
      const existing = await store.getNemo(node.id);
      await store.saveNemo({ id: node.id, ownerSub: session.stableSubject, label: body.deviceLabel.trim(), overlayOrigin, online: node.online,
        credentialIds: [...new Set([...(existing?.credentialIds ?? []), body.credentialId])] });
      return json(res, 201, { nemoId: node.id, deviceId: result.deviceId, ownerSub: session.stableSubject, sas: result.sas });
    }
    if (path === "/api/remote/session/challenge" && req.method === "POST") {
      if (!isSameOrigin(req, config)) return json(res, 403, { error: "Origin is not allowed" });
      const body = await readJson(req);
      if (typeof body.nemoId !== "string") return json(res, 400, { error: "Nemo ID is required" });
      const nemo = await ownedNemo(session, body.nemoId);
      const credentialIds = nemo.credentialIds ?? [];
      if (credentialIds.length === 0) return json(res, 403, { error: "No passkey is paired with this Nemo" });
      const response = await callNemo(nemo, session, "/api/remote/session/challenge", { credential_ids: credentialIds });
      if (!response.ok) return json(res, response.status, { error: "Nemo refused a session challenge" });
      const challenge = await response.json() as { challenge?: unknown; challengeId?: unknown; challenge_id?: unknown };
      const challengeValue = typeof challenge.challenge === "string" ? challenge.challenge : "";
      const challengeId = typeof challenge.challengeId === "string" ? challenge.challengeId : typeof challenge.challenge_id === "string" ? challenge.challenge_id : "";
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(challengeValue) || !challengeId || challengeId.length > 200) return json(res, 502, { error: "Nemo returned an invalid session challenge" });
      return json(res, 200, { challengeId, publicKey: { challenge: challengeValue, rpId: config.publicOrigin.hostname,
        userVerification: "required", allowCredentials: credentialIds.map(id => ({ type: "public-key", id })) } });
    }
    if (path === "/api/remote/session/open" && req.method === "POST") {
      if (!isSameOrigin(req, config)) return json(res, 403, { error: "Origin is not allowed" });
      const body = await readJson(req);
      if (typeof body.nemoId !== "string" || !validCredentialId(body.credential_id) || typeof body.challengeId !== "string"
        || !validAssertionBytes(body.authenticatorData) || !validAssertionBytes(body.clientDataJSON) || !validAssertionBytes(body.signature)) return json(res, 400, { error: "Invalid passkey assertion" });
      const nemo = await ownedNemo(session, body.nemoId);
      if (!nemo.credentialIds?.includes(body.credential_id)) return json(res, 403, { error: "Passkey is not paired with this Nemo" });
      const response = await callNemo(nemo, session, "/api/remote/session/open", {
        challengeId: body.challengeId, credential_id: body.credential_id, authenticatorData: body.authenticatorData,
        clientDataJSON: body.clientDataJSON, signature: body.signature,
      });
      if (!response.ok) return json(res, response.status, { error: "Nemo refused the passkey assertion" });
      const credential = response.headers.get("x-nemo-remote-session") ?? "";
      if (!/^[A-Za-z0-9_-]{40,64}$/.test(credential)) return json(res, 502, { error: "Nemo returned an invalid remote session credential" });
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-nemo-remote-session", credential);
      return json(res, 200, { ok: true });
    }
    if (path.startsWith("/n/")) return proxyNemo(req, res, session, path);
    return json(res, 404, { error: "Not found" });
  }

  async function proxyNemo(req: IncomingMessage, res: ServerResponse, session: WebSession, path: string): Promise<void> {
    const match = /^\/n\/([A-Za-z0-9_-]{1,80})(\/.*)?$/.exec(path);
    if (!match) return json(res, 404, { error: "Nemo not found" });
    const nemo = await store.getNemo(match[1]);
    if (!nemo || nemo.ownerSub !== session.stableSubject) return json(res, 403, { error: "Nemo is not paired to this account" });
    if (!isOverlayOrigin(nemo.overlayOrigin)) return json(res, 409, { error: "Paired Nemo has no valid overlay address" });
    const remoteSession = headerString(req.headers["x-nemo-remote-session"]);
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(remoteSession)) return json(res, 401, { error: "Open this Nemo with its paired passkey first" });
    const target = new URL(nemo.overlayOrigin);
    target.pathname = match[2] || "/";
    target.search = new URL(req.url ?? "/", config.publicOrigin).search;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || hopByHop.has(name.toLowerCase())) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    headers.set("x-nemo-owner-sub", session.stableSubject);
    const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, redirect: "manual" };
    if (req.method !== "GET" && req.method !== "HEAD") { init.body = Readable.toWeb(req) as ReadableStream; init.duplex = "half"; }
    const upstream = await fetcher(target, init);
    const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("text/html") && upstream.body) {
      const source = await upstream.text();
      const nonce = upstream.headers.get("content-security-policy")?.match(/'nonce-([^']+)'/)?.[1];
      const sessionCredential = headerString(req.headers["x-nemo-remote-session"]);
      if (!nonce || !sessionCredential) return json(res, 502, { error: "Nemo page is missing its passkey session or script nonce" });
      const prefix = `/n/${encodeURIComponent(nemo.id)}`;
      const bootstrap = `<script${nonce ? ` nonce="${escapeHtml(nonce)}"` : ""} type="module" src="/nemo-client.js?nemo=${encodeURIComponent(nemo.id)}"></script>`;
      // This nonce-scoped responder runs before module requests so an idle or restarted worker can ask the page for its memory-only credential.
      const memoryBridge = `<script nonce="${escapeHtml(nonce)}">window.__nemoRemoteNemoId=${safeScriptJson(nemo.id)};window.__nemoRemoteSessionCredential=${safeScriptJson(sessionCredential)};navigator.serviceWorker?.addEventListener('message',e=>{const p=e.ports[0],d=e.data;if(p&&d?.type==='nemo-session-request')p.postMessage({credential:d.nemoId===window.__nemoRemoteNemoId?window.__nemoRemoteSessionCredential:null})});</script>`;
      let rewritten = source.replace(/\b(src|href|action)=(['"])\/(?!\/)/gi, (_match, attribute: string, quote: string) => `${attribute}=${quote}${prefix}/`);
      const importMap = /<script\b(?=[^>]*type=["']importmap["'])[^>]*>[\s\S]*?<\/script>/i;
      rewritten = importMap.test(rewritten)
        ? rewritten.replace(importMap, matched => `${matched}${memoryBridge}${bootstrap}`)
        : rewritten.replace(/<head(?:\s[^>]*)?>/i, head => `${head}${memoryBridge}${bootstrap}`);
      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, name) => { if (!hopByHop.has(name.toLowerCase()) && name.toLowerCase() !== "content-length") responseHeaders[name] = value; });
      responseHeaders["cache-control"] = "no-store";
      res.writeHead(upstream.status, responseHeaders);
      res.end(rewritten);
      return;
    }
    const responseHeaders: Record<string, string> = {};
    upstream.headers.forEach((value, name) => { if (!hopByHop.has(name.toLowerCase())) responseHeaders[name] = value; });
    if (upstream.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) responseHeaders["x-accel-buffering"] = "no";
    res.writeHead(upstream.status, responseHeaders);
    if (!upstream.body) { res.end(); return; }
    // Streaming the body directly preserves SSE events; no response body or query string is logged.
    Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream).pipe(res);
  }

  async function ownedNemo(session: WebSession, nemoId: string): Promise<import("./types.js").PairedNemo> {
    const nemo = await store.getNemo(nemoId);
    if (!nemo || nemo.ownerSub !== session.stableSubject) throw new HttpError(403, "Nemo is not paired to this account");
    if (!isOverlayOrigin(nemo.overlayOrigin)) throw new HttpError(409, "Paired Nemo has no valid overlay address");
    return nemo;
  }

  async function callNemo(nemo: import("./types.js").PairedNemo, session: WebSession, pathname: string, body: unknown, remoteSession?: string): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json", "x-nemo-owner-sub": session.stableSubject };
    if (remoteSession) headers["x-nemo-remote-session"] = remoteSession;
    return fetcher(new URL(pathname, nemo.overlayOrigin), { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15_000) });
  }
}

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

function routeName(url = "/"): string {
  const path = new URL(url, "https://web-shell.invalid").pathname;
  if (path.startsWith("/n/")) return "/n/:id/*";
  if (path.startsWith("/api/")) return path;
  return path;
}

function validCredentialId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9_-]{16,1024}$/.test(value); }
function validCosePublicKey(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9_-]{16,4096}$/.test(value); }
function validAssertionBytes(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9_-]{8,8192}$/.test(value); }

function serveClient(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
  res.end(clientScript);
}

async function serveNemoClient(res: ServerResponse): Promise<void> {
  return serveBrowserClient(res);
}

async function serveBrowserClient(res: ServerResponse): Promise<void> {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./browser-client.js", import.meta.url));
  res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
  res.end(source);
}

async function serveServiceWorker(res: ServerResponse): Promise<void> {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./service-worker.js", import.meta.url));
  res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "service-worker-allowed": "/" });
  res.end(source);
}

const clientScript = `
import { openPasskeySession, registerPasskey } from '/browser-client.js';
const status = document.querySelector('#pair-status');
const enrollmentStatus = document.querySelector('#enroll-status');
const serviceWorkerReady = (async () => {
  if (!('serviceWorker' in navigator)) throw new Error('This browser does not support secure Nemo pairing.');
  await navigator.serviceWorker.register('/sw.js', { scope: '/', type: 'module' });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
})();
if (location.pathname === '/' && document.querySelector('#nemos')) {
  await serviceWorkerReady;
  fetch('/api/nemos').then(r => r.ok ? r.json() : null).then(data => {
    if (!data) return;
    for (const nemo of data.nemos) {
      const li = document.createElement('li'); const button = document.createElement('button');
      button.type = 'button'; button.textContent = nemo.label + (nemo.online ? ' (online)' : ' (offline)');
      const openStatus = document.createElement('span');
      button.addEventListener('click', async () => {
        button.disabled = true; openStatus.textContent = ' Verify with your passkey…';
        try {
          await openPasskeySession(nemo.id);
          location.assign('/n/' + encodeURIComponent(nemo.id) + '/');
        } catch (error) { openStatus.textContent = error instanceof Error ? error.message : 'Could not open this Nemo.'; button.disabled = false; }
      });
      li.append(button, openStatus); document.querySelector('#nemos').append(li);
    }
  }).catch(() => { status.textContent = 'Could not load paired Nemos.'; });
}
document.querySelector('#enroll')?.addEventListener('click', async () => {
  enrollmentStatus.textContent = 'Creating a five-minute, single-use desktop key…';
  try {
    const response = await fetch('/api/enrollment-keys', { method: 'POST' });
    const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Enrollment failed');
    enrollmentStatus.textContent = 'Use this key once in Nemo desktop setup before ' + result.expiresAt + ': ' + result.key;
  } catch (error) { enrollmentStatus.textContent = error instanceof Error ? error.message : 'Enrollment failed'; }
});
if (document.querySelector('#pair')) fetch('/api/enrolled-nemos').then(r => r.ok ? r.json() : Promise.reject(new Error('Could not load enrolled desktops'))).then(data => {
  const select = document.querySelector('#pair select[name=nodeId]'); select.replaceChildren(new Option('Choose a Nemo desktop', ''));
  for (const node of data.nodes) select.add(new Option(node.label + (node.online ? '' : ' (offline)'), node.id));
}).catch(error => { const select = document.querySelector('#pair select[name=nodeId]'); select.replaceChildren(new Option(error.message, '')); });
document.querySelector('#pair')?.addEventListener('submit', async event => {
  event.preventDefault(); status.textContent = 'Starting secure pairing…';
  try {
    const form = new FormData(event.currentTarget);
    const nodeId = form.get('nodeId');
    const deviceLabel = String(form.get('deviceLabel') || 'Nemo device');
    const passkey = await registerPasskey(deviceLabel, location.hostname);
    const response = await fetch('/api/pairings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nodeId, pairingCode: form.get('pairingCode'), deviceLabel, ...passkey }) });
    const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Pairing failed');
    status.textContent = 'Compare this code on desktop Nemo before approving: ' + result.sas;
  } catch (error) { status.textContent = error instanceof Error ? error.message : 'Pairing failed'; }
});
`;

export function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "0.0.0.0", () => { server.off("error", reject); resolve(); }); });
}

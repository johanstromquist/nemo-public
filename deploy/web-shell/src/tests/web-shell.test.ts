import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { headscaleUser, tokenHash } from "../crypto.js";
import { loadConfig, type Config } from "../config.js";
import { OidcService } from "../oidc.js";
import { isOverlayOrigin } from "../pairing.js";
import { HeadscaleRestClient } from "../headscale.js";
import { sessionIsValid } from "../session.js";
import { createWebShellServer } from "../server.js";
import { approvePairedDevice, assertionPayload, coseFromAttestation, openPasskeySession, publicKeyRequestOptions, registerPasskey } from "../browser-client.js";
import { resolvePostgresSsl } from "../store.js";
import type { HeadscaleNode, OidcTransaction, PairedNemo, WebSession, WebShellStore } from "../types.js";

const issuer = "https://identity.example/tenant";
const config: Config = {
  publicOrigin: new URL("https://nemo.example"), issuer: new URL(issuer), provider: "porter", clientId: "client-id", clientSecret: "secret",
  databaseUrl: "postgres://example.invalid/webshell", sessionIdleMs: 8 * 60 * 60_000, sessionAbsoluteMs: 24 * 60 * 60_000,
  requiredGroups: [], headscaleUrl: new URL("https://headscale.example"), headscaleApiKey: "headscale-secret", port: 8080,
};

class MemoryStore implements WebShellStore {
  transactions = new Map<string, OidcTransaction>();
  sessions = new Map<string, WebSession>();
  nemos = new Map<string, PairedNemo>();
  async saveTransaction(key: string, value: OidcTransaction): Promise<void> { this.transactions.set(key, value); }
  async consumeTransaction(key: string, now: number): Promise<OidcTransaction | null> { const tx = this.transactions.get(key); this.transactions.delete(key); return tx && tx.expiresAt > now ? tx : null; }
  async createSession(session: WebSession): Promise<void> { this.sessions.set(session.sessionHash, session); }
  async getSession(hash: string, now: number): Promise<WebSession | null> {
    const session = this.sessions.get(hash);
    if (!session) return null;
    if (!sessionIsValid(session, now)) { this.sessions.delete(hash); return null; }
    session.lastSeenAt = now;
    return session;
  }
  async revokeSession(hash: string): Promise<void> { this.sessions.delete(hash); }
  async listNemos(owner: string): Promise<PairedNemo[]> { return [...this.nemos.values()].filter((nemo) => nemo.ownerSub === owner); }
  async getNemo(id: string): Promise<PairedNemo | null> { return this.nemos.get(id) ?? null; }
  async saveNemo(nemo: PairedNemo): Promise<void> {
    const existing = this.nemos.get(nemo.id);
    if (existing && existing.ownerSub !== nemo.ownerSub) throw new Error("Nemo ID is already paired to another owner");
    this.nemos.set(nemo.id, { ...nemo, credentialIds: [...new Set([...(existing?.credentialIds ?? []), ...(nemo.credentialIds ?? [])])] });
  }
}

function identity(overrides: Partial<WebSession> = {}): WebSession {
  return { issuer, subject: "subject-1", stableSubject: "account-1", displayName: "Example User", sessionHash: tokenHash("browser-session"), createdAt: 100, lastSeenAt: 100, absoluteExpiresAt: 100_000, ...overrides };
}

async function serve(handler: Parameters<typeof createWebShellServer>[0]["fetcher"] = fetch) {
  const store = new MemoryStore();
  store.sessions.set(identity().sessionHash, identity());
  const server = createWebShellServer({ config, store, fetcher: handler, now: () => 1_000 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return { store, server, origin: `http://127.0.0.1:${address.port}` };
}

const sessionCookie = "nemo_web_session=browser-session";

test("production PostgreSQL TLS can be disabled only for an explicitly private container URL", () => {
  const privateNetwork = { NEMO_DATABASE_PRIVATE_CONTAINER_NETWORK: "true" };
  assert.equal(resolvePostgresSsl("postgres://db.example/webshell", "production"), "require");
  assert.throws(() => resolvePostgresSsl("postgres://infra-db-1/webshell?sslmode=disable", "production"), /private-container opt-in/);
  assert.throws(() => resolvePostgresSsl("postgres://192.168.20.10/webshell?sslmode=disable", "production", privateNetwork), /private-container opt-in/);
  assert.throws(() => resolvePostgresSsl("postgres://db.example/webshell?sslmode=disable", "production", privateNetwork), /private-container opt-in/);
  assert.equal(resolvePostgresSsl("postgres://infra-db-1/webshell?sslmode=disable", "production", privateNetwork), false);
  assert.equal(resolvePostgresSsl("postgres://127.0.0.1/webshell?sslmode=disable", "production", privateNetwork), false);
});

test("Headscale usernames are stable and owner-specific", () => {
  assert.equal(headscaleUser("https://issuer.example", "account"), headscaleUser("https://issuer.example", "account"));
  assert.match(headscaleUser("https://issuer.example", "account"), /^u-[0-9a-f]{16}$/);
  assert.notEqual(headscaleUser("https://issuer.example", "account"), headscaleUser("https://issuer.example", "other"));
});

test("overlay origins accept only literal Tailscale overlay addresses on port 443", () => {
  assert.equal(isOverlayOrigin("https://100.100.1.2"), true);
  assert.equal(isOverlayOrigin("http://100.100.1.2:443"), true);
  assert.equal(isOverlayOrigin("https://[fd7a:115c:a1e0::1]"), true);
  assert.equal(isOverlayOrigin("https://nemo.example.ts.net"), false);
  assert.equal(isOverlayOrigin("http://100.100.1.2"), false);
  assert.equal(isOverlayOrigin("https://127.0.0.1"), false);
  assert.equal(isOverlayOrigin("https://evil.ts.net"), false);
  assert.equal(isOverlayOrigin("https://169.254.169.254"), false);
  assert.equal(isOverlayOrigin("https://192.168.1.1"), false);
  assert.equal(isOverlayOrigin("https://attacker.example"), false);
});

test("Headscale REST client ensures a user, mints a tagged five-minute key, and lists nodes", async () => {
  const calls: Array<{ path: string; method: string; auth: string; body: Record<string, unknown> | null }> = [];
  let userExists = false;
  const client = new HeadscaleRestClient(config, async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ path: `${url.pathname}${url.search}`, method, auth: new Headers(init?.headers).get("authorization") ?? "", body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null });
    if (url.pathname === "/api/v1/user" && method === "GET") return Response.json({ users: userExists ? [{ id: "9", name: "u-0123456789abcdef" }] : [] });
    if (url.pathname === "/api/v1/user" && method === "POST") { userExists = true; return Response.json({ user: { id: "9", name: "u-0123456789abcdef" } }); }
    if (url.pathname === "/api/v1/preauthkey") return Response.json({ preAuthKey: { key: "one-time-enrollment-key", reusable: false, aclTags: ["tag:nemo-node"] } });
    if (url.pathname === "/api/v1/node") return Response.json({ nodes: [
      { id: 17, givenName: "desktop", online: true, user: { name: "tagged-devices" }, tags: ["tag:nemo-node"], preAuthKey: { user: { name: "u-0123456789abcdef" }, aclTags: ["tag:nemo-node"] }, ipAddresses: ["100.100.10.2"] },
      { id: 20, givenName: "dns-target", online: true, user: { name: "tagged-devices" }, tags: ["tag:nemo-node"], preAuthKey: { user: { name: "u-0123456789abcdef" }, aclTags: ["tag:nemo-node"] }, ipAddresses: ["evil.ts.net"] },
      { id: 18, givenName: "foreign", online: true, user: { name: "tagged-devices" }, tags: ["tag:nemo-node"], preAuthKey: { user: { name: "u-other" }, aclTags: ["tag:nemo-node"] }, ipAddresses: ["100.100.10.3"] },
      { id: 19, givenName: "untagged", online: true, user: { name: "u-0123456789abcdef" }, tags: [], preAuthKey: { user: { name: "u-0123456789abcdef" }, aclTags: [] }, ipAddresses: ["100.100.10.4"] },
    ] });
    throw new Error("unexpected Headscale endpoint");
  });
  const user = await client.ensureUser("u-0123456789abcdef");
  assert.deepEqual(user, { id: "9" });
  assert.deepEqual(await client.ensureUser("u-0123456789abcdef"), user);
  assert.equal(await client.createPreAuthKey(user.id, new Date("2026-12-07T20:41:00.000Z")), "one-time-enrollment-key");
  assert.deepEqual(await client.listNodes("u-0123456789abcdef"), [{ id: "17", name: "desktop", online: true, ipAddresses: ["100.100.10.2"] }]);
  assert(calls.every((call) => call.auth === "Bearer headscale-secret"));
  assert.deepEqual(calls[1]?.body, { name: "u-0123456789abcdef" });
  assert.deepEqual(calls[3]?.body, { user: "9", reusable: false, ephemeral: false, expiration: "2026-12-07T20:41:00.000Z", aclTags: ["tag:nemo-node"] });
});

test("sessions expire at idle and absolute boundaries", () => {
  assert.equal(sessionIsValid({ lastSeenAt: 10_000, absoluteExpiresAt: 100_000 }, 10_001), true);
  assert.equal(sessionIsValid({ lastSeenAt: 1, absoluteExpiresAt: 100_000 }, 8 * 60 * 60_000 + 1), false);
  assert.equal(sessionIsValid({ lastSeenAt: 99_999, absoluteExpiresAt: 100_000 }, 100_000), false);
});

test("OIDC login uses PKCE S256 and callback checks state and nonce", async () => {
  const store = new MemoryStore();
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "idp-key", alg: "RS256", use: "sig" };
  const resolver = createLocalJWKSet({ keys: [jwk] });
  const discovery = { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys` };
  let tokenNonce = "nonce-placeholder";
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith(".well-known/openid-configuration")) return Response.json(discovery);
    if (url.pathname.endsWith("/token")) {
      const idToken = await new SignJWT({ nonce: tokenNonce, name: "Test User" }).setProtectedHeader({ alg: "RS256", kid: "idp-key" }).setIssuer(issuer).setAudience("client-id").setSubject("user-sub").setIssuedAt().setExpirationTime("5m").sign(privateKey);
      return Response.json({ id_token: idToken });
    }
    throw new Error("unexpected OIDC URL");
  };
  const oidc = new OidcService(config, store, { fetcher, now: () => 50_000, keyResolver: () => resolver });
  const login = await oidc.beginLogin();
  const auth = new URL(login.location);
  const transaction = store.transactions.get(tokenHash(login.state));
  assert(transaction);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.equal(auth.searchParams.get("code_challenge"), await import("node:crypto").then(({ createHash }) => createHash("sha256").update(transaction.verifier).digest("base64url")));
  await assert.rejects(oidc.completeLogin("code", login.state, "different-state"), /state did not match/);
  tokenNonce = "wrong-nonce";
  await assert.rejects(oidc.completeLogin("code", login.state, login.state), /nonce, authorized party, or subject validation failed/);
  assert.equal(store.transactions.has(tokenHash(login.state)), false);
  await assert.rejects(oidc.completeLogin("code", login.state, login.state), /unknown, expired, or already used/);
});

test("configuration accepts secret files and only loopback HTTP backchannels", () => {
  const base: NodeJS.ProcessEnv = {
    NEMO_WEB_PUBLIC_ORIGIN: "https://nemo.example", NEMO_OIDC_PROVIDER: "porter", NEMO_OIDC_ISSUER: issuer,
    NEMO_OIDC_CLIENT_ID: "client", NEMO_OIDC_CLIENT_SECRET: "client-secret", DATABASE_URL: "postgres://db/webshell", HEADSCALE_URL: "https://headscale.example", HEADSCALE_API_KEY: "api-key", PORT: "8080",
  };
  assert.equal(loadConfig(base).provider, "porter");
  assert.equal(loadConfig({ ...base, NEMO_OIDC_BACKCHANNEL_BASE_URL: "http://127.0.0.1:8081" }).oidcBackchannelBaseUrl?.protocol, "http:");
  assert.throws(() => loadConfig({ ...base, NEMO_OIDC_BACKCHANNEL_BASE_URL: "http://identity.example" }), /HTTPS or loopback HTTP/);
  assert.throws(() => loadConfig({ ...base, NEMO_OIDC_PROVIDER: "entra", NEMO_ENTRA_TENANT_ID: "not-a-guid" }), /tenant GUID/);
});

test("HTTP callback creates a revocable cookie session and logout invalidates it", async () => {
  const store = new MemoryStore();
  const oidc = {
    beginLogin: async () => ({ location: "https://identity.example/authorize", state: "state-cookie" }),
    completeLogin: async (_code: string, state: string, cookieState: string) => {
      assert.equal(state, "state-cookie"); assert.equal(cookieState, state);
      return { issuer, subject: "s", stableSubject: "account", displayName: "User" };
    },
    logoutUrl: async () => undefined,
  };
  const server = createWebShellServer({ config, store, oidc, now: () => 10_000 });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const login = await fetch(`${base}/auth/login`, { redirect: "manual" });
    assert.equal(login.status, 302);
    assert.match(login.headers.get("set-cookie") ?? "", /nemo_oidc_state=state-cookie/);
    const callback = await fetch(`${base}/auth/callback?code=one-time&state=state-cookie`, { headers: { cookie: "nemo_oidc_state=state-cookie" }, redirect: "manual" });
    assert.equal(callback.status, 303);
    const sessionCookieValue = callback.headers.getSetCookie().find((value) => value.startsWith("nemo_web_session="));
    assert(sessionCookieValue);
    const rawSession = decodeURIComponent(sessionCookieValue.split(";")[0]!.split("=").slice(1).join("="));
    const api = await fetch(`${base}/api/nemos`, { headers: { cookie: `nemo_web_session=${encodeURIComponent(rawSession)}` } });
    assert.equal(api.status, 200);
    const logout = await fetch(`${base}/auth/logout`, { method: "POST", headers: { origin: config.publicOrigin.origin, cookie: `nemo_web_session=${encodeURIComponent(rawSession)}` }, redirect: "manual" });
    assert.equal(logout.status, 303);
    const afterLogout = await fetch(`${base}/api/nemos`, { headers: { cookie: `nemo_web_session=${encodeURIComponent(rawSession)}` } });
    assert.equal(afterLogout.status, 401);
  } finally { server.close(); }
});

test("Entra rejects a tenant mismatch and resolves group overage only through fixed Graph origin", async () => {
  const entraConfig: Config = { ...config, provider: "entra", entraTenantId: "tenant-a", requiredGroups: ["allowed-group"] };
  const store = new MemoryStore();
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const resolver = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "graph-key", alg: "RS256", use: "sig" }] });
  const discovery = { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys` };
  let graphPage: Record<string, unknown> = { value: [{ id: "allowed-group" }] };
  let tokenTenant = "tenant-a";
  let graphRequests = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith(".well-known/openid-configuration")) return Response.json(discovery);
    if (url.pathname.endsWith("/token")) {
      const idToken = await new SignJWT({ nonce: "nonce-1", tid: tokenTenant, oid: "01234567-89ab-4cde-8fab-0123456789ab", hasgroups: true, _claim_names: { groups: "src1" }, _claim_sources: { src1: { endpoint: "https://attacker.invalid/steal" } } }).setProtectedHeader({ alg: "RS256", kid: "graph-key" }).setIssuer(issuer).setAudience("client-id").setSubject("entra-sub").setIssuedAt().setExpirationTime("5m").sign(privateKey);
      const graphToken = await new SignJWT({ tid: tokenTenant, oid: "01234567-89ab-4cde-8fab-0123456789ab" }).setProtectedHeader({ alg: "RS256", kid: "graph-key" }).setIssuer("https://login.microsoftonline.com/tenant-a/v2.0").setAudience("https://graph.microsoft.com").setSubject("graph-user").setIssuedAt().setExpirationTime("5m").sign(privateKey);
      return Response.json({ id_token: idToken, access_token: graphToken });
    }
    if (url.hostname === "graph.microsoft.com") { graphRequests++; return Response.json(graphPage); }
    throw new Error("untrusted claim-source URL was requested");
  };
  const oidc = new OidcService(entraConfig, store, { fetcher, keyResolver: () => resolver });
  await store.saveTransaction(tokenHash("state-1"), { nonce: "nonce-1", verifier: "verifier", expiresAt: Date.now() + 10_000 });
  const result = await oidc.completeLogin("code", "state-1", "state-1");
  assert.equal(result.stableSubject, "01234567-89ab-4cde-8fab-0123456789ab|tenant-a");
  assert.equal(graphRequests, 1);
  tokenTenant = "tenant-b";
  await store.saveTransaction(tokenHash("state-2"), { nonce: "nonce-1", verifier: "verifier", expiresAt: Date.now() + 10_000 });
  await assert.rejects(oidc.completeLogin("code", "state-2", "state-2"), /tenant or object ID did not match/);
  assert.equal(graphRequests, 1);
  tokenTenant = "tenant-a";
  graphPage = { value: [], "@odata.nextLink": "https://attacker.invalid/next" };
  await store.saveTransaction(tokenHash("state-3"), { nonce: "nonce-1", verifier: "verifier", expiresAt: Date.now() + 10_000 });
  await assert.rejects(oidc.completeLogin("code", "state-3", "state-3"), /escaped the fixed Microsoft Graph origin/);
  assert.equal(graphRequests, 2);
});

test("landing page uses a restrictive CSP and owner-scoped Nemo list", async () => {
  const app = await serve();
  try {
    const response = await fetch(app.origin, { headers: { cookie: sessionCookie } });
    const csp = response.headers.get("content-security-policy") ?? "";
    assert.equal(response.status, 200);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-eval/);
    app.store.nemos.set("mine", { id: "mine", ownerSub: "account-1", label: "Mine", overlayOrigin: "https://100.100.1.2", online: true });
    app.store.nemos.set("other", { id: "other", ownerSub: "someone-else", label: "Other", overlayOrigin: "https://100.100.1.3", online: true });
    const listed = await fetch(`${app.origin}/api/nemos`, { headers: { cookie: sessionCookie } });
    const body = await listed.json() as { nemos: Array<{ id: string }> };
    assert.deepEqual(body.nemos.map((nemo) => nemo.id), ["mine"]);
    const script = await fetch(`${app.origin}/app.js`);
    const js = await script.text();
    assert.match(js, /registerPasskey/);
    assert.doesNotMatch(js, /indexedDB|localStorage|sessionStorage/);
    assert.match(js, /serviceWorker\.register\('\/sw\.js'/);
    assert.doesNotMatch(js, /localStorage/);
    const worker = await fetch(`${app.origin}/sw.js`);
    assert.equal(worker.status, 200);
    assert.equal(worker.headers.get("service-worker-allowed"), "/");
    assert.match(await worker.text(), /requestPageSessionCredential/);
    const signer = await fetch(`${app.origin}/browser-client.js`);
    assert.equal(signer.status, 200);
  } finally { app.server.close(); }
});

test("paired dashboard injects its page-memory session responder before app scripts", async () => {
  const app = await serve(async () => new Response("<!doctype html><html><head><script nonce=\"abc123\" src=\"/dashboard-client.js\"></script></head><body></body></html>", {
    headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'self'; script-src 'self' 'nonce-abc123'" },
  }));
  app.store.nemos.set("mine", { id: "mine", ownerSub: "account-1", label: "Mine", overlayOrigin: "https://100.100.1.2", online: true });
  try {
    const response = await fetch(`${app.origin}/n/mine/`, { headers: { cookie: sessionCookie, "x-nemo-remote-session": "S".repeat(43) } });
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.ok(html.indexOf("__nemoRemoteSessionCredential") < html.indexOf("/nemo-client.js?nemo=mine"));
    assert.ok(html.indexOf("/nemo-client.js?nemo=mine") < html.indexOf("/n/mine/dashboard-client.js"));
    assert.match(html, /nonce="abc123"/);
    const script = await fetch(`${app.origin}/nemo-client.js`);
    const javascript = await script.text();
    assert.equal(script.status, 200);
    assert.match(javascript, /X-Nemo-Remote-Session/);
    assert.match(javascript, /parseSseStream/);
    assert.doesNotMatch(javascript, /indexedDB|localStorage|sessionStorage/);
  } finally { app.server.close(); }
});

test("enrollment and WebAuthn pairing use the account namespace and call the selected overlay node", async () => {
  const app = await serve();
  const node: HeadscaleNode = { id: "17", name: "desktop-one", online: true, ipAddresses: ["100.100.1.2"] };
  const headscale = { ensureUser: async (name: string) => { assert.match(name, /^u-[0-9a-f]{16}$/); return { id: "9" }; }, createPreAuthKey: async () => "secret", listNodes: async () => [node] };
  let pairedUrl = "";
  let pairedBody: Record<string, unknown> | null = null;
  app.server.close();
  const server = createWebShellServer({ config, store: app.store, headscale, fetcher: async (input, init) => {
    pairedUrl = String(input); pairedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ sas: "ABC123", deviceId: "device-9" });
  }, now: () => 1_000 });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address !== "string");
  try {
    const enrolled = await fetch(`http://127.0.0.1:${address.port}/api/enrolled-nemos`, { headers: { cookie: sessionCookie } });
    assert.equal(enrolled.status, 200);
    assert.deepEqual(await enrolled.json(), { nodes: [{ id: "17", label: "desktop-one", online: true }] });
    const enrollment = await fetch(`http://127.0.0.1:${address.port}/api/enrollment-keys`, { method: "POST", headers: { cookie: sessionCookie, origin: config.publicOrigin.origin } });
    assert.equal(enrollment.status, 201);
    assert.deepEqual(await enrollment.json(), { username: headscaleUser(issuer, "account-1"), key: "secret", expiresAt: new Date(301_000).toISOString(), reusable: false, tags: ["tag:nemo-node"] });
    const passkey = { credentialId: "A".repeat(43), cosePublicKey: "pQECAyYgASFYIQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
    const unowned = await fetch(`http://127.0.0.1:${address.port}/api/pairings`, { method: "POST", headers: { cookie: sessionCookie, origin: config.publicOrigin.origin, "content-type": "application/json" }, body: JSON.stringify({ nodeId: "somebody-elses-node", pairingCode: "ABC23456", deviceLabel: "Phone", ...passkey }) });
    assert.equal(unowned.status, 404);
    const response = await fetch(`http://127.0.0.1:${address.port}/api/pairings`, { method: "POST", headers: { cookie: sessionCookie, origin: config.publicOrigin.origin, "content-type": "application/json" }, body: JSON.stringify({ nodeId: "17", pairingCode: "ABC23456", deviceLabel: "Phone", ...passkey }) });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { nemoId: "17", deviceId: "device-9", ownerSub: "account-1", sas: "ABC123" });
    assert.equal(pairedUrl, "http://100.100.1.2:443/api/remote/pair");
    assert.deepEqual(pairedBody, { pairingCode: "ABC23456", ownerSub: "account-1", deviceLabel: "Phone", ...passkey });
    assert.deepEqual((await app.store.getNemo("17"))?.credentialIds, [passkey.credentialId]);
    assert.equal((await app.store.listNemos("account-1")).length, 1);
  } finally { server.close(); }
});

test("passkey session challenge and open bind the credential to the owner and return the session header", async () => {
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const app = await serve(async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(input), headers: new Headers(init?.headers), body });
    if (String(input).endsWith("/api/remote/session/challenge")) return Response.json({ challengeId: "challenge-1", challenge: "A".repeat(43) });
    return new Response("{}", { headers: { "x-nemo-remote-session": "S".repeat(43) } });
  });
  app.store.nemos.set("mine", { id: "mine", ownerSub: "account-1", label: "Mine", overlayOrigin: "https://100.100.1.2", online: true, credentialIds: ["C".repeat(43)] });
  try {
      const challenge = await fetch(`${app.origin}/api/remote/session/challenge`, { method: "POST", headers: { cookie: sessionCookie, origin: config.publicOrigin.origin, "content-type": "application/json" }, body: JSON.stringify({ nemoId: "mine" }) });
    assert.equal(challenge.status, 200);
    const challengeBody = await challenge.json() as { challengeId: string; publicKey: Record<string, unknown> };
    assert.equal(challengeBody.challengeId, "challenge-1");
    assert.deepEqual(challengeBody.publicKey, { challenge: "A".repeat(43), rpId: "nemo.example", userVerification: "required", allowCredentials: [{ type: "public-key", id: "C".repeat(43) }] });
    const assertion = { authenticatorData: "A".repeat(43), clientDataJSON: "B".repeat(43), signature: "D".repeat(43) };
    const opened = await fetch(`${app.origin}/api/remote/session/open`, { method: "POST", headers: { cookie: sessionCookie, origin: config.publicOrigin.origin, "content-type": "application/json" }, body: JSON.stringify({ nemoId: "mine", challengeId: "challenge-1", credential_id: "C".repeat(43), ...assertion }) });
    assert.equal(opened.status, 200);
    assert.deepEqual(await opened.json(), { ok: true });
    assert.equal(opened.headers.get("x-nemo-remote-session"), "S".repeat(43));
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.headers.get("x-nemo-owner-sub"), "account-1");
    assert.deepEqual(calls[0]?.body.credential_ids, ["C".repeat(43)]);
    assert.equal(calls[1]?.headers.get("x-nemo-owner-sub"), "account-1");
    assert.equal(calls[1]?.body.challengeId, "challenge-1");
    const wrongOwner = await fetch(`${app.origin}/api/remote/session/challenge`, { method: "POST", headers: { cookie: sessionCookie, origin: config.publicOrigin.origin, "content-type": "application/json" }, body: JSON.stringify({ nemoId: "other" }) });
    assert.equal(wrongOwner.status, 403);
  } finally { app.server.close(); }
});

test("WebAuthn client builds required-verification registration and assertion data from COSE attestation", async () => {
  const cose = Uint8Array.from([0xa1, 0x01, 0x02]);
  const authData = new Uint8Array(55 + 1 + cose.length); authData[32] = 0x40; authData[53] = 0; authData[54] = 1; authData[55] = 7; authData.set(cose, 56);
  const encoded = Uint8Array.from([0xa1, 0x68, ...new TextEncoder().encode("authData"), 0x58, authData.length, ...authData]);
  assert.deepEqual(coseFromAttestation(encoded), cose);
  let createdOptions: CredentialCreationOptions | undefined;
  const registered = await registerPasskey("Phone", "nemo.example", { create: async options => {
    createdOptions = options;
    return { rawId: Uint8Array.from([7]).buffer, response: { attestationObject: encoded.buffer } } as unknown as Credential;
  } });
  assert.ok(createdOptions);
  assert.ok(createdOptions.publicKey);
  assert.equal((createdOptions.publicKey as PublicKeyCredentialCreationOptions).rp.id, "nemo.example");
  assert.equal((createdOptions.publicKey as PublicKeyCredentialCreationOptions).authenticatorSelection?.userVerification, "required");
  assert.equal((createdOptions.publicKey as PublicKeyCredentialCreationOptions).attestation, "none");
  assert.equal(registered.cosePublicKey, "oQEC");
  assert.equal(registered.credentialId, "Bw");
  const options = publicKeyRequestOptions({ challenge: "A".repeat(43), allowCredentials: [{ id: registered.credentialId }] }, "nemo.example");
  assert.equal(options.userVerification, "required"); assert.equal(options.rpId, "nemo.example"); assert.equal(options.allowCredentials?.length, 1);
});

test("passkey session-open requests a fresh assertion and holds the returned credential only in module memory", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const rawId = Uint8Array.from({ length: 32 }, () => 4).buffer;
  const assertion = { rawId, response: { authenticatorData: Uint8Array.from([1]).buffer, clientDataJSON: Uint8Array.from([2]).buffer, signature: Uint8Array.from([3]).buffer } } as unknown as PublicKeyCredential;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); const body = JSON.parse(String(init?.body)) as Record<string, unknown>; calls.push({ url, body });
    if (url.endsWith("challenge")) return Response.json({ challengeId: "challenge-9", publicKey: { challenge: "A".repeat(43), rpId: "nemo.example", allowCredentials: [{ id: "C".repeat(43) }] } });
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "x-nemo-remote-session": "R".repeat(43) } });
  };
  const credential = await openPasskeySession("nemo-9", fetcher, { get: async options => {
    assert.ok(options?.publicKey);
    const publicKey = options.publicKey as PublicKeyCredentialRequestOptions;
    assert.equal(publicKey.userVerification, "required"); assert.equal(publicKey.rpId, "nemo.example"); return assertion;
  } });
  assert.equal(credential, "R".repeat(43));
  assert.equal(calls[0]?.url, "/api/remote/session/challenge");
  assert.equal(calls[0]?.body.nemoId, "nemo-9");
  assert.equal(calls[1]?.url, "/api/remote/session/open");
  assert.equal(calls[1]?.body.challengeId, "challenge-9");
  assert.equal(calls[1]?.body.credential_id, Buffer.from(rawId).toString("base64url"));
});

test("Add device approval obtains a fresh assertion explicitly naming new_device_id", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); const body = JSON.parse(String(init?.body)) as Record<string, unknown>; calls.push({ url, body });
    return url.endsWith("challenge") ? Response.json({ challengeId: "approval-5", publicKey: { challenge: "D".repeat(43), rpId: "nemo.example" } }) : Response.json({ ok: true });
  };
  await approvePairedDevice("new-device-5", fetcher, { get: async options => {
    assert.ok(options?.publicKey);
    assert.equal((options.publicKey as PublicKeyCredentialRequestOptions).userVerification, "required"); return { rawId: new Uint8Array(32).buffer,
      response: { authenticatorData: new Uint8Array([1]).buffer, clientDataJSON: new Uint8Array([2]).buffer, signature: new Uint8Array([3]).buffer } } as unknown as PublicKeyCredential;
  } });
  assert.equal(calls[0]?.url, "/api/remote/pair/approve/challenge"); assert.equal(calls[0]?.body.new_device_id, "new-device-5");
  assert.equal(calls[1]?.url, "/api/remote/pair/approve"); assert.equal(calls[1]?.body.new_device_id, "new-device-5"); assert.equal(calls[1]?.body.challengeId, "approval-5");
});

test("proxy returns 403 for another owner's Nemo and streams same-owner SSE with signed headers", async () => {
  let forwarded: Headers | undefined;
  const app = await serve(async (_input, init) => {
    forwarded = new Headers(init?.headers);
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("data: ready\n\n")); controller.close(); } }), { headers: { "content-type": "text/event-stream" } });
  });
  app.store.nemos.set("foreign", { id: "foreign", ownerSub: "other", label: "Foreign", overlayOrigin: "https://100.100.1.3", online: true });
  app.store.nemos.set("mine", { id: "mine", ownerSub: "account-1", label: "Mine", overlayOrigin: "https://100.100.1.2", online: true });
  try {
    const denied = await fetch(`${app.origin}/n/foreign/`, { headers: { cookie: sessionCookie } });
    assert.equal(denied.status, 403);
    const response = await fetch(`${app.origin}/n/mine/events?keep=1`, { headers: { cookie: sessionCookie, "x-nemo-remote-session": "P".repeat(43), "x-nemo-device-id": "device-1", "x-nemo-timestamp": "1", "x-nemo-nonce": "nonce", "x-nemo-signature": "sig", "x-nemo-bridge-token": "browser-forgery", "x-nemo-owner-sub": "forged" } });
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    assert.equal(await response.text(), "data: ready\n\n");
    assert.equal(forwarded?.get("x-nemo-device-id"), "device-1");
    assert.equal(forwarded?.get("x-nemo-signature"), "sig");
    assert.equal(forwarded?.get("x-nemo-owner-sub"), "account-1");
    assert.equal(forwarded?.get("x-nemo-remote-session"), "P".repeat(43));
    assert.equal(forwarded?.get("x-nemo-bridge-token"), null);
    assert.equal(forwarded?.get("cookie"), null);
  } finally { app.server.close(); }
});

test("proxy refuses stored non-overlay targets before making an upstream request", async () => {
  let requests = 0;
  const app = await serve(async () => { requests++; return new Response("unexpected"); });
  app.store.nemos.set("evil", { id: "evil", ownerSub: "account-1", label: "Evil", overlayOrigin: "https://evil.ts.net", online: true });
  try {
    const response = await fetch(`${app.origin}/n/evil/`, { headers: { cookie: sessionCookie } });
    assert.equal(response.status, 409);
    assert.equal(requests, 0);
  } finally { app.server.close(); }
});

test("proxy failure logs omit query strings and request secrets", async () => {
  const app = await serve(async () => { throw new Error("upstream failed"); });
  app.store.nemos.set("mine", { id: "mine", ownerSub: "account-1", label: "Mine", overlayOrigin: "https://100.100.1.2", online: true });
  const logs: string[] = [];
  const original = console.error;
  console.error = (message?: unknown) => logs.push(String(message));
  try {
    await fetch(`${app.origin}/n/mine/api/state?access_token=secret-query-value`, { headers: { cookie: sessionCookie, "x-nemo-remote-session": "L".repeat(43) } });
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0]!, /secret-query-value|access_token/);
    assert.match(logs[0]!, /"route":"\/n\/:id\/\*"/);
  } finally { console.error = original; app.server.close(); }
});

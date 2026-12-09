import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import type { AgentStore } from "./store.js";
import { verifyWebAuthnAssertion, type WebAuthnAssertion } from "./webauthn.js";

export interface RemoteIngressHandle { readonly url: string; readonly bridgeToken: string; }
export type RemoteDecision = { ok: true; deviceId: string; ownerSub: string; label: string } | { ok: false; status: 401 | 403 | 429; reason: string };

const REMOTE_CHALLENGE_TTL_MS = 60_000;
const REMOTE_SESSION_IDLE_MS = 30 * 60_000;
const REMOTE_SESSION_ABSOLUTE_MS = 8 * 60 * 60_000;

interface PendingChallenge { challenge: string; deviceIds: string[]; ownerSub: string; purpose: "session" | "approval"; newDeviceId?: string; expiresAt: number; }
interface RemoteSession { deviceId: string; ownerSub: string; label: string; token: Buffer; createdAt: number; lastActivity: number; requestsStarted: number; requests: number; }

/** Holds one-use WebAuthn challenges and short-lived session credentials only in process memory. */
export class RemoteSessionAuth {
  private readonly challenges = new Map<string, PendingChallenge>();
  private readonly sessions = new Map<string, RemoteSession>();
  private readonly rates = new Map<string, { startedAt: number; count: number }>();
  constructor(private readonly store: AgentStore, private readonly hubOrigin: () => Promise<string>, private readonly now: () => number = Date.now,
    private readonly random: (size: number) => Buffer = randomBytes) {}

  /** Issues a one-use WebAuthn challenge for the supplied owner's stored credentials. */
  issueChallenge(ownerSub: string | undefined, credentialIds: unknown): { ok: true; challengeId: string; challenge: string; credentialIds: string[]; expiresAt: number } | { ok: false; status: 401 | 403 | 429; reason: string } {
    this.prune();
    if (typeof ownerSub !== "string" || !ownerSub) return { ok: false, status: 403, reason: "principal-mismatch" };
    if (!Array.isArray(credentialIds) || credentialIds.length < 1 || credentialIds.length > 64
      || credentialIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,2048}$/.test(id))) return { ok: false, status: 401, reason: "unknown-credential" };
    if ((credentialIds as string[]).some(id => !this.store.getRemoteDeviceByCredential(ownerSub, id) && this.store.getRemoteDeviceByCredentialId(id))) {
      return { ok: false, status: 403, reason: "principal-mismatch" };
    }
    const matched = [...new Set(credentialIds as string[])].filter(id => this.store.getRemoteDeviceByCredential(ownerSub, id));
    if (!matched.length) return { ok: false, status: 401, reason: "unknown-credential" };
    if (!this.admitChallenge(ownerSub) || this.challenges.size >= 1024) return { ok: false, status: 429, reason: "challenge-rate-limit" };
    const challenge = this.random(32).toString("base64url");
    const challengeId = this.random(24).toString("base64url");
    const expiresAt = this.now() + REMOTE_CHALLENGE_TTL_MS;
    this.challenges.set(challengeId, { challenge, deviceIds: matched.map(id => this.store.getRemoteDeviceByCredential(ownerSub, id)!.deviceId), ownerSub, purpose: "session", expiresAt });
    return { ok: true, challengeId, challenge, credentialIds: matched, expiresAt };
  }

  /** Verifies and consumes a challenge before updating credential state and issuing an in-memory session token. */
  async openSession(ownerSub: string | undefined, challengeId: unknown, assertion: WebAuthnAssertion): Promise<RemoteDecision & { sessionToken?: string }> {
    const id = typeof challengeId === "string" ? challengeId : "";
    const pending = this.challenges.get(id);
    if (pending) this.challenges.delete(id);
    const device = typeof ownerSub === "string" ? this.store.getRemoteDeviceByCredential(ownerSub, assertion?.credentialId) : undefined;
    if (!device && typeof assertion?.credentialId === "string" && this.store.getRemoteDeviceByCredentialId(assertion.credentialId)) {
      return { ok: false, status: 403, reason: "principal-mismatch" };
    }
    if (!device || !pending || pending.purpose !== "session" || !pending.deviceIds.includes(device.deviceId) || pending.ownerSub !== device.ownerSub || pending.expiresAt <= this.now()) {
      return { ok: false, status: 401, reason: "challenge-invalid" };
    }
    try { await this.verifyAndUpdate(device, assertion, pending.challenge); }
    catch { return { ok: false, status: 401, reason: "webauthn-invalid" }; }
    const token = this.random(32);
    this.sessions.set(device.deviceId, { deviceId: device.deviceId, ownerSub: device.ownerSub, label: device.label, token, createdAt: this.now(), lastActivity: this.now(), requestsStarted: this.now(), requests: 0 });
    return { ok: true, deviceId: device.deviceId, ownerSub: device.ownerSub, label: device.label, sessionToken: token.toString("base64url") };
  }

  /** Issues a one-use passkey challenge bound to the approving device and requested new device ID. */
  issueApprovalChallenge(deviceId: string, newDeviceId: string, newOwnerSub: string): { ok: true; challengeId: string; challenge: string; credentialId: string; expiresAt: number } | { ok: false; status: 401 | 403 | 429; reason: string } {
    this.prune();
    const device = this.store.getRemoteDevice(deviceId);
    if (!device || !device.credentialId) return { ok: false, status: 401, reason: "unknown-device" };
    if (device.ownerSub !== newOwnerSub) return { ok: false, status: 403, reason: "principal-mismatch" };
    if (!this.admitChallenge(deviceId) || this.challenges.size >= 1024) return { ok: false, status: 429, reason: "challenge-rate-limit" };
    const challenge = this.random(32).toString("base64url");
    const challengeId = this.random(24).toString("base64url");
    const expiresAt = this.now() + REMOTE_CHALLENGE_TTL_MS;
    this.challenges.set(challengeId, { challenge, deviceIds: [deviceId], ownerSub: device.ownerSub, purpose: "approval", newDeviceId, expiresAt });
    return { ok: true, challengeId, challenge, credentialId: device.credentialId, expiresAt };
  }

  /** Verifies a fresh assertion for a same-owner approval request before allowing device persistence. */
  async approveDevice(deviceId: string, newDeviceId: string, newOwnerSub: string, challengeId: unknown, assertion: WebAuthnAssertion): Promise<{ ok: boolean; status: 400 | 401 | 403; reason: string } | { ok: true }> {
    const id = typeof challengeId === "string" ? challengeId : "";
    const pending = this.challenges.get(id);
    if (pending) this.challenges.delete(id);
    const device = this.store.getRemoteDevice(deviceId);
    if (!device || !pending || pending.purpose !== "approval" || !pending.deviceIds.includes(deviceId) || pending.newDeviceId !== newDeviceId || pending.expiresAt <= this.now()) {
      return { ok: false, status: 401, reason: "challenge-invalid" };
    }
    if (pending.ownerSub !== device.ownerSub || newOwnerSub !== device.ownerSub) return { ok: false, status: 403, reason: "principal-mismatch" };
    try { await this.verifyAndUpdate(device, assertion, pending.challenge); }
    catch { return { ok: false, status: 401, reason: "webauthn-invalid" }; }
    return { ok: true };
  }

  /** Validates a session credential in constant time and refreshes its idle expiry. */
  authorize(sessionToken: string | undefined, ownerHeader?: string): RemoteDecision {
    this.expire();
    this.prune();
    const incoming = decodeSessionToken(sessionToken);
    let matched: RemoteSession | undefined;
    for (const session of this.sessions.values()) if (timingSafeEqual(incoming, session.token)) matched = session;
    if (!matched) return { ok: false, status: 401, reason: "session-invalid" };
    if (ownerHeader !== undefined && ownerHeader !== matched.ownerSub) return { ok: false, status: 403, reason: "principal-mismatch" };
    const now = this.now();
    if (now - matched.requestsStarted >= 60_000) { matched.requestsStarted = now; matched.requests = 0; }
    if (++matched.requests > 600) return { ok: false, status: 429, reason: "rate-limit" };
    matched.lastActivity = now;
    return { ok: true, deviceId: matched.deviceId, ownerSub: matched.ownerSub, label: matched.label };
  }

  active(deviceId: string): boolean { this.expire(); this.prune(); return this.sessions.has(deviceId); }
  revoke(deviceId?: string): void { if (deviceId) this.sessions.delete(deviceId); else this.sessions.clear(); }
  clear(): void { this.challenges.clear(); this.sessions.clear(); this.rates.clear(); }
  expire(): string[] {
    const now = this.now(); const expired: string[] = [];
    for (const [deviceId, session] of this.sessions) {
      if (now - session.lastActivity >= REMOTE_SESSION_IDLE_MS || now - session.createdAt >= REMOTE_SESSION_ABSOLUTE_MS) {
        this.sessions.delete(deviceId); expired.push(deviceId);
      }
    }
    return expired;
  }

  private async verifyAndUpdate(device: NonNullable<ReturnType<AgentStore["getRemoteDevice"]>>, assertion: WebAuthnAssertion, challenge: string): Promise<void> {
    const origin = await this.hubOrigin();
    const result = verifyWebAuthnAssertion(assertion, { credentialId: device.credentialId, publicKey: device.publicKey, signCount: device.signCount }, challenge, origin);
    if (result.signCount !== 0) this.store.updateRemoteDeviceSignCount(device.deviceId, result.signCount);
  }
  private admitChallenge(rateKey: string): boolean {
    const now = this.now();
    let bucket = this.rates.get(rateKey);
    if (!bucket) { if (this.rates.size >= 1024) return false; bucket = { startedAt: now, count: 0 }; this.rates.set(rateKey, bucket); }
    if (now - bucket.startedAt >= 60_000) { bucket.startedAt = now; bucket.count = 0; }
    return ++bucket.count <= 10;
  }
  private prune(): void {
    const now = this.now();
    for (const [challenge, pending] of this.challenges) if (pending.expiresAt <= now) this.challenges.delete(challenge);
    for (const [deviceId, rate] of this.rates) if (now - rate.startedAt >= 60_000) this.rates.delete(deviceId);
  }
}

/** Owns the ephemeral loopback bridge; callers dispatch only requests accepted by core authorization. */
export class RemoteIngressListener {
  private readonly server: Server;
  private readonly sockets = new Map<Socket, string>();
  private readonly streamDevices = new Map<Socket, string>();
  private readonly activeStreams = new Map<string, number>();
  private readonly lastActivity = new Map<string, number>();
  private readonly expiryTimer: ReturnType<typeof setInterval>;
  private address: string | null = null;
  readonly bridgeToken = randomBytes(32).toString("base64url");
  private readonly security: RemoteAccessAudit;
  constructor(store: AgentStore,
    private readonly dispatch: (request: IncomingMessage, response: ServerResponse, principal: Extract<RemoteDecision, { ok: true }>, body: Buffer) => void,
    private readonly pairDispatch?: (body: unknown) => { status: number; body: unknown } | undefined,
    private readonly sessions = new RemoteSessionAuth(store, async () => "https://nemo.praxisnow.cc")) {
    this.security = new RemoteAccessAudit(store);
    this.expiryTimer = setInterval(() => { for (const deviceId of this.sessions.expire()) this.disconnect(deviceId); }, 15_000);
    this.expiryTimer.unref();
    this.server = createServer((request, response) => { void this.handleRequest(request, response); });
    this.server.on("connection", socket => { this.sockets.set(socket, ""); socket.once("close", () => {
      this.sockets.delete(socket);
      const deviceId = this.streamDevices.get(socket);
      if (deviceId) { const count = (this.activeStreams.get(deviceId) ?? 1) - 1; if (count > 0) this.activeStreams.set(deviceId, count); else this.activeStreams.delete(deviceId); this.streamDevices.delete(socket); }
    }); });
  }
  get handle(): RemoteIngressHandle { if (!this.address) throw new Error("Remote ingress is not listening."); return { url: this.address, bridgeToken: this.bridgeToken }; }
  async listen(): Promise<RemoteIngressHandle> {
    if (this.address) return this.handle;
    await new Promise<void>((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", () => { this.server.off("error", reject); resolve(); }); });
    const addr = this.server.address(); if (!addr || typeof addr === "string") throw new Error("Remote ingress did not bind a TCP port.");
    this.address = `http://127.0.0.1:${addr.port}`; return this.handle;
  }
  disconnect(deviceId?: string): void { for (const [socket, id] of this.sockets) if (!deviceId || id === deviceId) socket.destroy(); }
  activeSessions(): Array<{ deviceId: string; label: string; active: boolean; lastActivity: number }> {
    const now = Date.now();
    for (const [deviceId, lastActivity] of this.lastActivity) if (now - lastActivity >= 60_000 && (this.activeStreams.get(deviceId) ?? 0) === 0) this.lastActivity.delete(deviceId);
    return [...this.lastActivity.entries()].filter(([deviceId, last]) => now - last < 60_000 || (this.activeStreams.get(deviceId) ?? 0) > 0).map(([deviceId, lastActivity]) => {
      const device = this.security.device(deviceId);
      return { deviceId, label: device?.label ?? "Remote device", active: (this.activeStreams.get(deviceId) ?? 0) > 0, lastActivity };
    });
  }
  async close(): Promise<void> { clearInterval(this.expiryTimer); this.sessions.clear(); this.disconnect(); if (!this.server.listening) return; await new Promise<void>(resolve => this.server.close(() => resolve())); this.address = null; }
  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []; let size = 0;
    try {
      for await (const chunk of request) { const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += bytes.length; if (size > 256 * 1024) { response.writeHead(413).end(); return; } chunks.push(bytes); }
      const body = Buffer.concat(chunks);
      const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
      // The overlay hub enrolls a passkey before a Nemo session credential exists; keep this bridge-only route exact.
      if (request.method === "POST" && request.url === "/api/remote/pair" && headers["x-nemo-bridge-token"] === this.bridgeToken) {
        if (body.length > 16 * 1024) { response.writeHead(413).end(); return; }
        let payload: unknown;
        try { payload = JSON.parse(body.toString("utf8")) as unknown; } catch { response.writeHead(400).end(); return; }
        const result = this.pairDispatch?.(payload);
        if (!result) { response.writeHead(404).end(); return; }
        response.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify(result.body));
        return;
      }
      const pathAndQuery = request.url ?? "/";
      // Session bootstrap requires the per-run bridge token; WebAuthn completion is checked before any credential-table write.
      if (request.method === "POST" && pathAndQuery === "/api/remote/session/challenge") {
        if (headers["x-nemo-bridge-token"] !== this.bridgeToken) { this.reply(response, 401, { error: "bridge-token" }); return; }
        let payload: unknown;
        try { payload = JSON.parse(body.toString("utf8")) as unknown; } catch { this.reply(response, 400, { error: "challenge-invalid" }); return; }
        if (!isRecord(payload)) { this.reply(response, 400, { error: "challenge-invalid" }); return; }
        const result = this.sessions.issueChallenge(headers["x-nemo-owner-sub"], payload.credential_ids);
        this.reply(response, result.ok ? 200 : result.status, result.ok
          ? { challengeId: result.challengeId, challenge: result.challenge, expiresAt: result.expiresAt }
          : { error: result.reason }); return;
      }
      if (request.method === "POST" && pathAndQuery === "/api/remote/session/open") {
        if (headers["x-nemo-bridge-token"] !== this.bridgeToken) { this.reply(response, 401, { error: "bridge-token" }); return; }
        let payload: unknown;
        try { payload = JSON.parse(body.toString("utf8")) as unknown; } catch { this.reply(response, 400, { error: "assertion-invalid" }); return; }
        if (!isRecord(payload)) { this.reply(response, 400, { error: "assertion-invalid" }); return; }
        const assertion = webAuthnAssertionFromWire(payload);
        if (!assertion || typeof payload.challengeId !== "string") { this.reply(response, 400, { error: "assertion-invalid" }); return; }
        const result = await this.sessions.openSession(headers["x-nemo-owner-sub"], payload.challengeId, assertion);
        if (!result.ok) { this.reply(response, result.status, { error: result.reason }); return; }
        this.disconnect(result.deviceId);
        this.lastActivity.set(result.deviceId, Date.now());
        this.storeAudit("POST", pathAndQuery, result, "", "session-open");
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "x-nemo-remote-session": result.sessionToken! });
        response.end(JSON.stringify({ sessionToken: result.sessionToken, expiresInMs: REMOTE_SESSION_IDLE_MS, absoluteExpiresInMs: REMOTE_SESSION_ABSOLUTE_MS })); return;
      }
      if (headers["x-nemo-bridge-token"] !== this.bridgeToken) { this.reply(response, 401, { error: "bridge-token" }); return; }
      for (const expiredDeviceId of this.sessions.expire()) this.disconnect(expiredDeviceId);
      const result = this.sessions.authorize(headers["x-nemo-remote-session"], headers["x-nemo-owner-sub"]);
      if (!result.ok) { response.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify({ error: result.reason })); return; }
      const pathname = new URL(pathAndQuery, "http://localhost").pathname;
      if (isDesktopOnlyRoute(request.method ?? "GET", pathname)) {
        this.storeAudit(request.method ?? "GET", pathAndQuery, result, "desktop-only", "rejected");
        this.reply(response, 403, { error: "desktop-only" }); return;
      }
      this.storeAudit(request.method ?? "GET", pathAndQuery, result, "", "authorized");
      this.lastActivity.set(result.deviceId, Date.now());
      if (pathname === "/events") {
        this.streamDevices.set(request.socket, result.deviceId);
        this.activeStreams.set(result.deviceId, (this.activeStreams.get(result.deviceId) ?? 0) + 1);
      }
      for (const [socket, id] of this.sockets) if (socket === request.socket) this.sockets.set(socket, result.deviceId);
      const replay = Object.assign(Readable.from([body]), { method: request.method, url: request.url, headers: request.headers }) as IncomingMessage;
      replay.headers.host = "remote-ingress";
      replay.headers["x-nemo-remote-device-id"] = result.deviceId;
      replay.headers["x-nemo-remote-owner-sub"] = result.ownerSub;
      this.dispatch(replay, response, result, body);
    } catch { if (!response.headersSent) response.writeHead(400).end(); else response.destroy(); }
  }
  revokeSession(deviceId: string): void { this.sessions.revoke(deviceId); this.lastActivity.delete(deviceId); this.disconnect(deviceId); }
  revokeAllSessions(): void { this.sessions.revoke(); this.lastActivity.clear(); this.disconnect(); }
  issuePairApprovalChallenge(deviceId: string, newDeviceId: string, newOwnerSub: string) { return this.sessions.issueApprovalChallenge(deviceId, newDeviceId, newOwnerSub); }
  approvePairedDevice(deviceId: string, newDeviceId: string, newOwnerSub: string, challengeId: unknown, assertion: WebAuthnAssertion) {
    return this.sessions.approveDevice(deviceId, newDeviceId, newOwnerSub, challengeId, assertion);
  }
  private storeAudit(method: string, pathnameAndQuery: string, principal: Extract<RemoteDecision, { ok: true }>, detail: string, outcome: string): void {
    this.security.recordAuthenticatedAudit(method, pathnameAndQuery, principal, detail, outcome);
  }
  private reply(response: ServerResponse, status: number, body: unknown): void { response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body)); }
}

function webAuthnAssertionFromWire(value: Record<string, unknown>): WebAuthnAssertion | undefined {
  if (typeof value.credential_id !== "string" || typeof value.authenticatorData !== "string"
    || typeof value.clientDataJSON !== "string" || typeof value.signature !== "string") return undefined;
  return { credentialId: value.credential_id, authenticatorData: value.authenticatorData, clientDataJSON: value.clientDataJSON, signature: value.signature };
}

/** Supplies paired-device labels and path-redacted audit writes after core session authorization. */
export class RemoteAccessAudit {
  constructor(private readonly store: AgentStore) {}
  device(deviceId: string): { label: string } | undefined { const device = this.store.getRemoteDevice(deviceId); return device ? { label: device.label } : undefined; }

  recordAuthenticatedAudit(method: string, pathAndQuery: string, principal: Extract<RemoteDecision, { ok: true }>, detail: string, outcome: string): void {
    this.store.recordRemoteAudit({ deviceId: principal.deviceId, ownerSub: principal.ownerSub, eventType: "request", method,
      pathname: new URL(pathAndQuery, "http://localhost").pathname, outcome, detail });
  }
}

export function isDesktopOnlyRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  // Only the owner-filtered pending-pairing list and these exact POST routes are available to paired sessions; other administration, including the seat team, name and history menu actions, stays desktop-only.
  if (verb === "GET" && pathname === "/api/remote/pair/pending") return false;
  if (verb === "POST" && ["/api/remote/pair/start", "/api/remote/pair/approve/challenge", "/api/remote/pair/approve"].includes(pathname)) return false;
  return /^\/api\/remote(?:\/|$)/.test(pathname) || (verb === "POST" && (/^\/api\/setup\/(?:finish|project-root|codex-login)$/.test(pathname)
    || /^\/api\/pick-folder$/.test(pathname) || /^\/api\/settings\/(?:accent|effort-cap)$/.test(pathname)
    || /^\/api\/providers\/[^/]+\/available$/.test(pathname)
    || /^\/api\/agents\/[^/]+\/(?:workspace|team|name|archive-history|startup-turn)$/.test(pathname)
    || /^\/api\/roles\/[^/]+\/startup-turn$/.test(pathname) || /^\/api\/teams\/[^/]+\/lead$/.test(pathname)));
}

function decodeSessionToken(value: string | undefined): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return Buffer.alloc(32);
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value ? decoded : Buffer.alloc(32);
}
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }

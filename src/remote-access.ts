import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import type { AgentStore } from "./store.js";

export interface RemoteIngressHandle { readonly url: string; readonly bridgeToken: string; }
export interface RemoteRequest { method: string; pathAndQuery: string; body: Uint8Array; headers: Record<string, string | undefined>; }
export type RemoteDecision = { ok: true; deviceId: string; ownerSub: string; label: string } | { ok: false; status: 401 | 403 | 429; reason: string };

/** Owns the ephemeral loopback bridge; callers dispatch only requests accepted by core authorization. */
export class RemoteIngressListener {
  private readonly server: Server;
  private readonly sockets = new Map<Socket, string>();
  private readonly streamDevices = new Map<Socket, string>();
  private readonly activeStreams = new Map<string, number>();
  private readonly lastActivity = new Map<string, number>();
  private address: string | null = null;
  readonly bridgeToken = randomBytes(32).toString("base64url");
  private readonly security: RemoteAccessSecurity;
  constructor(store: AgentStore,
    private readonly dispatch: (request: IncomingMessage, response: ServerResponse, principal: Extract<RemoteDecision, { ok: true }>, body: Buffer) => void,
    private readonly pairDispatch?: (body: unknown) => { status: number; body: unknown } | undefined) {
    this.security = new RemoteAccessSecurity(store, this.bridgeToken);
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
    return [...this.lastActivity.entries()].filter(([deviceId, last]) => now - last < 60_000 || (this.activeStreams.get(deviceId) ?? 0) > 0).map(([deviceId, lastActivity]) => {
      const device = this.security.device(deviceId);
      return { deviceId, label: device?.label ?? "Remote device", active: (this.activeStreams.get(deviceId) ?? 0) > 0, lastActivity };
    });
  }
  async close(): Promise<void> { this.disconnect(); if (!this.server.listening) return; await new Promise<void>(resolve => this.server.close(() => resolve())); this.address = null; }
  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []; let size = 0;
    try {
      for await (const chunk of request) { const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += bytes.length; if (size > 256 * 1024) { response.writeHead(413).end(); return; } chunks.push(bytes); }
      const body = Buffer.concat(chunks);
      const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
      // The overlay hub may submit an enrollment request using only the per-run bridge token.
      // Keep this exception exact and separate from signed requests for already paired devices.
      if (request.method === "POST" && request.url === "/api/remote/pair" && headers["x-nemo-bridge-token"] === this.bridgeToken) {
        if (body.length > 16 * 1024) { response.writeHead(413).end(); return; }
        let payload: unknown;
        try { payload = JSON.parse(body.toString("utf8")) as unknown; } catch { response.writeHead(400).end(); return; }
        const result = this.pairDispatch?.(payload);
        if (!result) { response.writeHead(404).end(); return; }
        response.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify(result.body));
        return;
      }
      const result = await this.security.authorize({ method: request.method ?? "GET", pathAndQuery: request.url ?? "/", body, headers });
      if (!result.ok) { response.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify({ error: result.reason })); return; }
      this.lastActivity.set(result.deviceId, Date.now());
      if (new URL(request.url ?? "/", "http://localhost").pathname === "/events") {
        this.streamDevices.set(request.socket, result.deviceId);
        this.activeStreams.set(result.deviceId, (this.activeStreams.get(result.deviceId) ?? 0) + 1);
      }
      for (const [socket, id] of this.sockets) if (socket === request.socket) this.sockets.set(socket, result.deviceId);
      const replay = Object.assign(Readable.from([body]), { method: request.method, url: request.url, headers: request.headers }) as IncomingMessage;
      replay.headers.host = "remote-ingress";
      this.dispatch(replay, response, result, body);
    } catch { if (!response.headersSent) response.writeHead(400).end(); else response.destroy(); }
  }
}

/** Verifies signed remote requests before route dispatch; authenticated nonces are persisted only after signature verification. */
export class RemoteAccessSecurity {
  private readonly attempts = new Map<string, { started: number; count: number }>();
  constructor(private readonly store: AgentStore, private readonly bridgeToken: string, private readonly clock: () => number = Date.now) {}
  device(deviceId: string): { label: string } | undefined { const device = this.store.getRemoteDevice(deviceId); return device ? { label: device.label } : undefined; }

  async authorize(request: RemoteRequest): Promise<RemoteDecision> {
    const h = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (h["x-nemo-bridge-token"] !== this.bridgeToken) return this.reject(401, "bridge-token");
    const deviceId = h["x-nemo-device-id"] ?? "";
    const device = this.store.getRemoteDevice(deviceId);
    if (!device) return this.reject(401, "unknown-device");
    const ownerSub = h["x-nemo-owner-sub"];
    if (ownerSub !== undefined && ownerSub !== device.ownerSub) return this.reject(403, "principal-mismatch");
    const timestampText = h["x-nemo-timestamp"] ?? "";
    const timestamp = Number(timestampText);
    const nonce = h["x-nemo-nonce"] ?? "";
    const signature = h["x-nemo-signature"] ?? "";
    const now = this.clock();
    if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > 60_000 || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return this.reject(401, "stale-or-invalid-request");
    const digest = createHash("sha256").update(request.body).digest("hex");
    const payload = `${request.method.toUpperCase()}\n${request.pathAndQuery}\n${digest}\n${timestampText}\n${nonce}\n${deviceId}\n${device.ownerSub}`;
    let valid = false;
    try { valid = verifySignature("sha256", Buffer.from(payload), { key: createPublicKey({ key: JSON.parse(device.publicKey), format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")); } catch { valid = false; }
    if (!valid) return this.reject(401, "invalid-signature");
    const rate = this.attempts.get(deviceId) ?? { started: now, count: 0 };
    if (now - rate.started >= 60_000) { rate.started = now; rate.count = 0; }
    if (++rate.count > 600) return this.rejectAuthenticated(request, 429, "rate-limit", deviceId, device.ownerSub);
    this.attempts.set(deviceId, rate);
    const admitted = this.store.admitRemoteNonce(nonce, now + 60_000, now);
    if (admitted !== "accepted") return this.rejectAuthenticated(request, 429, admitted === "full" ? "nonce-capacity" : "replay", deviceId, device.ownerSub);
    const pathname = new URL(request.pathAndQuery, "http://localhost").pathname;
    if (isDesktopOnlyRoute(request.method, pathname)) return this.rejectAuthenticated(request, 403, "desktop-only", deviceId, device.ownerSub);
    this.audit(request, "authorized", "", deviceId, device.ownerSub);
    return { ok: true, deviceId, ownerSub: device.ownerSub, label: device.label };
  }

  private reject(status: 401 | 403, reason: string): RemoteDecision {
    // Do not write to SQLite until a device signature is verified; unauthenticated callers cannot amplify database writes.
    return { ok: false, status, reason };
  }
  private rejectAuthenticated(request: RemoteRequest, status: 403 | 429, reason: string, deviceId: string, ownerSub: string): RemoteDecision {
    this.audit(request, reason, "rejected", deviceId, ownerSub);
    return { ok: false, status, reason };
  }
  private audit(request: RemoteRequest, detail: string, outcome: string, deviceId?: string, ownerSub?: string): void {
    this.store.recordRemoteAudit({ ...(deviceId ? { deviceId } : {}), ...(ownerSub ? { ownerSub } : {}), eventType: "request", method: request.method,
      pathname: new URL(request.pathAndQuery, "http://localhost").pathname, outcome, detail });
  }
}

export function isDesktopOnlyRoute(method: string, pathname: string): boolean {
  return /^\/api\/remote(?:\/|$)/.test(pathname) || (method.toUpperCase() === "POST" && (/^\/api\/setup\/(?:finish|project-root|codex-login)$/.test(pathname)
    || /^\/api\/pick-folder$/.test(pathname) || /^\/api\/agents\/[^/]+\/workspace$/.test(pathname)));
}

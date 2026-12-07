import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type { AgentStore } from "./store.js";

export interface RemoteIngressHandle { readonly url: string; readonly bridgeToken: string; }
export interface RemoteRequest { method: string; pathAndQuery: string; body: Uint8Array; headers: Record<string, string | undefined>; }
export type RemoteDecision = { ok: true; deviceId: string; ownerSub: string; label: string } | { ok: false; status: 401 | 403 | 429; reason: string };

/** Verifies signed remote requests before route dispatch; authenticated nonces are persisted only after signature verification. */
export class RemoteAccessSecurity {
  private readonly attempts = new Map<string, { started: number; count: number }>();
  constructor(private readonly store: AgentStore, private readonly bridgeToken: string, private readonly clock: () => number = Date.now) {}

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

function isDesktopOnlyRoute(method: string, pathname: string): boolean {
  return method.toUpperCase() === "POST" && (/^\/api\/setup\/finish$/.test(pathname) || /^\/api\/setup\/project-root$/.test(pathname)
    || /^\/api\/pick-folder$/.test(pathname) || /^\/api\/agents\/[^/]+\/workspace$/.test(pathname)
    || /^\/api\/remote(?:\/|$)/.test(pathname));
}

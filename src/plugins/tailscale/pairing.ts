import { createHash, randomInt, randomUUID } from "node:crypto";
import { cosePublicKeyToJwk } from "../../webauthn.js";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_TTL_MS = 5 * 60_000;
const ATTEMPT_WINDOW_MS = 60_000;
const MAX_ATTEMPTS_PER_WINDOW = 10;

export interface PairingRequest { pairingCode: unknown; ownerSub: unknown; deviceLabel: unknown; credentialId: unknown; cosePublicKey: unknown; }
export interface PendingDevice { deviceId: string; ownerSub: string; label: string; credentialId: string; publicKey: string; sas: string; createdAt: number; }

/** Issues single-use desktop pairing codes and holds approval requests until a user confirms them. */
export class DesktopPairing {
  private readonly codes = new Map<string, number>();
  private readonly pending = new Map<string, PendingDevice>();
  private readonly attempts = new Map<string, { startedAt: number; count: number }>();
  private globalAttempts = { startedAt: 0, count: 0 };

  constructor(private readonly installId: string, private readonly saveDevice: (device: { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; label: string }) => void,
    private readonly now: () => number = Date.now, private readonly secureRandomInt: typeof randomInt = randomInt) {}

  start(): { pairingCode: string; expiresAt: number } {
    this.prune();
    if (this.codes.size >= 32 || this.pending.size >= 32) throw new PairingError(429, "Too many active pairing requests.");
    this.codes.clear();
    // Node's randomInt uses the operating system CSPRNG and avoids modulo-biased code characters.
    let pairingCode = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      pairingCode = Array.from({ length: 8 }, () => CODE_ALPHABET[this.secureRandomInt(CODE_ALPHABET.length)]!).join("");
      if (!this.codes.has(pairingCode)) break;
      pairingCode = "";
    }
    if (!pairingCode) throw new PairingError(503, "A secure pairing code could not be generated.");
    const expiresAt = this.now() + CODE_TTL_MS;
    this.codes.set(pairingCode, expiresAt);
    return { pairingCode, expiresAt };
  }

  /** Applies bounded attempt limits before revealing whether a code exists, then consumes valid codes once. */
  redeem(input: PairingRequest): { status: number; body: unknown } {
    const ownerSub = typeof input.ownerSub === "string" ? input.ownerSub : "<missing>";
    if (!this.admitAttempt(ownerSub)) return { status: 429, body: { error: "Pairing attempts are temporarily limited." } };
    if (typeof input.pairingCode !== "string" || !/^[A-HJ-NP-Z2-9]{8}$/.test(input.pairingCode)
      || typeof input.ownerSub !== "string" || !input.ownerSub || input.ownerSub.length > 512
      || typeof input.deviceLabel !== "string" || !input.deviceLabel.trim() || input.deviceLabel.length > 120
      || typeof input.credentialId !== "string" || !/^[A-Za-z0-9_-]{1,2048}$/.test(input.credentialId)
      || typeof input.cosePublicKey !== "string" || !/^[A-Za-z0-9_-]{1,22000}$/.test(input.cosePublicKey)) return { status: 400, body: { error: "Pairing request is invalid." } };
    this.prune();
    const expiry = this.codes.get(input.pairingCode);
    if (expiry === undefined || expiry <= this.now()) return { status: 404, body: { error: "Pairing code is invalid or expired." } };
    if (this.pending.size >= 32) return { status: 429, body: { error: "Too many pending pairing requests." } };
    this.codes.delete(input.pairingCode);
    let coseBytes: Buffer; let publicKey: string;
    try { coseBytes = Buffer.from(input.cosePublicKey, "base64url"); if (!coseBytes.length || coseBytes.toString("base64url") !== input.cosePublicKey) throw new Error(); publicKey = JSON.stringify(cosePublicKeyToJwk(coseBytes)); }
    catch { return { status: 400, body: { error: "Pairing request is invalid." } }; }
    const deviceId = randomUUID();
    const sas = createHash("sha256").update(coseBytes).update(input.pairingCode).update(this.installId).digest("hex").slice(0, 6).toUpperCase();
    const pending: PendingDevice = { deviceId, ownerSub: input.ownerSub, label: input.deviceLabel.trim(), credentialId: input.credentialId, publicKey, sas, createdAt: this.now() };
    this.pending.set(deviceId, pending);
    return { status: 202, body: { deviceId, sas, expiresAt: pending.createdAt + CODE_TTL_MS } };
  }

  listPending(): Array<Omit<PendingDevice, "publicKey">> {
    this.prune();
    return [...this.pending.values()].map(({ publicKey: _key, ...item }) => item);
  }

  approve(deviceId: string): boolean {
    this.prune();
    const pending = this.pending.get(deviceId);
    if (!pending) return false;
    this.saveDevice({ deviceId, ownerSub: pending.ownerSub, publicKey: pending.publicKey, credentialId: pending.credentialId, label: pending.label });
    this.pending.delete(deviceId);
    return true;
  }

  reject(deviceId: string): boolean { return this.pending.delete(deviceId); }

  clear(): void { this.codes.clear(); this.pending.clear(); this.attempts.clear(); this.globalAttempts = { startedAt: this.now(), count: 0 }; }

  private admitAttempt(ownerSub: string): boolean {
    const now = this.now();
    // The global bucket prevents callers from evading the per-owner limit by varying ownerSub.
    if (now - this.globalAttempts.startedAt >= ATTEMPT_WINDOW_MS) this.globalAttempts = { startedAt: now, count: 0 };
    if (this.globalAttempts.count >= 100) return false;
    this.globalAttempts.count++;
    let bucket = this.attempts.get(ownerSub);
    if (!bucket) {
      if (this.attempts.size >= 1024) return false;
      bucket = { startedAt: now, count: 0 }; this.attempts.set(ownerSub, bucket);
    }
    if (now - bucket.startedAt >= ATTEMPT_WINDOW_MS) { bucket.startedAt = now; bucket.count = 0; }
    return ++bucket.count <= MAX_ATTEMPTS_PER_WINDOW;
  }

  private prune(): void {
    const now = this.now();
    for (const [code, expiry] of this.codes) if (expiry <= now) this.codes.delete(code);
    for (const [id, request] of this.pending) if (request.createdAt + CODE_TTL_MS <= now) this.pending.delete(id);
    for (const [owner, bucket] of this.attempts) if (now - bucket.startedAt >= ATTEMPT_WINDOW_MS) this.attempts.delete(owner);
  }
}

export class PairingError extends Error { constructor(readonly status: number, message: string) { super(message); } }

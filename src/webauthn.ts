import { createHash, createPublicKey, verify as verifySignature, type JsonWebKey as NodeJsonWebKey } from "node:crypto";

export interface WebAuthnAssertion {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export interface WebAuthnCredential {
  credentialId: string;
  publicKey: string;
  signCount: number;
}

/** Verifies a WebAuthn get assertion for this Nemo-issued challenge and configured hub origin. */
export function verifyWebAuthnAssertion(assertion: WebAuthnAssertion, credential: WebAuthnCredential,
  challenge: string, hubOrigin: string): { signCount: number } {
  if (!assertion || assertion.credentialId !== credential.credentialId || !/^[A-Za-z0-9_-]{1,2048}$/.test(assertion.credentialId)) {
    throw new Error("WebAuthn credential does not match the paired device.");
  }
  const clientData = decodeBase64Url(assertion.clientDataJSON, 16_384);
  const authenticatorData = decodeBase64Url(assertion.authenticatorData, 8_192);
  const signature = decodeBase64Url(assertion.signature, 8_192);
  let client: unknown;
  try { client = JSON.parse(clientData.toString("utf8")) as unknown; } catch { throw new Error("WebAuthn client data is invalid."); }
  if (!isRecord(client) || client.type !== "webauthn.get" || client.challenge !== challenge || client.origin !== hubOrigin || client.crossOrigin === true) {
    throw new Error("WebAuthn client data does not match this challenge and hub origin.");
  }
  let origin: URL;
  try { origin = new URL(hubOrigin); } catch { throw new Error("Configured WebAuthn hub origin is invalid."); }
  if (origin.protocol !== "https:" || origin.origin !== hubOrigin) throw new Error("Configured WebAuthn hub origin is invalid.");
  if (authenticatorData.length < 37) throw new Error("WebAuthn authenticator data is too short.");
  const expectedRpIdHash = createHash("sha256").update(origin.hostname.toLowerCase()).digest();
  if (!authenticatorData.subarray(0, 32).equals(expectedRpIdHash)) throw new Error("WebAuthn relying-party ID does not match the hub.");
  const flags = authenticatorData[32]!;
  if (!(flags & 0x01) || !(flags & 0x04)) throw new Error("WebAuthn requires user presence and user verification.");
  const signCount = authenticatorData.readUInt32BE(33);
  if (signCount !== 0 && credential.signCount !== 0 && signCount <= credential.signCount) throw new Error("WebAuthn signature counter did not advance.");
  let key: ReturnType<typeof createPublicKey>;
  try { key = createPublicKey({ key: JSON.parse(credential.publicKey) as NodeJsonWebKey, format: "jwk" }); }
  catch { throw new Error("Paired WebAuthn public key is invalid."); }
  const signedData = Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]);
  let valid = false;
  try { valid = verifySignature("sha256", signedData, key, signature); } catch { valid = false; }
  if (!valid) throw new Error("WebAuthn assertion signature is invalid.");
  return { signCount };
}

/** Decodes the supported ES256/RS256 COSE public-key forms into a canonical JWK. */
export function cosePublicKeyToJwk(input: Uint8Array): NodeJsonWebKey {
  const decoder = new CborDecoder(Buffer.from(input));
  const value = decoder.read();
  if (!decoder.done || !(value instanceof Map)) throw new Error("COSE public key is invalid.");
  const kty = value.get(1), alg = value.get(3);
  let jwk: NodeJsonWebKey;
  if (kty === 2 && alg === -7 && value.get(-1) === 1) {
    const x = bytesField(value.get(-2)); const y = bytesField(value.get(-3));
    if (x.length !== 32 || y.length !== 32) throw new Error("ES256 COSE public key must use P-256.");
    jwk = { kty: "EC", crv: "P-256", x: x.toString("base64url"), y: y.toString("base64url") };
  } else if (kty === 3 && alg === -257) {
    const n = bytesField(value.get(-1)); const e = bytesField(value.get(-2));
    if (n.length < 256 || n.length > 1024 || e.length < 1 || e.length > 8) throw new Error("RS256 COSE public key parameters are invalid.");
    jwk = { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") };
  } else throw new Error("Only ES256 and RS256 COSE public keys are supported.");
  try { createPublicKey({ key: jwk, format: "jwk" }); } catch { throw new Error("COSE public key is invalid."); }
  return jwk;
}

function bytesField(value: unknown): Buffer { if (!Buffer.isBuffer(value)) throw new Error("COSE public key parameter is invalid."); return value; }
function decodeBase64Url(value: string, maxBytes: number): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > Math.ceil(maxBytes * 4 / 3)) throw new Error("WebAuthn assertion encoding is invalid.");
  const bytes = Buffer.from(value, "base64url");
  if (!bytes.length || bytes.length > maxBytes || bytes.toString("base64url") !== value) throw new Error("WebAuthn assertion encoding is invalid.");
  return bytes;
}
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }

/** Small bounded CBOR decoder for definite-length COSE key maps. */
class CborDecoder {
  private offset = 0;
  constructor(private readonly data: Buffer) { if (data.length > 16_384) throw new Error("COSE public key is too large."); }
  get done(): boolean { return this.offset === this.data.length; }
  read(): unknown {
    const first = this.byte(); const major = first >> 5; const additional = first & 31;
    if (additional === 31) throw new Error("Indefinite CBOR values are unsupported.");
    const length = this.length(additional);
    if (major === 0) return length;
    if (major === 1) return -1 - length;
    if (major === 2 || major === 3) { const bytes = this.take(length); return major === 2 ? bytes : bytes.toString("utf8"); }
    if (major === 4) { if (length > 128) throw new Error("COSE array is too large."); return Array.from({ length }, () => this.read()); }
    if (major === 5) {
      if (length > 128) throw new Error("COSE map is too large.");
      const map = new Map<unknown, unknown>();
      for (let i = 0; i < length; i++) {
        const key = this.read(); const value = this.read();
        if (map.has(key)) throw new Error("COSE public key has duplicate fields.");
        map.set(key, value);
      }
      return map;
    }
    throw new Error("Unsupported CBOR type in COSE public key.");
  }
  private byte(): number { if (this.offset >= this.data.length) throw new Error("COSE public key is truncated."); return this.data[this.offset++]!; }
  private length(additional: number): number {
    if (additional < 24) return additional;
    const bytes = additional === 24 ? 1 : additional === 25 ? 2 : additional === 26 ? 4 : additional === 27 ? 8 : 0;
    if (!bytes) throw new Error("Unsupported CBOR length encoding.");
    if (this.offset + bytes > this.data.length) throw new Error("COSE public key is truncated.");
    let length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + this.data[this.offset++]!;
    if (!Number.isSafeInteger(length)) throw new Error("COSE public key length is invalid.");
    return length;
  }
  private take(length: number): Buffer { if (length < 0 || this.offset + length > this.data.length) throw new Error("COSE public key is truncated."); const value = this.data.subarray(this.offset, this.offset + length); this.offset += length; return value; }
}

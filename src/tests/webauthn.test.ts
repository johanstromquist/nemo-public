import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { cosePublicKeyToJwk, verifyWebAuthnAssertion } from "../webauthn.js";

const origin = "https://nemo.example.test";
const rpId = "nemo.example.test";

function makeAssertion(privateKey: KeyObject, challenge: string, count = 0, flags = 0x05, clientOrigin = origin) {
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: clientOrigin }));
  const authenticatorData = Buffer.alloc(37);
  createHash("sha256").update(rpId).digest().copy(authenticatorData);
  authenticatorData[32] = flags;
  authenticatorData.writeUInt32BE(count, 33);
  const signedData = Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]);
  return { credentialId: "credential-1", clientDataJSON: clientData.toString("base64url"), authenticatorData: authenticatorData.toString("base64url"),
    signature: sign("sha256", signedData, privateKey).toString("base64url") };
}

test("WebAuthn assertion checks challenge, origin, RP ID, UP/UV, signature, and nonzero counter", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credential = { credentialId: "credential-1", publicKey: JSON.stringify(pair.publicKey.export({ format: "jwk" })), signCount: 0 };
  const assertion = makeAssertion(pair.privateKey, "challenge-one", 3);
  assert.deepEqual(verifyWebAuthnAssertion(assertion, credential, "challenge-one", origin), { signCount: 3 });
  assert.throws(() => verifyWebAuthnAssertion(assertion, credential, "challenge-two", origin), /challenge and hub origin/);
  assert.throws(() => verifyWebAuthnAssertion(makeAssertion(pair.privateKey, "challenge-one", 3, 0x05, "https://attacker.example"), credential, "challenge-one", origin), /challenge and hub origin/);
  assert.throws(() => verifyWebAuthnAssertion(makeAssertion(pair.privateKey, "challenge-one", 3, 0x01), credential, "challenge-one", origin), /presence and user verification/);
  const altered = { ...assertion, signature: Buffer.alloc(64).toString("base64url") };
  assert.throws(() => verifyWebAuthnAssertion(altered, credential, "challenge-one", origin), /signature is invalid/);
  assert.throws(() => verifyWebAuthnAssertion(assertion, { ...credential, signCount: 3 }, "challenge-one", origin), /counter did not advance/);
});

test("WebAuthn accepts synced zero counters and decodes ES256 COSE keys", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as JsonWebKey;
  const x = Buffer.from(jwk.x!, "base64url"); const y = Buffer.from(jwk.y!, "base64url");
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x, Buffer.from([0x22, 0x58, 0x20]), y]);
  const key = cosePublicKeyToJwk(cose);
  assert.equal(key.kty, "EC"); assert.equal(key.crv, "P-256");
  const credential = { credentialId: "credential-1", publicKey: JSON.stringify(jwk), signCount: 0 };
  assert.deepEqual(verifyWebAuthnAssertion(makeAssertion(pair.privateKey, "sync-challenge", 0), credential, "sync-challenge", origin), { signCount: 0 });
  assert.throws(() => cosePublicKeyToJwk(Buffer.from([0xa0])), /Only ES256 and RS256|COSE public key is invalid/);
});

test("WebAuthn verifies RS256 COSE credentials", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = pair.publicKey.export({ format: "jwk" }) as JsonWebKey;
  const n = Buffer.from(jwk.n!, "base64url"); const e = Buffer.from(jwk.e!, "base64url");
  const cose = Buffer.concat([Buffer.from([0xa4, 0x01, 0x03, 0x03, 0x39, 0x01, 0x00, 0x20, 0x59, 0x01, 0x00]), n,
    Buffer.from([0x21, 0x43]), e]);
  const decoded = cosePublicKeyToJwk(cose);
  assert.equal(decoded.kty, "RSA");
  const credential = { credentialId: "credential-1", publicKey: JSON.stringify(decoded), signCount: 0 };
  assert.equal(verifyWebAuthnAssertion(makeAssertion(pair.privateKey, "rsa-challenge"), credential, "rsa-challenge", origin).signCount, 0);
});

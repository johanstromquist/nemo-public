import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentStore } from "../store.js";
import { RemoteAccessAudit, RemoteSessionAuth } from "../remote-access.js";

const now = 1_800_000_000_000;
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "nemo-remote-test-"));
  const file = path.join(dir, "nemo.sqlite");
  let store = new AgentStore(file);
  t.after(() => { store.close(); return rm(dir, { recursive: true, force: true }); });
  return { file, get store() { return store; }, set store(next: AgentStore) { store = next; } };
}

test("bounded nonce storage survives a store restart and rejects duplicate insertion", async t => {
  const f = await fixture(t);
  assert.equal(f.store.admitRemoteNonce("nonce-012345678901", now + 60_000, now), "accepted");
  f.store.close(); f.store = new AgentStore(f.file);
  assert.equal(f.store.admitRemoteNonce("nonce-012345678901", now + 60_000, now), "replay");
});

test("nonce capacity fails closed without evicting any unexpired nonce", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 10_000; i++) assert.equal(f.store.admitRemoteNonce(`seed-nonce-${i.toString().padStart(16, "0")}`, now + 60_000, now), "accepted");
  assert.equal(f.store.admitRemoteNonce("overflow-nonce-0001", now + 60_000, now), "full");
  assert.equal(f.store.countLiveRemoteNonces(now), 10_000);
});

test("remote audit stores only pathname and fixed details, never query secrets", async t => {
  const f = await fixture(t);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  f.store.saveRemoteDevice({ deviceId: "device-1", ownerSub: "owner-1", publicKey: JSON.stringify(pair.publicKey.export({ format: "jwk" })), credentialId: "credential-1", label: "Test device" });
  const principal = { ok: true as const, deviceId: "device-1", ownerSub: "owner-1", label: "Test device" };
  new RemoteAccessAudit(f.store).recordAuthenticatedAudit("GET", "/api/state?pairing_code=secret&nonce=secret&signature=secret", principal, "", "authorized");
  const rows = f.store.listRemoteAudit();
  assert.equal(rows[0]?.pathname, "/api/state");
  const logged = JSON.stringify(rows);
  for (const secret of ["pairing_code", "nonce-audit-redaction", "signature=secret", "nonce=secret"]) assert.equal(logged.includes(secret), false);
});

test("passkey challenge issuance is rate limited without creating database audit rows", async t => {
  const f = await fixture(t);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  f.store.saveRemoteDevice({ deviceId: "device-1", ownerSub: "owner-1", publicKey: JSON.stringify(pair.publicKey.export({ format: "jwk" })), credentialId: "credential-1", label: "Test device" });
  let sequence = 0;
  const sessions = new RemoteSessionAuth(f.store, async () => "https://nemo.example.test", () => now, size => Buffer.alloc(size, ++sequence));
  for (let attempt = 0; attempt < 10; attempt++) assert.equal(sessions.issueChallenge("owner-1", ["credential-1"]).ok, true);
  assert.deepEqual(sessions.issueChallenge("owner-1", ["credential-1"]), { ok: false, status: 429, reason: "challenge-rate-limit" });
  assert.equal(f.store.listRemoteAudit().length, 0);
});

test("passkey challenge issuance is rate limited without creating database audit rows", async t => {
  const f = await fixture(t);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  f.store.saveRemoteDevice({ deviceId: "device-1", ownerSub: "owner-1", publicKey: JSON.stringify(pair.publicKey.export({ format: "jwk" })), credentialId: "credential-1", label: "Test device" });
  let sequence = 0;
  const sessions = new RemoteSessionAuth(f.store, async () => "https://nemo.example.test", () => now, size => Buffer.alloc(size, ++sequence));
  for (let attempt = 0; attempt < 10; attempt++) assert.equal(sessions.issueChallenge("owner-1", ["credential-1"]).ok, true);
  assert.deepEqual(sessions.issueChallenge("owner-1", ["credential-1"]), { ok: false, status: 429, reason: "challenge-rate-limit" });
  assert.equal(f.store.listRemoteAudit().length, 0);
});

test("passkey session challenges are one-use and sessions expire after inactivity", async t => {
  const f = await fixture(t);
  let clock = now;
  let randomByte = 0;
  const sessions = new RemoteSessionAuth(f.store, async () => "https://nemo.example.test", () => clock, size => Buffer.alloc(size, ++randomByte));
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  f.store.revokeRemoteDevice("device-1");
  f.store.saveRemoteDevice({ deviceId: "device-1", ownerSub: "owner-1", publicKey: JSON.stringify(pair.publicKey.export({ format: "jwk" })), credentialId: "credential-1", label: "Test device" });
  const challenge = sessions.issueChallenge("owner-1", ["credential-1"]);
  assert.equal(challenge.ok, true);
  if (!challenge.ok) return;
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challenge.challenge, origin: "https://nemo.example.test" }));
  const authenticatorData = Buffer.alloc(37); createHash("sha256").update("nemo.example.test").digest().copy(authenticatorData);
  authenticatorData[32] = 0x05; authenticatorData.writeUInt32BE(7, 33);
  const signedData = Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]);
  const assertion = { credentialId: "credential-1", clientDataJSON: clientData.toString("base64url"),
    authenticatorData: authenticatorData.toString("base64url"), signature: sign("sha256", signedData, pair.privateKey).toString("base64url") };
  const opened = await sessions.openSession("owner-1", challenge.challengeId, assertion);
  assert.equal(opened.ok, true);
  if (!opened.ok || !opened.sessionToken) return;
  assert.equal(opened.sessionToken.length, 43);
  assert.deepEqual(sessions.authorize(opened.sessionToken, "owner-1"), { ok: true, deviceId: "device-1", ownerSub: "owner-1", label: "Test device" });
  assert.deepEqual(new RemoteSessionAuth(f.store, async () => "https://nemo.example.test", () => clock).authorize(opened.sessionToken),
    { ok: false, status: 401, reason: "session-invalid" }, "session credentials are not persisted across process restarts");
  assert.deepEqual(await sessions.openSession("owner-1", challenge.challengeId, assertion), { ok: false, status: 401, reason: "challenge-invalid" });
  assert.equal(f.store.getRemoteDevice("device-1")?.signCount, 7);
  const expiring = sessions.issueChallenge("owner-1", ["credential-1"]);
  assert.equal(expiring.ok, true);
  clock += 60_000;
  if (expiring.ok) assert.deepEqual(await sessions.openSession("owner-1", expiring.challengeId, assertion),
    { ok: false, status: 401, reason: "challenge-invalid" }, "challenge expires after its one-minute window");
  clock += 29 * 60_000;
  assert.deepEqual(sessions.authorize(opened.sessionToken), { ok: false, status: 401, reason: "session-invalid" });
});

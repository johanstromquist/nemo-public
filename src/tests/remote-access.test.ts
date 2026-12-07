import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentStore } from "../store.js";
import { RemoteAccessSecurity } from "../remote-access.js";

const now = 1_800_000_000_000;
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "nemo-remote-test-"));
  const file = path.join(dir, "nemo.sqlite");
  let store = new AgentStore(file);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKey = JSON.stringify(pair.publicKey.export({ format: "jwk" }));
  store.saveRemoteDevice({ deviceId: "device-1", ownerSub: "owner-1", publicKey, label: "Test device" });
  t.after(() => { store.close(); return rm(dir, { recursive: true, force: true }); });
  const request = (nonce = "nonce-012345678901", sig = true, owner = "owner-1", url = "/api/state?pairing_code=secret&nonce=secret&signature=secret") => {
    const method = "GET", timestamp = String(now), body = Buffer.alloc(0);
    const payload = `${method}\n${url}\n${Buffer.from(awaitHash(body))}\n${timestamp}\n${nonce}\ndevice-1\nowner-1`;
    const signature = sig ? sign("sha256", Buffer.from(payload), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") : "invalid";
    return { method, pathAndQuery: url, body, headers: { "X-Nemo-Bridge-Token": "bridge", "X-Nemo-Device-Id": "device-1", "X-Nemo-Owner-Sub": owner,
      "X-Nemo-Timestamp": timestamp, "X-Nemo-Nonce": nonce, "X-Nemo-Signature": signature } };
  };
  const security = () => new RemoteAccessSecurity(store, "bridge", () => now);
  return { file, get store() { return store; }, set store(next: AgentStore) { store = next; }, request, security };
}
function awaitHash(body: Buffer): string { return requireHash(body); }
function requireHash(body: Buffer): string { return createHashHex(body); }
import { createHash } from "node:crypto";
function createHashHex(body: Buffer): string { return createHash("sha256").update(body).digest("hex"); }

test("invalid signature is rejected without consuming a nonce", async t => {
  const f = await fixture(t);
  const decision = await f.security().authorize(f.request("nonce-invalid-signature", false));
  assert.deepEqual(decision, { ok: false, status: 401, reason: "invalid-signature" });
  assert.equal(f.store.countLiveRemoteNonces(now), 0);
  assert.equal(f.store.listRemoteAudit().length, 0);
});

test("authenticated nonce survives store restart and rejects replay", async t => {
  const f = await fixture(t);
  const req = f.request();
  assert.equal((await f.security().authorize(req)).ok, true);
  f.store.close(); f.store = new AgentStore(f.file);
  assert.deepEqual(await f.security().authorize(req), { ok: false, status: 429, reason: "replay" });
});

test("nonce capacity fails closed without evicting any unexpired nonce", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 10_000; i++) assert.equal(f.store.admitRemoteNonce(`seed-nonce-${i.toString().padStart(16, "0")}`, now + 60_000, now), "accepted");
  const result = await f.security().authorize(f.request());
  assert.deepEqual(result, { ok: false, status: 429, reason: "nonce-capacity" });
  assert.equal(f.store.countLiveRemoteNonces(now), 10_000);
});

test("owner subject mismatch is forbidden before signature or nonce storage", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.security().authorize(f.request("nonce-principal-mismatch", true, "other-owner")), { ok: false, status: 403, reason: "principal-mismatch" });
  assert.equal(f.store.countLiveRemoteNonces(now), 0);
  assert.equal(f.store.listRemoteAudit().length, 0);
});

test("bridge-token and unknown-device rejections perform no SQLite writes", async t => {
  const f = await fixture(t);
  const invalidBridge = f.request(); invalidBridge.headers["X-Nemo-Bridge-Token"] = "wrong";
  assert.equal((await f.security().authorize(invalidBridge)).ok, false);
  const unknownDevice = f.request(); unknownDevice.headers["X-Nemo-Device-Id"] = "unknown-device";
  assert.equal((await f.security().authorize(unknownDevice)).ok, false);
  assert.equal(f.store.countLiveRemoteNonces(now), 0);
  assert.equal(f.store.listRemoteAudit().length, 0);
});

test("remote audit stores only pathname and fixed details, never query secrets", async t => {
  const f = await fixture(t);
  await f.security().authorize(f.request("nonce-audit-redaction"));
  const rows = f.store.listRemoteAudit();
  assert.equal(rows[0]?.pathname, "/api/state");
  const logged = JSON.stringify(rows);
  for (const secret of ["pairing_code", "nonce-audit-redaction", "signature=secret", "nonce=secret"]) assert.equal(logged.includes(secret), false);
});

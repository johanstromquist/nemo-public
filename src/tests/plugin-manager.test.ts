import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { verifyBinarySha256 } from "../plugins/manager.js";

test("bundled helper SHA-256 verification accepts the expected digest and fails closed on mismatch", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "nemo-plugin-hash-"));
  const binary = path.join(directory, "helper");
  try {
    await writeFile(binary, "trusted helper");
    const digest = createHash("sha256").update("trusted helper").digest("hex");
    await verifyBinarySha256(binary, digest);
    await assert.rejects(verifyBinarySha256(binary, "0".repeat(64)), /SHA-256 verification failed/);
    await assert.rejects(verifyBinarySha256(binary, "invalid"), /Invalid expected SHA-256/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

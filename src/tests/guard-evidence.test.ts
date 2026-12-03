import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readGuardEvidence } from "../provider/guard-evidence.js";

test("reads aggregate guard decisions without exposing tool inputs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-guard-evidence-"));
  const file = path.join(root, "evidence.jsonl");
  try {
    await writeFile(file, '{"result":"allowed"}\n{"result":"denied"}\n{"result":"failed"}\n');
    assert.deepEqual(await readGuardEvidence(file), { evaluations: 3, denials: 1, failures: 1 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

import assert from "node:assert/strict";
import test from "node:test";
import { harnessChipLabel } from "../harness.js";

test("harness chip mapping uses the stored provider and ignores the agent name", () => {
  assert.equal(harnessChipLabel("claude"), "CC");
  assert.equal(harnessChipLabel("codex"), "CX");
  assert.equal(harnessChipLabel("antigravity"), "AG");
  assert.equal(harnessChipLabel("unknown"), null);
  assert.equal(harnessChipLabel(undefined), null);
  const agent = { name: "codex-reviewer", provider: "claude" };
  assert.equal(harnessChipLabel(agent.provider), "CC");
});

import assert from "node:assert/strict";
import test from "node:test";
import { ComposerDraftState } from "../composer-drafts.js";

test("failed send preserves a newer draft and recovers only in the originating conversation", () => {
  const drafts = new ComposerDraftState();
  assert.equal(drafts.selectAgent("agent-a", ""), "");
  drafts.edit("agent-a", "submitted message");
  const submission = drafts.begin("agent-a", "submitted message");
  drafts.edit("agent-a", "newer draft");
  const result = drafts.fail(submission, "network unavailable");
  assert.equal(result.restored, false);
  assert.equal(result.failure?.text, "submitted message");

  assert.equal(drafts.selectAgent("agent-b", "newer draft"), "");
  drafts.edit("agent-b", "other conversation draft");
  assert.deepEqual(drafts.failedFor("agent-b"), []);
  assert.equal(drafts.selectAgent("agent-a", "other conversation draft"), "newer draft");
  assert.deepEqual(drafts.failedFor("agent-a").map(item => item.text), ["submitted message"]);
});

test("submission restores text only when its input revision and conversation still match", () => {
  const drafts = new ComposerDraftState();
  drafts.selectAgent("agent-a", "");
  drafts.edit("agent-a", "restore me");
  const unchanged = drafts.begin("agent-a", "restore me");
  assert.equal(drafts.fail(unchanged, "offline").restored, true);
  assert.equal(drafts.selectAgent("agent-b", "restore me"), "");
  assert.equal(drafts.selectAgent("agent-a", ""), "restore me");

  const switched = drafts.begin("agent-a", "restore me again");
  drafts.selectAgent("agent-b", "");
  const result = drafts.fail(switched, "offline");
  assert.equal(result.restored, false);
  assert.equal(drafts.failedFor("agent-a").at(-1)?.text, "restore me again");
  assert.deepEqual(drafts.failedFor("agent-b"), []);
});

test("repeated submissions keep failures distinct and retry preserves the current draft", () => {
  const drafts = new ComposerDraftState();
  drafts.selectAgent("agent-a", "");
  drafts.edit("agent-a", "first message");
  const first = drafts.begin("agent-a", "first message");
  drafts.edit("agent-a", "second message");
  const second = drafts.begin("agent-a", "second message");
  const firstFailure = drafts.fail(first, "first failed");
  const secondFailure = drafts.fail(second, "second failed");
  assert.equal(firstFailure.restored, false);
  assert.equal(secondFailure.restored, true);
  assert.deepEqual(drafts.failedFor("agent-a").map(item => item.text), ["first message"]);

  drafts.edit("agent-a", "keep this draft");
  const failed = drafts.failedFor("agent-a")[0]!;
  const retry = drafts.begin("agent-a", failed.text, failed.id);
  assert.equal(drafts.fail(retry, "still offline").failure?.error, "still offline");
  assert.equal(drafts.failedFor("agent-a").length, 1);
  const acceptedRetry = drafts.begin("agent-a", failed.text, failed.id);
  drafts.succeed(acceptedRetry);
  assert.deepEqual(drafts.failedFor("agent-a"), []);
  assert.equal(drafts.selectAgent("agent-b", "keep this draft"), "");
  assert.equal(drafts.selectAgent("agent-a", ""), "keep this draft");
});

import assert from "node:assert/strict";
import test from "node:test";
import { codexQueueSubmission, confirmedCodexQueueSubmission } from "../provider/native-message.js";

test("Codex native queue message is acknowledged by its client message id", () => {
  const id = "9b61e2c3-8df0-4fd7-97cf-0c47f4b38ed2";
  const submission = codexQueueSubmission("thread-1", "first queued message", id);
  assert.deepEqual(submission.params, {
    threadId: "thread-1",
    clientUserMessageId: id,
    input: [{ type: "text", text: "first queued message", text_elements: [] }],
  });
  assert.deepEqual(confirmedCodexQueueSubmission({ queuedSubmission: { clientUserMessageId: id } }, id), {
    clientMessageId: id,
  });
  assert.throws(() => confirmedCodexQueueSubmission({ queuedSubmission: { clientUserMessageId: "other" } }, id), /did not acknowledge/);
});

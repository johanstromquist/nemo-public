import assert from "node:assert/strict";
import test from "node:test";
import { abortError, throwIfAborted, waitWithAbort } from "../provider/abort.js";

test("abort helpers preserve promise results and explicit cancellation reasons", async () => {
  assert.equal(await waitWithAbort(Promise.resolve("ready"), undefined, "startup cancelled"), "ready");
  const controller = new AbortController();
  const reason = new Error("specific cancellation");
  const pending = waitWithAbort(new Promise<never>(() => {}), controller.signal, "startup cancelled");
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(abortError(undefined, "fallback cancellation").message, "fallback cancellation");
  assert.throws(() => throwIfAborted(controller.signal, "startup cancelled"), error => error === reason);
});

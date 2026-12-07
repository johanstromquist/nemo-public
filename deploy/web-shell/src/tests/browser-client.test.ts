import assert from "node:assert/strict";
import test from "node:test";
import { assertionPayload, handleSessionCredentialRequest, parseSseStream } from "../browser-client.js";

test("page replies to service-worker session requests from memory without persistent storage", () => {
  const replies: unknown[] = [];
  handleSessionCredentialRequest({ type: "nemo-session-request", nemoId: "nemo-1" }, value => replies.push(value), "nemo-1", "credential-in-memory");
  handleSessionCredentialRequest({ type: "nemo-session-request", nemoId: "other" }, value => replies.push(value), "nemo-1", "credential-in-memory");
  assert.deepEqual(replies, [{ credential: "credential-in-memory" }, { credential: null }]);
});

test("browser sends the WebAuthn credential ID and assertion bytes to Nemo", () => {
  const payload = assertionPayload({ rawId: Uint8Array.from([1, 2, 3]).buffer, response: {
    authenticatorData: Uint8Array.from([4]).buffer, clientDataJSON: Uint8Array.from([5]).buffer, signature: Uint8Array.from([6]).buffer,
  } } as unknown as PublicKeyCredential);
  assert.deepEqual(payload, { credential_id: "AQID", authenticatorData: "BA", clientDataJSON: "BQ", signature: "Bg" });
});

test("SSE parser handles chunk boundaries, comments, multiline data and event names", async () => {
  const chunks = ["id: 4\nevent: patch\ndata: {\"value\":" , "\ndata: 1}\n\n: keepalive\n\ndata: done\n\n"];
  const stream = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } });
  const events: Array<{ event: string; data: string; id?: string }> = [];
  await parseSseStream(stream, event => events.push(event));
  assert.deepEqual(events, [{ event: "patch", data: "{\"value\":\n1}", id: "4" }, { event: "message", data: "done", id: "4" }]);
});

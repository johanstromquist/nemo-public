import assert from "node:assert/strict";
import test from "node:test";
import { parseSseStream, signedRequestHeaders } from "../browser-client.js";

test("browser signing headers verify against Nemo's canonical request", async () => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const body = new TextEncoder().encode('{"prompt":"hello"}');
  const input = { privateKey: keys.privateKey, deviceId: "device-7", ownerSub: "owner-3", method: "POST", pathAndQuery: "/api/agents/a/talk?x=1",
    body, timestamp: "123456", nonce: "nonce-1234567890123456" };
  const headers = await signedRequestHeaders(input);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  const digestHex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const canonical = `POST\n/api/agents/a/talk?x=1\n${digestHex}\n123456\nnonce-1234567890123456\ndevice-7\nowner-3`;
  const signature = Uint8Array.from(atob(headers.get("X-Nemo-Signature")!.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
  assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, signature, new TextEncoder().encode(canonical)), true);
  assert.equal(headers.get("X-Nemo-Device-Id"), "device-7");
  assert.equal(headers.get("X-Nemo-Owner-Sub"), "owner-3");
});

test("SSE parser handles chunk boundaries, comments, multiline data and event names", async () => {
  const chunks = ["id: 4\nevent: patch\ndata: {\"value\":" , "\ndata: 1}\n\n: keepalive\n\ndata: done\n\n"];
  const stream = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } });
  const events: Array<{ event: string; data: string; id?: string }> = [];
  await parseSseStream(stream, event => events.push(event));
  assert.deepEqual(events, [{ event: "patch", data: "{\"value\":\n1}", id: "4" }, { event: "message", data: "done", id: "4" }]);
});

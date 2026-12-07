import assert from "node:assert/strict";
import test from "node:test";
import { forwardNemoRequest, requestPageSessionCredential, routeNemoRequest } from "../service-worker.js";

test("worker asks the controlled page for its in-memory credential after every restart", async () => {
  let requests = 0;
  const page = { postMessage(message: unknown, transfer: MessagePort[]) {
    requests++;
    assert.deepEqual(message, { type: "nemo-session-request", nemoId: "nemo-1" });
    transfer[0]!.postMessage({ credential: "S".repeat(43) });
  } };
  assert.equal(await requestPageSessionCredential(page, "nemo-1"), "S".repeat(43));
  // A second call represents a fresh worker with no retained state.
  assert.equal(await requestPageSessionCredential(page, "nemo-1"), "S".repeat(43));
  assert.equal(requests, 2);
});

test("worker forwards navigation, static module and API requests with the page credential", async () => {
  const cases = [
    { incoming: "https://shell.example/n/nemo-1/", expected: "https://shell.example/n/nemo-1/" },
    { incoming: "https://shell.example/n/nemo-1/dashboard.js", expected: "https://shell.example/n/nemo-1/dashboard.js" },
    { incoming: "https://shell.example/n/nemo-1/api/state?view=full", expected: "https://shell.example/n/nemo-1/api/state?view=full" },
  ];
  for (const item of cases) {
    assert.equal(routeNemoRequest(item.incoming, "nemo-1").target.href, item.expected);
    const request = new Request(item.incoming);
    const page = { postMessage(_message: unknown, transfer: MessagePort[]) { transfer[0]!.postMessage({ credential: "P".repeat(43) }); } };
    let forwarded: Request | undefined;
    await forwardNemoRequest(request, "https://shell.example", "nemo-1", page, async input => { forwarded = input as Request; return new Response("ok"); });
    assert.equal(forwarded?.url, item.expected);
    assert.equal(forwarded?.headers.get("X-Nemo-Remote-Session"), "P".repeat(43));
  }
});

test("worker bypasses cross-origin requests before asking for credentials", async () => {
  let clientCalls = 0; let forwarded: Request | undefined;
  const request = new Request("https://outside.example/resource");
  await forwardNemoRequest(request, "https://shell.example", "nemo-1", { postMessage() { clientCalls++; } }, async input => {
    forwarded = input as Request; return new Response("ok");
  });
  assert.equal(clientCalls, 0);
  assert.equal(forwarded?.url, request.url);
  assert.equal(forwarded?.headers.get("X-Nemo-Remote-Session"), null);
});

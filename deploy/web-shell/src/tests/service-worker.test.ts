import assert from "node:assert/strict";
import test from "node:test";
import { forwardScopedNemoRequest, routeNemoRequest, signNemoRequest } from "../service-worker.js";

test("service worker signs navigation, module, and API requests for their upstream paths", async () => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const device = { privateKey: keys.privateKey, deviceId: "device-9", ownerSub: "owner-4" };
  const cases = [
    { incoming: "https://shell.example/n/nemo-1/", expected: "https://shell.example/n/nemo-1/", canonical: "/" },
    { incoming: "https://shell.example/n/nemo-1/dashboard.js", expected: "https://shell.example/n/nemo-1/dashboard.js", canonical: "/dashboard.js" },
    { incoming: "https://shell.example/api/state?view=full", expected: "https://shell.example/n/nemo-1/api/state?view=full", canonical: "/api/state?view=full" },
  ];
  for (const item of cases) {
    const request = new Request(item.incoming);
    assert.equal(routeNemoRequest(item.incoming, "nemo-1").target.href, item.expected);
    let forwarded: Request | undefined;
    await signNemoRequest(request, "nemo-1", device, async input => { forwarded = input as Request; return new Response("ok"); });
    assert.equal(forwarded?.url, item.expected);
    const headers = new Headers(forwarded?.headers);
    assert.equal(headers.get("X-Nemo-Device-Id"), "device-9");
    assert.equal(headers.get("X-Nemo-Owner-Sub"), "owner-4");
    const timestamp = headers.get("X-Nemo-Timestamp")!;
    const nonce = headers.get("X-Nemo-Nonce")!;
    const signature = Uint8Array.from(atob(headers.get("X-Nemo-Signature")!.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
    const canonical = `GET\n${item.canonical}\n${"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}\n${timestamp}\n${nonce}\ndevice-9\nowner-4`;
    assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, signature, new TextEncoder().encode(canonical)), true);
  }
});

test("service worker forwards cross-origin requests without looking up signing material or adding headers", async () => {
  let fetchCount = 0;
  let forwarded: Request | undefined;
  const request = new Request("https://outside.example/resource");
  const device = { privateKey: {} as CryptoKey, deviceId: "device-9", ownerSub: "owner-4" };
  await forwardScopedNemoRequest(request, "https://shell.example", "nemo-1", device, async input => {
    fetchCount++;
    forwarded = input as Request;
    return new Response("ok");
  });
  assert.equal(fetchCount, 1);
  assert.equal(forwarded?.url, request.url);
  for (const header of ["X-Nemo-Device-Id", "X-Nemo-Timestamp", "X-Nemo-Nonce", "X-Nemo-Signature", "X-Nemo-Owner-Sub"]) {
    assert.equal(forwarded?.headers.get(header), null);
  }
});

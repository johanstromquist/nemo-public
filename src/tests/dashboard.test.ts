import { callLocalService } from "../ipc.js";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { DashboardState } from "../dashboard-state.js";
import { NemoDashboard } from "../dashboard.js";
import { dashboardPage } from "../dashboard-page.js";
import { isDesktopOnlyRoute } from "../remote-access.js";
import { publishWorkspaceArtifact } from "../artifacts.js";
import { NemoRunner } from "../runner.js";
import { CodexGuardUnavailableError } from "../provider/codex-project-guard.js";
import type { NativeHistoryItem, Provider, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";
import { MAX_MESSAGE_LENGTH } from "../message-limits.js";
import { parseNemoInboundMessage } from "../message-marker.js";
import { chronologicalConversationTimeline } from "../conversation-timeline.js";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createTailscalePlugin } from "../plugins/tailscale/plugin.js";

test("desktop workspace toggle keeps the mobile backdrop out of the three-column grid", () => {
  const html = dashboardPage("session", "nonce");
  const stylesheet = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1];
  assert.ok(stylesheet);
  const desktopRules = stylesheet.slice(0, stylesheet.indexOf("@media"));
  assert.match(desktopRules, /\.mobile-backdrop\s*\{\s*display:\s*none\s*\}/,
    "showing the overlay must not add a grid item when the inspector opens on desktop");
  assert.match(desktopRules, /\.app:not\(\.inspector-open\) \.inspector\s*\{\s*border-left:\s*0\s*\}/,
    "a collapsed inspector must not leave a border sliver outside the zero-width grid track");
  assert.match(stylesheet, /@media\(max-width:1050px\)\s*\{#active-model,#active-model-separator\s*\{display:none\}\}/,
    "hide the secondary model label when it would truncate the active chat header");
  assert.match(html, /<div class="app" id="app">\s*<aside class="sidebar">[\s\S]*?<\/aside>\s*<button class="mobile-backdrop" id="mobile-backdrop"[^>]*hidden><\/button>\s*<main class="main">[\s\S]*?<\/main>\s*<aside class="inspector" id="inspector"/,
    "sidebar, mobile overlay, chat, and inspector must remain sibling grid items in that order");
});

function cosePublicKey(publicKey: JsonWebKey): string {
  const x = Buffer.from(publicKey.x!, "base64url"); const y = Buffer.from(publicKey.y!, "base64url");
  return Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x, Buffer.from([0x22, 0x58, 0x20]), y]).toString("base64url");
}
function assertionFor(keys: ReturnType<typeof generateKeyPairSync>, credentialId: string, challenge: string, count = 1) {
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: "https://nemo.praxisnow.cc" }));
  const authData = Buffer.alloc(37); createHash("sha256").update("nemo.praxisnow.cc").digest().copy(authData, 0); authData[32] = 0x05; authData.writeUInt32BE(count, 33);
  const signedData = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
  return { challenge, credentialId, clientDataJSON: clientData.toString("base64url"), authenticatorData: authData.toString("base64url"),
    signature: sign("sha256", signedData, keys.privateKey).toString("base64url") };
}
function wireAssertion(keys: ReturnType<typeof generateKeyPairSync>, credentialId: string, challenge: string, count = 1) {
  const assertion = assertionFor(keys, credentialId, challenge, count);
  return { credential_id: assertion.credentialId, authenticatorData: assertion.authenticatorData, clientDataJSON: assertion.clientDataJSON, signature: assertion.signature };
}
async function openRemoteSession(bridge: { url: string; bridgeToken: string }, keys: ReturnType<typeof generateKeyPairSync>, count = 1, ownerSub = "owner", credentialId = "phone-credential") {
  const baseHeaders = { "X-Nemo-Bridge-Token": bridge.bridgeToken, "X-Nemo-Owner-Sub": ownerSub, "Content-Type": "application/json" };
  const challengeResponse = await fetch(new URL("/api/remote/session/challenge", bridge.url), { method: "POST", headers: baseHeaders, body: JSON.stringify({ credential_ids: [credentialId] }) });
  assert.equal(challengeResponse.status, 200);
  const challenge = await challengeResponse.json() as { challenge: string; challengeId: string };
  assert.match(challenge.challengeId, /^[A-Za-z0-9_-]{32}$/);
  assert.match(challenge.challenge, /^[A-Za-z0-9_-]{43}$/);
  const opened = await fetch(new URL("/api/remote/session/open", bridge.url), { method: "POST", headers: baseHeaders,
    body: JSON.stringify({ challengeId: challenge.challengeId, ...wireAssertion(keys, credentialId, challenge.challenge, count) }) });
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("x-nemo-remote-session"), (await opened.clone().json() as { sessionToken: string }).sessionToken);
  return (await opened.json() as { sessionToken: string }).sessionToken;
}

test("dashboard matches the web-shell passkey wire contract for session and paired-device approval", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-remote-ingress-api-"));
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  let bridge: { url: string; bridgeToken: string } | undefined;
  let stops = 0;
  let rejectStop = false;
  let pickerCalls = 0; let openerCalls = 0;
  const plugin = { id: "test-transport", capabilities: { remote_ingress: true }, lifecycle: {
    start: async (ctx: import("../plugins/types.js").NemoPluginContext) => { bridge = ctx.transport.remote_ingress; },
    stop: async () => { stops++; if (rejectStop) throw new Error("test stop failure"); }, status: () => ({ state: "connected" as const }),
  } };
  const runner = new NemoRunner({ dataDirectory: root, plugins: [plugin], runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  runner.store.saveRemoteDevice({ deviceId: "remote-device", ownerSub: "owner", publicKey: JSON.stringify(keys.publicKey.export({ format: "jwk" })), credentialId: "phone-credential", label: "Phone" });
  runner.store.setRemoteAccessEnabled(true);
  const dashboard = new NemoDashboard(runner, undefined, undefined, async () => { openerCalls++; }, async () => { pickerCalls++; return null; }, async () => "https://nemo.praxisnow.cc");
  try {
    await runner.start(); await dashboard.start();
    assert.ok(bridge);
    const page = await fetch(dashboard.url);
    const html = await page.text();
    assert.match(html, /name="nemo-remote-session" content="false"/);
    // Only a request in flight (aria-busy) shows the wait cursor; any other disabled button reads as unavailable.
    assert.match(html, /button:disabled\{cursor:not-allowed;opacity:\.62\}\s*button\[aria-busy="true"\]:disabled\{cursor:wait\}/);
    const session = /name="nemo-session" content="([^"]+)"/.exec(html)?.[1];
    assert.ok(session);
    const ingress = bridge!;
    assert.equal((await fetch(new URL("/api/remote/session/challenge", ingress.url), { method: "POST", headers: { "X-Nemo-Device-Id": "remote-device" }, body: "{}" })).status, 401);
    assert.equal((await fetch(new URL("/api/remote/session/challenge", ingress.url), { method: "POST", headers: { "X-Nemo-Bridge-Token": ingress.bridgeToken,
      "X-Nemo-Owner-Sub": "wrong-owner", "Content-Type": "application/json" }, body: JSON.stringify({ credential_ids: ["phone-credential"] }) })).status, 403);
    const challengeResponse = await fetch(new URL("/api/remote/session/challenge", ingress.url), { method: "POST", headers: { "X-Nemo-Bridge-Token": ingress.bridgeToken, "X-Nemo-Owner-Sub": "owner", "Content-Type": "application/json" }, body: JSON.stringify({ credential_ids: ["phone-credential"] }) });
    const invalidChallenge = await challengeResponse.json() as { challenge: string; challengeId: string };
    const invalid = wireAssertion(keys, "phone-credential", invalidChallenge.challenge); invalid.signature = Buffer.alloc(64).toString("base64url");
    const invalidOpen = await fetch(new URL("/api/remote/session/open", ingress.url), { method: "POST", headers: { "X-Nemo-Bridge-Token": ingress.bridgeToken, "X-Nemo-Owner-Sub": "owner", "Content-Type": "application/json" }, body: JSON.stringify({ challengeId: invalidChallenge.challengeId, ...invalid }) });
    assert.equal(invalidOpen.status, 401);
    assert.equal(runner.store.countLiveRemoteNonces(Date.now()), 0);
    assert.equal(runner.store.listRemoteAudit().length, 0, "invalid assertions cause no SQLite writes");
    assert.equal(runner.store.getRemoteDevice("remote-device")?.signCount, 0, "invalid assertions do not update credential state");
    const sessionToken = await openRemoteSession(ingress, keys);
    assert.equal(runner.store.getRemoteDevice("remote-device")?.signCount, 1);
    const remoteHeaders = { "X-Nemo-Bridge-Token": ingress.bridgeToken, "X-Nemo-Remote-Session": sessionToken, "X-Nemo-Owner-Sub": "owner" };
    const remotePage = await fetch(new URL("/", ingress.url), { headers: remoteHeaders });
    assert.equal(remotePage.status, 200);
    assert.match(await remotePage.text(), /name="nemo-remote-session" content="true"/);
    const route = new URL("api/state", ingress.url);
    assert.equal((await fetch(route, { headers: { "X-Nemo-Bridge-Token": ingress.bridgeToken } })).status, 401);
    const auditBeforeRejectedToken = runner.store.listRemoteAudit().length;
    const badTokenHeaders = { ...remoteHeaders, "X-Nemo-Bridge-Token": "wrong" };
    assert.equal((await fetch(route, { headers: badTokenHeaders })).status, 401);
    assert.equal(runner.store.listRemoteAudit().length, auditBeforeRejectedToken, "invalid session bridge token performs no audit write");
    assert.equal((await fetch(route, { headers: remoteHeaders })).status, 200);
    assert.equal((await fetch(new URL("api/remote/disable", bridge.url), { method: "POST", headers: { ...remoteHeaders, Origin: new URL(dashboard.url).origin, "X-Nemo-Session": session } })).status, 403);
    assert.equal((await fetch(new URL("api/remote/tailscale", bridge.url), { headers: remoteHeaders })).status, 403);
    assert.equal((await fetch(new URL("api/pick-folder", bridge.url), { method: "POST", headers: { ...remoteHeaders, Origin: new URL(dashboard.url).origin, "X-Nemo-Session": session, "Content-Type": "application/json" }, body: "{}" })).status, 403);
    assert.equal((await fetch(new URL("api/setup/codex-login", bridge.url), { method: "POST", headers: { ...remoteHeaders, Origin: new URL(dashboard.url).origin, "X-Nemo-Session": session, "Content-Type": "application/json" }, body: "{}" })).status, 403);
    assert.equal(pickerCalls, 0); assert.equal(openerCalls, 0);

    const eventHeaders = remoteHeaders;
    const events = await fetch(new URL("events", ingress.url), { headers: eventHeaders });
    assert.equal(events.status, 200);
    const eventReader = events.body!.getReader(); await eventReader.read();
    const activeStatus = await fetch(new URL("api/remote/status", dashboard.url), { headers: { "X-Nemo-Session": session } });
    const activeStatusJson = await activeStatus.json() as { sessions: Array<{ deviceId: string; active: boolean }> };
    assert.ok(activeStatusJson.sessions.some(item => item.deviceId === "remote-device" && item.active));
    const localHeaders = { "X-Nemo-Session": session, Origin: new URL(dashboard.url).origin };
    const revoked = await fetch(new URL("api/remote/devices/remote-device", dashboard.url), { method: "DELETE", headers: localHeaders });
    assert.equal(revoked.status, 200);
    const revokeClosed = await Promise.race([eventReader.read().then(() => true).catch(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000))]);
    assert.equal(revokeClosed, true);

    runner.store.saveRemoteDevice({ deviceId: "remote-device", ownerSub: "owner", publicKey: JSON.stringify(keys.publicKey.export({ format: "jwk" })), credentialId: "phone-credential", label: "Phone" });
    const renewedSession = await openRemoteSession(ingress, keys, 2);
    const killEvents = await fetch(new URL("events", ingress.url), { headers: { ...remoteHeaders, "X-Nemo-Remote-Session": renewedSession } });
    assert.equal(killEvents.status, 200);
    const killReader = killEvents.body!.getReader(); await killReader.read();
    rejectStop = true;
    const enabled = await fetch(new URL("api/remote/kill", dashboard.url), { method: "POST", headers: { ...localHeaders, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(enabled.status, 200);
    assert.equal(runner.store.remoteAccessEnabled(), false);
    assert.ok(stops >= 1);
    const killClosed = await Promise.race([killReader.read().then(() => true).catch(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000))]);
    assert.equal(killClosed, true);
    await assert.rejects(fetch(new URL("api/state", ingress.url)));
    assert.ok(runner.store.listRemoteAudit().some(row => row.pathname === "/api/remote/kill" && row.outcome === "success"));
    assert.equal((await fetch(new URL("api/remote/status", dashboard.url), { headers: { "X-Nemo-Session": session } })).status, 200);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("pairing API limits redemption and persists a device only after same-owner passkey approval", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-tailscale-pair-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let helperConfig: Record<string, unknown> | undefined;
  const plugin = createTailscalePlugin({ helperPath: path.join(root, "helper"), expectedSha256: "c".repeat(64), verify: async () => undefined,
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { pid: 44, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null }) as unknown as import("node:child_process").ChildProcess;
      child.stdin?.on("data", chunk => { const line = String(chunk).trim(); if (line) helperConfig = JSON.parse(line) as Record<string, unknown>; });
      return child;
    }, stop: async () => undefined });
  const runner = new NemoRunner({ dataDirectory: root, plugins: [plugin], runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  const approvingKeys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  runner.store.saveRemoteDevice({ deviceId: "remote-device", ownerSub: "owner-1", publicKey: JSON.stringify(approvingKeys.publicKey.export({ format: "jwk" })), credentialId: "approver-key", label: "Approver" });
  runner.store.setRemoteAccessEnabled(true);
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start(); await dashboard.start();
    const html = await (await fetch(dashboard.url)).text();
    const session = /name="nemo-session" content="([^"]+)"/.exec(html)?.[1]; assert.ok(session);
    const localHeaders = { "X-Nemo-Session": session, Origin: new URL(dashboard.url).origin, "Content-Type": "application/json" };
    const configResponse = await fetch(new URL("api/remote/tailscale", dashboard.url));
    assert.equal(configResponse.status, 200);
    const config = await configResponse.json() as { controlUrl: string; hubUrl: string };
    assert.deepEqual(config, { controlUrl: "https://hs.praxisnow.cc", hubUrl: "https://nemo.praxisnow.cc", stateDir: path.join(root, "plugins", "tailscale", "tsnet-state"), status: { state: "starting" } });
    assert.equal(JSON.stringify(config).match(/read-only|mode/gi), null);
    assert.ok(helperConfig);
    const bridgeToken = String(helperConfig.bridgeToken);
    const bridgeUrl = String(helperConfig.bridgeUrl);
    const remoteSession = await openRemoteSession({ url: bridgeUrl, bridgeToken }, approvingKeys, 1, "owner-1", "approver-key");
    const remoteHeaders = { "X-Nemo-Bridge-Token": bridgeToken, "X-Nemo-Remote-Session": remoteSession, "X-Nemo-Owner-Sub": "owner-1", "Content-Type": "application/json" };
    const desktopStart = await fetch(new URL("api/remote/pair/start", dashboard.url), { method: "POST", headers: localHeaders });
    assert.equal(desktopStart.status, 200, "desktop pairing accepts an empty JSON body too");
    const startResponse = await fetch(new URL("api/remote/pair/start", bridgeUrl), { method: "POST", headers: remoteHeaders });
    assert.equal(startResponse.status, 200);
    // Startup-turn defaults are desktop-only: an authenticated paired session is refused and nothing changes.
    const roleStartupBefore = runner.store.getRoleDefinition("default-worker")?.startupTurn;
    for (const route of ["api/agents/any-seat/startup-turn", "api/roles/default-worker/startup-turn"]) {
      const remoteStartup = await fetch(new URL(route, bridgeUrl), { method: "POST", headers: remoteHeaders, body: JSON.stringify({ enabled: true }) });
      assert.equal(remoteStartup.status, 403, `${route} is refused for a paired session`);
      assert.deepEqual(await remoteStartup.json(), { error: "desktop-only" });
    }
    assert.equal(runner.store.getRoleDefinition("default-worker")?.startupTurn, roleStartupBefore, "a refused remote request leaves the role default unchanged");
    const started = await startResponse.json() as { pairingCode: string; expiresAt: number };
    assert.match(started.pairingCode, /^[A-HJ-NP-Z2-9]{8}$/);
    const malformedStart = await fetch(new URL("api/remote/pair/start", bridgeUrl), { method: "POST", headers: remoteHeaders, body: "{" });
    assert.equal(malformedStart.status, 400, "non-empty malformed JSON remains rejected");
    const pendingResponse = await fetch(new URL("api/remote/tailscale/pair/pending", dashboard.url));
    assert.deepEqual(await pendingResponse.json(), { requests: [] });
    const device = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const body = JSON.stringify({ pairingCode: started.pairingCode, ownerSub: "owner-1", deviceLabel: "Phone", credentialId: "new-phone-key", cosePublicKey: cosePublicKey(device.publicKey.export({ format: "jwk" }) as JsonWebKey) });
    // The established tunnel submits the pending credential through the bridge; persistence still waits for approval.
    const accepted = await fetch(new URL("/api/remote/pair", bridgeUrl), { method: "POST", headers: { "X-Nemo-Bridge-Token": bridgeToken, "Content-Type": "application/json" }, body });
    assert.equal(accepted.status, 202);
    const acceptedBody = await accepted.json() as { deviceId: string; sas: string };
    assert.ok(acceptedBody.deviceId);
    assert.match(acceptedBody.sas, /^[A-F0-9]{6}$/);
    const invalidBody = JSON.stringify({ pairingCode: "ZZZZZZZZ", ownerSub: "rate-limit-owner", deviceLabel: "Phone", credentialId: "new-phone-key", cosePublicKey: cosePublicKey(device.publicKey.export({ format: "jwk" }) as JsonWebKey) });
    for (let attempt = 0; attempt < 10; attempt++) {
      assert.equal((await fetch(new URL("/api/remote/pair", bridgeUrl), { method: "POST", headers: { "X-Nemo-Bridge-Token": bridgeToken, "Content-Type": "application/json" }, body: invalidBody })).status, 404);
    }
    assert.equal((await fetch(new URL("/api/remote/pair", bridgeUrl), { method: "POST", headers: { "X-Nemo-Bridge-Token": bridgeToken, "Content-Type": "application/json" }, body: invalidBody })).status, 429);
    const pending = await (await fetch(new URL("api/remote/tailscale/pair/pending", dashboard.url))).json() as { requests: Array<{ deviceId: string; sas: string; label: string }> };
    assert.equal(pending.requests.length, 1);
    assert.equal(pending.requests[0]?.label, "Phone");
    assert.match(pending.requests[0]?.sas ?? "", /^[A-F0-9]{6}$/);
    assert.equal(runner.store.listRemoteDevices().length, 1, "redemption cannot auto-approve a device");
    const otherCodeResponse = await fetch(new URL("api/remote/tailscale/pair/start", dashboard.url), { method: "POST", headers: localHeaders, body: "{}" });
    const otherCode = (await otherCodeResponse.json() as { pairingCode: string }).pairingCode;
    const otherKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const otherEnrollment = JSON.stringify({ pairingCode: otherCode, ownerSub: "owner-2", deviceLabel: "Other owner", credentialId: "other-owner-key",
      cosePublicKey: cosePublicKey(otherKey.publicKey.export({ format: "jwk" }) as JsonWebKey) });
    assert.equal((await fetch(new URL("/api/remote/pair", bridgeUrl), { method: "POST", headers: { "X-Nemo-Bridge-Token": bridgeToken, "Content-Type": "application/json" }, body: otherEnrollment })).status, 202);
    const otherPendingResponse = await (await fetch(new URL("api/remote/tailscale/pair/pending", dashboard.url))).json() as { requests: Array<{ deviceId: string; ownerSub?: string }> };
    const otherPending = otherPendingResponse.requests.find(item => item.ownerSub === "owner-2")!;
    const remotePendingResponse = await fetch(new URL("api/remote/pair/pending", bridgeUrl), { headers: remoteHeaders });
    assert.equal(remotePendingResponse.status, 200);
    const remotePending = await remotePendingResponse.json() as { requests: Array<{ deviceId: string; label: string; sas: string; ownerSub?: string }> };
    assert.deepEqual(remotePending.requests, [{ deviceId: pending.requests[0]!.deviceId, label: "Phone", sas: pending.requests[0]!.sas }],
      "paired remote listing returns only this owner's requests without ownerSub or another owner's pending device");
    assert.equal((await fetch(new URL("api/remote/pair/pending", dashboard.url))).status, 403, "the pending list requires an authenticated remote principal");
    assert.equal((await fetch(new URL("api/remote/tailscale/pair/pending", bridgeUrl), { headers: remoteHeaders })).status, 403,
      "the plugin's unfiltered pending list remains desktop-only");
    const challengeResponse = await fetch(new URL("api/remote/pair/approve/challenge", bridgeUrl), { method: "POST", headers: remoteHeaders,
      body: JSON.stringify({ new_device_id: pending.requests[0]!.deviceId }) });
    assert.equal(challengeResponse.status, 200);
    const approvalChallenge = await challengeResponse.json() as { challengeId: string; publicKey: { challenge: string; rpId: string; userVerification: string; allowCredentials: Array<{ type: string; id: string }> } };
    assert.ok(approvalChallenge.challengeId);
    assert.equal(approvalChallenge.publicKey.rpId, "nemo.praxisnow.cc");
    assert.equal(approvalChallenge.publicKey.userVerification, "required");
    assert.deepEqual(approvalChallenge.publicKey.allowCredentials, [{ type: "public-key", id: "approver-key" }]);
    const approved = await fetch(new URL("api/remote/pair/approve", bridgeUrl), { method: "POST", headers: remoteHeaders,
      body: JSON.stringify({ new_device_id: pending.requests[0]!.deviceId, challengeId: approvalChallenge.challengeId,
        ...wireAssertion(approvingKeys, "approver-key", approvalChallenge.publicKey.challenge, 2) }) });
    assert.equal(approved.status, 200);
    assert.deepEqual(await approved.json(), { ok: true }, "approval response is JSON for browser-client's response parser");
    assert.equal(runner.store.listRemoteDevices().length, 2);
    assert.ok(runner.store.listRemoteAudit().some(row => row.pathname === "/api/remote/pair/approve" && row.outcome === "success"));
    assert.equal((await fetch(new URL("api/remote/pair/approve/challenge", bridgeUrl), { method: "POST", headers: remoteHeaders,
      body: JSON.stringify({ new_device_id: otherPending.deviceId }) })).status, 403);
    assert.equal(runner.store.listRemoteDevices().length, 2, "different-owner approval is refused before device persistence");
  } finally { await dashboard.close(); await runner.close(); }
});

test("runner close closes remote ingress before waiting for a plugin stop", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-remote-close-order-"));
  let bridge: { url: string; bridgeToken: string } | undefined;
  let stopStarted!: () => void;
  const stopStartedPromise = new Promise<void>(resolve => { stopStarted = resolve; });
  let finishStop!: () => void;
  const pendingStop = new Promise<void>(resolve => { finishStop = resolve; });
  const plugin = { id: "pending-transport", capabilities: { remote_ingress: true }, lifecycle: {
    start: async (ctx: import("../plugins/types.js").NemoPluginContext) => { bridge = ctx.transport.remote_ingress; },
    stop: () => { stopStarted(); return pendingStop; }, status: () => ({ state: "connected" as const }),
  } };
  const runner = new NemoRunner({ dataDirectory: root, plugins: [plugin], runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  runner.store.setRemoteAccessEnabled(true);
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start(); await dashboard.start();
    assert.ok(bridge);
    const closing = runner.close();
    await stopStartedPromise;
    await assert.rejects(fetch(new URL("api/state", bridge.url)));
    finishStop();
    await closing;
  } finally {
    finishStop();
    await dashboard.close();
    await runner.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("dashboard honors NEMO_PORT and fails clearly when that port is occupied", async () => {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));

  const previousPort = process.env.NEMO_PORT;
  process.env.NEMO_PORT = String(port);
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-port-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  const occupiedDashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    await dashboard.start();
    assert.equal(new URL(dashboard.url).port, String(port));
    await assert.rejects(occupiedDashboard.start(), new Error(`Nemo dashboard port ${port} is already in use.`));
  } finally {
    await dashboard.close();
    await occupiedDashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
    if (previousPort === undefined) delete process.env.NEMO_PORT;
    else process.env.NEMO_PORT = previousPort;
  }
});

test("dashboard SSE sends an initial snapshot and event-triggered state patches", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-events-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  const controller = new AbortController();
  try {
    await runner.start();
    runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    await dashboard.start();
    const response = await fetch(new URL("events", dashboard.url), { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const buffer = { value: "" };
    const snapshot = await nextSseEvent(reader, buffer) as { type: string; state: DashboardState };
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.state.agents[0]?.status, "idle");

    runner.store.updateAgent("master", { status: "working" });
    const patch = await nextSseEvent(reader, buffer) as { type: string; changedAgentId: string; state: Partial<DashboardState> };
    assert.equal(patch.type, "patch");
    assert.equal(patch.changedAgentId, "master");
    assert.deepEqual(Object.keys(patch.state).sort(), ["agents", "counts"]);
    assert.equal(patch.state.agents?.[0]?.status, "working");

    runner.store.notifyAgentChanged("master");
    const messageInvalidation = await nextSseEvent(reader, buffer) as { type: string; changedAgentId: string; state: Partial<DashboardState> };
    assert.equal(messageInvalidation.type, "patch");
    assert.equal(messageInvalidation.changedAgentId, "master");
    assert.deepEqual(messageInvalidation.state, {});
  } finally {
    controller.abort();
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("startup health check is excluded from dashboard state and chat history", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-startup-check-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    await dashboard.start();
    const master = await runner.startMaster("claude", root, "");
    await waitUntil(() => runner.store.getAgent(master.id)?.status === "idle");

    const stateResponse = await fetch(new URL("api/state", dashboard.url));
    assert.equal(stateResponse.status, 200);
    assert.equal(await stateResponse.text().then(text => text.includes("This is your startup check.")), false);

    const historyResponse = await fetch(new URL(`api/agents/${master.id}/talk`, dashboard.url));
    assert.equal(historyResponse.status, 200);
    const history = await historyResponse.text();
    assert.equal(history.includes("This is your startup check."), false);
    assert.equal(history.includes("READY"), false);
  } finally {
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("dashboard SSE sends a 25-second keepalive and clears it when the client closes", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-sse-keepalive-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  const controller = new AbortController();
  try {
    await runner.start();
    await dashboard.start();
    const response = await fetch(new URL("events", dashboard.url), { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await nextSseEvent(reader, { value: "" });
    const keepaliveRead = reader.read();
    t.mock.timers.tick(25_000);
    const keepalive = await keepaliveRead;
    assert.equal(new TextDecoder().decode(keepalive.value), ": keepalive\n\n");
    controller.abort();
    await reader.cancel().catch(() => undefined);
  } finally {
    controller.abort();
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("default talk route honors the provider page-size cap and continues beyond 100 items", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-history-page-cap-"));
  const sessionId = "history-page-cap-session";
  const history: NativeHistoryItem[] = Array.from({ length: 101 }, (_, index) => ({ id: `page-item-${index}`, sessionId,
    role: "assistant", kind: "message", text: `history-${index}`, createdAtMs: index + 1, toolCall: null }));
  const pageSizes: number[] = [];
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(_session, _workspace, cursor = null, pageSize = 100) {
      assert.ok(pageSize <= 100, "provider history page requests never exceed the supported limit");
      pageSizes.push(pageSize);
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: runtime } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    runner.store.createAgent({ id: "history-agent", name: "History agent", provider: "claude", role: "master", teamId: null,
      workspace: root, providerConversationId: sessionId, permissionProfile: "command" });
    await dashboard.start();

    const firstResponse = await fetch(new URL("api/agents/history-agent/talk", dashboard.url));
    assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
    const first = await firstResponse.json() as { items: Array<{ entry?: { text: string } }>; nextCursor: string | null };
    assert.equal(first.items.length, 100);
    assert.equal(first.items[0]?.entry?.text, "history-1");
    assert.equal(first.items.at(-1)?.entry?.text, "history-100");
    assert.ok(first.nextCursor);

    const secondResponse = await fetch(new URL(`api/agents/history-agent/talk?cursor=${encodeURIComponent(first.nextCursor)}`, dashboard.url));
    assert.equal(secondResponse.status, 200, await secondResponse.clone().text());
    const second = await secondResponse.json() as { items: Array<{ entry?: { text: string } }>; nextCursor: string | null };
    assert.deepEqual(second.items.map(item => item.entry?.text), ["history-0"]);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(pageSizes, [100, 100]);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("missing Codex rollout persists a visible notice at the replacement session boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-history-reset-"));
  const previousSessionId = "missing-codex-thread";
  const sessionId = "replacement-codex-thread";
  const noticeText = "Earlier history could not be resumed; started a new Codex session.";
  const liveAgents = new Set<string>();
  let failedAgentId: string | null = null;
  const runtime: RuntimeAdapter = {
    provider: "codex",
    async runTurn(): Promise<TurnResult> {
      return { turnId: "startup", conversationId: sessionId, text: "READY", usage: null,
        plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
    },
    async openSession(options, onStatus, _onModel, onSessionRecovery) {
      if (options.agentId === failedAgentId) throw new Error("Codex authentication failed");
      liveAgents.add(options.agentId);
      onSessionRecovery?.({ previousSessionId, sessionId, occurredAt: "2026-12-04T12:00:00.000Z" });
      onStatus?.("idle");
      return "idle";
    },
    async submitMessage(agentId, text, _onToolCall, clientMessageId) {
      const completion = this.runTurn({ agentId, workspace: root, prompt: text, conversationId: sessionId,
        permissionProfile: "command", mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server",
        guardHookPath: "guard", ipcEndpoint: "ipc", agentToken: "token", privateConfigRoot: "private",
        guardEvidencePath: "evidence", codexGuardStatePath: "state" });
      return { clientMessageId: clientMessageId ?? "startup-message", nativeSessionId: sessionId, completion };
    },
    async readHistoryPage(readSessionId, _workspace, cursor = null, pageSize = 100) {
      assert.equal(readSessionId, sessionId);
      const history: NativeHistoryItem[] = [
        { id: "startup-user", sessionId, role: "user", kind: "message", text: "startup check", createdAtMs: 1, toolCall: null },
        { id: "startup-assistant", sessionId, role: "assistant", kind: "message", text: "READY", createdAtMs: 2, toolCall: null },
      ];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop(agentId) { liveAgents.delete(agentId); },
    hasLiveSession(agentId) { return liveAgents.has(agentId); },
    async close() { liveAgents.clear(); },
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), codex: runtime } });
  const dashboard = new NemoDashboard(runner);
  try {
    runner.store.createAgent({ id: "codex-reset", name: "Codex reset", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: previousSessionId, permissionProfile: "command" });
    // A restart sends no startup turn by default; this seat opts in so the resume (and its replacement-session notice) happens at start.
    runner.store.setAgentStartupTurn("codex-reset", true);
    await runner.start();
    await dashboard.start();
    await waitUntil(() => runner.store.getAgent("codex-reset")?.providerConversationId === sessionId
      && runner.store.getAgent("codex-reset")?.status === "idle");

    const response = await fetch(new URL("api/agents/codex-reset/talk", dashboard.url));
    assert.equal(response.status, 200);
    const page = await response.json() as { items: Array<{ entry?: { text: string } }>; nextCursor: string | null };
    assert.equal(page.items.filter(item => item.entry?.text === noticeText).length, 1);
    assert.equal(page.items[0]?.entry?.text, noticeText);
    assert.equal(runner.store.getAgent("codex-reset")?.providerConversationId, sessionId);

    runner.store.createAgent({ id: "codex-auth-failure", name: "Codex auth failure", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: "auth-failure-thread", permissionProfile: "command" });
    failedAgentId = "codex-auth-failure";
    await assert.rejects(runner.talkToAgent(failedAgentId, "Do not replace this session"), /authentication failed/);
    assert.equal(runner.store.getAgent(failedAgentId)?.providerConversationId, "auth-failure-thread");
    assert.deepEqual(runner.store.conversationNoticesFor(failedAgentId), []);

    await dashboard.close();
    await runner.close();
    const reloaded = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), codex: runtime } });
    try {
      const pages = [];
      let cursor: string | null = null;
      do {
        const page = await reloaded.conversationHistoryPage("codex-reset", cursor, 1);
        pages.push(page);
        cursor = page.nextCursor;
      } while (cursor);
      const chronological = chronologicalConversationTimeline(pages);
      assert.deepEqual(chronological.map(item => item.kind === "entry" ? item.entry.text : item.message.text),
        [noticeText, "startup check", "READY"]);
      assert.equal(chronological.filter(item => item.kind === "entry" && item.entry.text === noticeText).length, 1);
    } finally { await reloaded.close(); }
  } finally {
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("catalog reload updates open dashboard streams and fresh state reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-catalog-refresh-"));
  const claude = fakeRuntime("claude");
  let catalog = { defaultModel: "claude-v1", models: [{ value: "claude-v1", displayName: "Claude One" }] };
  claude.listModels = async () => catalog;
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude, codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  const controllers = [new AbortController(), new AbortController(), new AbortController()];
  let stateProjections = 0;
  const listTeams = runner.store.listTeams.bind(runner.store);
  runner.store.listTeams = () => { stateProjections++; return listTeams(); };
  try {
    await runner.start();
    runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    runner.store.createAgent({ id: "worker", name: "worker", provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    await dashboard.start();
    const streams = await Promise.all(controllers.map(async controller => {
      const response = await fetch(new URL("events", dashboard.url), { signal: controller.signal });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const buffer = { value: "" };
      const snapshot = await nextSseEvent(reader, buffer) as { state: DashboardState };
      assert.equal(snapshot.state.providerDefaults.claude, "claude-v1");
      assert.equal(snapshot.state.providerModelNames.claude["claude-v1"], "Claude One");
      return { reader, buffer };
    }));

    stateProjections = 0;
    catalog = { defaultModel: "claude-v2", models: [{ value: "claude-v2", displayName: "Claude Two" }] };
    await runner.reloadProviderModels("claude");

    for (const stream of streams) {
      const event = await nextSseEvent(stream.reader, stream.buffer) as { type: string; state: Partial<DashboardState> };
      assert.equal(event.type, "patch");
      assert.equal(event.state.providerDefaults?.claude, "claude-v2");
      assert.equal(event.state.providerModelNames?.claude["claude-v2"], "Claude Two");
      assert.equal(event.state.providerModelNames?.claude["claude-v1"], undefined);
    }
    assert.equal(stateProjections, 1);

    controllers[0]!.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
    stateProjections = 0;
    runner.store.updateAgent("master", { status: "working" });
    const singleClientPatch = await nextSseEvent(streams[1]!.reader, streams[1]!.buffer) as { changedAgentId: string; state: Partial<DashboardState> };
    assert.equal(singleClientPatch.changedAgentId, "master");
    assert.equal(singleClientPatch.state.agents?.[0]?.status, "working");
    assert.equal(stateProjections, 1);

    const reconnectResponse = await fetch(new URL("events", dashboard.url), { signal: controllers[2]!.signal });
    assert.equal(reconnectResponse.status, 200);
    const reconnectReader = reconnectResponse.body!.getReader();
    const reconnectBuffer = { value: "" };
    const reconnectSnapshot = await nextSseEvent(reconnectReader, reconnectBuffer) as { type: string; state: DashboardState };
    assert.equal(reconnectSnapshot.type, "snapshot");
    assert.equal(reconnectSnapshot.state.agents[0]?.status, "working");
    assert.equal(reconnectSnapshot.state.providerDefaults.claude, "claude-v2");
    assert.equal(reconnectSnapshot.state.providerModelNames.claude["claude-v2"], "Claude Two");

    stateProjections = 0;
    runner.store.notifyAgentChanged("master");
    runner.store.notifyAgentChanged("worker");
    for (const stream of [streams[1]!, { reader: reconnectReader, buffer: reconnectBuffer }]) {
      for (const changedAgentId of ["master", "worker"]) {
        const event = await nextSseEvent(stream.reader, stream.buffer) as { changedAgentId: string; state: Partial<DashboardState> };
        assert.equal(event.changedAgentId, changedAgentId);
        assert.deepEqual(event.state, {});
      }
    }
    assert.equal(stateProjections, 2);

    const response = await fetch(new URL("api/state", dashboard.url));
    assert.equal(response.status, 200);
    const state = await response.json() as DashboardState;
    assert.equal(state.providerDefaults.claude, "claude-v2");
    assert.equal(state.providerModelNames.claude["claude-v2"], "Claude Two");
    assert.equal(state.providerModelNames.claude["claude-v1"], undefined);
  } finally {
    controllers.forEach(controller => controller.abort());
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("catalog reload during SSE bootstrap includes the newest metadata in its first snapshot", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-catalog-bootstrap-"));
  const claude = fakeRuntime("claude");
  let catalog = { defaultModel: "claude-v1", models: [{ value: "claude-v1", displayName: "Claude One" }] };
  let releaseInitial!: (value: typeof catalog) => void;
  let initialStarted!: () => void;
  const initialCatalog = new Promise<typeof catalog>(resolve => { releaseInitial = resolve; });
  const started = new Promise<void>(resolve => { initialStarted = resolve; });
  let listCalls = 0;
  claude.listModels = async () => {
    listCalls++;
    if (listCalls === 1) { initialStarted(); return await initialCatalog; }
    return catalog;
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude, codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  const controller = new AbortController();
  try {
    await runner.start();
    await dashboard.start();
    const responsePromise = fetch(new URL("events", dashboard.url), { signal: controller.signal });
    await started;
    catalog = { defaultModel: "claude-v2", models: [{ value: "claude-v2", displayName: "Claude Two" }] };
    await runner.reloadProviderModels("claude");
    releaseInitial({ defaultModel: "claude-v1", models: [{ value: "claude-v1", displayName: "Claude One" }] });
    const response = await responsePromise;
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const buffer = { value: "" };
    const snapshot = await nextSseEvent(reader, buffer) as { type: string; state: DashboardState };
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.state.providerDefaults.claude, "claude-v2");
    assert.equal(snapshot.state.providerModelNames.claude["claude-v2"], "Claude Two");
    assert.equal(snapshot.state.providerModelNames.claude["claude-v1"], undefined);
    const state = await (await fetch(new URL("api/state", dashboard.url))).json() as DashboardState;
    assert.equal(state.providerDefaults.claude, "claude-v2");
    assert.equal(listCalls, 2);
  } finally {
    controller.abort();
    releaseInitial(catalog);
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("catalog lookup abandoned after the last SSE disconnect cannot overwrite a later reload", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-catalog-reconnect-race-"));
  const claude = fakeRuntime("claude");
  let catalog = { defaultModel: "claude-v1", models: [{ value: "claude-v1", displayName: "Claude One" }] };
  let releaseInitial!: (value: typeof catalog) => void;
  let initialStarted!: () => void;
  const initialCatalog = new Promise<typeof catalog>(resolve => { releaseInitial = resolve; });
  const started = new Promise<void>(resolve => { initialStarted = resolve; });
  let listCalls = 0;
  claude.listModels = async () => {
    listCalls++;
    if (listCalls === 1) { initialStarted(); return await initialCatalog; }
    return catalog;
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude, codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  const controller = new AbortController();
  const reconnected = new AbortController();
  try {
    await runner.start();
    await dashboard.start();
    const firstResponsePromise = fetch(new URL("events", dashboard.url), { signal: controller.signal });
    await started;
    controller.abort();
    await assert.rejects(firstResponsePromise, error => error instanceof Error && error.name === "AbortError");
    await new Promise<void>(resolve => setImmediate(resolve));

    catalog = { defaultModel: "claude-v2", models: [{ value: "claude-v2", displayName: "Claude Two" }] };
    await runner.reloadProviderModels("claude");

    const responseResult = await Promise.race([
      fetch(new URL("events", dashboard.url), { signal: reconnected.signal }).then(response => ({ response })),
      new Promise<{ timedOut: true }>(resolve => setTimeout(() => resolve({ timedOut: true }), 250)),
    ]);
    assert.ok("response" in responseResult, "reconnected SSE should not reuse the abandoned model lookup");
    const response = responseResult.response;
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const buffer = { value: "" };
    const snapshotResult = await Promise.race([
      nextSseEvent(reader, buffer).then(event => ({ event })),
      new Promise<{ timedOut: true }>(resolve => setTimeout(() => resolve({ timedOut: true }), 250)),
    ]);
    assert.ok("event" in snapshotResult, "reconnected SSE should not wait for the abandoned model lookup");
    const snapshot = snapshotResult.event as { type: string; state: DashboardState };
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.state.providerDefaults.claude, "claude-v2");
    assert.equal(snapshot.state.providerModelNames.claude["claude-v2"], "Claude Two");
    assert.equal(snapshot.state.providerModelNames.claude["claude-v1"], undefined);
    assert.equal(listCalls, 2);
    releaseInitial({ defaultModel: "claude-v1", models: [{ value: "claude-v1", displayName: "Claude One" }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    const latest = await (await fetch(new URL("api/state", dashboard.url))).json() as DashboardState;
    assert.equal(latest.providerDefaults.claude, "claude-v2");
  } finally {
    controller.abort();
    reconnected.abort();
    releaseInitial(catalog);
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("catalog lookup stops retrying after its last SSE subscriber disconnects", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-catalog-abandoned-"));
  const claude = fakeRuntime("claude");
  let catalog = { defaultModel: "claude-v1", models: [{ value: "claude-v1", displayName: "Claude One" }] };
  let releaseInitial!: (value: typeof catalog) => void;
  let initialStarted!: () => void;
  const initialCatalog = new Promise<typeof catalog>(resolve => { releaseInitial = resolve; });
  const started = new Promise<void>(resolve => { initialStarted = resolve; });
  let listCalls = 0;
  claude.listModels = async () => {
    listCalls++;
    if (listCalls === 1) { initialStarted(); return await initialCatalog; }
    return catalog;
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude, codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  const controller = new AbortController();
  const reconnected = new AbortController();
  try {
    await runner.start();
    await dashboard.start();
    const firstResponsePromise = fetch(new URL("events", dashboard.url), { signal: controller.signal });
    await started;
    controller.abort();
    await assert.rejects(firstResponsePromise, error => error instanceof Error && error.name === "AbortError");
    await new Promise<void>(resolve => setImmediate(resolve));

    releaseInitial({ defaultModel: "claude-v1", models: [{ value: "claude-v1", displayName: "Claude One" }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(listCalls, 1, "disconnected lookup must not retry without a subscriber");

    catalog = { defaultModel: "claude-v2", models: [{ value: "claude-v2", displayName: "Claude Two" }] };
    await runner.reloadProviderModels("claude");
    assert.equal(listCalls, 2);

    const responseResult = await Promise.race([
      fetch(new URL("events", dashboard.url), { signal: reconnected.signal }).then(response => ({ response })),
      new Promise<{ timedOut: true }>(resolve => setTimeout(() => resolve({ timedOut: true }), 250)),
    ]);
    assert.ok("response" in responseResult, "new subscriber should read the reloaded catalog");
    const response = responseResult.response;
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const buffer = { value: "" };
    const snapshot = await nextSseEvent(reader, buffer) as { type: string; state: DashboardState };
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.state.providerDefaults.claude, "claude-v2");
    assert.equal(snapshot.state.providerModelNames.claude["claude-v2"], "Claude Two");
    assert.equal(snapshot.state.providerModelNames.claude["claude-v1"], undefined);
  } finally {
    controller.abort();
    reconnected.abort();
    releaseInitial(catalog);
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("dashboard separates client input errors from safe provider failure responses", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-errors-"));
  const codex = fakeRuntime("codex");
  codex.listModels = async () => { throw new Error("ECONNRESET /tmp/private/provider token=sk-12345678901234567890"); };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    await dashboard.start();
    const page = await (await fetch(dashboard.url)).text();
    const token = /<meta name="nemo-session" content="([A-Za-z0-9_-]+)">/.exec(page)?.[1];
    assert.ok(token);
    const headers = { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token };
    const invalid = await fetch(new URL("api/roles", dashboard.url), { method: "POST", headers, body: "{" });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json() as { error: string }).error, /valid JSON/);

    const finished = runner.store.createAgent({ id: "finished-agent", name: "Finished agent", provider: "codex", role: "worker",
      teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    runner.store.updateAgent(finished.id, { status: "finished" });
    const stopped = await fetch(new URL(`api/agents/${finished.id}/talk`, dashboard.url), { method: "POST", headers,
      body: JSON.stringify({ text: "Please continue." }) });
    assert.equal(stopped.status, 409);
    assert.deepEqual(await stopped.json(), { error: "This agent is stopped and cannot receive messages." });

    const failed = await fetch(new URL("api/models/codex", dashboard.url));
    assert.equal(failed.status, 500);
    const body = await failed.json() as { error: string };
    assert.match(body.error, /ECONNRESET/);
    assert.match(body.error, /Retry the request/);
    assert.doesNotMatch(body.error, /\/tmp\/private|sk-12345678901234567890|at .*\(/);
  } finally {
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("effort API validates harness choices and persists role inheritance and agent overrides", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-effort-"));
  const codex = fakeRuntime("codex");
  codex.listModels = async () => ({ defaultModel: "codex-effort", models: [
    { value: "codex-effort", displayName: "Codex Effort", supportedEffortLevels: ["low", "high"], defaultEffortLevel: "high" },
    { value: "codex-no-effort", displayName: "Codex No Effort" },
  ] });
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    const worker = runner.store.createAgent({ id: "effort-api-worker", name: "Effort API worker", provider: "codex", role: "worker", teamId: null,
      assignedRole: "default-worker", workspace: root, providerConversationId: null, permissionProfile: "command" });
    await dashboard.start();
    const page = await (await fetch(dashboard.url)).text();
    const token = /<meta name="nemo-session" content="([A-Za-z0-9_-]+)">/.exec(page)?.[1];
    assert.ok(token);
    const headers = { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token };
    const updateRole = (codexModel: string, codexEffort: string) => fetch(new URL("api/roles/default-worker", dashboard.url), {
      method: "POST", headers, body: JSON.stringify({ codexModel, codexEffort, claudeModel: "", claudeEffort: "", instructions: "" }),
    });
    const preferenceUrl = new URL(`api/agents/${worker.id}/preferences`, dashboard.url);
    const updatePreferences = (body: Record<string, unknown>) => fetch(preferenceUrl, { method: "POST", headers, body: JSON.stringify(body) });
    const defaultModelPreference = await updatePreferences({ effort: "low" });
    assert.equal(defaultModelPreference.status, 200, await defaultModelPreference.clone().text());
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], ["low", true]);
    await updatePreferences({ effort: null });
    const defaultModelRole = await updateRole("", "high");
    assert.equal(defaultModelRole.status, 200, await defaultModelRole.clone().text());
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], ["high", false]);

    const roleSaved = await updateRole("codex-effort", "high");
    assert.equal(roleSaved.status, 200, await roleSaved.clone().text());
    assert.equal((await roleSaved.json() as { codexEffort: string }).codexEffort, "high");
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], ["high", false]);

    const invalid = await updatePreferences({ effort: "medium" });
    assert.equal(invalid.status, 400);
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], ["high", false]);
    const explicit = await updatePreferences({ effort: "low" });
    assert.equal(explicit.status, 200, await explicit.clone().text());
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], ["low", true]);
    await updateRole("codex-effort", "high");
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], ["low", true]);
    const inherited = await updatePreferences({ effort: null });
    assert.equal(inherited.status, 200);
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], ["high", false]);
    const changedModel = await updatePreferences({ model: "codex-no-effort", effort: null });
    assert.equal(changedModel.status, 200, await changedModel.clone().text());
    assert.deepEqual([runner.store.getAgent(worker.id)?.effort, runner.store.getAgent(worker.id)?.effortOverride], [null, true]);

    await updateRole("codex-no-effort", "");
    const modelResetAgent = runner.store.createAgent({ id: "effort-model-reset", name: "Effort model reset", provider: "codex", role: "worker", teamId: null,
      assignedRole: "default-worker", workspace: root, providerConversationId: null, permissionProfile: "command", model: "codex-effort", modelOverride: true,
      effort: "high", effortOverride: true });
    const modelReset = await fetch(new URL(`api/agents/${modelResetAgent.id}/preferences`, dashboard.url), {
      method: "POST", headers, body: JSON.stringify({ model: null }),
    });
    assert.equal(modelReset.status, 200, await modelReset.clone().text());
    assert.deepEqual([runner.store.getAgent(modelResetAgent.id)?.effort, runner.store.getAgent(modelResetAgent.id)?.effortOverride], [null, false]);

    runner.store.saveCustomRole({ key: "effort-source", name: "Effort source", claudeModel: "", codexModel: "codex-effort", codexEffort: "", instructions: "" });
    const roleResetAgent = runner.store.createAgent({ id: "effort-role-reset", name: "Effort role reset", provider: "codex", role: "worker", teamId: null,
      assignedRole: "effort-source", workspace: root, providerConversationId: null, permissionProfile: "command", model: "codex-effort", modelOverride: false,
      effort: "high", effortOverride: true });
    const roleReset = await fetch(new URL(`api/agents/${roleResetAgent.id}/preferences`, dashboard.url), {
      method: "POST", headers, body: JSON.stringify({ assignedRole: "default-worker" }),
    });
    assert.equal(roleReset.status, 200, await roleReset.clone().text());
    assert.deepEqual([runner.store.getAgent(roleResetAgent.id)?.effort, runner.store.getAgent(roleResetAgent.id)?.effortOverride], [null, false]);

    await updateRole("codex-effort", "high");
    const roleModelResetAgent = runner.store.createAgent({ id: "effort-role-model-reset", name: "Effort role model reset", provider: "codex", role: "worker", teamId: null,
      assignedRole: "default-worker", workspace: root, providerConversationId: null, permissionProfile: "command", model: "codex-effort", modelOverride: false,
      effort: "high", effortOverride: true });
    const roleModelChanged = await updateRole("codex-no-effort", "");
    assert.equal(roleModelChanged.status, 200, await roleModelChanged.clone().text());
    assert.deepEqual([runner.store.getAgent(roleModelResetAgent.id)?.model, runner.store.getAgent(roleModelResetAgent.id)?.modelOverride,
      runner.store.getAgent(roleModelResetAgent.id)?.effort, runner.store.getAgent(roleModelResetAgent.id)?.effortOverride], ["codex-no-effort", false, null, false]);
  } finally {
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("effort cap API is same-origin guarded, validates levels, persists, and shows a user-set level above the cap flagged", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-effort-cap-"));
  const codex = fakeRuntime("codex");
  codex.listModels = async () => ({ defaultModel: "codex-effort", models: [
    { value: "codex-effort", displayName: "Codex Effort", supportedEffortLevels: ["low", "medium", "high", "xhigh"], defaultEffortLevel: "medium" }] });
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    const worker = runner.store.createAgent({ id: "cap-worker", name: "Cap worker", provider: "codex", role: "worker", teamId: null,
      assignedRole: "default-worker", workspace: root, providerConversationId: null, permissionProfile: "command", model: "codex-effort", modelOverride: true,
      effort: "xhigh", effortOverride: true });
    await dashboard.start();
    const origin = new URL(dashboard.url).origin;
    const page = await (await fetch(dashboard.url)).text();
    const token = /<meta name="nemo-session" content="([A-Za-z0-9_-]+)">/.exec(page)?.[1];
    assert.ok(token);
    const capUrl = new URL("api/settings/effort-cap", dashboard.url);
    const body = JSON.stringify({ effortCap: "medium" });
    // Same-origin session check, table-driven: no session and a wrong Origin are refused and change nothing.
    for (const [label, headers, status] of [
      ["no session", { "Content-Type": "application/json", Origin: origin }, 403],
      ["wrong origin", { "Content-Type": "application/json", Origin: "http://evil.example", "X-Nemo-Session": token }, 403],
      ["correct", { "Content-Type": "application/json", Origin: origin, "X-Nemo-Session": token }, 200],
    ] as const) {
      const response = await fetch(capUrl, { method: "POST", headers, body });
      assert.equal(response.status, status, label);
      assert.equal(runner.store.getGlobalEffortCap(), status === 200 ? "medium" : null, label);
    }
    const headers = { "Content-Type": "application/json", Origin: origin, "X-Nemo-Session": token };
    const invalid = await fetch(capUrl, { method: "POST", headers, body: JSON.stringify({ effortCap: "ludicrous" }) });
    assert.equal(invalid.status, 400);
    assert.equal(runner.store.getGlobalEffortCap(), "medium", "an invalid level changes nothing");

    // The user-set xhigh stays as chosen and is flagged, never clamped.
    const state = await (await fetch(new URL("api/state", dashboard.url))).json() as { globalEffortCap: string | null;
      agents: Array<{ id: string; effort: string | null; effortCap: string | null; effortAboveCapByUser: boolean; effortMode: string }> };
    assert.equal(state.globalEffortCap, "medium");
    const shown = state.agents.find(agent => agent.id === worker.id);
    assert.deepEqual([shown?.effort, shown?.effortCap, shown?.effortAboveCapByUser, shown?.effortMode], ["xhigh", "medium", true, "fixed"]);
    assert.equal(runner.store.getAgent(worker.id)?.effort, "xhigh");

    // A role cap is saved with the role, kept when a later save omits it, and cleared with null.
    const roleUrl = new URL("api/roles/default-worker", dashboard.url);
    const saveRole = (extra: Record<string, unknown>) => fetch(roleUrl, { method: "POST", headers,
      body: JSON.stringify({ codexModel: "", codexEffort: "", claudeModel: "", claudeEffort: "", instructions: "", ...extra }) });
    assert.equal((await saveRole({ effortCap: "low" })).status, 200);
    assert.equal(runner.store.getRoleDefinition("default-worker")?.effortCap, "low");
    assert.equal((await saveRole({})).status, 200);
    assert.equal(runner.store.getRoleDefinition("default-worker")?.effortCap, "low", "omitting the cap keeps it");
    assert.equal((await saveRole({ effortCap: null })).status, 200);
    assert.equal(runner.store.getRoleDefinition("default-worker")?.effortCap, null);
    assert.equal((await saveRole({ effortCap: "ludicrous" })).status, 400);

    // Clearing the global cap.
    assert.equal((await fetch(capUrl, { method: "POST", headers, body: JSON.stringify({ effortCap: null }) })).status, 200);
    assert.equal(runner.store.getGlobalEffortCap(), null);
    // The shared ladder is served to the page.
    const ladder = await fetch(new URL("effort-levels.js", dashboard.url));
    assert.equal(ladder.status, 200);
    assert.match(await ladder.text(), /xhigh/);
  } finally {
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP and runner message limits preserve raw and trimmed boundary checks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-message-limit-api-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    await dashboard.start();
    const page = await (await fetch(dashboard.url)).text();
    const token = /<meta name="nemo-session" content="([^\"]+)">/.exec(page)?.[1];
    assert.ok(token);
    const headers = { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token };
    const post = (text: string) => fetch(new URL("api/agents/master/talk", dashboard.url), {
      method: "POST", headers, body: JSON.stringify({ text }),
    });

    for (const text of ["x".repeat(MAX_MESSAGE_LENGTH), ` ${"x".repeat(MAX_MESSAGE_LENGTH - 2)} `]) {
      const response = await post(text);
      assert.equal(response.status, 202);
      await response.json();
    }
    for (const text of ["x".repeat(MAX_MESSAGE_LENGTH + 1), ` ${"x".repeat(MAX_MESSAGE_LENGTH - 1)} `]) {
      const response = await post(text);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "Message text is required and must be within the supported size limit." });
    }

    const runnerPaddedOverRaw = ` ${"x".repeat(MAX_MESSAGE_LENGTH)} `;
    assert.ok(runnerPaddedOverRaw.length > MAX_MESSAGE_LENGTH);
    const entry = await runner.talkToAgent("master", runnerPaddedOverRaw);
    assert.equal(entry.text.length, MAX_MESSAGE_LENGTH);
    await assert.rejects(runner.talkToAgent("master", "x".repeat(MAX_MESSAGE_LENGTH + 1)), /Message exceeds the local service size limit\./);
  } finally {
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("provider catalogues cache success for the runner lifetime and retry failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-model-catalog-cache-"));
  let claudeLookups = 0;
  let codexLookups = 0;
  const claude = fakeRuntime("claude");
  const codex = fakeRuntime("codex");
  claude.listModels = async () => {
    claudeLookups++;
    if (claudeLookups === 1) throw new Error("temporary catalogue failure");
    return { defaultModel: "claude-sonnet-5-5", models: [
      { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-5-5" },
      { value: "fable", displayName: "Fable", resolvedModel: "claude-fable-5-2" },
      { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" },
      { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-5-5" },
    ] };
  };
  codex.listModels = async () => {
    codexLookups++;
    return { defaultModel: "gpt-6.2-sol", models: [{ value: "gpt-6.2-sol", displayName: "GPT-6.2 Sol" }] };
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude, codex } });
  try {
    await runner.start();
    assert.deepEqual(await runner.providerModelDisplayInfo(), {
      defaults: { claude: null, codex: "gpt-6.2-sol", antigravity: null },
      names: { claude: {}, codex: { "gpt-6.2-sol": "GPT-6.2 Sol" }, antigravity: {} },
    });
    assert.deepEqual(await runner.providerModelDisplayInfo(), {
      defaults: { claude: "claude-sonnet-5-5", codex: "gpt-6.2-sol", antigravity: null },
      names: { claude: {
        sonnet: "Sonnet 5.5", "claude-sonnet-5-5": "Sonnet 5.5",
        fable: "Fable 5.2", "claude-fable-5-2": "Fable 5.2",
        opus: "Opus 5.5", "claude-opus-5-5": "Opus 5.5",
        haiku: "Haiku 5.5", "claude-haiku-5-5": "Haiku 5.5",
      }, codex: { "gpt-6.2-sol": "GPT-6.2 Sol" }, antigravity: {} },
    });
    await runner.listProviderModels("claude");
    await runner.listProviderModels("codex");
    assert.equal(claudeLookups, 2);
    assert.equal(codexLookups, 1);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("dashboard serves state and requires same-origin session authorization for changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-http-"));
  const codexRuns: TurnOptions[] = [];
  const nativeErrors: string[] = [];
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex", options => codexRuns.push(options)) },
    onError: (_agent, error) => nativeErrors.push(error.message),
    prepareRuntimeConfig: async () => ({ mcpConfigPath: "mcp", hookConfigPath: "hook", mcpServerPath: "server", guardHookPath: "guard",
      ipcEndpoint: "endpoint", agentToken: "token", privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state" }) });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    runner.store.createAgent({ id: "legacy-chat", name: "Legacy chat", provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const legacySetup = new Database(path.join(root, "nemo.sqlite"));
    legacySetup.prepare("UPDATE agents SET conversation_id = ? WHERE id = ?").run("old-native-session", "legacy-chat");
    legacySetup.prepare("INSERT INTO messages (sender_id, recipient_id, text) VALUES (?, ?, ?)").run("master", "legacy-chat", "Retained legacy record.");
    legacySetup.close();
    await dashboard.start();
    const home = await fetch(dashboard.url);
    const page = await home.text();
    const token = /<meta name="nemo-session" content="([A-Za-z0-9_-]+)">/.exec(page)?.[1];
    assert.ok(token);
    const unsupportedHistory = await fetch(new URL("api/agents/legacy-chat/talk", dashboard.url));
    assert.equal(unsupportedHistory.status, 409);
    assert.match((await unsupportedHistory.json() as { error: string }).error, /existing chat.*legacy SQLite history is retained/i);
    const retainedLegacy = new Database(path.join(root, "nemo.sqlite"));
    assert.equal((retainedLegacy.prepare("SELECT COUNT(*) AS count FROM messages WHERE recipient_id = ?").get("legacy-chat") as { count: number }).count, 1);
    retainedLegacy.close();
    assert.match(home.headers.get("content-security-policy") ?? "", /script-src 'self' 'nonce-[A-Za-z0-9_-]+'/);
    assert.match(page, /"three\/addons\/":"\/vendor\/three\/examples\/jsm\/"/);
    assert.match(page, /<script type="module" src="\/dashboard\.js"><\/script>/);
    assert.match(page, /\[hidden\]\{display:none!important\}/);
    assert.match(page, /rel="alternate icon" type="image\/png" sizes="16x16" href="\/icons\/nemo-helmet-16\.png"/);
    assert.match(page, /rel="alternate icon" type="image\/png" sizes="32x32" href="\/icons\/nemo-helmet-32\.png"/);
    assert.match(page, /<link id="nemo-icon" rel="icon" type="image\/svg\+xml"/, "the live page icon is the accent-coloured SVG helmet");
    assert.match(page, /<svg [^>]*class="brand-mark"/, "the header mark is the SVG helmet");
    for (const [iconPath, size] of [
      ["icons/nemo-helmet-16.png", 16], ["icons/nemo-helmet-32.png", 32],
      ["icons/nemo-helmet-header-1x.png", 30], ["icons/nemo-helmet-header-2x.png", 60],
    ] as const) {
      const iconResponse = await fetch(new URL(iconPath, dashboard.url));
      assert.equal(iconResponse.status, 200);
      assert.equal(iconResponse.headers.get("content-type"), "image/png");
      const bytes = Buffer.from(await iconResponse.arrayBuffer());
      assert.deepEqual(bytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      assert.equal(bytes.readUInt32BE(16), size);
      assert.equal(bytes.readUInt32BE(20), size);
    }
    const client = await fetch(new URL("dashboard.js", dashboard.url));
    assert.equal(client.status, 200);
    const clientSource = await client.text();
    assert.match(clientSource, /renderMarkdown/);
    assert.match(clientSource, /model-display\.js/);
    assert.match(clientSource, /inspectorRow\("Permissions", permissionProfileLabel\(agent\.permissionProfile\)\)/);
    assert.match(clientSource, /Decommission agent/);
    const settings = await fetch(new URL("dashboard-settings.js", dashboard.url));
    assert.equal(settings.status, 200);
    assert.equal(settings.headers.get("content-type"), "text/javascript; charset=utf-8");
    const settingsSource = await settings.text();
    assert.match(settingsSource, /class DashboardSettings/);
    assert.doesNotMatch(settingsSource, /Decommission agent|inspectorRow\("Agent"/);
    const composerDrafts = await fetch(new URL("composer-drafts.js", dashboard.url));
    assert.equal(composerDrafts.status, 200);
    assert.equal(composerDrafts.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.match(await composerDrafts.text(), /class ComposerDraftState/);
    assert.equal((await fetch(new URL("model-display.js", dashboard.url))).status, 200);
    assert.equal((await fetch(new URL("harness.js", dashboard.url))).status, 200);
    const providerMetadata = await fetch(new URL("provider/metadata.js", dashboard.url));
    assert.equal(providerMetadata.status, 200);
    assert.equal(providerMetadata.headers.get("content-type"), "text/javascript; charset=utf-8");
    const providerMetadataSource = await providerMetadata.text();
    assert.match(providerMetadataSource, /antigravity/);
    assert.doesNotMatch(providerMetadataSource, /node:/);
    assert.equal((await fetch(new URL("dashboard-model-options.js", dashboard.url))).status, 200);
    assert.equal((await fetch(new URL("dashboard-context-menu.js", dashboard.url))).status, 200);
    const roles = await fetch(new URL("roles.js", dashboard.url));
    assert.equal(roles.status, 200);
    assert.equal(roles.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.match(await roles.text(), /rolesAvailableForAgent/);
    assert.equal((await fetch(new URL("model-viewer.js", dashboard.url))).status, 200);
    assert.equal((await fetch(new URL("vendor/three/build/three.module.js", dashboard.url))).status, 200);
    assert.equal((await fetch(new URL("vendor/three/examples/jsm/loaders/STLLoader.js", dashboard.url))).status, 200);
    const stateResponse = await fetch(new URL("api/state", dashboard.url));
    const state = await stateResponse.json() as { counts: { total: number; idle: number }; plans: { claude: { available: boolean } }; conversations?: unknown; messages?: unknown; roles: Array<{ key: string }> };
    assert.deepEqual(state.counts, { total: 2, working: 0, finished: 0, idle: 2 });
    assert.equal(state.plans.claude.available, false);
    assert.equal("conversations" in state, false);
    assert.equal("messages" in state, false);
    assert.deepEqual(state.roles.map(role => role.key), ["nemo-control", "team-lead", "default-worker"]);

    const missingConversation = await fetch(new URL("api/agents/missing/talk", dashboard.url));
    assert.equal(missingConversation.status, 404);

    const talk = await fetch(new URL("api/agents/master/talk", dashboard.url), { method: "POST", headers: {
      "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token,
    }, body: JSON.stringify({ text: "Continue the review." }) });
    assert.equal(talk.status, 202, await talk.clone().text());
    const accepted = (await talk.json() as { entry: { role: string; text: string; status: string } }).entry;
    assert.deepEqual([accepted.role, accepted.text, accepted.status], ["user", "Continue the review.", "working"]);
    await waitUntil(() => runner.store.getAgent("master")?.status === "idle" || nativeErrors.length > 0);
    assert.deepEqual(nativeErrors, []);
    const legacy = new Database(path.join(root, "nemo.sqlite"));
    legacy.prepare("INSERT INTO messages (sender_id, recipient_id, text) VALUES (?, ?, ?)").run("master", "master", "Direct-message history.");
    legacy.close();
    const conversationResponse = await fetch(new URL("api/agents/master/talk", dashboard.url));
    assert.equal(conversationResponse.status, 200);
    const conversation = await conversationResponse.json() as { agentId: string; items: Array<{ kind: string; entry?: { role: string; text: string; status: string }; message?: { text: string } }>; nextCursor: string | null };
    assert.equal(conversation.agentId, "master");
    assert.deepEqual(conversation.items.filter(item => item.kind === "entry").map(item => [item.entry?.role, item.entry?.text]), [
      ["user", "Continue the review."], ["assistant", "offline turn"],
    ]);
    assert.equal(conversation.items[0]?.entry?.status, "complete");
    assert.deepEqual(conversation.items.filter(item => item.kind === "message").map(item => item.message?.text), [],
      "legacy SQLite message rows are not used as a transcript fallback");
    assert.equal(conversation.nextCursor, null);
    const invalidCursor = await fetch(new URL("api/agents/master/talk?cursor=not-a-cursor", dashboard.url));
    assert.equal(invalidCursor.status, 400);

    await writeFile(path.join(root, "model.bin"), Buffer.from([9, 8, 7]));
    await writeFile(path.join(root, "model.gltf"), JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "model.bin", byteLength: 3 }] }));
    const artifact = await publishWorkspaceArtifact(runner.store.getAgent("master")!, "model.gltf", root, runner.store);
    const stored = runner.store.getArtifact(artifact.id)!;
    assert.deepEqual(await readFile(path.join(path.dirname(stored.storagePath), "files", "model.bin")), Buffer.from([9, 8, 7]));
    const resource = await fetch(new URL(`api/artifacts/${artifact.id}/files/model.bin`, dashboard.url));
    assert.equal(resource.status, 200, await resource.clone().text());
    assert.deepEqual(Buffer.from(await resource.arrayBuffer()), Buffer.from([9, 8, 7]));
    await writeFile(path.join(root, "active.html"), "<script>parent.document.body.textContent='changed'</script>");
    const activeArtifact = await publishWorkspaceArtifact(runner.store.getAgent("master")!, "active.html", root, runner.store);
    const activeResponse = await fetch(new URL(`api/artifacts/${activeArtifact.id}/content`, dashboard.url));
    assert.match(activeResponse.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.equal(activeResponse.headers.get("x-content-type-options"), "nosniff");

    const unauthorized = await fetch(new URL("api/teams", dashboard.url), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "No" }) });
    assert.equal(unauthorized.status, 403);
    const created = await fetch(new URL("api/teams", dashboard.url), { method: "POST", headers: {
      "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token,
    }, body: JSON.stringify({ name: "Team A" }) });
    assert.equal(created.status, 201);
    const teamId = (await created.json() as { id: string; name: string }).id;
    runner.store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-role-model", codexModel: "codex-role-model", instructions: "" });
    const spawnHeaders = { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token };
    const duplicate = await fetch(new URL("api/teams", dashboard.url), { method: "POST", headers: spawnHeaders,
      body: JSON.stringify({ name: " Team A " }) });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), { error: "A team with that name already exists." });
    assert.deepEqual(runner.store.listTeams().map(team => team.id), [teamId]);
    const missingRoleAndModel = await fetch(new URL("api/agents", dashboard.url), { method: "POST", headers: spawnHeaders,
      body: JSON.stringify({ name: "missing-choice", provider: "claude", teamId, workspace: root, prompt: "Do work" }) });
    assert.equal(missingRoleAndModel.status, 400);
    assert.match(await missingRoleAndModel.text(), /Set a role or model/);
    runner.store.saveCustomRole({ key: "research-worker", name: "Research Worker", claudeModel: "claude-research", codexModel: "codex-research", instructions: "Use reproducible evidence." });
    const spawn = async (role: "lead" | "worker", provider: Provider, name: string, targetTeamId = teamId) => await fetch(new URL("api/agents", dashboard.url), { method: "POST", headers: {
      "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token,
    }, body: JSON.stringify({ name, provider, role, teamId: targetTeamId, workspace: root, prompt: `Work for ${name}` }) });
    const leadResponse = await spawn("lead", "claude", "lead-a");
    assert.equal(leadResponse.status, 201, await leadResponse.clone().text());
    const lead = await leadResponse.json() as { id: string };
    const workerResponse = await spawn("worker", "codex", "worker-a");
    assert.equal(workerResponse.status, 201, await workerResponse.clone().text());
    const worker = await workerResponse.json() as { id: string; assignedRole: string; model: string | null };
    const otherTeam = runner.createDashboardTeam("Team B");
    const duplicateSeat = await spawn("lead", "claude", " worker-a ", otherTeam.id);
    assert.equal(duplicateSeat.status, 409);
    assert.deepEqual(await duplicateSeat.json(), { error: "A seat with that name already exists." });
    assert.equal(runner.store.getTeam(otherTeam.id)?.leadId, null);
    assert.equal(worker.assignedRole, "default-worker");
    assert.equal(worker.model, "codex-role-model");
    const preferenceUrl = new URL(`api/agents/${worker.id}/preferences`, dashboard.url);
    const updatePreferences = (body: unknown) => fetch(preferenceUrl, { method: "POST", headers: spawnHeaders, body: JSON.stringify(body) });
    const disallowedRole = await updatePreferences({ assignedRole: "nemo-control" });
    assert.equal(disallowedRole.status, 400);
    assert.match(await disallowedRole.text(), /not available for this agent position/);
    assert.equal(runner.store.getAgent(worker.id)?.assignedRole, "default-worker");
    const inheritedCustomRole = await updatePreferences({ assignedRole: "research-worker" });
    assert.equal(inheritedCustomRole.status, 200, await inheritedCustomRole.clone().text());
    const inherited = await inheritedCustomRole.json() as { assignedRole: string; model: string; modelOverride: boolean };
    assert.deepEqual([inherited.assignedRole, inherited.model, inherited.modelOverride], ["research-worker", "codex-research", false]);
    const inheritedDefaultRole = await updatePreferences({ assignedRole: "default-worker" });
    assert.equal(inheritedDefaultRole.status, 200, await inheritedDefaultRole.clone().text());
    const defaulted = await inheritedDefaultRole.json() as { assignedRole: string; model: string; modelOverride: boolean };
    assert.deepEqual([defaulted.assignedRole, defaulted.model, defaulted.modelOverride], ["default-worker", "codex-role-model", false]);
    const explicitPreference = await updatePreferences({ model: "codex-user-selected" });
    assert.equal(explicitPreference.status, 200, await explicitPreference.clone().text());
    const explicitlyModeled = await explicitPreference.json() as { model: string; modelOverride: boolean };
    assert.equal(explicitlyModeled.model, "codex-user-selected");
    assert.equal(explicitlyModeled.modelOverride, true);
    const customRole = await updatePreferences({ assignedRole: "research-worker" });
    assert.equal(customRole.status, 200, await customRole.clone().text());
    const customRoleAgent = await customRole.json() as { assignedRole: string; model: string; modelOverride: boolean };
    assert.deepEqual([customRoleAgent.assignedRole, customRoleAgent.model, customRoleAgent.modelOverride], ["research-worker", "codex-user-selected", true]);
    const useRoleModel = await updatePreferences({ model: null });
    assert.equal(useRoleModel.status, 200, await useRoleModel.clone().text());
    const roleMode = await useRoleModel.json() as { model: string; modelOverride: boolean };
    assert.deepEqual([roleMode.model, roleMode.modelOverride], ["codex-research", false]);
    const savedProjectRoot = path.join(root, "configured-project-root");
    runner.store.setProjectRoot(savedProjectRoot);
    const modelOnlyResponse = await fetch(new URL("api/agents", dashboard.url), { method: "POST", headers: spawnHeaders,
      body: JSON.stringify({ name: "model-only", provider: "codex", model: "codex-only-model", teamId, prompt: "Use this model" }) });
    assert.equal(modelOnlyResponse.status, 201, await modelOnlyResponse.clone().text());
    const modelOnly = await modelOnlyResponse.json() as { assignedRole: string; model: string | null; workspace: string };
    assert.equal(modelOnly.assignedRole, "default-worker");
    assert.equal(modelOnly.model, "codex-only-model");
    assert.equal(modelOnly.workspace, savedProjectRoot);
    const roleModelResponse = await fetch(new URL("api/agents", dashboard.url), { method: "POST", headers: spawnHeaders,
      body: JSON.stringify({ name: "researcher", provider: "codex", role: "research-worker", teamId, workspace: root, prompt: "Research" }) });
    assert.equal(roleModelResponse.status, 201, await roleModelResponse.clone().text());
    const roleModel = await roleModelResponse.json() as { id: string; assignedRole: string; model: string | null };
    assert.equal(roleModel.assignedRole, "research-worker");
    assert.equal(roleModel.model, "codex-research");
    const roleAgentId = roleModel.id;
    await waitUntil(() => codexRuns.filter(options => options.agentId === roleAgentId).length === 2);
    const [startup, work] = codexRuns.filter(options => options.agentId === roleAgentId);
    assert.match(startup!.roleInstruction!, /^You are a Nemo worker/);
    assert.match(startup!.roleInstruction!, /Use reproducible evidence\.$/);
    assert.match(startup!.prompt, /Respond with READY/);
    assert.doesNotMatch(startup!.prompt, /Message from/);
    assert.match(work!.prompt, /Message from/);
    const explicitModelResponse = await fetch(new URL("api/agents", dashboard.url), { method: "POST", headers: spawnHeaders,
      body: JSON.stringify({ name: "worker-override", provider: "codex", role: "research-worker", model: "codex-explicit-model", teamId, workspace: root, prompt: "Use the explicit model" }) });
    assert.equal(explicitModelResponse.status, 201, await explicitModelResponse.clone().text());
    const explicitModel = await explicitModelResponse.json() as { assignedRole: string; model: string | null };
    assert.equal(explicitModel.assignedRole, "research-worker");
    assert.equal(explicitModel.model, "codex-explicit-model");
    await waitUntil(() => runner.store.getAgent(worker.id)?.status === "idle");
    const workerHistory = await runner.conversationHistoryPage(worker.id);
    assert.ok(workerHistory.items.some(item => item.kind === "entry" && item.entry.role === "assistant" && item.entry.text === "offline turn"));
    const stop = await fetch(new URL(`api/agents/${worker.id}/stop`, dashboard.url), { method: "POST", headers: {
      "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token,
    }, body: "{}" });
    assert.equal(stop.status, 200);
    assert.equal(runner.store.getAgent(lead.id)?.role, "lead");
    assert.equal(runner.store.getAgent(worker.id)?.status, "finished");
  } finally {
    await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true });
  }
});

test("Codex guard setup failure returns the agent to retryable idle and exposes lastError", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-guard-failure-"));
  const message = `Codex guard setup refused workspace outside Nemo's workspace: ${path.join(root, "outside")}`;
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex", () => { throw new CodexGuardUnavailableError(message); }) } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    const agent = runner.store.createAgent({ id: "codex", name: "codex-worker", provider: "codex", role: "worker", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    await assert.rejects(runner.runAgent(agent, "Try the turn"), /Codex guard setup refused/);
    assert.equal(runner.store.getAgent(agent.id)?.status, "idle");
    await dashboard.start();
    const response = await fetch(new URL("api/state", dashboard.url));
    const state = await response.json() as { agents: Array<{ id: string; lastError: string | null }> };
    assert.equal(state.agents.find(item => item.id === agent.id)?.lastError, message);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("missing and unreadable Codex workspaces leave agents idle with path-specific lastError", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-workspace-errors-"));
  const invalidWorkspace = path.join(root, process.platform === "win32" ? "not-a-directory" : "unreadable");
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude"), codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    if (process.platform === "win32") await writeFile(invalidWorkspace, "workspace path is a file");
    else { await mkdir(invalidWorkspace); await chmod(invalidWorkspace, 0); }
    const master = runner.store.createAgent({ id: "master", name: "Nemo Control", provider: "codex", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "nemo-control" });
    await dashboard.start();
    const invalidId = process.platform === "win32" ? "not-directory" : "unreadable";
    for (const [id, workspace] of [["missing", path.join(root, "missing")], [invalidId, invalidWorkspace]] as const) {
      const agent = runner.store.createAgent({ id, name: id, provider: "codex", role: "worker", teamId: null, workspace, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker" });
      await assert.rejects(runner.runAgent(agent, "Try the turn"), /Codex guard setup failed/);
      assert.equal(runner.store.getAgent(id)?.status, "idle");
      const response = await fetch(new URL("api/state", dashboard.url));
      const state = await response.json() as { agents: Array<{ id: string; lastError: string | null }> };
      const lastError = state.agents.find(item => item.id === id)?.lastError ?? "";
      const expectedPath = id === invalidId ? realpathSync(workspace) : workspace;
      if (process.platform === "win32") {
        assert.ok(path.win32.normalize(lastError).toLowerCase().includes(path.win32.normalize(expectedPath).toLowerCase()), lastError);
      } else {
        assert.ok(lastError.includes(expectedPath), lastError);
      }
    }
  } finally {
    if (process.platform !== "win32") await chmod(invalidWorkspace, 0o700).catch(() => {});
    await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true });
  }
});

test("decommission hides a seat from the dashboard and an authorized agent can resurrect it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-resurrect-"));
  const turns: TurnOptions[] = [];
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude", turn => turns.push(turn)) } });
  const dashboard = new NemoDashboard(runner, 0);
  try {
    await runner.start();
    await dashboard.start();
    const sender = runner.store.createAgent({ id: "control", name: "Nemo Control", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: "control-conversation", permissionProfile: "command" });
    const team = runner.store.createTeam("demo", "Demo");
    const agent = runner.store.createTeamLead({ id: "lead", name: "Demo Lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: "claude-conversation", permissionProfile: "command" });
    const legacy = new Database(path.join(root, "nemo.sqlite"));
    const historical = legacy.prepare("INSERT INTO messages (sender_id, recipient_id, text) VALUES (?, ?, ?)").run(sender.id, agent.id, "Unconfirmed task");
    legacy.close();
    const page = await (await fetch(dashboard.url)).text();
    const token = /<meta name="nemo-session" content="([^"]+)">/.exec(page)?.[1];
    assert.ok(token);
    const post = (action: string) => fetch(new URL(`api/agents/${agent.id}/${action}`, dashboard.url), {
      method: "POST", body: "{}", headers: { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token },
    });
    const agentToken = runner.ipc.registerAgent(sender.id);
    const resurrect = () => callLocalService(runner.endpoint, agentToken, sender.id, "resurrect_agent", { agentId: agent.id });
    await assert.rejects(resurrect(), /Only a stopped Nemo agent/);
    assert.equal((await post("stop")).status, 200);
    assert.equal(runner.store.getAgent(agent.id)?.status, "finished");
    const hidden = await (await fetch(new URL("api/state", dashboard.url))).json() as DashboardState;
    assert.equal(hidden.agents.some(item => item.id === agent.id), false);
    assert.equal(hidden.teams.some(item => item.id === team.id), false);
    const visibleToControl = await callLocalService(runner.endpoint, agentToken, sender.id, "list_agents") as Array<{ id: string }>;
    assert.ok(visibleToControl.some(item => item.id === agent.id));
    await resurrect();
    await waitUntil(() => turns.length === 1 && runner.store.getAgent(agent.id)?.status === "idle");
    assert.equal(turns[0]!.conversationId, "claude-conversation");
    assert.doesNotMatch(turns[0]!.prompt, /Unconfirmed task/);
    const history = new Database(path.join(root, "nemo.sqlite"), { readonly: true });
    try { assert.equal((history.prepare("SELECT text FROM messages WHERE id = ?").get(Number(historical.lastInsertRowid)) as { text: string })?.text, "Unconfirmed task"); }
    finally { history.close(); }
  } finally {
    await dashboard.close();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("seat and team menu routes: every route needs the dashboard session, refuses a foreign origin and changes nothing without both", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-menu-security-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude") } });
  const dashboard = new NemoDashboard(runner, 0);
  try {
    await runner.start(); await dashboard.start();
    const store = runner.store;
    store.createAgent({ id: "control", name: "Nemo Control", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: "c0", permissionProfile: "command" });
    const team = store.createTeam("demo", "Demo"); const other = store.createTeam("other", "Other");
    store.createTeamLead({ id: "lead", name: "Lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: "c1", permissionProfile: "command" });
    store.createAgent({ id: "w", name: "Worker", provider: "claude", role: "worker", teamId: team.id, workspace: root, providerConversationId: "c2", permissionProfile: "command" });
    store.createAgent({ id: "w2", name: "Worker Two", provider: "claude", role: "worker", teamId: team.id, workspace: root, providerConversationId: "c3", permissionProfile: "command" });
    // The fake runtime has no native transcript to rotate, so count the calls that reach the runner instead of rotating anything.
    let archives = 0;
    runner.archiveAgentHistory = async () => { archives++; return { rotated: false, archivedBytes: 0, retainedBytes: 0 }; };
    const token = /<meta name="nemo-session" content="([^"]+)">/.exec(await (await fetch(dashboard.url)).text())?.[1]!;
    const origin = new URL(dashboard.url).origin;
    const send = (route: string, body: string, headers: Record<string, string>) => fetch(new URL(route, dashboard.url), { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } });

    // Add a row here for every new POST route that acts on a seat or team; the loop below is the security contract for all of them.
    const routes: Array<{ name: string; route: string; body: unknown; observe: () => unknown }> = [
      { name: "move to team", route: "api/agents/w2/team", body: { teamId: other.id }, observe: () => store.getAgent("w2")?.teamId },
      { name: "rename", route: "api/agents/w/name", body: { name: "Renamed" }, observe: () => store.getAgent("w")?.name },
      { name: "set team lead", route: `api/teams/${team.id}/lead`, body: { agentId: "w" }, observe: () => `${store.getTeam(team.id)?.leadId}/${store.getAgent("lead")?.role}` },
      { name: "archive history", route: "api/agents/w/archive-history", body: {}, observe: () => archives },
    ];
    for (const { name, route, body, observe } of routes) {
      const before = observe();
      const json = JSON.stringify(body);
      const rejected: Array<[string, Record<string, string>]> = [
        ["no session header", { Origin: origin }],
        ["wrong session token", { Origin: origin, "X-Nemo-Session": "not-the-token" }],
        ["wrong origin", { Origin: "http://evil.example", "X-Nemo-Session": token }],
        ["no origin", { "X-Nemo-Session": token }],
        ["origin of another local port", { Origin: "http://127.0.0.1:1", "X-Nemo-Session": token }],
      ];
      for (const [label, headers] of rejected) {
        const response = await send(route, json, headers);
        assert.equal(response.status, 403, `${name}: ${label}`);
        assert.deepEqual(observe(), before, `${name}: ${label} must not change anything`);
      }
      // The guard runs before the body is read, so even an unparsable body from an unauthorized caller is a 403, not a 400.
      assert.equal((await send(route, "{not json", { Origin: origin })).status, 403, `${name}: unauthorized garbage body`);
      const accepted = await send(route, json, { Origin: origin, "X-Nemo-Session": token });
      assert.equal(accepted.status, 200, `${name}: correct request`);
      assert.notDeepEqual(observe(), before, `${name}: correct request must act`);
    }

    // A route added later that falls under the same prefixes is still gated: unauthorized requests get 403, never a routed 404 or 200.
    for (const route of ["api/agents/w/some-future-action", "api/teams/demo/some-future-action"]) {
      assert.equal((await send(route, "{}", { Origin: origin })).status, 403, route);
    }
    assert.equal((await send("api/agents/w/resurrect", "{}", { Origin: origin, "X-Nemo-Session": token })).status, 404, "resurrect is not a dashboard route");
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("seat and team menu routes are desktop-only, so a paired remote session cannot reach them", () => {
  const menuRoutes = ["/api/agents/w/team", "/api/agents/w/name", "/api/agents/w/archive-history", "/api/teams/demo/lead"];
  for (const route of menuRoutes) {
    assert.equal(isDesktopOnlyRoute("POST", route), true, route);
    assert.equal(isDesktopOnlyRoute("post", route), true, `${route} (method case)`);
  }
  // Control: ordinary seat routes stay available to paired sessions, so the check above is not a blanket rule.
  assert.equal(isDesktopOnlyRoute("POST", "/api/agents/w/talk"), false);
  assert.equal(isDesktopOnlyRoute("POST", "/api/agents/w/stop"), false);
});

test("seat and team menu routes validate their input and reuse the store rules", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-menu-routes-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude: fakeRuntime("claude") } });
  const dashboard = new NemoDashboard(runner, 0);
  try {
    await runner.start(); await dashboard.start();
    const store = runner.store;
    const master = store.createAgent({ id: "control", name: "Nemo Control", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: "c0", permissionProfile: "command" });
    const team = store.createTeam("demo", "Demo"); const other = store.createTeam("other", "Other");
    const lead = store.createTeamLead({ id: "lead", name: "Lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: "c1", permissionProfile: "command" });
    const worker = store.createAgent({ id: "w", name: "Worker", provider: "claude", role: "worker", teamId: team.id, workspace: root, providerConversationId: "c2", permissionProfile: "command" });
    const token = /<meta name="nemo-session" content="([^"]+)">/.exec(await (await fetch(dashboard.url)).text())?.[1]!;
    const post = async (route: string, body: unknown) => {
      const response = await fetch(new URL(route, dashboard.url), { method: "POST", body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token } });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    // Move to team
    assert.equal((await post(`api/agents/${worker.id}/team`, { teamId: other.id })).status, 200);
    assert.equal(store.getAgent(worker.id)?.teamId, other.id);
    assert.equal((await post(`api/agents/${worker.id}/team`, { teamId: null })).status, 200);
    assert.equal(store.getAgent(worker.id)?.teamId, null);
    assert.equal((await post(`api/agents/${worker.id}/team`, { teamId: "missing" })).status, 409);
    assert.equal((await post(`api/agents/${worker.id}/team`, {})).status, 400);
    assert.equal((await post(`api/agents/${lead.id}/team`, { teamId: null })).status, 409, "the team lead cannot be moved away");
    assert.equal((await post(`api/agents/${master.id}/team`, { teamId: team.id })).status, 409, "the master cannot be moved");
    assert.equal((await post("api/agents/nobody/team", { teamId: null })).status, 404);
    assert.equal((await post(`api/agents/${worker.id}/team`, { teamId: team.id })).status, 200);
    // Set team lead: the previous lead becomes a worker.
    assert.equal((await post(`api/teams/${team.id}/lead`, {})).status, 400);
    assert.equal((await post(`api/teams/${team.id}/lead`, { agentId: master.id })).status, 409);
    assert.equal((await post(`api/teams/${other.id}/lead`, { agentId: worker.id })).status, 409, "the new lead must belong to the team");
    assert.equal((await post(`api/teams/${team.id}/lead`, { agentId: worker.id })).status, 200);
    assert.equal(store.getTeam(team.id)?.leadId, worker.id);
    assert.equal(store.getAgent(lead.id)?.role, "worker");
    // Rename
    assert.equal((await post(`api/agents/${lead.id}/name`, { name: "  Renamed  " })).status, 200);
    assert.equal(store.getAgent(lead.id)?.name, "Renamed");
    const duplicate = await post(`api/agents/${lead.id}/name`, { name: "Worker" });
    assert.equal(duplicate.status, 409); assert.equal(duplicate.body.error, "A seat with that name already exists.");
    assert.equal((await post(`api/agents/${lead.id}/name`, { name: "   " })).status, 400);
    assert.equal((await post(`api/agents/${lead.id}/name`, { name: "x".repeat(201) })).status, 400);
    assert.equal((await post(`api/agents/${lead.id}/name`, { name: 7 })).status, 400);
    assert.equal((await post("api/agents/nobody/name", { name: "Nobody" })).status, 404);
    assert.equal(store.getAgent(lead.id)?.name, "Renamed");
    // The renamed seat still resolves by id in the dashboard state that names message cards.
    const state = await (await fetch(new URL("api/state", dashboard.url))).json() as DashboardState;
    assert.equal(state.agents.find(agent => agent.id === lead.id)?.name, "Renamed");
    // Archive history: Nemo Control cannot archive itself; another seat is accepted.
    assert.equal((await post(`api/agents/${master.id}/archive-history`, {})).status, 409);
    // The fake runtime has no transcript, so the runner's own refusal comes back as a 409; a stub then proves the call is made for Nemo Control.
    assert.equal((await post(`api/agents/${worker.id}/archive-history`, {})).status, 409);
    const calls: string[][] = [];
    runner.archiveAgentHistory = async (callerId, agentId) => { calls.push([callerId, agentId]); return { rotated: false, archivedBytes: 0, retainedBytes: 0 }; };
    assert.equal((await post(`api/agents/${worker.id}/archive-history`, {})).status, 200);
    assert.deepEqual(calls, [[master.id, worker.id]]);
    assert.equal((await post("api/agents/nobody/archive-history", {})).status, 404);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

function fakeRuntime(provider: Provider, onRun?: (options: TurnOptions) => void): RuntimeAdapter {
  const sessions = new Map<string, TurnOptions>();
  const histories = new Map<string, NativeHistoryItem[]>();
  let turnNumber = 0;
  return {
    provider,
    async runTurn(options: TurnOptions): Promise<TurnResult> {
      onRun?.(options);
      const conversationId = options.conversationId ?? `${provider}-conversation-${options.agentId}`;
      sessions.set(options.agentId, { ...options, conversationId });
      return { turnId: `${provider}-turn-${++turnNumber}`, conversationId, text: "offline turn", usage: null,
        plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
    },
    async openSession(options, onStatus) {
      const conversationId = options.conversationId ?? `${provider}-conversation-${options.agentId}`;
      sessions.set(options.agentId, { ...options, conversationId }); onStatus?.("idle"); return "idle";
    },
    async submitMessage(agentId, text, _onToolCall, clientMessageId) {
      const options = sessions.get(agentId);
      if (!options) throw new Error("No fake session is open.");
      const messageId = clientMessageId ?? `${provider}-${Date.now()}`;
      const completion = this.runTurn({ ...options, prompt: text }).then(result => {
        const history = histories.get(result.conversationId) ?? [];
        const delivered = parseNemoInboundMessage(text, messageId);
        history.push({ id: `${result.turnId}:user`, sessionId: result.conversationId, role: "user", kind: "message",
          text: delivered?.text ?? text, createdAtMs: Date.now(), toolCall: null, clientMessageId: messageId,
          ...(delivered ? { delivery: delivered.marker } : {}) });
        history.push({ id: `${result.turnId}:assistant`, sessionId: result.conversationId, role: "assistant", kind: "message",
          text: result.text, createdAtMs: Date.now() + 1, toolCall: null });
        histories.set(result.conversationId, history);
        return result;
      });
      return { clientMessageId: messageId, nativeSessionId: options.conversationId ?? `${provider}-conversation-${agentId}`, completion };
    },
    async readHistoryPage(sessionId, _workspace, cursor = null, pageSize = 100) {
      const history = histories.get(sessionId) ?? [];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop(agentId) { sessions.delete(agentId); }, hasLiveSession(agentId) { return sessions.has(agentId); }, async close() {},
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the offline dashboard agent turn.");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function nextSseEvent(reader: ReadableStreamDefaultReader<Uint8Array>, buffer: { value: string }): Promise<unknown> {
  while (!buffer.value.includes("\n\n")) {
    const next = await reader.read();
    if (next.done) throw new Error("Dashboard SSE stream ended before the next event.");
    buffer.value += new TextDecoder().decode(next.value, { stream: true });
  }
  const separator = buffer.value.indexOf("\n\n");
  const frame = buffer.value.slice(0, separator);
  buffer.value = buffer.value.slice(separator + 2);
  const data = frame.split("\n").find(line => line.startsWith("data: "))?.slice(6);
  if (!data) throw new Error("Dashboard SSE frame has no data field.");
  return JSON.parse(data) as unknown;
}

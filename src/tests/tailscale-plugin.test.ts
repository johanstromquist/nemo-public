import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NemoPluginContext } from "../plugins/types.js";
import { createTailscalePlugin } from "../plugins/tailscale/plugin.js";
import { DesktopPairing } from "../plugins/tailscale/pairing.js";

const testKey = (): JsonWebKey => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" }) as JsonWebKey;
function testCosePublicKey(): string {
  const key = testKey();
  const x = Buffer.from(key.x!, "base64url"); const y = Buffer.from(key.y!, "base64url");
  const bytes = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x,
    Buffer.from([0x22, 0x58, 0x20]), y]);
  return bytes.toString("base64url");
}
const pairingInput = (pairingCode: string) => ({ pairingCode, ownerSub: "owner", deviceLabel: "Phone", credentialId: "phone-key", cosePublicKey: testCosePublicKey() });

interface FakeHelper {
  child: import("node:child_process").ChildProcess;
  emitExit(): void;
  emitStatus(state: string): void;
  startup(): Record<string, unknown>;
}
function fakeHelper(pid: number): FakeHelper {
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  let input = "";
  stdin.on("data", chunk => { input += String(chunk); });
  const emitter = Object.assign(new EventEmitter(), { pid, stdin, stdout, stderr, exitCode: null, signalCode: null });
  return {
    child: emitter as unknown as import("node:child_process").ChildProcess,
    emitExit: () => emitter.emit("exit", 1, null),
    emitStatus: state => stdout.write(`${JSON.stringify({ type: "status", state })}\n`),
    startup: () => JSON.parse(input.split("\n")[0] ?? "{}") as Record<string, unknown>,
  };
}
interface FakeTimer { callback: () => void; delay: number; cancelled: boolean; }
function fakeTimerFunctions(timers: FakeTimer[]) {
  return {
    setTimeout: ((callback: () => void, delay = 0) => {
      const timer = { callback, delay, cancelled: false };
      timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    }) as typeof globalThis.setTimeout,
    clearTimeout: ((handle: NodeJS.Timeout) => { (handle as unknown as FakeTimer).cancelled = true; }) as typeof globalThis.clearTimeout,
  };
}
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for asynchronous helper operation.");
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  assert.equal(predicate(), true, "expected asynchronous helper operation to complete");
}

test("pairing codes use the injected OS randomInt source and are eight characters", () => {
  let calls = 0;
  const pairing = new DesktopPairing("install", () => undefined, () => 10_000, max => { calls++; return (calls - 1) % max; });
  const result = pairing.start();
  assert.match(result.pairingCode, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(result.pairingCode.length, 8);
  assert.equal(calls, 8, "the production generator delegates each character to Node crypto.randomInt");
  assert.equal(result.expiresAt, 310_000);
});

test("pairing redemption is single-use and requires desktop approval before device persistence", () => {
  let now = 50_000;
  const saved: unknown[] = [];
  const pairing = new DesktopPairing("install-id", device => saved.push(device), () => now);
  const { pairingCode } = pairing.start();
  const input = pairingInput(pairingCode);
  const accepted = pairing.redeem(input);
  assert.equal(accepted.status, 202);
  assert.equal(JSON.stringify(accepted.body).match(/\bread-only\b|\bmode\b/i), null, "pairing contract contains no access-mode fields");
  assert.equal(saved.length, 0, "redemption only creates a pending request");
  assert.equal(pairing.redeem(input).status, 404, "the same code cannot be redeemed twice");
  const result = accepted.body as { deviceId: string; sas: string };
  assert.match(result.sas, /^[A-F0-9]{6}$/);
  assert.equal(pairing.listPending().length, 1);
  assert.equal(pairing.approve(result.deviceId), true);
  assert.equal(saved.length, 1);
  assert.equal(pairing.listPending().length, 0);
});

test("pairing codes expire after five minutes and pending approvals expire with them", () => {
  let now = 100_000;
  const pairing = new DesktopPairing("install-id", () => undefined, () => now);
  const { pairingCode, expiresAt } = pairing.start();
  assert.equal(expiresAt - now, 5 * 60_000);
  now = expiresAt;
  assert.equal(pairing.redeem(pairingInput(pairingCode)).status, 404);
  assert.equal(pairing.listPending().length, 0);
  const secondCode = pairing.start().pairingCode;
  const pending = pairing.redeem(pairingInput(secondCode));
  assert.equal(pending.status, 202);
  const deviceId = (pending.body as { deviceId: string }).deviceId;
  now += 5 * 60_000;
  assert.equal(pairing.listPending().length, 0);
  assert.equal(pairing.approve(deviceId), false, "expired approval requests cannot be approved later");
});

test("desktop rejection removes a pending request without persisting the device", () => {
  const saved: unknown[] = [];
  const pairing = new DesktopPairing("install-id", device => saved.push(device), () => 200_000);
  const code = pairing.start().pairingCode;
  const pending = pairing.redeem(pairingInput(code));
  const deviceId = (pending.body as { deviceId: string }).deviceId;
  assert.equal(pairing.reject(deviceId), true);
  assert.equal(pairing.approve(deviceId), false);
  assert.equal(saved.length, 0);
});

test("pair redemption rate limit fails closed with 429 after bounded bad attempts", () => {
  const pairing = new DesktopPairing("install-id", () => undefined, () => 100_000);
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal(pairing.redeem(pairingInput("AAAAAAAA")).status, 404);
  }
  assert.equal(pairing.redeem(pairingInput("AAAAAAAA")).status, 429);
});

test("Tailscale plugin verifies helper, sends private startup config, parses status, and stops cleanly", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "nemo-tailscale-plugin-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let savedConfig: unknown = {};
  const devices: unknown[] = [];
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { pid: 123, stdin, stdout, stderr, exitCode: null, signalCode: null }) as unknown as import("node:child_process").ChildProcess;
  let spawnSpec: unknown;
  let stopped = 0;
  const plugin = createTailscalePlugin({ helperPath: path.join(directory, "helper"), expectedSha256: "a".repeat(64),
    verify: async (filename, digest) => { assert.equal(filename, path.join(directory, "helper")); assert.equal(digest, "a".repeat(64)); },
    spawn: spec => { spawnSpec = spec; return child; }, stop: async process => { assert.equal(process, child); stopped++; } });
  const ctx: NemoPluginContext = {
    pluginId: "tailscale", dataDirectory: directory,
    config: { read: async () => savedConfig, write: async value => { savedConfig = value; }, namespace: { read: async () => savedConfig, write: async value => { savedConfig = value; } } },
    transport: {}, ui: { settings_panel: { register: panel => assert.equal(panel.title, "Tailscale") } },
    storage: { listRemoteDevices: () => [], saveRemoteDevice: device => devices.push(device), revokeAllRemoteDevices: () => { devices.length = 0; return 0; }, disconnectRemoteDevices: () => undefined },
    audit: { emit: () => undefined },
  };
  await plugin.lifecycle.start(ctx);
  const configResponse = await plugin.localApi!.handle("config");
  assert.deepEqual(configResponse, { status: 200, body: { controlUrl: "https://hs.praxisnow.cc", hubUrl: "https://nemo.praxisnow.cc", stateDir: path.join(directory, "plugins", "tailscale", "tsnet-state"), status: { state: "disabled" } } });
  assert.equal(JSON.stringify(configResponse).match(/read-only|mode/gi), null, "Settings exposes no access-mode fields");
  const serializedPromise = new Promise<string>(resolve => { let text = ""; stdin.on("data", chunk => { text += String(chunk); if (text.includes("\n")) resolve(text); }); });
  await plugin.lifecycle.setRemoteIngress!({ url: "http://127.0.0.1:1234", bridgeToken: "secret-bridge-token" });
  const serialized = await serializedPromise;
  const startup = JSON.parse(serialized) as Record<string, unknown>;
  assert.equal(startup.bridgeUrl, "http://127.0.0.1:1234");
  assert.equal(startup.bridgeToken, "secret-bridge-token");
  assert.deepEqual(startup.allowedPeerTags, ["tag:nemo-hub"]);
  assert.equal(JSON.stringify(spawnSpec).includes("secret-bridge-token"), false, "bridge token is sent only in stdin configuration, never argv or environment");
  assert.equal((spawnSpec as { env: Record<string, string> }).env.PATH, undefined, "helper receives no inherited environment secrets");
  stdout.write('{"type":"status","state":"connected"}\n');
  assert.deepEqual(plugin.lifecycle.status(), { state: "connected" });
  await plugin.lifecycle.setRemoteIngress!(undefined);
  assert.equal(stopped, 1);
  assert.equal(plugin.lifecycle.status().state, "disabled");
  assert.equal((await stat(startup.stateDir as string)).isDirectory(), true);
});

test("unexpected helper exits restart with verified backoff, unchanged config, and connected reset", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "nemo-tailscale-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const originalConfig = { controlUrl: "https://hs.example", hubUrl: "https://hub.example", authKey: "one-use-key", installationId: "123e4567-e89b-12d3-a456-426614174000" };
  let savedConfig: unknown = originalConfig;
  const children: FakeHelper[] = [];
  const timers: FakeTimer[] = [];
  const verification: Array<{ filename: string; digest: string }> = [];
  const timerFunctions = fakeTimerFunctions(timers);
  const plugin = createTailscalePlugin({ helperPath: path.join(directory, "helper"), expectedSha256: "c".repeat(64),
    verify: async (filename, digest) => { verification.push({ filename, digest }); },
    spawn: () => { const helper = fakeHelper(100 + children.length); children.push(helper); return helper.child; },
    stop: async () => undefined, ...timerFunctions });
  const ctx: NemoPluginContext = {
    pluginId: "tailscale", dataDirectory: directory,
    config: { read: async () => savedConfig, write: async value => { savedConfig = value; }, namespace: { read: async () => savedConfig, write: async value => { savedConfig = value; } } },
    transport: {}, ui: { settings_panel: { register: () => undefined } },
    storage: { listRemoteDevices: () => [], saveRemoteDevice: () => undefined, revokeAllRemoteDevices: () => 0, disconnectRemoteDevices: () => undefined },
    audit: { emit: () => undefined },
  };
  await plugin.lifecycle.start(ctx);
  await plugin.lifecycle.setRemoteIngress!({ url: "http://127.0.0.1:1234", bridgeToken: "stable-bridge-token" });
  assert.equal(children.length, 1);
  const firstStartup = children[0]!.startup();
  const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  for (const delay of delays) {
    const current = children.at(-1)!;
    current.emitExit();
    assert.deepEqual(plugin.lifecycle.status(), { state: "reconnecting" });
    const timer = timers.at(-1)!;
    assert.equal(timer.delay, delay);
    assert.equal(timer.cancelled, false);
    timer.callback();
    await waitFor(() => children.length === verification.length && children.length >= timers.length + 1);
    assert.deepEqual(children.at(-1)!.startup(), firstStartup, "each restart repeats the same helper configuration");
  }
  assert.equal(verification.length, 8, "the pinned helper is verified before every spawn");
  assert.deepEqual(verification, Array.from({ length: 8 }, () => ({ filename: path.join(directory, "helper"), digest: "c".repeat(64) })));
  assert.deepEqual(savedConfig, originalConfig, "restarts preserve the configured control URL, hub URL, and enrollment state");

  children.at(-1)!.emitStatus("connected");
  assert.deepEqual(plugin.lifecycle.status(), { state: "connected" });
  children.at(-1)!.emitExit();
  const resetTimer = timers.at(-1)!;
  assert.equal(resetTimer.delay, 1_000, "a connected helper resets the next restart delay");
  await plugin.lifecycle.stop();
  assert.equal(resetTimer.cancelled, true, "stop cancels the pending restart timer");
  resetTimer.callback();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(children.length, 8, "a stopped plugin does not spawn another helper");
  assert.deepEqual(plugin.lifecycle.status(), { state: "disabled" });
});

test("a failed helper digest check during restart fails closed without spawning", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "nemo-tailscale-restart-hash-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const children: FakeHelper[] = []; const timers: FakeTimer[] = []; let verifyCalls = 0;
  const plugin = createTailscalePlugin({ helperPath: path.join(directory, "helper"), expectedSha256: "e".repeat(64),
    verify: async () => { if (++verifyCalls > 1) throw new Error("Plugin helper SHA-256 verification failed."); },
    spawn: () => { const helper = fakeHelper(500 + children.length); children.push(helper); return helper.child; },
    ...fakeTimerFunctions(timers) });
  const ctx: NemoPluginContext = {
    pluginId: "tailscale", dataDirectory: directory,
    config: { read: async () => ({}), write: async () => undefined, namespace: { read: async () => ({}), write: async () => undefined } },
    transport: {}, ui: { settings_panel: { register: () => undefined } },
    storage: { listRemoteDevices: () => [], saveRemoteDevice: () => undefined, revokeAllRemoteDevices: () => 0, disconnectRemoteDevices: () => undefined }, audit: { emit: () => undefined },
  };
  await plugin.lifecycle.start(ctx); await plugin.lifecycle.setRemoteIngress!({ url: "http://127.0.0.1:1234", bridgeToken: "token" });
  children[0]!.emitExit(); assert.deepEqual(plugin.lifecycle.status(), { state: "reconnecting" });
  timers[0]!.callback();
  await waitFor(() => plugin.lifecycle.status().state === "error");
  assert.equal(verifyCalls, 2); assert.equal(children.length, 1, "an unverified helper binary is never spawned");
  await plugin.lifecycle.stop();
});

test("stopping while a helper restart is pending cancels it and ignores stale exits", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "nemo-tailscale-stop-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const children: FakeHelper[] = []; const timers: FakeTimer[] = [];
  const plugin = createTailscalePlugin({ helperPath: path.join(directory, "helper"), expectedSha256: "f".repeat(64), verify: async () => undefined,
    spawn: () => { const helper = fakeHelper(800 + children.length); children.push(helper); return helper.child; },
    stop: async () => undefined, ...fakeTimerFunctions(timers) });
  const ctx: NemoPluginContext = {
    pluginId: "tailscale", dataDirectory: directory,
    config: { read: async () => ({}), write: async () => undefined, namespace: { read: async () => ({}), write: async () => undefined } },
    transport: {}, ui: { settings_panel: { register: () => undefined } },
    storage: { listRemoteDevices: () => [], saveRemoteDevice: () => undefined, revokeAllRemoteDevices: () => 0, disconnectRemoteDevices: () => undefined }, audit: { emit: () => undefined },
  };
  await plugin.lifecycle.start(ctx); await plugin.lifecycle.setRemoteIngress!({ url: "http://127.0.0.1:1234", bridgeToken: "token" });
  const exited = children[0]!; exited.emitExit();
  const timer = timers[0]!; assert.deepEqual(plugin.lifecycle.status(), { state: "reconnecting" });
  await plugin.lifecycle.stop();
  assert.equal(timer.cancelled, true);
  timer.callback(); exited.emitExit();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(children.length, 1, "stop prevents a pending timer or stale exit from respawning the helper");
  assert.deepEqual(plugin.lifecycle.status(), { state: "disabled" });
});

test("Tailscale plugin refuses to spawn a helper whose release digest does not match", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "nemo-tailscale-hash-reject-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let spawned = false;
  const plugin = createTailscalePlugin({ helperPath: path.join(directory, "helper"), expectedSha256: "d".repeat(64),
    verify: async () => { throw new Error("Plugin helper SHA-256 verification failed."); }, spawn: () => { spawned = true; throw new Error("unexpected spawn"); } });
  const ctx: NemoPluginContext = { pluginId: "tailscale", dataDirectory: directory,
    config: { read: async () => ({}), write: async () => undefined, namespace: { read: async () => ({}), write: async () => undefined } },
    transport: {}, ui: { settings_panel: { register: () => undefined } },
    storage: { listRemoteDevices: () => [], saveRemoteDevice: () => undefined, revokeAllRemoteDevices: () => 0, disconnectRemoteDevices: () => undefined }, audit: { emit: () => undefined } };
  await plugin.lifecycle.start(ctx);
  await assert.rejects(plugin.lifecycle.setRemoteIngress!({ url: "http://127.0.0.1:1234", bridgeToken: "token" }), /SHA-256 verification failed/);
  assert.equal(spawned, false);
  assert.equal(plugin.lifecycle.status().state, "error");
  await plugin.lifecycle.stop();
});

test("changing the control URL requires confirmation and clears state plus paired devices", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "nemo-tailscale-reset-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let saved: unknown = {};
  let revoked = 0;
  let disconnected = 0;
  let stopped = 0;
  let nextPid = 7;
  const plugin = createTailscalePlugin({ helperPath: path.join(directory, "helper"), expectedSha256: "b".repeat(64), verify: async () => undefined,
    spawn: () => Object.assign(new EventEmitter(), { pid: nextPid++, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null }) as unknown as import("node:child_process").ChildProcess,
    stop: async () => { stopped++; } });
  const ctx: NemoPluginContext = { pluginId: "tailscale", dataDirectory: directory,
    config: { read: async () => saved, write: async value => { saved = value; }, namespace: { read: async () => saved, write: async value => { saved = value; } } },
    transport: {},
    ui: { settings_panel: { register: () => undefined } }, storage: { listRemoteDevices: () => [], saveRemoteDevice: () => undefined, revokeAllRemoteDevices: () => { revoked++; return 1; }, disconnectRemoteDevices: () => { disconnected++; } }, audit: { emit: () => undefined } };
  await plugin.lifecycle.start(ctx); await plugin.lifecycle.setRemoteIngress!({ url: "http://127.0.0.1:1234", bridgeToken: "token" });
  const refused = await plugin.localApi!.handle("configure", { controlUrl: "https://new.example", hubUrl: "https://nemo.praxisnow.cc" });
  assert.equal(refused.status, 409); assert.equal(stopped, 0); assert.equal(revoked, 0);
  const changed = await plugin.localApi!.handle("configure", { controlUrl: "https://new.example", hubUrl: "https://nemo.praxisnow.cc", confirmControlUrlChange: true });
  assert.equal(changed.status, 200); assert.equal(stopped, 1); assert.equal(revoked, 1); assert.equal(disconnected, 1);
  const stateDir = path.join(directory, "plugins", "tailscale", "tsnet-state");
  assert.equal((await stat(stateDir)).isDirectory(), true);
  assert.deepEqual(await readdir(stateDir), [], "restarted helper receives a clean state directory");
  await plugin.lifecycle.stop();
});

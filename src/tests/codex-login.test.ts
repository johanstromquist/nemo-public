import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexRuntime } from "../provider/codex.js";
import { codexAccountSignedIn, isCodexLoginCompletion, parseCodexLoginStart } from "../provider/codex-login.js";

test("Codex account status detects signed-out and signed-in account/read results", () => {
  assert.equal(codexAccountSignedIn({ account: null, requiresOpenaiAuth: true }), false);
  assert.equal(codexAccountSignedIn({ account: { type: "chatgpt", email: "ignored" }, requiresOpenaiAuth: false }), true);
  assert.deepEqual(parseCodexLoginStart({ type: "chatgpt", authUrl: "https://auth.openai.com/authorize", loginId: "private-login-id" }), {
    authUrl: "https://auth.openai.com/authorize", loginId: "private-login-id",
  });
  assert.equal(isCodexLoginCompletion({ method: "account/login/completed", params: { loginId: "a", success: true } }, "a"), true);
  assert.equal(isCodexLoginCompletion({ method: "account/login/completed", params: { loginId: "b", success: true } }, "a"), false);
});

test("Codex login uses app-server, confirms account/read and reloads the model list", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-login-"));
  let signedIn = false;
  const requests: Array<{ method: string; params: unknown }> = [];
  const runtime = new CodexRuntime({
    findExecutable: async () => "/fake/codex",
    spawn: () => fakeAppServer(request => {
      requests.push(request);
      if (request.method === "initialize") return { result: {} };
      if (request.method === "account/read") return { result: { account: signedIn ? { type: "chatgpt" } : null, requiresOpenaiAuth: !signedIn } };
      if (request.method === "account/login/start") {
        assert.deepEqual(request.params, { type: "chatgpt" });
        signedIn = true;
        return { result: { type: "chatgpt", authUrl: "https://auth.openai.com/start", loginId: "fake-login" }, notification: {
          method: "account/login/completed", params: { loginId: "fake-login", success: true },
        } };
      }
      if (request.method === "model/list") return { result: { data: [
        { model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", isDefault: true },
        { model: "gpt-6.2-astra", displayName: "GPT-6.2 Astra" },
      ] } };
      throw new Error(`Unexpected request ${request.method}`);
    }),
    loginTimeoutMs: 500,
  }, dataDirectory);
  try {
    assert.deepEqual(await runtime.accountStatus(), { installed: true, signedIn: false });
    let reloaded: unknown;
    const started = await runtime.startAccountLogin(async () => { reloaded = await runtime.listModels(); });
    assert.deepEqual(started, { authUrl: "https://auth.openai.com/start", status: "pending" });
    await waitUntil(() => runtime.getAccountLoginState().status === "signed-in" && reloaded !== undefined);
    assert.deepEqual(reloaded, { defaultModel: "gpt-6.2-sol", models: [
      { value: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", isDefault: true },
      { value: "gpt-6.2-astra", displayName: "GPT-6.2 Astra" },
    ] });
    assert.equal(requests.filter(request => request.method === "account/read").length, 3);
    assert.equal(requests.some(request => request.method === "account/login/start"), true);
  } finally { await runtime.close(); await rm(dataDirectory, { recursive: true, force: true }); }
});

test("Codex reports probe errors and still attempts explicit sign-in after account/read fails", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-login-errors-"));
  const absent = new CodexRuntime({
    findExecutable: async () => { throw new Error("npm platform binary missing"); },
    spawn: () => { throw new Error("No process should be started"); },
  });
  assert.deepEqual(await absent.accountStatus(), {
    installed: false, signedIn: null, diagnostic: "Codex executable discovery failed: npm platform binary missing",
  });

  const runtime = new CodexRuntime({
    findExecutable: async () => "/fake/codex",
    spawn: () => fakeAppServer(request => {
      if (request.method === "initialize") return { result: {} };
      if (request.method === "account/read") return { error: { message: "Probe failed: token=synthetic-test-secret" } };
      if (request.method === "account/login/start") return {
        result: { type: "chatgpt", authUrl: "https://auth.openai.com/start", loginId: "fake-login" },
      };
      throw new Error(`Unexpected request ${request.method}`);
    }),
  }, dataDirectory);
  try {
    assert.deepEqual(await runtime.accountStatus(), {
      installed: true, signedIn: null, diagnostic: "Codex account status could not be read: Probe failed: token=[redacted]",
    });
    assert.deepEqual(await runtime.startAccountLogin(), { authUrl: "https://auth.openai.com/start", status: "pending" });
  } finally { await runtime.close(); await rm(dataDirectory, { recursive: true, force: true }); }
});

test("Codex allows five minutes for app-server initialization", async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-login-timeout-"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let initializeSent!: () => void;
  const initializing = new Promise<void>(resolve => { initializeSent = resolve; });
  const runtime = new CodexRuntime({
    findExecutable: async () => "/fake/codex",
    spawn: () => fakeAppServer(request => {
      assert.equal(request.method, "initialize");
      initializeSent();
      return undefined;
    }),
  }, dataDirectory);
  let completed = false;
  const status = runtime.accountStatus().finally(() => { completed = true; });
  await initializing;
  t.mock.timers.tick(299_999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  t.mock.timers.tick(1);
  try {
    assert.deepEqual(await status, {
      installed: true, signedIn: null,
      diagnostic: "Codex app-server could not start: Codex app-server request timed out: initialize",
    });
  } finally { await rm(dataDirectory, { recursive: true, force: true }); }
});

function fakeAppServer(handle: (request: { method: string; params: unknown }) => { result?: unknown; error?: { message: string }; notification?: unknown } | undefined): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough(); const stderr = new PassThrough();
  Object.assign(child, { pid: undefined, exitCode: null, signalCode: null, stdout, stderr });
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      try {
        const request = JSON.parse(String(chunk)) as { id?: number; method: string; params?: unknown };
        if (request.method === "initialized") { callback(); return; }
        const response = handle({ method: request.method, params: request.params });
        if (!response) { callback(); return; }
        setImmediate(() => {
          if (typeof request.id === "number") stdout.write(`${JSON.stringify({ id: request.id, result: response.result, error: response.error })}\n`);
          if (response.notification) stdout.write(`${JSON.stringify(response.notification)}\n`);
        });
        callback();
      } catch (error) { callback(error as Error); }
    },
  });
  Object.assign(child, { stdin });
  return child;
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Codex login did not finish in time.");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

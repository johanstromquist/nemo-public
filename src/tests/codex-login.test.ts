import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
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
  });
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
  } finally { await runtime.close(); }
});

function fakeAppServer(handle: (request: { method: string; params: unknown }) => { result?: unknown; notification?: unknown }): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough(); const stderr = new PassThrough();
  Object.assign(child, { pid: undefined, exitCode: null, signalCode: null, stdout, stderr });
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      try {
        const request = JSON.parse(String(chunk)) as { id?: number; method: string; params?: unknown };
        if (request.method === "initialized") { callback(); return; }
        const response = handle({ method: request.method, params: request.params });
        setImmediate(() => {
          if (typeof request.id === "number") stdout.write(`${JSON.stringify({ id: request.id, result: response.result })}\n`);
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

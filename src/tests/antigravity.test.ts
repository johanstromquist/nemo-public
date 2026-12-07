import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { AntigravityRuntime } from "../provider/antigravity.js";
import { parseAntigravityGuardRequest } from "../provider/antigravity-guard.js";
import { decodeAntigravityRecord, antigravityTranscriptPath, mergeOrderedHistoryItems } from "../provider/history.js";
import { parseAntigravityModelCatalog } from "../provider/model-catalog.js";
import { findProviderExecutable } from "../paths.js";
import { prepareRuntimeConfig } from "../provider/config.js";
import type { AgentRecord, TurnOptions } from "../types.js";

test("Antigravity catalog parses live tab-separated model rows and family effort choices", () => {
  const catalog = parseAntigravityModelCatalog([
    "Fetching available models...",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  ].join("\n"));
  assert.equal(catalog.defaultModel, null);
  assert.deepEqual(catalog.models, [
    { value: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", supportedEffortLevels: ["high", "xhigh", "low"] },
    { value: "gemini-4-neon-xhigh", displayName: "Gemini 4 Neon (XHigh)", supportedEffortLevels: ["high", "xhigh", "low"] },
    { value: "gemini-4-neon-low", displayName: "Gemini 4 Neon (Low)", supportedEffortLevels: ["high", "xhigh", "low"] },
    { value: "gemini-pro-orchestrator", displayName: "Orchestrator (Carbon)" },
  ]);
});

test("Antigravity guard accepts its camelCase pre-tool request shape and rejects malformed events", () => {
  assert.deepEqual(parseAntigravityGuardRequest({ hookEventName: "PreToolUse", cwd: "/workspace", toolCall: {
    id: "call-1", name: "RunCommand", args: { commandLine: "pwd", filePath: "/workspace/a" },
  } }), { toolName: "RunCommand", toolInput: { commandLine: "pwd", filePath: "/workspace/a", command: "pwd", file_path: "/workspace/a" }, cwd: "/workspace" });
  assert.equal(parseAntigravityGuardRequest({ hookEventName: "PreToolUse", cwd: "/workspace", toolCall: { name: "RunCommand", args: [] } }), null);
  assert.equal(parseAntigravityGuardRequest({ hookEventName: "PostToolUse", cwd: "/workspace", toolCall: { name: "Read", args: {} } }), null);
});

test("Antigravity history keeps completed response records and omits stream deltas", async () => {
  assert.deepEqual(decodeAntigravityRecord("conversation-1", { event: "step_update", step_update: { text_delta: "partial" } }), []);
  const [toolStarted] = decodeAntigravityRecord("conversation-1", { event: "step_update", step_update: { step_index: 4, step_type: "tool", state: "ACTIVE",
    tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "pwd" } } } });
  const [toolCompleted] = decodeAntigravityRecord("conversation-1", { event: "step_update", step_update: { step_index: 4, step_type: "tool", state: "DONE",
    tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "pwd" }, output: "/workspace" } } });
  assert.equal(toolStarted?.kind, "tool_call");
  assert.equal(toolStarted?.toolCall?.status, "running");
  assert.equal(toolCompleted?.toolCall?.status, "done");
  const [mergedTool] = mergeOrderedHistoryItems([toolStarted!, toolCompleted!]);
  assert.equal(mergedTool?.toolCall?.result, "/workspace");
  const [item] = decodeAntigravityRecord("conversation-1", { event: "result", timestamp: "2026-12-01T10:00:00Z",
    result: { status: "SUCCESS", response: "final answer", num_turns: 2 } });
  assert.equal(item?.id, "antigravity:result:2");
  assert.equal(item?.role, "assistant");
  assert.equal(item?.text, "final answer");
  assert.match(await antigravityTranscriptPath("conversation-1", "/home/test"), /[\\/]\.gemini[\\/]antigravity-cli[\\/]brain[\\/]conversation-1[\\/]\.system_generated[\\/]logs[\\/]transcript\.jsonl$/);
  await assert.rejects(antigravityTranscriptPath("../escape", "/home/test"), /invalid/);
});

test("Antigravity executable discovery checks its per-user local bin and Windows command shim", async () => {
  const home = "/Users/example";
  const agyPath = path.posix.join(home, ".local", "bin", "agy");
  const locate = async (candidate: string): Promise<string> => {
    if (candidate === agyPath) return candidate;
    throw new Error("not found");
  };
  assert.equal(await findProviderExecutable("antigravity", { HOME: home }, { platform: "darwin", architecture: "arm64", findExecutable: locate }), agyPath);

  const winHome = String.raw`C:\Users\example`;
  const cmdPath = String.raw`C:\Users\example\.local\bin\agy.cmd`;
  assert.equal(await findProviderExecutable("antigravity", { USERPROFILE: winHome }, {
    platform: "win32", architecture: "x64", findExecutable: async candidate => candidate === cmdPath ? candidate : Promise.reject(new Error("not found")),
  }), cmdPath);
});

test("Antigravity readiness runs agy models and accepts a non-empty live catalog", async () => {
  let command: string[] = [];
  const runtime = new AntigravityRuntime({ findExecutable: async () => "/test/agy", spawn: spec => {
    command = spec.args;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin: new PassThrough(), exitCode: null, signalCode: null, kill: () => true }) as unknown as ChildProcess;
    setImmediate(() => {
      stdout.end("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n");
      child.emit("close", 0, null);
    });
    return child;
  } });
  const catalog = await runtime.listModels();
  assert.deepEqual(command, ["models"]);
  assert.equal(catalog.models[0]?.value, "gemini-4-neon-high");
  assert.deepEqual(await runtime.accountStatus(), { installed: true, signedIn: true });
});

test("Antigravity plugin is workspace-scoped and keeps the agent token in Nemo private config", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-antigravity-plugin-"));
  try {
    const workspace = path.join(root, "workspace");
    const appData = path.join(root, "data");
    const agent: AgentRecord = { id: "agy-agent", name: "AG worker", provider: "antigravity", role: "worker", assignedRole: "default-worker",
      model: "gemini-4-neon-high", reportedModel: null, teamId: null, parentId: null, workspace, status: "idle", providerConversationId: null,
      permissionProfile: "read-only", finishedReason: null };
    const token = "synthetic-agent-token";
    const config = await prepareRuntimeConfig(agent, appData, "127.0.0.1:1234", token, "Agent-specific instruction");
    const pluginRoot = config.antigravityPluginRoot!;
    const mcp = JSON.parse(await readFile(path.join(pluginRoot, "mcp_config.json"), "utf8")) as { mcpServers: { nemo: { env: Record<string, string> } } };
    assert.deepEqual(mcp.mcpServers.nemo.env, { NEMO_AGENT_TOKEN_FILE: path.join(appData, "runtime", agent.id, "agent-token") });
    assert.equal(JSON.stringify(mcp).includes(token), false);
    assert.equal(await readFile(mcp.mcpServers.nemo.env.NEMO_AGENT_TOKEN_FILE, "utf8"), token);
    if (process.platform === "win32") {
      const relativeTokenPath = path.relative(workspace, mcp.mcpServers.nemo.env.NEMO_AGENT_TOKEN_FILE);
      assert.ok(relativeTokenPath === ".." || relativeTokenPath.startsWith(`..${path.sep}`));
      assert.equal(await readFile(mcp.mcpServers.nemo.env.NEMO_AGENT_TOKEN_FILE, "utf8"), token);
    } else {
      assert.equal((await stat(mcp.mcpServers.nemo.env.NEMO_AGENT_TOKEN_FILE)).mode & 0o777, 0o600);
    }
    assert.equal(await readFile(path.join(pluginRoot, "rules", "AGENTS.md"), "utf8"), "Agent-specific instruction\n");
    assert.ok(JSON.parse(await readFile(path.join(pluginRoot, "hooks.json"), "utf8")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Antigravity CLI uses stream-json and --print=<prompt>, reports model and completes one result", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin, exitCode: null, signalCode: null, kill: () => true }) as unknown as ChildProcess;
  let spawnSpec: { executable: string; args: string[]; cwd: string } | undefined;
  let markSpawned!: () => void;
  const spawned = new Promise<void>(resolve => { markSpawned = resolve; });
  const runtime = new AntigravityRuntime({ findExecutable: async () => "/test/agy", spawn: spec => { spawnSpec = spec; markSpawned(); return child; } });
  const options = turnOptions();
  const toolUpdates: Array<{ callId: string; status: string }> = [];
  const turn = runtime.runTurn(options, undefined, update => toolUpdates.push({ callId: update.callId, status: update.status }));
  await spawned;
  assert.equal(spawnSpec?.executable, "/test/agy");
  assert.equal(spawnSpec?.cwd, options.workspace);
  assert.deepEqual(spawnSpec?.args, ["--output-format", "stream-json", "--model", "gemini-4-neon-high", "--effort", "high",
    "--conversation", "conversation-1", "--sandbox", "--mode", "plan", "--print=hello --literal"]);
  stdout.write(`${JSON.stringify({ event: "init", conversation_id: "conversation-1", init: { model: "gemini-4-neon-high" } })}\n`);
  stdout.write(`${JSON.stringify({ event: "step_update", step_update: { text_delta: "partial " } })}\n`);
  stdout.write(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: "conversation-1", step_index: 3, state: "ACTIVE", step_type: "tool",
    tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "pwd" } } } })}\n`);
  stdout.write(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: "conversation-1", step_index: 3, state: "DONE", step_type: "tool",
    tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "pwd" }, output: "/workspace" } } })}\n`);
  stdout.write(`${JSON.stringify({ event: "result", result: { conversation_id: "conversation-1", status: "SUCCESS", response: "final answer",
    usage: { input_tokens: 4, output_tokens: 3, thinking_tokens: 1, cache_read_tokens: 2, total_tokens: 10 } } })}\n`);
  await new Promise<void>(resolve => setImmediate(resolve));
  child.emit("close", 0, null);
  const result = await turn;
  assert.equal(result.conversationId, "conversation-1");
  assert.equal(result.reportedModel, "gemini-4-neon-high");
  assert.equal(result.text, "final answer");
  assert.deepEqual(result.usage, { input: 4, output: 3, cacheRead: 2, cacheWrite: 0 });
  assert.deepEqual(toolUpdates, [{ callId: "agy:conversation-1:3", status: "running" }, { callId: "agy:conversation-1:3", status: "done" }]);
  await runtime.close();
});

function turnOptions(): TurnOptions {
  return { agentId: "agy-agent", workspace: "/workspace", prompt: "hello --literal", conversationId: "conversation-1", permissionProfile: "read-only",
    model: "gemini-4-neon-high", effort: "high", mcpConfigPath: "/private/mcp.json", hookConfigPath: "/private/hooks.json",
    mcpServerPath: "/nemo/mcp-entry.js", guardHookPath: "/nemo/guard-hook.js", ipcEndpoint: "127.0.0.1:1234", agentToken: "token",
    privateConfigRoot: "/private", guardEvidencePath: "/private/guard-evidence.jsonl", codexGuardStatePath: "/private/codex-guard.json" };
}

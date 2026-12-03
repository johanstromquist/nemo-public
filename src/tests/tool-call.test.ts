import assert from "node:assert/strict";
import test from "node:test";
import { renderToolCallUpdate } from "../tool-call.js";
import { sanitizeToolCallData } from "../tool-call-data.js";

test("provider tool events render equivalent commands with a shared shape and retained details", () => {
  const claude = renderToolCallUpdate({ provider: "claude", callId: "claude-1", name: "Bash", arguments: { command: "printf ok", description: "Print marker" }, result: "ok", status: "done" });
  const codex = renderToolCallUpdate({ provider: "codex", eventType: "commandExecution", callId: "codex-1", name: "printf ok", command: "printf ok",
    arguments: { command: "printf ok", cwd: "/workspace" }, result: "ok", status: "done" });
  assert.equal(claude.name, "Run command");
  assert.equal(codex.name, claude.name);
  assert.deepEqual((claude.arguments as { command: string }).command, (codex.arguments as { command: string }).command);
  assert.deepEqual((claude.arguments as { details: { providerTool: string } }).details.providerTool, "Bash");
  assert.deepEqual((codex.arguments as { details: { providerArguments: unknown } }).details.providerArguments, { command: "printf ok", cwd: "/workspace" });
  assert.equal(claude.result, codex.result);
  assert.equal(claude.status, codex.status);
  for (const status of ["running", "done", "failed"] as const) {
    assert.equal(renderToolCallUpdate({ provider: "claude", callId: "status", name: "Bash", arguments: { command: "printf ok" }, result: null, status }).status, status);
  }
  const longOutput = "x".repeat(9000);
  assert.equal(renderToolCallUpdate({ provider: "codex", eventType: "commandExecution", callId: "long", name: "printf", command: "printf", arguments: null, result: longOutput, status: "done" }).result, longOutput);
});

test("provider tool events normalize equivalent file and Nemo MCP actions but preserve unknown tools", () => {
  const claudeRead = renderToolCallUpdate({ provider: "claude", callId: "c-read", name: "Read", arguments: { file_path: "/workspace/a.txt" }, result: "contents", status: "running" });
  const codexRead = renderToolCallUpdate({ provider: "codex", eventType: "toolCall", callId: "x-read", name: "Read", arguments: { file_path: "/workspace/a.txt" }, result: "contents", status: "running" });
  assert.equal(claudeRead.name, "Read file");
  assert.equal(codexRead.name, claudeRead.name);
  assert.equal((claudeRead.arguments as { path: string }).path, (codexRead.arguments as { path: string }).path);

  const claudeMcp = renderToolCallUpdate({ provider: "claude", callId: "c-mcp", name: "mcp__nemo__list_agents", arguments: { team: "Research" }, result: [{ id: "a1" }], status: "done" });
  const codexMcp = renderToolCallUpdate({ provider: "codex", eventType: "mcpToolCall", server: "nemo", callId: "x-mcp", name: "list_agents", arguments: { team: "Research" }, result: [{ id: "a1" }], status: "done" });
  assert.equal(claudeMcp.name, "Nemo · List Agents");
  assert.equal(codexMcp.name, claudeMcp.name);
  assert.deepEqual((claudeMcp.arguments as { input: unknown }).input, (codexMcp.arguments as { input: unknown }).input);
  assert.deepEqual(claudeMcp.result, codexMcp.result);

  const unknown = { provider: "codex" as const, eventType: "toolCall", callId: "unknown", name: "futureTool", arguments: { opaque: true }, result: null, status: "failed" as const };
  assert.deepEqual(renderToolCallUpdate(unknown), { callId: "unknown", name: "futureTool", arguments: { opaque: true }, result: null, status: "failed" });
});

test("explicit Nemo MCP identity takes precedence over native tool aliases", () => {
  const claude = renderToolCallUpdate({ provider: "claude", callId: "claude-mcp-bash", name: "mcp__nemo__Bash", arguments: { command: "not a shell command" }, result: "accepted", status: "done" });
  const codex = renderToolCallUpdate({ provider: "codex", eventType: "mcpToolCall", server: "nemo", callId: "codex-mcp-read", name: "Read", arguments: { path: "opaque input" }, result: { ok: true }, status: "done" });
  assert.equal(claude.name, "Nemo · Bash");
  assert.equal(codex.name, "Nemo · Read");
  assert.equal(claude.callId, "claude-mcp-bash");
  assert.equal(codex.callId, "codex-mcp-read");
  assert.equal(claude.status, "done");
  assert.equal(codex.status, "done");
  assert.deepEqual((claude.arguments as { input: unknown }).input, { command: "not a shell command" });
  assert.deepEqual((codex.arguments as { input: unknown }).input, { path: "opaque input" });

  const unrelatedNamespace = renderToolCallUpdate({ provider: "claude", callId: "external-read", name: "mcp__external__Read", arguments: { file_path: "/opaque" }, result: null, status: "running" });
  const unrelatedServer = renderToolCallUpdate({ provider: "codex", eventType: "mcpToolCall", server: "external", callId: "external-bash", name: "Bash", arguments: { command: "opaque" }, result: null, status: "running" });
  assert.deepEqual(unrelatedNamespace, { callId: "external-read", name: "mcp__external__Read", arguments: { file_path: "/opaque" }, result: null, status: "running" });
  assert.deepEqual(unrelatedServer, { callId: "external-bash", name: "Bash", arguments: { command: "opaque" }, result: null, status: "running" });
});

test("tool call sanitizer preserves redacted values, status transitions and output limits", () => {
  const running = sanitizeToolCallData({ callId: "call-1", name: "Read", arguments: { file_path: "a.txt" }, result: null, status: "running" });
  assert.equal(running.status, "running");
  const done = sanitizeToolCallData({ callId: "call-1", name: "Read", arguments: { file_path: "a.txt" }, result: { content: "ok", token: "do-not-store" }, status: "done" });
  assert.equal(done.status, "done");
  assert.deepEqual(done.arguments, { file_path: "a.txt" });
  assert.deepEqual(done.result, { content: "ok", token: "[redacted]" });
  const failed = sanitizeToolCallData({ callId: "call-1", name: "Read", arguments: null, result: "permission denied", status: "failed" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.result, "permission denied");
  const plain = sanitizeToolCallData({ callId: "plain", name: "Run command", arguments: { command: "printf ok" }, result: "done; api_key=short-value", status: "done" });
  assert.equal(plain.result, "done; api_key=[redacted]");
  assert.doesNotMatch(JSON.stringify(plain), /short-value/);
  const structured = sanitizeToolCallData({ callId: "structured", name: "Nemo · List Agents", arguments: { team: "Research" },
    result: { content: "ok", token: "credential-value", Authorization: "Bearer auth-value", nested: [{ accessToken: "another-value", authorizationHeader: "Bearer header-value" }, { text: "Bearer token-value" }] }, status: "done" });
  assert.deepEqual(structured.result, { content: "ok", token: "[redacted]", Authorization: "[redacted]", nested: [{ accessToken: "[redacted]", authorizationHeader: "[redacted]" }, { text: "Bearer [redacted]" }] });
  assert.doesNotMatch(JSON.stringify(structured), /credential-value|auth-value|another-value|header-value|Bearer token-value/);
  const truncated = sanitizeToolCallData({ callId: "large", name: "LargeOutput", arguments: null, result: "x".repeat(70_000), status: "done" });
  assert.equal(truncated.resultTruncated, true);
  assert.equal(Buffer.byteLength(String(truncated.result), "utf8") <= 64 * 1024, true);
});

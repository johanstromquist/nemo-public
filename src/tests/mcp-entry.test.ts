import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentStore } from "../store.js";
import { LocalIpcServer } from "../ipc.js";
import { MIN_SCHEDULE_INTERVAL_SECONDS } from "../supervision/scheduled-prompts.js";

test("MCP read, fixed-success and service-error responses retain their tool envelopes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-mcp-entry-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const master = store.createAgent({ id: "mcp-master", name: "master", provider: "claude", role: "master", teamId: null,
    workspace: root, providerConversationId: null, permissionProfile: "command" });
  const lead = store.createAgent({ id: "mcp-lead", name: "lead", provider: "codex", role: "lead", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
  const service = new LocalIpcServer(store);
  service.onRuntimeSwitch = async (agentId, to, dryRun) => ({ agentId, to, dry_run: dryRun, safety_verdict: "would pass" });
  service.onReadAgentHistory = async (agentId, cursor) => {
    assert.equal(agentId, lead.id);
    return { items: [], nextCursor: cursor ? null : "older-page" };
  };
  let transport: StdioClientTransport | undefined;
  let client: Client | undefined;
  try {
    await service.start();
    const token = service.registerAgent(master.id);
    transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve("dist/mcp-entry.js"), "--endpoint", service.endpoint, "--agent", master.id],
      cwd: process.cwd(), env: { NEMO_AGENT_TOKEN: token }, stderr: "pipe" });
    client = new Client({ name: "nemo-mcp-entry-test", version: "1.0.0" });
    await client.connect(transport);

    const tools = await client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === "list_agents"));
    assert.ok(tools.tools.some(tool => tool.name === "stop_agent"));
    assert.ok(tools.tools.some(tool => tool.name === "report_result"));
    const spawn = tools.tools.find(tool => tool.name === "spawn_agent") as { inputSchema: { required?: string[] } } | undefined;
    assert.ok(spawn);
    assert.equal(spawn.inputSchema.required?.includes("workspace"), false, "workspace may default to the persisted project root");
    assert.ok(tools.tools.some(tool => tool.name === "change_runtime"));
    const schedule = tools.tools.find(tool => tool.name === "schedule_prompt") as { inputSchema: { properties: Record<string, { minimum?: number }> } } | undefined;
    assert.equal(schedule?.inputSchema.properties.intervalSeconds?.minimum, MIN_SCHEDULE_INTERVAL_SECONDS, "clients see the interval minimum in the tool schema");
    const setEffort = tools.tools.find(tool => tool.name === "set_effort") as { inputSchema: { required?: string[] }; annotations?: { readOnlyHint?: boolean } } | undefined;
    assert.ok(setEffort, "set_effort is exposed for an Auto seat to change its own effort");
    assert.deepEqual(setEffort.inputSchema.required, ["effort"]);
    for (const name of ["spawn_agent", "send_message"]) {
      const tool = tools.tools.find(item => item.name === name) as { inputSchema: { properties?: Record<string, unknown> } } | undefined;
      assert.ok(tool?.inputSchema.properties?.effort, name + " accepts an effort request");
    }

    const read = textResponse(await client.callTool({ name: "list_agents", arguments: {} }));
    assert.equal(read.isError, undefined);
    assert.ok((JSON.parse(read.text) as Array<{ id: string }>).some(agent => agent.id === master.id));

    const historyTool = tools.tools.find(tool => tool.name === "read_agent_history");
    assert.equal(historyTool?.annotations?.readOnlyHint, true);
    for (const cursor of [undefined, "older-page"]) {
      const history = textResponse(await client.callTool({ name: "read_agent_history",
        arguments: { agentId: lead.id, ...(cursor ? { cursor } : {}) } }));
      assert.equal(history.isError, undefined);
      assert.deepEqual(JSON.parse(history.text), { items: [], nextCursor: cursor ? null : "older-page" });
    }

    const preview = textResponse(await client.callTool({ name: "change_runtime", arguments: { agentId: lead.id, to: "codex" } }));
    assert.equal(preview.isError, undefined);
    assert.deepEqual(JSON.parse(preview.text), { agentId: lead.id, to: "codex", dry_run: true, safety_verdict: "would pass" });

    const stopped = textResponse(await client.callTool({ name: "stop_agent", arguments: { agentId: lead.id } }));
    assert.equal(stopped.isError, undefined);
    assert.equal(stopped.text, "Agent stopped.");

    const failed = textResponse(await client.callTool({ name: "report_result", arguments: { result: "   " } }));
    assert.equal(failed.isError, true);
    assert.equal(failed.text, "Result text is required.");
  } finally {
    await client?.close();
    await transport?.close();
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

function textResponse(value: unknown): { text: string; isError?: boolean } {
  const response = value as { content?: unknown; isError?: unknown };
  assert.ok(Array.isArray(response.content));
  const first = response.content[0] as { type?: unknown; text?: unknown } | undefined;
  assert.equal(first?.type, "text");
  assert.equal(typeof first?.text, "string");
  return { text: first.text as string, ...(typeof response.isError === "boolean" ? { isError: response.isError } : {}) };
}

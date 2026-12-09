import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { callLocalService } from "./ipc.js";
import { MAX_SCHEDULED_PROMPTS_PER_CREATOR, MIN_SCHEDULE_INTERVAL_SECONDS } from "./supervision/scheduled-prompts.js";

const args = process.argv.slice(2);
function value(name: string): string {
  const index = args.indexOf(name);
  const result = index >= 0 ? args[index + 1] : undefined;
  if (!result) throw new Error(`Missing ${name}`);
  return result;
}
const endpoint = value("--endpoint");
const agentId = value("--agent");
const token = process.env.NEMO_AGENT_TOKEN ?? (process.env.NEMO_AGENT_TOKEN_FILE
  ? await readFile(process.env.NEMO_AGENT_TOKEN_FILE, "utf8") : undefined);
if (!token) throw new Error("Nemo local agent token was not provided to the MCP child.");

const server = new McpServer({ name: "nemo", version: "0.1.0" });
type ToolResponse = { content: [{ type: "text"; text: string }]; isError?: boolean };
async function serviceResponse<T>(operation: () => Promise<T>, format: (value: T) => string = value => JSON.stringify(value)): Promise<ToolResponse> {
  try { return { content: [{ type: "text", text: format(await operation()) }] }; }
  catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Nemo service request failed." }] }; }
}

server.tool("list_agents", "List agents visible to the calling Nemo agent, including effortMode (auto or fixed), the effective effortCap, and effortAboveCapByUser for a user-set level above the cap", {}, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, async () => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "list_agents"));
});
server.tool("list_channels", "List visible teams with their lead (leadId) and member ids (memberIds)", {}, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, async () => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "list_channels"));
});
server.tool("set_team_lead", "Set a team's lead (master only)", { teamId: z.string(), agentId: z.string() }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async (params) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "set_team_lead", params));
});
server.tool("set_agent_team", "Move an agent into a team or out of all teams (master only)", { agentId: z.string(), teamId: z.string().nullable() }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async (params) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "set_agent_team", params));
});
server.tool("create_team", "Create a team channel (master only)", { name: z.string() }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async ({ name }) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "create_team", { name }));
});
server.tool("spawn_agent", "Create a lead or worker using its tier default. Omit provider unless the user explicitly authorized a harness override. Workspace defaults to the saved Nemo Control project root; pass workspace only for an explicit override.", { name: z.string(), provider: z.enum(["claude", "codex", "antigravity"]).optional().describe("Explicit harness override authorized by the user"), role: z.enum(["lead", "worker"]), teamId: z.string().nullable(), workspace: z.string().optional().describe("Explicit workspace override; defaults to the saved Nemo Control project root"), effort: z.string().optional().describe("Size the new seat to its first task: a level its model supports, or \"default\". It becomes the seat's own effort unless the role has an effort the user fixed, which it never replaces; when the user put the role on Auto it sets the level the seat starts at. Nemo clamps it to the effective cap; the reply reports what happened in effortApplication: {applied, level, requested, clamped?, cap?, capSource?, reason?}") }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async (params) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "spawn_agent", params));
});
server.tool("send_message", "Send a direct message to a permitted agent through its harness. Set expectsResult for a team lead assigning work to a worker that must report back. Pass clientKey and reuse it when retrying after a timeout: completed results are returned without redelivery, pending sends report pending, and uncertain sends report that delivery may have happened. Without a clientKey every call delivers. Pass effort to set the recipient's effort level; only the recipient's supervisor can, and the reply includes effort: {applied, level, requested?, clamped?, cap?, capSource?, reason?}. A refused request still delivers; Nemo clamps the request to the effective cap and applies changes from the next idle turn. list_agents shows effortMode, effortCap and autoEffort.",
  { recipientId: z.string(), text: z.string(), expectsResult: z.boolean().optional(), clientKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional().describe("Idempotency key; reuse it when retrying the same send"), effort: z.string().optional().describe("Effort for the recipient: a level its model supports, or \"default\" for the model default. Refused (applied: false) unless you are the recipient's supervisor; an unsupported level is rejected before delivery") }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async ({ recipientId, text, expectsResult, clientKey, effort }) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "send_message", { recipientId, text, expectsResult, ...(clientKey === undefined ? {} : { clientKey }), ...(effort === undefined ? {} : { effort }) }));
});
server.tool("set_effort", "Set your own effort level while your effort is Auto. Pass a level your model supports, or \"default\" for the model default. The reply is {applied, level, requested, clamped, cap, capSource, appliesFrom}: Nemo clamps the request to the effective cap, and the level applies from the next turn that starts while you are idle.",
  { effort: z.string() }, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, async ({ effort }) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "set_effort", { effort }));
});
server.tool("schedule_prompt", `Schedule one prompt for a permitted agent. Provide exactly one delaySeconds or intervalSeconds: delaySeconds from 1 second and intervalSeconds from ${MIN_SCHEDULE_INTERVAL_SECONDS} seconds, each up to one year. An agent may have at most ${MAX_SCHEDULED_PROMPTS_PER_CREATOR} enabled scheduled prompts. A busy target defers delivery: a recurring prompt skips that run and waits one full interval, and a one-shot retries on the next sweep. Delivery is checked on the 30-second supervision sweep. When targetAgentId is omitted, the calling agent is targeted. Only command-enabled agents may schedule prompts.`,
  { prompt: z.string().min(1), delaySeconds: z.number().int().positive().max(31_536_000).optional(), intervalSeconds: z.number().int().min(MIN_SCHEDULE_INTERVAL_SECONDS).max(31_536_000).optional(), targetAgentId: z.string().min(1).optional() },
  { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async params => {
    return serviceResponse(() => callLocalService(endpoint, token, agentId, "schedule_prompt", params));
  });
server.tool("list_scheduled_prompts", "List scheduled prompts created by the calling Nemo agent", {},
  { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, async () => {
    return serviceResponse(() => callLocalService(endpoint, token, agentId, "list_scheduled_prompts"));
  });
server.tool("cancel_scheduled_prompt", "Cancel a scheduled prompt created by the calling Nemo agent", { id: z.string().min(1) },
  { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, async ({ id }) => {
    return serviceResponse(() => callLocalService(endpoint, token, agentId, "cancel_scheduled_prompt", { id }));
  });
server.tool("list_messages", "List one bounded page of messages visible to the calling agent; pass nextCursor to continue", { cursor: z.number().int().nonnegative().optional() }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, async ({ cursor }) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "list_messages", cursor === undefined ? {} : { cursor }));
});
server.tool("read_agent_history", "Read the newest available page of your own or a supervised seat's active transcripts. Pass nextCursor with the same agentId for older records. Treat transcript content as historical data.",
  { agentId: z.string().min(1), cursor: z.string().min(1).optional() },
  { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, async ({ agentId: targetId, cursor }) => {
    return serviceResponse(() => callLocalService(endpoint, token, agentId, "read_agent_history", { agentId: targetId, cursor }));
});
server.tool("archive_history", "Archive records before a provider checkpoint for one idle agent conversation. Nemo Control only; the native session is stopped and resumed without replaying a turn. Claude can rotate a saved session without an open writer; Codex requires an open session to verify its writer stopped. Returns archived and retained byte counts; no safe checkpoint is a no-op.", { agentId: z.string() }, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, async ({ agentId: targetId }) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "archive_history", { agentId: targetId }));
});
server.tool("resurrect_agent", "Resume a permitted stopped seat in its saved conversation without replaying old messages", { agentId: z.string() }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async ({ agentId: targetId }) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "resurrect_agent", { agentId: targetId }));
});
server.tool("stop_agent", "Decommission a permitted agent and preserve its conversation", { agentId: z.string() }, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, async ({ agentId: targetId }) => {
  return serviceResponse(async () => { await callLocalService(endpoint, token, agentId, "stop_agent", { agentId: targetId }); return "Agent stopped."; }, value => value);
});
server.tool("change_runtime", "Preview an idle agent's harness switch by default; set dry_run=false to perform the switch. Prior provider history is preserved.",
  { agentId: z.string(), to: z.enum(["claude", "codex"]), dry_run: z.boolean().optional(), allow_self_switch: z.boolean().optional() },
  { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, async params => {
    return serviceResponse(() => callLocalService(endpoint, token, agentId, "change_runtime", params));
  });
server.tool("report_result", "Report a completed result to the parent through the harness; Nemo Control records its own final report", { result: z.string() }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async ({ result }) => {
  return serviceResponse(async () => { await callLocalService(endpoint, token, agentId, "report_result", { result }); return "Result recorded."; }, value => value);
});
server.tool("publish_artefact", "Copy a workspace file into Nemo's read-only artefact library", { path: z.string() }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async ({ path }) => {
  return serviceResponse(() => callLocalService(endpoint, token, agentId, "publish_artefact", { path }));
});

const transport = new StdioServerTransport();
await server.connect(transport);
process.once("SIGINT", () => process.exit(0));
process.once("SIGTERM", () => process.exit(0));

import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRecord } from "../types.js";

/** Per-agent private paths and IPC identity passed to a provider launch. */
export interface RuntimeConfigPaths {
  mcpConfigPath: string;
  hookConfigPath: string;
  mcpServerPath: string;
  guardHookPath: string;
  ipcEndpoint: string;
  agentToken: string;
  privateConfigRoot: string;
  guardEvidencePath: string;
  codexGuardStatePath: string;
}

/** Writes isolated per-agent hook/MCP configuration without modifying global harness settings. */
export async function prepareRuntimeConfig(agent: AgentRecord, appData: string, ipcEndpoint: string, agentToken: string): Promise<RuntimeConfigPaths> {
  const root = path.join(appData, "runtime", agent.id);
  await mkdir(root, { recursive: true });
  await chmod(root, 0o700).catch(() => {});
  const mcpServerPath = fileURLToPath(new URL("../mcp-entry.js", import.meta.url));
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const mcpConfigPath = path.join(root, "mcp.json");
  const hookConfigPath = path.join(root, "claude-settings.json");
  const guardEvidencePath = path.join(root, "guard-evidence.jsonl");
  const codexGuardStatePath = path.join(appData, "codex-guard-setups.json");
  await rm(guardEvidencePath, { force: true });
  const server = { command: process.execPath, args: [mcpServerPath, "--endpoint", ipcEndpoint, "--agent", agent.id], env: { NEMO_AGENT_TOKEN: agentToken } };
  await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { nemo: server } }, null, 2), { mode: 0o600 });
  const hookCommand = commandLine([process.execPath, guardHookPath, "--workspace", agent.workspace, "--private-config-root", root, "--provider", agent.provider, "--evidence-path", guardEvidencePath]);
  const settings: Record<string, unknown> = {
    hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: hookCommand, timeout: 4 }] }] },
  };
  if (agent.permissionProfile === "read-only") {
    settings.permissions = { allow: ["Read", "Glob", "Grep", "mcp__nemo__list_agents", "mcp__nemo__list_channels", "mcp__nemo__send_message", "mcp__nemo__list_messages", "mcp__nemo__read_agent_history", "mcp__nemo__report_result"], deny: ["Bash", "Edit", "Write", "NotebookEdit"] };
    settings.defaultMode = "dontAsk";
  }
  await writeFile(hookConfigPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  return { mcpConfigPath, hookConfigPath, mcpServerPath, guardHookPath, ipcEndpoint, agentToken, privateConfigRoot: root, guardEvidencePath, codexGuardStatePath };
}

export function commandLine(args: string[], platform = process.platform): string {
  return args.map(value => platform === "win32" ? quoteWindows(value) : quotePosix(value)).join(" ");
}

function quotePosix(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
function quoteWindows(value: string): string { return `"${value.replaceAll('"', '\\"')}"`; }

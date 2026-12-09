import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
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
  antigravityPluginRoot?: string;
}

/** Writes isolated per-agent hook/MCP configuration without modifying global harness settings. */
export async function prepareRuntimeConfig(agent: AgentRecord, appData: string, ipcEndpoint: string, agentToken: string,
  roleInstruction = ""): Promise<RuntimeConfigPaths> {
  const root = path.join(appData, "runtime", agent.id);
  await mkdir(root, { recursive: true });
  await chmod(root, 0o700).catch(() => {});
  const mcpServerPath = fileURLToPath(new URL("../mcp-entry.js", import.meta.url));
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const mcpConfigPath = path.join(root, "mcp.json");
  const hookConfigPath = path.join(root, "claude-settings.json");
  const guardEvidencePath = path.join(root, "guard-evidence.jsonl");
  const codexGuardStatePath = path.join(appData, "codex-guard-setups.json");
  const agentTokenPath = path.join(root, "agent-token");
  await rm(guardEvidencePath, { force: true });
  const server = { command: process.execPath, args: [mcpServerPath, "--endpoint", ipcEndpoint, "--agent", agent.id], env: { NEMO_AGENT_TOKEN: agentToken } };
  await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { nemo: server } }, null, 2), { mode: 0o600 });
  const hookCommand = commandLine([process.execPath, guardHookPath, "--workspace", agent.workspace, "--private-config-root", root, "--provider", agent.provider, "--evidence-path", guardEvidencePath]);
  const settings: Record<string, unknown> = {
    hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: hookCommand, timeout: 4 }] }] },
  };
  if (agent.permissionProfile === "read-only") {
    settings.permissions = { allow: ["Read", "Glob", "Grep", "mcp__nemo__list_agents", "mcp__nemo__list_channels", "mcp__nemo__send_message", "mcp__nemo__list_messages", "mcp__nemo__read_agent_history", "mcp__nemo__report_result", "mcp__nemo__set_effort"], deny: ["Bash", "Edit", "Write", "NotebookEdit"] };
    settings.defaultMode = "dontAsk";
  }
  await writeFile(hookConfigPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  const paths: RuntimeConfigPaths = { mcpConfigPath, hookConfigPath, mcpServerPath, guardHookPath, ipcEndpoint, agentToken, privateConfigRoot: root, guardEvidencePath, codexGuardStatePath };
  if (agent.provider === "antigravity") {
    // The workspace plugin only receives a path to the mode-0600 token kept outside the workspace.
    await writeFile(agentTokenPath, agentToken, { mode: 0o600 });
    // Keep each agent's plugin separate when several seats share a workspace, so their MCP identities cannot overwrite one another.
    const pluginName = `nemo-${createHash("sha256").update(agent.id).digest("hex").slice(0, 12)}`;
    const pluginRoot = path.join(agent.workspace, ".agents", "plugins", pluginName);
    await mkdir(path.join(pluginRoot, "rules"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: pluginName, displayName: "Nemo", description: "Connect this Antigravity agent to its Nemo team.", version: "1.0.0", author: "Nemo" }, null, 2), { mode: 0o600 });
    await writeFile(path.join(pluginRoot, "mcp_config.json"), JSON.stringify({ mcpServers: { nemo: {
      command: process.execPath, args: [mcpServerPath, "--endpoint", ipcEndpoint, "--agent", agent.id],
      env: { NEMO_AGENT_TOKEN_FILE: agentTokenPath },
    } } }, null, 2), { mode: 0o600 });
    const hookCommand = commandLine([process.execPath, guardHookPath, "--workspace", agent.workspace, "--private-config-root", root,
      "--provider", agent.provider, "--evidence-path", guardEvidencePath]);
    await writeFile(path.join(pluginRoot, "hooks.json"), JSON.stringify({ nemoGuard: { PreToolUse: [
      { matcher: "*", hooks: [{ type: "command", command: hookCommand, timeout: 4 }] },
    ] } }, null, 2), { mode: 0o600 });
    await writeFile(path.join(pluginRoot, "rules", "AGENTS.md"), `${roleInstruction.trim()}\n`, { mode: 0o600 });
    paths.antigravityPluginRoot = pluginRoot;
  }
  return paths;
}

export function commandLine(args: string[], platform = process.platform): string {
  return args.map(value => platform === "win32" ? quoteWindows(value) : quotePosix(value)).join(" ");
}

function quotePosix(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
function quoteWindows(value: string): string { return `"${value.replaceAll('"', '\\"')}"`; }

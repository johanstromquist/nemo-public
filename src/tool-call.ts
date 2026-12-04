import type { Provider, ToolCallUpdate } from "./types.js";

export interface ToolCallRenderInput extends ToolCallUpdate {
  provider: Provider;
  eventType?: string;
  server?: string;
  command?: string;
}

export function renderToolCallUpdate(input: ToolCallRenderInput): ToolCallUpdate {
  const { provider, eventType, server, command: reportedCommand, ...update } = input;
  const rawName = update.name;
  const mcpIdentity = explicitMcpIdentity(rawName, server);
  if (mcpIdentity) {
    if (mcpIdentity.tool) {
      return { ...update, name: `Nemo · ${humanizeToolName(mcpIdentity.tool)}`, arguments: { input: update.arguments, details: toolDetails(rawName, eventType, update.arguments, server) } };
    }
    return update;
  }

  const canonicalTool = canonicalToolName(rawName);
  const codexCommand = provider === "codex" && eventType === "commandExecution";
  const antigravityCommand = provider === "antigravity" && canonicalTool === "run_command";
  const claudeCommand = provider === "claude" && canonicalTool === "bash";
  if (codexCommand || antigravityCommand || claudeCommand) {
    const values = asRecord(update.arguments);
    const command = reportedCommand ?? (typeof update.arguments === "string" ? update.arguments
      : typeof values.command === "string" ? values.command : rawName);
    return { ...update, name: "Run command", arguments: { command, details: toolDetails(rawName, eventType, update.arguments, server) } };
  }

  const fileOperation = fileOperations[canonicalTool];
  if (fileOperation && (provider === "claude" || eventType === "toolCall")) {
    const values = asRecord(update.arguments);
    const filePath = values.file_path ?? values.path ?? values.filePath ?? null;
    return { ...update, name: fileOperation, arguments: { path: filePath, details: toolDetails(rawName, eventType, update.arguments, server) } };
  }

  return update;
}

const fileOperations: Record<string, string> = {
  read: "Read file",
  read_file: "Read file",
  readfile: "Read file",
  write: "Write file",
  write_file: "Write file",
  writefile: "Write file",
  edit: "Edit file",
  edit_file: "Edit file",
  editfile: "Edit file",
};

function canonicalToolName(value: string): string {
  return value.trim().replace(/^mcp__nemo__/i, "").toLowerCase().replace(/[\s-]+/g, "_");
}

function explicitMcpIdentity(name: string, server: string | undefined): { tool: string | null } | null {
  if (server?.trim()) return { tool: server.trim().toLowerCase() === "nemo" && name.trim() ? name : null };
  const prefix = /^mcp__([^_]+)__(.+)$/i.exec(name.trim());
  if (!prefix) return /^mcp__/i.test(name.trim()) ? { tool: null } : null;
  return { tool: prefix[1]?.toLowerCase() === "nemo" ? prefix[2] ?? null : null };
}

function humanizeToolName(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().replace(/\b\w/g, letter => letter.toUpperCase());
}

function toolDetails(name: string, eventType: string | undefined, args: unknown, server: string | undefined): Record<string, unknown> {
  return { providerTool: name, ...(eventType ? { providerEventType: eventType } : {}), ...(server ? { providerServer: server } : {}), providerArguments: args };
}

function asRecord(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }

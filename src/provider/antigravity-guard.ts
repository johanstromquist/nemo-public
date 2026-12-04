export interface AntigravityGuardRequest {
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
}

export function parseAntigravityGuardRequest(value: unknown): AntigravityGuardRequest | null {
  const event = asRecord(value);
  const call = asRecord(event.toolCall);
  if (event.hookEventName !== "PreToolUse" || typeof event.cwd !== "string" || !event.cwd.trim()
    || typeof call.name !== "string" || !call.name.trim() || !isRecord(call.args)) return null;
  const args = { ...call.args };
  const command = stringValue(args.commandLine) ?? stringValue(args.CommandLine) ?? stringValue(args.command) ?? stringValue(args.cmd);
  const filePath = stringValue(args.filePath) ?? stringValue(args.file_path);
  if (command) args.command = command;
  if (filePath) args.file_path = filePath;
  return { toolName: call.name, toolInput: args, cwd: event.cwd };
}

function asRecord(value: unknown): Record<string, unknown> { return isRecord(value) ? value : {}; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function stringValue(value: unknown): string | null { return typeof value === "string" ? value : null; }

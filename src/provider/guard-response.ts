import { providerMetadata } from "./metadata.js";

const failClosed = { decision: "block", reason: "Nemo could not evaluate this tool call safely." };

export function providerGuardResponse(providerId: unknown, reason: string): Record<string, unknown> | null {
  const protocol = providerMetadata(providerId)?.guardProtocol;
  switch (protocol) {
    case "claude":
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
    case "codex":
      return { decision: "block", reason };
    case "antigravity":
      return { decision: "deny", reason };
    default:
      return null;
  }
}

export function unsupportedProviderGuardResponse(): Record<string, string> { return failClosed; }

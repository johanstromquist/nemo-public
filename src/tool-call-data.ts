import type { ToolCallRecord, ToolCallUpdate } from "./types.js";
import { redactSecretShaped } from "./provider/diagnostics.js";

const TOOL_DATA_MAX_BYTES = 64 * 1024;

export function sanitizeToolCallData(update: ToolCallUpdate): ToolCallRecord {
  const sanitize = (value: unknown, maxBytes: number): { value: unknown; truncated: boolean } => {
    if (value === null || value === undefined) return { value: null, truncated: false };
    if (typeof value === "string" && Buffer.byteLength(value, "utf8") > maxBytes) {
      return { value: "[truncated: value exceeded 64 KiB]", truncated: true };
    }
    let source: string;
    try { source = JSON.stringify(value); } catch { source = JSON.stringify(String(value)); }
    if (source === undefined) source = JSON.stringify(String(value));
    if (Buffer.byteLength(source, "utf8") > maxBytes) return { value: "[truncated: value exceeded 64 KiB]", truncated: true };
    const redacted = redactToolValue(JSON.parse(source) as unknown);
    if (Buffer.byteLength(JSON.stringify(redacted), "utf8") > maxBytes) return { value: "[truncated: redacted value exceeded 64 KiB]", truncated: true };
    return { value: redacted, truncated: false };
  };
  const args = sanitize(update.arguments, TOOL_DATA_MAX_BYTES);
  const result = sanitize(update.result, TOOL_DATA_MAX_BYTES);
  return { callId: update.callId, name: redactSecretShaped(update.name).slice(0, 300), arguments: args.value, result: result.value,
    status: update.status, resultTruncated: Boolean(update.resultTruncated || result.truncated) };
}

function redactToolValue(value: unknown, key?: string): unknown {
  if (key && isCredentialField(key)) return "[redacted]";
  if (typeof value === "string") return redactSecretShaped(value);
  if (Array.isArray(value)) return value.map(item => redactToolValue(item));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, redactToolValue(item, field)]));
  }
  return value;
}

function isCredentialField(value: string): boolean {
  const separated = value.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return /(?:^|[_-])(?:api[_-]?key|secret|credential|access|authorization|token|key|auth|password|passwd|private)(?:[_-]|$)/i.test(separated);
}

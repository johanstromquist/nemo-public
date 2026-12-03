const MAX_STDERR_BYTES = 4 * 1024;
// Match quoted JSON properties, including quote-escaped JSON snippets in result text.
const quotedCredentialAssignment = /(\\?["'])((?=(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|secret|credential|access|token|key|auth|password|passwd|private)(?:[_-]|(?=(?:\\?["'])?\s*[:=])))[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*)\1(\s*:\s*)(\\?["'])(?:\\.|(?!\4)[^\\])*?\4(?=\s*[,}\]]|$)/gi;
const bareCredentialAssignment = /\b((?=(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|secret|credential|access|token|key|auth|password|passwd|private)(?:[_-]|(?=\s*[:=])))[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*)\b(\s*[:=]\s*)(?:\[redacted\]|(\\?["'])(?:\\.|(?!\3)[^\\])*\3|[^\s,;)}\]]+)/gi;

/** Keeps a bounded stderr tail and redacts it only after chunks are joined. */
export class StderrTail {
  private bytes = Buffer.alloc(0);
  private truncated = false;

  append(chunk: Buffer | Uint8Array | string): void {
    const sourceLength = typeof chunk === "string" ? chunk.length : chunk.byteLength;
    const source = typeof chunk === "string"
      ? Buffer.from(chunk.length > MAX_STDERR_BYTES ? chunk.slice(-MAX_STDERR_BYTES) : chunk)
      : Buffer.from(chunk.subarray(Math.max(0, chunk.byteLength - MAX_STDERR_BYTES)));
    let inputTruncated = sourceLength > MAX_STDERR_BYTES;
    if (source.length > MAX_STDERR_BYTES) inputTruncated = true;
    const incoming = source.length > MAX_STDERR_BYTES
      ? Buffer.from(source.subarray(source.length - MAX_STDERR_BYTES))
      : source;
    if (incoming !== source) source.fill(0);
    if (incoming.length === 0) return;
    const combined = Buffer.concat([this.bytes, incoming]);
    this.bytes.fill(0);
    incoming.fill(0);
    if (inputTruncated) this.truncated = true;
    if (combined.length > MAX_STDERR_BYTES) {
      this.bytes = Buffer.from(combined.subarray(combined.length - MAX_STDERR_BYTES));
      this.truncated = true;
    } else {
      this.bytes = combined;
    }
    if (this.bytes !== combined) combined.fill(0);
  }

  diagnostic(): string {
    let bytes = this.bytes;
    if (this.truncated) {
      const newline = bytes.indexOf(0x0a);
      if (newline < 0) return "";
      bytes = bytes.subarray(newline + 1);
    }
    const redacted = Buffer.from(redactSecretShaped(bytes.toString("utf8")).trim());
    if (redacted.length <= MAX_STDERR_BYTES) return redacted.toString("utf8");
    let start = redacted.length - MAX_STDERR_BYTES;
    while (start < redacted.length && (redacted[start]! & 0xc0) === 0x80) start++;
    return redacted.subarray(start).toString("utf8");
  }

  clear(): void {
    this.bytes.fill(0);
    this.bytes = Buffer.alloc(0);
    this.truncated = false;
  }
}

export function appendRedactedDiagnostic(tail: StderrTail, label: string, value: string): void {
  const redacted = Buffer.from(redactSecretShaped(value));
  const suffix = redacted.length > MAX_STDERR_BYTES
    ? redacted.subarray(redacted.length - MAX_STDERR_BYTES)
    : redacted;
  let start = 0;
  while (start < suffix.length && (suffix[start]! & 0xc0) === 0x80) start++;
  tail.append(`${label}: `);
  const text = suffix.subarray(start).toString("utf8");
  for (let offset = 0; offset < text.length; offset += 512) {
    tail.append(text.slice(offset, offset + 512));
    tail.append("\n");
  }
  if (redacted !== suffix) redacted.fill(0);
}

export function providerFailure(error: unknown, stderr: StderrTail, label = "Provider stderr"): Error {
  const original = error instanceof Error ? error : new Error(String(error));
  const message = redactSecretShaped(original.message);
  const detail = stderr.diagnostic();
  const result = new Error(detail ? `${message}\n${label}: ${detail}` : message);
  result.name = redactSecretShaped(original.name);
  return result;
}

export function redactSecretShaped(value: string): string {
  return value
    .replace(/(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, "[redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(quotedCredentialAssignment, "$1$2$1$3$4[redacted]$4")
    .replace(bareCredentialAssignment, "$1$2[redacted]");
}

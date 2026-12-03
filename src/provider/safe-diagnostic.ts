const credentialName = String.raw`(?:aws[_-]?(?:access[_-]?key[_-]?id|secret[_-]?access[_-]?key|session[_-]?token)|aws[.:](?:access[_-]?key[_-]?id|secret[_-]?access[_-]?key|session[_-]?token)|awsAccessKeyId|awsSecretAccessKey|awsSessionToken|accessKeyId|secretAccessKey|sessionToken|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|client[_-]?secret|secret|password|passwd|authorization|auth|cookie|session[_-]?credential|credential)`;

/** Redact common credential assignments before keeping a bounded diagnostic tail. */
export function safeDiagnostic(value: string, maxLength = 1200): string {
  return value
    .replace(new RegExp(String.raw`(\\?["']?${credentialName}\\?["']?\\?\s*[:=]\s*)(?:\\?"(?:\\.|[^"\\\r\n])*\\?"|\\?'(?:\\.|[^'\\\r\n])*\\?'|[^\s,;&}]+)`, "gi"), "$1[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [redacted]")
    .replace(/(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{16,})/g, "[redacted]")
    .trim()
    .slice(-maxLength);
}

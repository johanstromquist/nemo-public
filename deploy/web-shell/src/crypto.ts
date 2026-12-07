import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");
export const tokenHash = (value: string): string => createHash("sha256").update(value).digest("hex");

export function equalSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function headscaleUser(issuer: string, stableSubject: string): string {
  const digest = createHash("sha256").update(`${issuer}|${stableSubject}`).digest("hex").slice(0, 16);
  return `u-${digest}`;
}

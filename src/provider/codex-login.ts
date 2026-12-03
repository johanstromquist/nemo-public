import type { ProviderModelCatalog } from "../types.js";

export function codexAccountSignedIn(value: unknown): boolean {
  const account = asRecord(value).account;
  return typeof account === "object" && account !== null;
}

export function parseCodexLoginStart(value: unknown): { authUrl: string; loginId: string } {
  const response = asRecord(value);
  if (response.type !== "chatgpt" || typeof response.authUrl !== "string" || typeof response.loginId !== "string") {
    throw new Error("Codex did not return a supported sign-in URL.");
  }
  const url = new URL(response.authUrl);
  if (url.protocol !== "https:") throw new Error("Codex returned an invalid sign-in URL.");
  return { authUrl: url.toString(), loginId: response.loginId };
}

export function isCodexLoginCompletion(value: unknown, loginId: string): boolean {
  const notification = asRecord(value);
  return notification.method === "account/login/completed" && asRecord(notification.params).loginId === loginId;
}

export function codexLoginSucceeded(value: unknown): boolean {
  return asRecord(asRecord(value).params).success === true;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

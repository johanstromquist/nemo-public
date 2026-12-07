import type { WebSession } from "./types.js";

/** Applies the fixed sliding-idle and absolute session limits before a request is authorized. */
export function sessionIsValid(session: Pick<WebSession, "lastSeenAt" | "absoluteExpiresAt">, now: number, idleMs = 8 * 60 * 60_000): boolean {
  return session.absoluteExpiresAt > now && session.lastSeenAt > now - idleMs;
}

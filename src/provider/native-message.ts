import { randomUUID } from "node:crypto";

/** Codex queue/add input paired with the client ID used to correlate transcript history. */
export interface CodexQueueSubmission {
  clientMessageId: string;
  params: { threadId: string; clientUserMessageId: string; input: Array<{ type: "text"; text: string; text_elements: [] }> };
}

export function codexQueueSubmission(threadId: string, text: string, clientMessageId: string = randomUUID()): CodexQueueSubmission {
  return { clientMessageId, params: { threadId, clientUserMessageId: clientMessageId, input: [{ type: "text", text, text_elements: [] }] } };
}

/** Accepts queue/add only when the provider acknowledges the submitted client message ID. */
export function confirmedCodexQueueSubmission(response: unknown, expectedId: string): { clientMessageId: string } {
  const root = asRecord(response);
  const queued = asRecord(root.queuedSubmission);
  if (queued.clientUserMessageId !== expectedId) throw new Error("Codex did not acknowledge the queued user message.");
  return { clientMessageId: expectedId };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

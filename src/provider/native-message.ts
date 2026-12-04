import { randomUUID } from "node:crypto";
import type { ChatAttachmentInput } from "../types.js";

export class NativeMessageSubmissionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeMessageSubmissionRejectedError";
  }
}

/** Codex queue/add input paired with the client ID used to correlate transcript history. */
export interface CodexQueueSubmission {
  clientMessageId: string;
  params: { threadId: string; clientUserMessageId: string; input: Array<{ type: "text"; text: string; text_elements: [] } | { type: "localImage"; path: string }> };
}

export function claudeDocumentInputBlock(attachment: Pick<ChatAttachmentInput, "name" | "extractedText">): string {
  return `Attached document: ${attachment.name}\n${attachment.extractedText ?? ""}`;
}

export function codexDocumentInputSuffix(attachment: Pick<ChatAttachmentInput, "name" | "extractedText">): string {
  return `\n\nAttached document: ${attachment.name}\n${attachment.extractedText ?? ""}`;
}

export function codexQueueSubmission(threadId: string, text: string, clientMessageId: string = randomUUID(), attachments: ChatAttachmentInput[] = []): CodexQueueSubmission {
  const documentText = attachments.filter(item => item.kind === "document" && item.extractedText)
    .map(codexDocumentInputSuffix).join("");
  const input: CodexQueueSubmission["params"]["input"] = [];
  const prompt = `${text}${documentText}`;
  if (prompt) input.push({ type: "text", text: prompt, text_elements: [] });
  for (const attachment of attachments) if (attachment.kind === "image") input.push({ type: "localImage", path: attachment.storagePath });
  return { clientMessageId, params: { threadId, clientUserMessageId: clientMessageId, input } };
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

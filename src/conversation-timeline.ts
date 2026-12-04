import type { ConversationEntry, ConversationTimelineItem, ConversationTimelinePage } from "./types.js";

export type ConversationRequestKind = "refresh" | "older";

interface PendingConversationRequest {
  kind: ConversationRequestKind;
  run(): Promise<void>;
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

interface AgentConversationRequests {
  active: PendingConversationRequest | null;
  pending: PendingConversationRequest[];
  draining: boolean;
}

/** Serializes refresh and older-page reads per agent so responses cannot reorder one timeline. */
export class ConversationRequestOwner {
  private readonly agents = new Map<string, AgentConversationRequests>();

  refresh(agentId: string, run: () => Promise<void>): Promise<void> {
    return this.enqueue(agentId, "refresh", run);
  }

  loadOlder(agentId: string, run: () => Promise<void>): Promise<void> {
    return this.enqueue(agentId, "older", run);
  }

  isPending(agentId: string, kind: ConversationRequestKind): boolean {
    const requests = this.agents.get(agentId);
    return requests?.active?.kind === kind || Boolean(requests?.pending.some(request => request.kind === kind));
  }

  private enqueue(agentId: string, kind: ConversationRequestKind, run: () => Promise<void>): Promise<void> {
    let requests = this.agents.get(agentId);
    if (!requests) {
      requests = { active: null, pending: [], draining: false };
      this.agents.set(agentId, requests);
    }
    if (kind === "older" && requests.active?.kind === kind) return requests.active.promise;
    const last = requests.pending.at(-1);
    if (last?.kind === kind) return last.promise;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((complete, fail) => { resolve = complete; reject = fail; });
    requests.pending.push({ kind, run, promise, resolve, reject });
    void this.drain(agentId, requests);
    return promise;
  }

  private async drain(agentId: string, requests: AgentConversationRequests): Promise<void> {
    if (requests.draining) return;
    requests.draining = true;
    try {
      while (requests.pending.length) {
        const request = requests.pending.shift()!;
        requests.active = request;
        try {
          await request.run();
          request.resolve();
        } catch (error) {
          request.reject(error);
        } finally {
          requests.active = null;
        }
      }
    } finally {
      requests.draining = false;
      if (!requests.active && !requests.pending.length) this.agents.delete(agentId);
      else void this.drain(agentId, requests);
    }
  }
}

/** Combines loaded pages oldest-first, places local failures with their input, and suppresses matching persisted error text. */
export function chronologicalConversationTimeline(pages: readonly ConversationTimelinePage[]): ConversationTimelineItem[] {
  const items = [...pages].reverse().flatMap(page => page.items).map(normalizeStoredFailureEntry);
  return placeAndDedupeFailedTurns(items);
}

/** Adds one turn-failure prefix and removes repeated adjacent diagnostic lines. */
export function turnFailureText(diagnostic: string): string {
  // Providers can wrap the same rejection or repeat its final line in their error string.
  const withoutRepeatedPrefix = diagnostic.trim().replace(/^(?:Turn failed:\s*)+/i, "");
  const lines = withoutRepeatedPrefix.split(/\r?\n/);
  const uniqueLines = lines.filter((line, index) => index === 0 || line !== lines[index - 1]);
  return `Turn failed: ${uniqueLines.join("\n")}`;
}

function placeAndDedupeFailedTurns(items: ConversationTimelineItem[]): ConversationTimelineItem[] {
  const nativeFailures = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== "entry" || item.entry.role !== "assistant" || item.entry.kind !== "message"
      || item.entry.nativeId?.startsWith("live:")) continue;
    const key = turnFailureText(item.entry.text);
    if (key !== "Turn failed: ") nativeFailures.set(key, (nativeFailures.get(key) ?? 0) + 1);
  }

  const pendingFailures: ConversationEntry[] = [];
  const remainingItems: ConversationTimelineItem[] = [];
  for (const item of items) {
    if (isSyntheticTurnFailure(item)) {
      const key = turnFailureText(item.entry.text);
      const persistedCount = nativeFailures.get(key) ?? 0;
      if (persistedCount > 0) {
        nativeFailures.set(key, persistedCount - 1);
        continue;
      }
      pendingFailures.push({ ...item.entry, text: key });
      continue;
    }
    remainingItems.push(item);
  }

  const failuresByClientId = new Map<string, ConversationEntry[]>();
  for (const failure of pendingFailures) {
    if (!failure.nativeClientMessageId) continue;
    const failures = failuresByClientId.get(failure.nativeClientMessageId) ?? [];
    failures.push(failure);
    failuresByClientId.set(failure.nativeClientMessageId, failures);
  }
  const result: ConversationTimelineItem[] = [];
  const insertedFailures = new Set<ConversationEntry>();
  for (let index = 0; index < remainingItems.length; index++) {
    const item = remainingItems[index]!;
    result.push(item);
    if (item.kind !== "entry" || item.entry.role !== "user" || !item.entry.nativeClientMessageId) continue;
    const clientId = item.entry.nativeClientMessageId;
    while (index + 1 < remainingItems.length) {
      const next = remainingItems[index + 1];
      if (next?.kind !== "entry" || next.entry.kind !== "tool_call" || next.entry.nativeClientMessageId !== clientId) break;
      result.push(next);
      index++;
    }
    const failures = failuresByClientId.get(clientId);
    if (failures?.length) {
      result.push(...failures.map(entry => ({ kind: "entry", entry } as const)));
      for (const failure of failures) insertedFailures.add(failure);
      failuresByClientId.delete(clientId);
    }
  }
  return [...result, ...pendingFailures.filter(entry => !insertedFailures.has(entry)).map(entry => ({ kind: "entry", entry } as const))];
}

function isSyntheticTurnFailure(item: ConversationTimelineItem): item is Extract<ConversationTimelineItem, { kind: "entry" }> {
  return item.kind === "entry" && item.entry.role === "assistant" && item.entry.status === "failed"
    && item.entry.kind === "message" && item.entry.nativeId?.startsWith("live:") === true;
}

function normalizeStoredFailureEntry(item: ConversationTimelineItem): ConversationTimelineItem {
  if (item.kind !== "entry" || item.entry.role !== "assistant" || item.entry.kind !== "message"
    || (item.entry.status !== "failed" && !/^Turn failed:/i.test(item.entry.text))) return item;
  return { kind: "entry", entry: { ...item.entry, text: turnFailureText(item.entry.text) } };
}

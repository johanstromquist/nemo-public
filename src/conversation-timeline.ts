import type { ConversationEntry, ConversationTimelineItem, ConversationTimelinePage } from "./types.js";

export type ConversationRequestKind = "refresh" | "older";

export const INTERNAL_STARTUP_CHECK_PROMPT = "This is your startup check. Do not start work, call tools, or delegate. Respond with READY and wait for your first instruction.";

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
  return hideInternalStartupChecks(placeAndDedupeFailedTurns(items));
}

/** Removes each internal startup check and its assistant/tool output from user-visible history. */
export function hideInternalStartupChecks(items: readonly ConversationTimelineItem[]): ConversationTimelineItem[] {
  const visible: ConversationTimelineItem[] = [];
  let insideStartupTurn = false;
  for (const item of items) {
    const entry = item.kind === "entry" ? item.entry : null;
    if (entry?.role === "user" && entry.kind === "message" && entry.text === INTERNAL_STARTUP_CHECK_PROMPT) {
      insideStartupTurn = true;
      continue;
    }
    if (!insideStartupTurn) { visible.push(item); continue; }
    if (entry?.role === "assistant") continue;
    // A later user input or delivered team message ends the internal turn.
    if (entry?.role === "user" || item.kind === "message") insideStartupTurn = false;
    visible.push(item);
  }
  return visible;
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
  const removed = new Set<ConversationTimelineItem>();
  for (let index = 0; index < items.length; index++) {
    const overlay = items[index];
    if (!overlay || overlay.kind !== "entry" || !isSyntheticTurnFailure(overlay)) continue;
    const persistedPair = findPersistedFailurePair(items, index, overlay.entry);
    if (persistedPair) removed.add(overlay);
  }
  const remainingItems = items.filter(item => !removed.has(item));
  const failureOverlays = remainingItems.filter((item): item is Extract<ConversationTimelineItem, { kind: "entry" }> =>
    item.kind === "entry" && isSyntheticTurnFailure(item));

  const failuresByClientId = new Map<string, ConversationEntry[]>();
  for (const item of failureOverlays) {
    if (!item.entry.nativeClientMessageId) continue;
    const failures = failuresByClientId.get(item.entry.nativeClientMessageId) ?? [];
    failures.push(item.entry);
    failuresByClientId.set(item.entry.nativeClientMessageId, failures);
  }
  const baseItems = remainingItems.filter(item => !(item.kind === "entry" && isSyntheticTurnFailure(item)));
  const result: ConversationTimelineItem[] = [];
  const insertedFailures = new Set<ConversationEntry>();
  for (let index = 0; index < baseItems.length; index++) {
    const item = baseItems[index]!;
    result.push(item);
    if (item.kind !== "entry" || item.entry.role !== "user" || !item.entry.nativeClientMessageId) continue;
    const clientId = item.entry.nativeClientMessageId;
    while (index + 1 < baseItems.length) {
      const next = baseItems[index + 1];
      if (next?.kind !== "entry" || next.entry.kind !== "tool_call" || next.entry.nativeClientMessageId !== clientId) break;
      result.push(next);
      index++;
    }
    const failures = failuresByClientId.get(clientId);
    if (failures?.length) {
      result.push(...failures.map(entry => ({ kind: "entry", entry: { ...entry, text: turnFailureText(entry.text) } } as const)));
      for (const failure of failures) insertedFailures.add(failure);
      failuresByClientId.delete(clientId);
    }
  }
  return [...result, ...failureOverlays.filter(item => !insertedFailures.has(item.entry))
    .map(item => ({ ...item, entry: { ...item.entry, text: turnFailureText(item.entry.text) } }))];
}

function findPersistedFailurePair(items: ConversationTimelineItem[], overlayIndex: number, overlay: ConversationEntry): ConversationTimelineItem | null {
  const identity = overlay.nativeClientMessageId;
  if (identity) {
    const direct = items.find((item, index) => index !== overlayIndex && isPersistedFailure(item)
      && item.entry.nativeClientMessageId === identity);
    if (direct) return direct;

    const submittedAt = items.findIndex(item => item.kind === "entry" && item.entry.role === "user"
      && item.entry.nativeClientMessageId === identity);
    if (submittedAt >= 0) {
      for (let index = submittedAt + 1; index < items.length; index++) {
        const candidate = items[index];
        if (candidate?.kind !== "entry") break;
        if (candidate.entry.kind === "tool_call") {
          if (candidate.entry.nativeClientMessageId && candidate.entry.nativeClientMessageId !== identity) break;
          continue;
        }
        if (candidate.entry.role !== "assistant" || candidate.entry.nativeId?.startsWith("live:")
          || (candidate.entry.nativeClientMessageId && candidate.entry.nativeClientMessageId !== identity)
          || !sameFailureText(candidate.entry, overlay)) break;
        return candidate;
      }
    }
  }

  for (const candidateIndex of [overlayIndex - 1, overlayIndex + 1]) {
    const candidate = items[candidateIndex];
    if (candidate && isPersistedFailure(candidate)
      && (!candidate.entry.nativeClientMessageId || candidate.entry.nativeClientMessageId === identity)
      && sameFailureText(candidate.entry, overlay)
      && isImmediateLegacyPair(items, candidateIndex, overlayIndex, identity)) return candidate;
  }
  return null;
}

function isImmediateLegacyPair(items: ConversationTimelineItem[], failureIndex: number, overlayIndex: number, identity: string | undefined): boolean {
  if (!identity) return Math.abs(failureIndex - overlayIndex) === 1;
  let submittedAt = -1;
  for (let index = failureIndex - 1; index >= 0; index--) {
    const item = items[index];
    if (item?.kind === "entry" && item.entry.role === "user" && item.entry.nativeClientMessageId === identity) {
      submittedAt = index;
      break;
    }
  }
  if (submittedAt < 0) return false;
  for (let index = submittedAt + 1; index < failureIndex; index++) {
    if (index === overlayIndex) continue;
    const item = items[index];
    if (item?.kind !== "entry" || item.entry.kind !== "tool_call"
      || (item.entry.nativeClientMessageId && item.entry.nativeClientMessageId !== identity)) return false;
  }
  return true;
}

function isPersistedFailure(item: ConversationTimelineItem): item is Extract<ConversationTimelineItem, { kind: "entry" }> {
  return item.kind === "entry" && item.entry.role === "assistant" && item.entry.kind === "message"
    && !item.entry.nativeId?.startsWith("live:")
    && (item.entry.status === "failed" || /^Turn failed:/i.test(item.entry.text));
}

function sameFailureText(first: ConversationEntry, second: ConversationEntry): boolean {
  return turnFailureText(first.text) === turnFailureText(second.text);
}

function isSyntheticTurnFailure(item: Extract<ConversationTimelineItem, { kind: "entry" }>): boolean {
  return item.kind === "entry" && item.entry.role === "assistant" && item.entry.status === "failed"
    && item.entry.kind === "message" && item.entry.nativeId?.startsWith("live:") === true;
}

function normalizeStoredFailureEntry(item: ConversationTimelineItem): ConversationTimelineItem {
  if (item.kind !== "entry" || item.entry.role !== "assistant" || item.entry.kind !== "message"
    || (item.entry.status !== "failed" && !/^Turn failed:/i.test(item.entry.text))) return item;
  return { kind: "entry", entry: { ...item.entry, text: turnFailureText(item.entry.text) } };
}

/**
 * Places outgoing-message cards (oldest-first) among the chronologically ordered native items by createdAt, so each card sits before
 * the reply that followed it. Native items without a usable time inherit the previous item's time; ties keep the native item first.
 */
export function mergeOutgoingByTime(native: readonly ConversationTimelineItem[], outgoing: readonly ConversationTimelineItem[]): ConversationTimelineItem[] {
  const timeOf = (item: ConversationTimelineItem): number => Date.parse(item.kind === "entry" ? item.entry.createdAt : item.message.createdAt);
  const result: ConversationTimelineItem[] = [];
  let next = 0;
  let previousTime = Number.NEGATIVE_INFINITY;
  for (const item of native) {
    const time = timeOf(item);
    const effective = Number.isFinite(time) && time > 0 ? time : previousTime;
    while (next < outgoing.length && timeOf(outgoing[next]!) < effective) result.push(outgoing[next++]!);
    result.push(item);
    previousTime = effective;
  }
  return [...result, ...outgoing.slice(next)];
}

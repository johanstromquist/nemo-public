import type { ConversationTimelineItem, ConversationTimelinePage } from "./types.js";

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

export function chronologicalConversationTimeline(pages: readonly ConversationTimelinePage[]): ConversationTimelineItem[] {
  return [...pages].reverse().flatMap(page => page.items);
}

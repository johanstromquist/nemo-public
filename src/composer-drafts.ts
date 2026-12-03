export interface ComposerSubmission {
  agentId: string;
  text: string;
  editRevision: number;
  contextRevision: number;
  recoveryId?: number;
}

export interface FailedComposerSubmission {
  id: number;
  text: string;
  error: string;
}

/** Keeps drafts per selected agent and failed submissions recoverable in their originating context. */
export class ComposerDraftState {
  private readonly drafts = new Map<string, string>();
  private readonly failures = new Map<string, FailedComposerSubmission[]>();
  private activeAgentId: string | null = null;
  private editRevision = 0;
  private contextRevision = 0;
  private nextFailureId = 0;

  selectAgent(agentId: string | null, visibleDraft: string): string {
    if (agentId === this.activeAgentId) return visibleDraft;
    if (this.activeAgentId) this.drafts.set(this.activeAgentId, visibleDraft);
    this.activeAgentId = agentId;
    this.contextRevision++;
    return agentId ? this.drafts.get(agentId) ?? "" : "";
  }

  edit(agentId: string | null, text: string): void {
    if (!agentId || agentId !== this.activeAgentId) return;
    this.editRevision++;
    this.drafts.set(agentId, text);
  }

  begin(agentId: string, text: string, recoveryId?: number): ComposerSubmission {
    const submission: ComposerSubmission = {
      agentId,
      text,
      editRevision: this.editRevision,
      contextRevision: this.contextRevision,
      ...(recoveryId === undefined ? {} : { recoveryId }),
    };
    if (recoveryId === undefined && this.activeAgentId === agentId) this.drafts.set(agentId, "");
    return submission;
  }

  fail(submission: ComposerSubmission, error: string): { restored: boolean; failure?: FailedComposerSubmission } {
    if (submission.recoveryId !== undefined) {
      const failure = this.failures.get(submission.agentId)?.find(item => item.id === submission.recoveryId);
      if (failure) failure.error = error;
      return failure ? { restored: false, failure } : { restored: false };
    }
    if (this.activeAgentId === submission.agentId && this.editRevision === submission.editRevision && this.contextRevision === submission.contextRevision) {
      this.drafts.set(submission.agentId, submission.text);
      return { restored: true };
    }
    const failure = { id: ++this.nextFailureId, text: submission.text, error };
    const items = this.failures.get(submission.agentId) ?? [];
    items.push(failure);
    this.failures.set(submission.agentId, items);
    return { restored: false, failure };
  }

  succeed(submission: ComposerSubmission): void {
    if (submission.recoveryId === undefined) return;
    this.removeFailure(submission.agentId, submission.recoveryId);
  }

  dismiss(agentId: string, failureId: number): void {
    this.removeFailure(agentId, failureId);
  }

  failedFor(agentId: string | null): FailedComposerSubmission[] {
    return agentId ? [...(this.failures.get(agentId) ?? [])] : [];
  }

  private removeFailure(agentId: string, failureId: number): void {
    const items = this.failures.get(agentId);
    if (!items) return;
    const remaining = items.filter(item => item.id !== failureId);
    if (remaining.length) this.failures.set(agentId, remaining);
    else this.failures.delete(agentId);
  }
}

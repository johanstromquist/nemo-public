import { createHash } from "node:crypto";
import type { AgentRecord, TeamRecord } from "../types.js";
import type { AgentStore } from "../store.js";
import { DefiniteDeliveryError, EpisodeNotificationGate } from "./episode-gate.js";

const TEAM_IDLE_MONITOR_KEY = "team-all-idle";
const SWEEP_INTERVAL_MS = 30_000;

export interface TeamActivitySnapshot {
  id: string;
  name: string;
  leadName: string | null;
  memberNames: string[];
  active: boolean;
  fingerprint: string;
}

export interface TeamIdleMonitorOptions {
  store: Pick<AgentStore, "listTeamsWithMembers" | "listAgents" | "getSupervisionEpisode" | "saveSupervisionEpisode">;
  isSeatActive: (agent: AgentRecord) => boolean;
  deliver: (message: string) => void | Promise<void>;
  afterSweep?: () => void | Promise<void>;
  now?: () => number;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

export function teamActivitySnapshot(teams: Array<TeamRecord & { memberIds: string[] }>, agents: AgentRecord[],
  isSeatActive: (agent: AgentRecord) => boolean): TeamActivitySnapshot[] {
  const agentsById = new Map(agents.map(agent => [agent.id, agent]));
  return teams.map(team => {
    const members = team.memberIds.map(id => agentsById.get(id)).filter((agent): agent is AgentRecord => Boolean(agent && agent.status !== "finished"));
    const lead = team.leadId ? agentsById.get(team.leadId) : undefined;
    const leadName = lead && lead.status !== "finished" ? lead.name : null;
    const memberNames = members.filter(agent => agent.id !== team.leadId).map(agent => agent.name);
    const signature = JSON.stringify([team.id, team.name, team.leadId, leadName, members.map(agent => [agent.id, agent.name]).sort(([a], [b]) => String(a).localeCompare(String(b)))]);
    const fingerprint = createHash("sha256").update(signature).digest("hex");
    return { id: team.id, name: team.name, leadName, memberNames, active: members.some(isSeatActive), fingerprint };
  });
}

/** Sweeps team activity on a bounded timer and notifies only for persisted active-to-idle edges. */
export class TeamIdleMonitor {
  private readonly gate: EpisodeNotificationGate;
  private readonly intervalMs: number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  private activeSweep: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly options: TeamIdleMonitorOptions) {
    this.gate = new EpisodeNotificationGate(options.store, options.now ? { now: options.now } : {});
    this.intervalMs = options.intervalMs ?? SWEEP_INTERVAL_MS;
    this.onError = options.onError;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => { void this.sweep().catch(error => this.onError?.(error)); }, this.intervalMs);
    this.timer.unref();
    void this.sweep(false).catch(error => this.onError?.(error));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.activeSweep?.catch(() => undefined);
  }

  async sweep(includeScheduledPrompts = true): Promise<void> {
    if (this.stopped || this.sweeping) return;
    this.sweeping = true;
    const pending = this.performSweep(includeScheduledPrompts);
    this.activeSweep = pending;
    try { await pending; }
    finally { this.sweeping = false; if (this.activeSweep === pending) this.activeSweep = null; }
  }

  private async performSweep(includeScheduledPrompts: boolean): Promise<void> {
    try {
      const snapshots = teamActivitySnapshot(this.options.store.listTeamsWithMembers(), this.options.store.listAgents(), this.options.isSeatActive);
      for (const team of snapshots) {
        if (this.stopped) return;
        const reservation = this.gate.observe(TEAM_IDLE_MONITOR_KEY, team.id, team.active, team.fingerprint);
        if (!reservation) continue;
        const message = `Team “${team.name}” is all idle. Lead: ${team.leadName ?? "none"}. Members: ${team.memberNames.length ? team.memberNames.join(", ") : "none"}. Check with the lead on next steps.`;
        try { await this.options.deliver(message); }
        catch (error) {
          if (error instanceof DefiniteDeliveryError) this.gate.rollback(reservation);
          throw error;
        }
      }
    } finally {
      if (includeScheduledPrompts) await this.options.afterSweep?.();
    }
  }
}

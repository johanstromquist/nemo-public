import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentStore } from "../store.js";
import { EpisodeNotificationGate } from "../supervision/episode-gate.js";
import { TeamIdleMonitor, teamActivitySnapshot } from "../supervision/team-idle-monitor.js";

test("team idle notification waits for an active-to-idle edge and persists delivery across restart", async () => {
  const fixture = await createFixture();
  let now = 1_000;
  const notices: string[] = [];
  try {
    const monitor = createMonitor(fixture.store, () => now, async message => { notices.push(message); });
    await monitor.sweep();
    assert.equal(notices.length, 0);
    fixture.store.updateAgent(fixture.worker.id, { status: "working" });
    now += 1_000;
    await monitor.sweep();
    fixture.store.updateAgent(fixture.worker.id, { status: "idle" });
    now += 1_000;
    await monitor.sweep();
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /Research/);
    assert.match(notices[0]!, /Lead: Team Lead/);
    assert.match(notices[0]!, /Members: Worker One/);
    fixture.store.close();

    const reopened = new AgentStore(fixture.database);
    try {
      await createMonitor(reopened, () => now, async message => { notices.push(message); }).sweep();
      assert.equal(notices.length, 1);
    } finally { reopened.close(); }
  } finally {
    try { fixture.store.close(); } catch { /* The restart case already closed it. */ }
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("overlapping sweeps do not double-notify and definite delivery failure can retry", async () => {
  const fixture = await createFixture();
  let now = 50_000;
  let calls = 0;
  let releaseDelivery!: () => void;
  let hold = true;
  let failNext = false;
  const deliveryHold = new Promise<void>(resolve => { releaseDelivery = resolve; });
  const monitor = createMonitor(fixture.store, () => now, async () => {
    calls++;
    if (hold) await deliveryHold;
    else if (failNext) { failNext = false; throw new Error("definite delivery failure"); }
  });
  try {
    await monitor.sweep();
    fixture.store.updateAgent(fixture.worker.id, { status: "working" });
    await monitor.sweep();
    fixture.store.updateAgent(fixture.worker.id, { status: "idle" });
    now += 20 * 60_000;
    const first = monitor.sweep();
    await new Promise(resolve => setImmediate(resolve));
    await monitor.sweep();
    assert.equal(calls, 1);
    hold = false;
    releaseDelivery();
    await first;

    fixture.store.updateAgent(fixture.worker.id, { status: "working" });
    now += 20 * 60_000;
    await monitor.sweep();
    fixture.store.updateAgent(fixture.worker.id, { status: "idle" });
    now += 20 * 60_000;
    failNext = true;
    await assert.rejects(monitor.sweep(), /definite delivery failure/);
    await monitor.sweep();
    assert.equal(calls, 3);
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("episode gate enforces cooldown, short-flap suppression, sustained reset, and changed fingerprints", async () => {
  const fixture = await createFixture();
  let now = 0;
  const gate = new EpisodeNotificationGate(fixture.store, { now: () => now });
  const observe = (active: boolean, fingerprint = "same") => gate.observe("test-monitor", "scope", active, fingerprint);
  try {
    assert.equal(observe(false), null);
    now += 1;
    assert.equal(observe(true), null);
    now += 15 * 60_000;
    assert.equal(observe(false)?.noticeCount, 1);

    now += 20 * 60_000;
    observe(true);
    now += 1;
    assert.equal(observe(false)?.noticeCount, 2);

    now += 20 * 60_000;
    observe(true);
    now += 14 * 60_000;
    assert.equal(observe(false), null, "short bursts after two notices are suppressed");

    now += 20 * 60_000;
    observe(true);
    now += 15 * 60_000;
    assert.equal(observe(false)?.noticeCount, 1, "a sustained active burst resets the notice count");

    now += 20 * 60_000;
    observe(true);
    now += 1;
    assert.equal(observe(false, "changed-roster")?.noticeCount, 2, "a changed fingerprint may notify after cooldown");
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("finished seats do not block all-idle while queued or lifecycle work does", async () => {
  const fixture = await createFixture();
  const queued = new Set<string>();
  try {
    fixture.store.updateAgent(fixture.worker.id, { status: "finished", finishedReason: "Decommissioned" });
    let snapshots = teamActivitySnapshot(fixture.store.listTeamsWithMembers(), fixture.store.listAgents(), agent => queued.has(agent.id));
    assert.equal(snapshots[0]?.active, false);

    fixture.store.updateAgent(fixture.worker.id, { status: "idle" });
    queued.add(fixture.lead.id);
    snapshots = teamActivitySnapshot(fixture.store.listTeamsWithMembers(), fixture.store.listAgents(), agent => queued.has(agent.id));
    assert.equal(snapshots[0]?.active, true);
    queued.clear();
    const lifecycle = new Set([fixture.lead.id]);
    snapshots = teamActivitySnapshot(fixture.store.listTeamsWithMembers(), fixture.store.listAgents(), agent => lifecycle.has(agent.id));
    assert.equal(snapshots[0]?.active, true, "in-flight lifecycle operations count as active");
    lifecycle.clear();
    snapshots = teamActivitySnapshot(fixture.store.listTeamsWithMembers(), fixture.store.listAgents(), agent => queued.has(agent.id));
    assert.equal(snapshots[0]?.active, false);
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-team-idle-monitor-"));
  const database = path.join(root, "nemo.sqlite");
  const store = new AgentStore(database);
  const team = store.createTeam("team-1", "Research");
  const lead = store.createTeamLead({ id: "lead-1", name: "Team Lead", provider: "claude", role: "lead", teamId: team.id,
    workspace: root, providerConversationId: null, permissionProfile: "command" });
  const worker = store.createAgent({ id: "worker-1", name: "Worker One", provider: "codex", role: "worker", teamId: team.id,
    workspace: root, providerConversationId: null, permissionProfile: "command" });
  return { root, database, store, lead, worker };
}

function createMonitor(store: AgentStore, now: () => number, deliver: (message: string, noticeKey: string) => void | Promise<void>): TeamIdleMonitor {
  return new TeamIdleMonitor({ store, now, isSeatActive: agent => agent.status === "working", deliver });
}

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NemoRunner } from "../runner.js";
import type { NativeHistoryItem, RuntimeAdapter, TurnResult } from "../types.js";

// After a restart the in-memory native-message cache is empty, so every outgoing "→ lead" card needs provider reads.
// The newest native reply must still appear on the very first page, whatever the outgoing cards cost to resolve.
test("first history page after a restart shows the newest reply even when outgoing cards cannot resolve", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-live-after-restart-"));
  const masterSession = "master-session";
  const leadSession = "lead-session";
  const histories = new Map<string, NativeHistoryItem[]>([
    [masterSession, [
      { id: "m-1", sessionId: masterSession, role: "assistant", kind: "message", text: "earlier", createdAtMs: 1_000, toolCall: null },
      { id: "m-2", sessionId: masterSession, role: "assistant", kind: "message", text: "REPLY-AFTER-RESTART", createdAtMs: 9_000, toolCall: null },
    ]],
    // The lead's transcript has none of the deliveries (pending), so each lookup walks the whole history.
    [leadSession, Array.from({ length: 6 }, (_, index) => ({ id: `l-${index}`, sessionId: leadSession, role: "assistant" as const,
      kind: "message" as const, text: `lead-${index}`, createdAtMs: 100 + index, toolCall: null }))],
  ]);
  let pageReads = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(sessionId, _workspace, cursor = null, pageSize = 100) {
      pageReads++;
      const history = histories.get(sessionId) ?? [];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - Math.min(pageSize, 1));
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    await runner.start();
    const master = runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null,
      workspace: root, providerConversationId: masterSession, permissionProfile: "command" });
    const team = runner.store.createTeam("team", "Team");
    const lead = runner.store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id,
      workspace: root, providerConversationId: leadSession, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, lead.id);
    for (let index = 0; index < 5; index++) runner.store.recordNativeMessageLocator({ messageId: `missing-${index}`, senderId: master.id,
      recipientId: lead.id, sessionId: leadSession, createdAt: new Date(2_000 + index).toISOString() });

    const page = await runner.conversationHistoryPage(master.id, null);
    assert.ok(pageReads <= 4, `first page made ${pageReads} provider reads`);
    const texts = page.items.filter(item => item.kind === "entry").map(item => item.entry.text);
    assert.ok(texts.includes("REPLY-AFTER-RESTART"), `native reply missing from first page: ${JSON.stringify(texts)}`);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

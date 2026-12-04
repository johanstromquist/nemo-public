import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decodeAntigravityRecord, decodeClaudeRecord, decodeCodexRecord, mergeOrderedHistoryItems, readJsonlHistoryPage, visibleAttachmentMessageText, type NativeHistoryItem } from "../provider/history.js";
import { markNemoMessage, parseNemoInboundMessage } from "../message-marker.js";
import { recoverTranscriptArchiveRotation, rotateTranscriptArchive, transcriptArchiveIndexPath } from "../provider/transcript-archive.js";
import { codexDocumentInputSuffix } from "../provider/native-message.js";

const sessionId = "history-session-01";

test("Antigravity transcript decodes native user, planner, tool result and final assistant records", () => {
  const conversationId = "agy-transcript-fixture";
  const user = decodeAntigravityRecord(conversationId, { type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT",
    step_index: 0, created_at: "2026-12-04T20:00:00.000Z", content: "synthetic user prompt" });
  const planner = decodeAntigravityRecord(conversationId, { type: "PLANNER_RESPONSE", status: "DONE", source: "MODEL",
    step_index: 4, created_at: "2026-12-04T20:00:01.000Z", thinking: "synthetic private reasoning",
    tool_calls: [{ name: "read_file", args: { Path: "/workspace/example.txt" } }, { name: "run_command", args: { CommandLine: "pwd" } }] });
  const toolRead = decodeAntigravityRecord(conversationId, { type: "GENERIC", status: "DONE", source: "MODEL", step_index: 5,
    created_at: "2026-12-04T20:00:02.000Z", content: "synthetic file result" });
  const toolCommand = decodeAntigravityRecord(conversationId, { type: "GENERIC", status: "ERROR", source: "MODEL", step_index: 6,
    created_at: "2026-12-04T20:00:03.000Z", content: "synthetic failure", error: { code: "fixture-error" } });
  const assistant = decodeAntigravityRecord(conversationId, { type: "PLANNER_RESPONSE", status: "DONE", source: "MODEL",
    step_index: 7, created_at: "2026-12-04T20:00:04.000Z", content: "synthetic final assistant reply", thinking: "synthetic private reasoning" });

  assert.equal(user[0]?.role, "user");
  assert.equal(user[0]?.text, "synthetic user prompt");
  const ordered = mergeOrderedHistoryItems([...user, ...planner, ...toolRead, ...toolCommand, ...assistant]);
  assert.equal(ordered.length, 4);
  const [userItem, readItem, commandItem, assistantItem] = ordered;
  assert.equal(userItem?.text, "synthetic user prompt");
  assert.equal(readItem?.kind, "tool_call");
  assert.equal(readItem?.toolCall?.status, "done");
  assert.equal(readItem?.toolCall?.result, "synthetic file result");
  assert.equal(commandItem?.kind, "tool_call");
  assert.equal(commandItem?.toolCall?.status, "failed");
  assert.equal(assistantItem?.role, "assistant");
  assert.equal(assistantItem?.text, "synthetic final assistant reply");
  assert.equal(ordered.some(item => item.text?.includes("private reasoning")), false);
});

test("Antigravity USER_INPUT extracts the submitted request from native framing and metadata", () => {
  const prompt = "Reply with AGY-NEMO-OK only. Do not call any tools.";
  const createdAt = "2026-12-04T19:45:22Z";
  const decoded = decodeAntigravityRecord("agy-live-shape", {
    type: "USER_INPUT",
    status: "DONE",
    source: "USER_EXPLICIT",
    step_index: 2,
    created_at: createdAt,
    content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-04T20:45:22+01:00.\n</ADDITIONAL_METADATA>`,
  });

  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]?.text, prompt);
  assert.equal(decoded[0]?.createdAtMs, Date.parse(createdAt));
});

async function transcriptFixture(prefix: string, fileName: string): Promise<{ root: string; data: string; sourcePath: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const data = path.join(root, "data");
  await mkdir(data, { recursive: true });
  return { root, data, sourcePath: path.join(root, fileName), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("archive rotation stops and resumes the same native session and indexes only removed records", async () => {
  const fixture = await transcriptFixture("nemo-transcript-rotation-", "session.jsonl");
  const { root, data, sourcePath } = fixture;
  const original = [
    { type: "user", uuid: "old" },
    { type: "assistant", uuid: "kept", parentUuid: "old" },
    { type: "queue-operation" },
    {
      type: "system", subtype: "compact_boundary", uuid: "boundary", logicalParentUuid: "kept",
      compactMetadata: {
        preservedSegment: { headUuid: "kept", anchorUuid: "summary", tailUuid: "kept" },
        preservedMessages: { anchorUuid: "summary", uuids: ["kept"], allUuids: ["kept"] },
      },
    },
    { type: "user", uuid: "summary", parentUuid: "boundary", isCompactSummary: true },
    { type: "user", uuid: "new", parentUuid: "summary" },
  ].map(row => `${JSON.stringify(row)}\n`).join("");
  let live = true;
  let stops = 0;
  let resumes = 0;
  try {
    await writeFile(sourcePath, original);
    const result = await rotateTranscriptArchive({ dataDirectory: data, agentId: "worker-1", provider: "claude", sessionId: "session-1", sourcePath,
      stopWriter: async () => { stops++; live = false; }, writerStopped: () => !live, resumeWriter: async () => { resumes++; live = true; } });
    assert.equal(result.rotated, true);
    assert.equal(stops, 1);
    assert.equal(resumes, 1);
    assert.equal(live, true);
    const indexPath = await transcriptArchiveIndexPath(data, "worker-1", "claude", "session-1");
    assert.ok(indexPath);
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { segments: string[] };
    assert.deepEqual(index.segments, ["000001.jsonl"]);
    const archived = await readFile(path.join(path.dirname(indexPath), index.segments[0]!), "utf8");
    assert.equal(archived, original.split("\n")[0] + "\n");
    const active = await readFile(sourcePath, "utf8");
    assert.equal(active, original.split("\n").slice(1).join("\n"));
    assert.equal(`${archived}${active}`, original, "the production split must preserve the complete source byte sequence");
    assert.ok(result.archivedBytes > 0);
    assert.ok(result.retainedBytes < Buffer.byteLength(original));
  } finally { await fixture.cleanup(); }
});

test("Codex rotation archives only removed records around retained metadata and checkpoint context", async () => {
  const fixture = await transcriptFixture("nemo-codex-rotation-", "rollout.jsonl");
  const { root, data, sourcePath } = fixture;
  const rows = [
    { timestamp: "2026-01-01T00:00:00Z", type: "session_meta", payload: { id: "codex-session" } },
    { timestamp: "2026-01-01T00:00:01Z", type: "turn_context", payload: { context: "required" } },
    { timestamp: "2026-01-01T00:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "text", text: "archived-1" }] } },
    { timestamp: "2026-01-01T00:00:03Z", type: "world_state", payload: { state: "required" } },
    { timestamp: "2026-01-01T00:00:04Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "text", text: "archived-2" }] } },
    { timestamp: "2026-01-01T00:00:05Z", type: "compacted", payload: {} },
    { timestamp: "2026-01-01T00:00:06Z", type: "event_msg", payload: { event: "active" } },
  ];
  const original = `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
  let live = true;
  try {
    await writeFile(sourcePath, original);
    const result = await rotateTranscriptArchive({ dataDirectory: data, agentId: "codex-worker", provider: "codex", sessionId: "codex-session", sourcePath,
      stopWriter: async () => { live = false; }, writerStopped: () => !live, resumeWriter: async () => { live = true; } });
    assert.equal(result.rotated, true);
    assert.equal(live, true);
    const indexPath = await transcriptArchiveIndexPath(data, "codex-worker", "codex", "codex-session");
    assert.ok(indexPath);
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { segments: string[] };
    const archived = (await readFile(path.join(path.dirname(indexPath), index.segments[0]!), "utf8")).trim().split("\n");
    const retained = (await readFile(sourcePath, "utf8")).trim().split("\n");
    assert.deepEqual(archived.map(line => JSON.parse(line)), [rows[2], rows[4]]);
    assert.deepEqual(retained.map(line => JSON.parse(line)), [rows[0], rows[1], rows[3], rows[5], rows[6]]);
    assert.deepEqual([...archived, ...retained].sort(), `${original.trim()}`.split("\n").sort(), "streamed archive and active records must reconstruct every source record without loss or duplication");
    assert.ok(result.archivedBytes + result.retainedBytes === Buffer.byteLength(original));
  } finally { await fixture.cleanup(); }
});

test("Codex rotation refuses unknown records before stopping the native writer", async () => {
  const fixture = await transcriptFixture("nemo-codex-unsafe-checkpoint-", "rollout.jsonl");
  const { data, sourcePath } = fixture;
  const original = `${[
    { timestamp: "2026-01-01T00:00:00Z", type: "session_meta", payload: { id: "codex-unsafe" } },
    { timestamp: "2026-01-01T00:00:01Z", type: "turn_context", payload: {} },
    { timestamp: "2026-01-01T00:00:02Z", type: "future_record", payload: {} },
    { timestamp: "2026-01-01T00:00:03Z", type: "compacted", payload: {} },
  ].map(row => JSON.stringify(row)).join("\n")}\n`;
  let stops = 0;
  let resumes = 0;
  try {
    await writeFile(sourcePath, original);
    const result = await rotateTranscriptArchive({ dataDirectory: data, agentId: "codex-unsafe-worker", provider: "codex", sessionId: "codex-unsafe", sourcePath,
      stopWriter: async () => { stops++; }, writerStopped: () => false, resumeWriter: async () => { resumes++; } });
    assert.equal(result.rotated, false);
    assert.equal(await readFile(sourcePath, "utf8"), original);
    assert.equal(stops, 0);
    assert.equal(resumes, 0);
    assert.equal(await transcriptArchiveIndexPath(data, "codex-unsafe-worker", "codex", "codex-unsafe"), null);
  } finally { await fixture.cleanup(); }
});

test("rotation refuses an unsafe checkpoint before stopping and recovers an interrupted install", async () => {
  const fixture = await transcriptFixture("nemo-transcript-recovery-", "session.jsonl");
  const { root, data, sourcePath } = fixture;
  const originalLines = [
    JSON.stringify({ type: "user", uuid: "old" }),
    JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { allUuids: ["missing"] } } }),
    JSON.stringify({ type: "assistant", uuid: "new" }),
  ];
  const original = `${originalLines.join("\n")}\n`;
  let live = true;
  let stops = 0;
  let resumes = 0;
  try {
    await writeFile(sourcePath, original);
    const noCheckpoint = await rotateTranscriptArchive({ dataDirectory: data, agentId: "worker-2", provider: "claude", sessionId: "session-2", sourcePath,
      stopWriter: async () => { stops++; live = false; }, writerStopped: () => !live, resumeWriter: async () => { resumes++; live = true; } });
    assert.equal(noCheckpoint.rotated, false);
    assert.equal(stops, 0);
    assert.equal(resumes, 0);

    const archiveDirectory = path.join(data, "transcript-archives", "worker-2", "claude", "session-2");
    await mkdir(archiveDirectory, { recursive: true });
    const retained = `${originalLines[1]}\n${originalLines[2]}\n`;
    const archived = `${originalLines[0]}\n`;
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const archiveName = "000001.jsonl";
    const token = "11111111-1111-4111-8111-111111111111";
    const backupName = `.session.jsonl.${token}.rollback`;
    await writeFile(sourcePath, retained);
    await writeFile(path.join(root, backupName), original);
    await writeFile(path.join(archiveDirectory, archiveName), archived);
    await writeFile(path.join(archiveDirectory, "rotation.json"), JSON.stringify({ version: 2, state: "prepared", sourcePath,
      backupName, archiveName, archiveTemporary: `.${archiveName}.${token}.pending`,
      retainedTemporary: `.session.jsonl.${token}.retained`, beforeHash: hash(original), afterHash: hash(retained), afterBytes: Buffer.byteLength(retained),
      archiveHash: hash(archived), previousSegments: [] }));
    await recoverTranscriptArchiveRotation(data, "worker-2", "claude", "session-2", sourcePath);
    assert.equal(await readFile(sourcePath, "utf8"), original);
    assert.equal(await transcriptArchiveIndexPath(data, "worker-2", "claude", "session-2"), null);
    assert.equal(live, true);
  } finally { await fixture.cleanup(); }
});

test("failed archive install restores the original transcript and resumes the same session", async () => {
  const fixture = await transcriptFixture("nemo-transcript-rollback-", "session.jsonl");
  const { root, data, sourcePath } = fixture;
  const rows = [
    { type: "user", uuid: "old" },
    { type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { allUuids: ["kept"] } } },
    { type: "assistant", uuid: "kept", isCompactSummary: true, parentUuid: "kept" },
    { type: "assistant", uuid: "new" },
  ];
  const original = `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
  let live = true;
  let stops = 0;
  let resumes = 0;
  try {
    await writeFile(sourcePath, original);
    await assert.rejects(rotateTranscriptArchive({ dataDirectory: data, agentId: "worker-3", provider: "claude", sessionId: "session-3", sourcePath,
      stopWriter: async () => { stops++; live = false; }, writerStopped: () => !live, resumeWriter: async () => { resumes++; live = true; },
      hooks: { afterInstall: () => { throw new Error("simulated interruption"); } } }), /simulated interruption/);
    assert.equal(await readFile(sourcePath, "utf8"), original);
    assert.equal(await transcriptArchiveIndexPath(data, "worker-3", "claude", "session-3"), null);
    assert.equal(stops, 1);
    assert.equal(resumes, 1);
    assert.equal(live, true);
  } finally { await fixture.cleanup(); }
});

test("committed rotation recovery preserves records appended by the resumed native writer", async () => {
  const fixture = await transcriptFixture("nemo-transcript-resume-append-", "session.jsonl");
  const { root, data, sourcePath } = fixture;
  const rows = [
    { type: "user", uuid: "old" },
    { type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { allUuids: ["kept"] } } },
    { type: "assistant", uuid: "kept", isCompactSummary: true, parentUuid: "kept" },
    { type: "assistant", uuid: "new" },
  ];
  const original = `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
  const appended = `${JSON.stringify({ type: "user", uuid: "after-resume" })}\n`;
  let live = true;
  let stops = 0;
  let resumes = 0;
  try {
    await writeFile(sourcePath, original);
    await assert.rejects(rotateTranscriptArchive({ dataDirectory: data, agentId: "worker-resume", provider: "claude", sessionId: "session-resume", sourcePath,
      stopWriter: async () => { stops++; live = false; }, writerStopped: () => !live,
      resumeWriter: async () => { resumes++; live = true; },
      hooks: { afterResume: async () => { await writeFile(sourcePath, appended, { flag: "a" }); throw new Error("simulated crash after resume append"); } } }),
    /rotation committed; the active file was preserved/);
    assert.equal(await readFile(sourcePath, "utf8"), `${original.split("\n").slice(1).filter(Boolean).join("\n")}\n${appended}`);
    assert.equal(live, true);
    assert.equal(stops, 1);
    assert.equal(resumes, 1);

    const archiveDirectory = path.join(data, "transcript-archives", "worker-resume", "claude", "session-resume");
    assert.ok(await readFile(path.join(archiveDirectory, "rotation.json"), "utf8"));
    await recoverTranscriptArchiveRotation(data, "worker-resume", "claude", "session-resume", sourcePath);
    assert.equal(await readFile(sourcePath, "utf8"), `${original.split("\n").slice(1).filter(Boolean).join("\n")}\n${appended}`);
    assert.equal(live, true);
    assert.equal(stops, 1);
    assert.equal(resumes, 1);
    const indexPath = await transcriptArchiveIndexPath(data, "worker-resume", "claude", "session-resume");
    assert.ok(indexPath);
    assert.deepEqual(JSON.parse(await readFile(indexPath, "utf8")).segments, ["000001.jsonl"]);
    await assert.rejects(readFile(path.join(archiveDirectory, "rotation.json")), { code: "ENOENT" });
    assert.equal((await readdir(root)).some(name => name.endsWith(".rollback")), false);
  } finally { await fixture.cleanup(); }
});

test("malformed or unbound rotation journals are refused without changing any files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-transcript-journal-binding-"));
  const data = path.join(root, "data");
  const rows = [
    { type: "user", uuid: "old" },
    { type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { allUuids: ["kept"] } } },
    { type: "assistant", uuid: "kept", isCompactSummary: true, parentUuid: "kept" },
  ];
  const original = `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const token = "11111111-1111-4111-8111-111111111111";
  try {
    for (const scenario of ["malformed", "inconsistent-token", "unbound"] as const) {
      const sessionId = `session-${scenario}`;
      const archiveDirectory = path.join(data, "transcript-archives", `worker-${scenario}`, "claude", sessionId);
      const sourcePath = path.join(root, `${scenario}-session.jsonl`);
      const journalSourcePath = scenario === "unbound" ? path.join(root, "other-session.jsonl") : sourcePath;
      const archiveName = "000001.jsonl";
      const backupName = `.${path.basename(journalSourcePath)}.${token}.rollback`;
      const archiveTemporary = scenario === "malformed" ? "../escape.pending"
        : scenario === "inconsistent-token" ? `.${archiveName}.22222222-2222-4222-8222-222222222222.pending`
        : `.${archiveName}.${token}.pending`;
      const retainedTemporary = `.${path.basename(journalSourcePath)}.${token}.retained`;
      const archiveBody = `${JSON.stringify(rows[0])}\n`;
      const retained = `${rows.slice(1).map(row => JSON.stringify(row)).join("\n")}\n`;
      await mkdir(archiveDirectory, { recursive: true });
      await writeFile(sourcePath, original);
      if (journalSourcePath !== sourcePath) await writeFile(journalSourcePath, original);
      const journalBackup = path.join(path.dirname(journalSourcePath), backupName);
      const retainedTemp = path.join(path.dirname(journalSourcePath), retainedTemporary);
      const archiveTemp = path.join(archiveDirectory, archiveTemporary);
      await mkdir(path.dirname(archiveTemp), { recursive: true });
      await writeFile(journalBackup, original);
      await writeFile(retainedTemp, retained);
      await writeFile(archiveTemp, "sentinel archive staging");
      await writeFile(path.join(archiveDirectory, archiveName), archiveBody);
      await writeFile(path.join(archiveDirectory, "index.json"), "{\"version\":1,\"segments\":[]}\n");
      await writeFile(path.join(archiveDirectory, "rotation.json"), JSON.stringify({ version: 2, state: "prepared", sourcePath: journalSourcePath,
        backupName, archiveName, archiveTemporary, retainedTemporary, beforeHash: hash(original), afterHash: hash(retained),
        afterBytes: Buffer.byteLength(retained), archiveHash: hash(archiveBody), previousSegments: [] }));

      const paths = [sourcePath, journalSourcePath, journalBackup, retainedTemp, archiveTemp, path.join(archiveDirectory, archiveName),
        path.join(archiveDirectory, "index.json"), path.join(archiveDirectory, "rotation.json")];
      const before = await Promise.all(paths.map(file => readFile(file)));
      await assert.rejects(recoverTranscriptArchiveRotation(data, `worker-${scenario}`, "claude", sessionId, sourcePath), /journal is invalid/);
      const after = await Promise.all(paths.map(file => readFile(file)));
      assert.deepEqual(after, before, `${scenario} journal changed files before refusal`);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("archive leaves the transcript untouched when the native writer does not confirm stop", async () => {
  const fixture = await transcriptFixture("nemo-transcript-stop-", "session.jsonl");
  const { data, sourcePath } = fixture;
  const rows = [
    { type: "user", uuid: "old" },
    { type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { allUuids: ["kept"] } } },
    { type: "assistant", uuid: "kept", isCompactSummary: true, parentUuid: "kept" },
  ];
  const original = `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
  let resumes = 0;
  try {
    await writeFile(sourcePath, original);
    await assert.rejects(rotateTranscriptArchive({ dataDirectory: data, agentId: "worker-4", provider: "claude", sessionId: "session-4", sourcePath,
      stopWriter: async () => {}, writerStopped: () => false, resumeWriter: async () => { resumes++; } }), /did not stop/);
    assert.equal(await readFile(sourcePath, "utf8"), original);
    assert.equal(resumes, 0);
    assert.equal(await transcriptArchiveIndexPath(data, "worker-4", "claude", "session-4"), null);
  } finally { await fixture.cleanup(); }
});

test("Claude history recognizes only native-id-matched Nemo user and queued-command markers", () => {
  const marker = { id: "message-01", senderId: "sender-01", recipientId: "recipient-01" };
  const body = "Message from Lead: inspect the plan";
  const marked = markNemoMessage(body, marker);
  const ordinary = decodeClaudeRecord(sessionId, { type: "user", uuid: "ordinary-01", message: { content: [{ type: "text", text: "ordinary input" }] } })[0]!;
  assert.equal(ordinary.text, "ordinary input");
  assert.equal(ordinary.delivery, undefined);

  const attachmentOnly = decodeClaudeRecord(sessionId, { type: "attachment", uuid: marker.id,
    attachment: { type: "queued_command", prompt: marked } })[0]!;
  assert.equal(attachmentOnly.text, body);
  assert.deepEqual(attachmentOnly.delivery, marker);

  const userRecord = decodeClaudeRecord(sessionId, { type: "user", uuid: marker.id, message: { content: [{ type: "text", text: marked }] } })[0]!;
  assert.equal(userRecord.text, body);
  assert.equal(userRecord.id, attachmentOnly.id);
  assert.deepEqual(userRecord.delivery, marker);
  const merged = mergeOrderedHistoryItems([userRecord, attachmentOnly]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.text, body);
  assert.deepEqual(merged[0]!.delivery, marker);

  const quoted = decodeClaudeRecord(sessionId, { type: "user", uuid: "different-native-id", message: { content: [{ type: "text", text: marked }] } })[0]!;
  assert.equal(quoted.delivery, undefined);
  assert.equal(parseNemoInboundMessage(quoted.text, "different-native-id"), null);
});

test("one Nemo delivery stays one item when Claude user and attachment records cross page boundaries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-delivery-pages-"));
  const file = path.join(root, "session.jsonl");
  try {
    const marker = { id: "message-page-01", senderId: "sender-01", recipientId: "recipient-01" };
    const prompt = markNemoMessage("Message from Lead: inspect the plan", marker);
    const rows = [
      { type: "user", uuid: marker.id, message: { content: [{ type: "text", text: prompt }] } },
      { type: "attachment", uuid: marker.id, attachment: { type: "queued_command", prompt } },
    ];
    await writeFile(file, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
    const decode = (row: unknown) => decodeClaudeRecord(sessionId, row);
    const newest = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: null, pageSize: 1, decode });
    assert.equal(newest.items.length, 1);
    assert.ok(newest.nextCursor);
    assert.ok(newest.bytesRead <= 1024 * 1024);
    const older = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: newest.nextCursor, pageSize: 1, decode });
    assert.equal(older.items.length, 1);
    assert.equal(older.items[0]!.id, newest.items[0]!.id);
    assert.ok(older.bytesRead <= 1024 * 1024);

    const combined = mergeOrderedHistoryItems([...older.items, ...newest.items]);
    assert.equal(combined.length, 1);
    assert.equal(combined[0]!.text, "Message from Lead: inspect the plan");
    assert.deepEqual(combined[0]!.delivery, marker);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude JSONL pages count decoded items and correlate a result after its older call loads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-page-"));
  const file = path.join(root, "session.jsonl");
  try {
    const records = [
      { type: "user", uuid: "u1", message: { content: [{ type: "text", text: "Message from Lead [NEMO-MESSAGE v1 id=m-01 sender=s-01 recipient=s-02]: marker body" }] } },
      { type: "assistant", uuid: "a1", message: { content: [{ type: "tool_use", id: "tool-01", name: "Bash", input: { command: "printf ok" } }] } },
      { type: "user", uuid: "r1", message: { content: [{ type: "tool_result", tool_use_id: "tool-01", content: [{ type: "text", text: "synthetic failure" }], is_error: true }] } },
      { type: "system", uuid: "c1", subtype: "compact_boundary", message: { subtype: "compact_boundary" } },
      { type: "assistant", uuid: "a2", message: { content: [{ type: "text", text: "Latest reply." }] } },
    ];
    await writeFile(file, `${records.map(value => JSON.stringify(value)).join("\n")}\n{"type":"assistant","uuid":"partial`);
    const decode = (row: unknown) => decodeClaudeRecord(sessionId, row);
    const first = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: null, pageSize: 2, decode });
    assert.equal(first.items.length, 2);
    assert.deepEqual(first.items.map(item => item.text), ["Context compacted", "Latest reply."]);
    assert.ok(first.ignoredTrailingBytes > 0);

    const second = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: first.nextCursor, pageSize: 2, decode });
    assert.equal(second.items.length, 2);
    assert.deepEqual(second.items.map(item => item.kind), ["message", "tool_call"]);
    assert.match(second.items[0]!.text, /NEMO-MESSAGE v1 id=m-01/);
    assert.equal(second.items[1]!.toolCall!.name, "Bash");
    assert.equal(second.items[1]!.toolCall!.status, "failed");
    assert.deepEqual(second.items[1]!.toolCall!.result, [{ type: "text", text: "synthetic failure" }]);

    const merged = mergeOrderedHistoryItems([...second.items.slice(1), ...first.items]);
    assert.equal(merged.filter(item => item.id === "claude:tool:tool-01").length, 1);
    assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("one Claude record can be split across exact decoded-item page boundaries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-record-"));
  const file = path.join(root, "session.jsonl");
  try {
    const record = { type: "assistant", uuid: "multi", message: { content: [
      { type: "text", text: "one" }, { type: "tool_use", id: "t1", name: "Tool A", input: {} },
      { type: "text", text: "two" }, { type: "tool_use", id: "t2", name: "Tool B", input: {} },
      { type: "text", text: "three" },
    ] } };
    await writeFile(file, `${JSON.stringify(record)}\n`);
    const decode = (row: unknown) => decodeClaudeRecord(sessionId, row);
    const pages = [];
    let cursor: string | null = null;
    do {
      const page = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize: 2, decode });
      assert.ok(page.items.length <= 2);
      pages.unshift(page.items);
      cursor = page.nextCursor;
    } while (cursor);
    const items = pages.flat();
    assert.deepEqual(items.map(item => item.text), ["one", "Tool A", "two", "Tool B", "three"]);
    assert.equal(new Set(items.map(item => item.id)).size, 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex JSONL decoder preserves native user, tool status/output, and compaction items", () => {
  const decode = (payloadType: string, item: Record<string, unknown>) => decodeCodexRecord(sessionId, { type: "event_msg", payload: { type: payloadType, item } });
  const user = decode("item_completed", { id: "u-01", type: "UserMessage", content: [{ type: "text", text: "synthetic marker" }] })[0]!;
  assert.equal(user.role, "user");
  assert.equal(user.text, "synthetic marker");
  const started = decode("item_started", { id: "cmd-01", type: "CommandExecution", command: "pwd", cwd: "/workspace", status: "inProgress" })[0]!;
  const completed = decode("item_completed", { id: "cmd-01", type: "CommandExecution", command: "pwd", cwd: "/workspace", aggregated_output: "/workspace\n", exit_code: 0, status: "completed" })[0]!;
  const failed = decode("item_failed", { id: "cmd-02", type: "CommandExecution", command: "false", cwd: "/workspace", aggregated_output: "synthetic failure", exit_code: 1, status: "failed" })[0]!;
  assert.equal(started.toolCall!.status, "running");
  assert.equal(completed.toolCall!.status, "done");
  assert.equal(completed.toolCall!.result, "/workspace\n");
  assert.equal(failed.toolCall!.status, "failed");
  assert.equal(failed.toolCall!.result, "synthetic failure");
  const compact = decode("item_completed", { id: "compact-01", type: "ContextCompaction" })[0]!;
  assert.equal(compact.role, "system");
  assert.equal(compact.text, "Context compacted");
  const merged = mergeOrderedHistoryItems([started, completed]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.toolCall!.status, "done");
});

test("Codex marked delivery binds to the persisted client id, not the provider item id", () => {
  const marker = { id: "client-message-01", senderId: "sender-01", recipientId: "recipient-01" };
  const marked = markNemoMessage("Message from Lead: inspect the plan", marker);
  const decode = (type: string, fields: Record<string, unknown> = {}) => decodeCodexRecord(sessionId, {
    type: "event_msg", payload: { type: "item_completed", item: { id: "native-item-01", type, content: [{ type: "text", text: marked }], ...fields } },
  })[0]!;

  const delivered = decode("UserMessage", { client_id: marker.id });
  assert.equal(delivered.text, "Message from Lead: inspect the plan");
  assert.deepEqual(delivered.delivery, marker);
  assert.equal(delivered.id, `nemo:message:${marker.id}`);

  const mismatchedClientId = decodeCodexRecord(sessionId, {
    type: "event_msg", payload: { type: "item_completed", item: { id: "native-item-02", type: "UserMessage", client_id: "other-client-id", content: [{ type: "text", text: marked }] } },
  })[0]!;
  assert.equal(mismatchedClientId.delivery, undefined);

  const assistantEcho = decode("AgentMessage");
  assert.equal(assistantEcho.role, "assistant");
  assert.equal(assistantEcho.kind, "message");
  assert.equal(assistantEcho.toolCall, null);
  assert.equal(assistantEcho.delivery, undefined);
  assert.equal(assistantEcho.text, marked);
});

test("Claude image and document companion rows do not expose provider-local paths", () => {
  for (const [label, companion] of [
    ["image", "[Image: source: /private/tmp/claude-session/images/1.jpg]"],
    ["document", "[Document: source: /private/tmp/claude-session/files/brief.pdf]"],
  ]) {
    const hidden = decodeClaudeRecord(sessionId, { type: "user", uuid: `companion-${label}`, isMeta: true, turnCompanion: true,
      message: { content: [{ type: "text", text: companion }] } });
    assert.deepEqual(hidden, []);
    const ordinary = decodeClaudeRecord(sessionId, { type: "user", uuid: `ordinary-${label}`,
      message: { content: [{ type: "text", text: `Visible ${label} message` }] } });
    assert.equal(ordinary[0]!.text, `Visible ${label} message`);
  }
});

test("attachment-only native messages retain their client identity and Claude document blocks are marked", () => {
  const claudeImage = decodeClaudeRecord(sessionId, { type: "user", uuid: "claude-image-client", message: {
    content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "omitted" } }],
  } });
  assert.equal(claudeImage.length, 1);
  assert.equal(claudeImage[0]!.text, "");
  assert.equal(claudeImage[0]!.clientMessageId, "claude-image-client");

  const codexImage = decodeCodexRecord(sessionId, { type: "event_msg", payload: { type: "item_completed", item: {
    id: "codex-native-item", client_id: "codex-image-client", type: "UserMessage", content: [{ type: "image", data: "omitted" }],
  } } });
  assert.equal(codexImage.length, 1);
  assert.equal(codexImage[0]!.text, "");
  assert.equal(codexImage[0]!.clientMessageId, "codex-image-client");

  const claudeDocument = decodeClaudeRecord(sessionId, { type: "user", uuid: "claude-document-client", message: { content: [
    { type: "text", text: "Review this" }, { type: "text", text: "Attached document: brief.md\nExtracted body" },
  ] } })[0]!;
  assert.equal(claudeDocument.text, "Review thisAttached document: brief.md\nExtracted body");
  assert.deepEqual(claudeDocument.providerDocumentBlocks, [{ name: "brief.md", text: "Attached document: brief.md\nExtracted body" }]);
});

test("Claude attachment text is removed in transcript order when SQLite attachment order differs", () => {
  const prompt = "Review these files";
  const docx = "DOCX body";
  const markdown = "Markdown body";
  const text = "Text body";
  const item = decodeClaudeRecord(sessionId, { type: "user", uuid: "claude-multi-document-client", message: { content: [
    { type: "text", text: prompt },
    { type: "text", text: `Attached document: brief.docx\n${docx}` },
    { type: "text", text: `Attached document: notes.md\n${markdown}` },
    { type: "text", text: `Attached document: notes.txt\n${text}` },
  ] } })[0]!;
  const attachments = [
    { id: "md", name: "notes.md", mediaType: "text/plain", kind: "document" as const, sizeBytes: 1, extractedText: markdown },
    { id: "txt", name: "notes.txt", mediaType: "text/plain", kind: "document" as const, sizeBytes: 1, extractedText: text },
    { id: "docx", name: "brief.docx", mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "document" as const, sizeBytes: 1, extractedText: docx },
  ];

  assert.equal(visibleAttachmentMessageText(item, attachments, "claude"), prompt);
  assert.equal(visibleAttachmentMessageText(item, attachments.slice(0, 2), "claude"), item.text);
});

test("Codex document text suppression requires the exact associated provider suffix", () => {
  const attachment = { id: "doc", name: "notes.txt", mediaType: "text/plain", kind: "document" as const, sizeBytes: 1,
    extractedText: "extracted body" };
  const markerLikePrompt = "Keep this literal: \n\nAttached document: notes.txt\nuser-authored body";
  const expectedSuffix = codexDocumentInputSuffix(attachment);
  const record = (text: string) => decodeCodexRecord(sessionId, { type: "event_msg", payload: { type: "item_completed", item: {
    id: "codex-user-document", client_id: "codex-document-client", type: "UserMessage", content: [{ type: "text", text }],
  } } })[0]!;

  assert.equal(visibleAttachmentMessageText(record(`${markerLikePrompt}${expectedSuffix}`), [attachment], "codex"), markerLikePrompt);
  assert.equal(visibleAttachmentMessageText(record(markerLikePrompt), [attachment], "codex"), markerLikePrompt);
});

test("tail reads remain bounded as JSONL history grows and cursors stay session-scoped", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-scale-"));
  const file = path.join(root, "session.jsonl");
  try {
    const rows = Array.from({ length: 10_000 }, (_, index) => JSON.stringify({ type: "user", uuid: `u-${index}`, message: { content: [{ type: "text", text: `line ${index}` }] } }));
    await writeFile(file, `${rows.join("\n")}\n`);
    const page = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: null, pageSize: 20,
      decode: row => decodeClaudeRecord(sessionId, row) });
    assert.equal(page.items.length, 20);
    assert.ok(page.bytesRead < page.fileSize / 100);
    await assert.rejects(readJsonlHistoryPage({ file, provider: "claude", sessionId: "another-session", cursor: page.nextCursor, pageSize: 20,
      decode: row => decodeClaudeRecord("another-session", row) }), /cursor/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sparse and malformed records return empty bounded pages with advancing cursors", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-sparse-budget-"));
  const file = path.join(root, "session.jsonl");
  try {
    const oldest = JSON.stringify({ type: "user", uuid: "oldest", message: { content: [{ type: "text", text: "oldest" }] } });
    const ignored = `${JSON.stringify({ type: "progress", uuid: "ignored" })}\nnot-json\n`.repeat(50_000);
    await writeFile(file, `${oldest}\n${ignored}\n`);
    const decode = (row: unknown) => decodeClaudeRecord(sessionId, row);
    const items: NativeHistoryItem[] = [];
    const progressTokens = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize: 1, decode });
      pages++;
      assert.ok(page.bytesRead <= 1024 * 1024);
      items.push(...page.items);
      if (!page.items.length) {
        assert.ok(page.nextCursor);
        assert.equal(page.nextCursor?.includes("oldest"), false);
        assert.equal(page.nextCursor?.includes("not-json"), false);
        assert.equal(progressTokens.has(page.nextCursor!), false);
        progressTokens.add(page.nextCursor!);
      }
      cursor = page.nextCursor;
      assert.ok(pages < 20, "history continuation made bounded progress");
    } while (cursor);
    assert.equal(cursor, null);
    assert.deepEqual(items.map(item => item.text), ["oldest"]);
    assert.ok(progressTokens.size >= 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unterminated tails larger than a chunk are parsed or ignored without blocking older-page continuation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-long-tail-"));
  const file = path.join(root, "session.jsonl");
  try {
    const oldest = { type: "user", uuid: "oldest", message: { content: [{ type: "text", text: "older" }] } };
    const newest = { type: "assistant", uuid: "newest", message: { content: [{ type: "text", text: "n".repeat(20_000) }] } };
    await writeFile(file, `${JSON.stringify(oldest)}\n${JSON.stringify(newest)}`);
    const decode = (row: unknown) => decodeClaudeRecord(sessionId, row);
    const first = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: null, pageSize: 1, decode });
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0]!.text.length, 20_000);
    assert.ok(first.nextCursor);
    assert.equal(first.ignoredTrailingBytes, 0);
    assert.ok(first.bytesRead <= 1024 * 1024);
    const second = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: first.nextCursor, pageSize: 1, decode });
    assert.deepEqual(second.items.map(item => item.text), ["older"]);
    assert.equal(second.nextCursor, null);

    await writeFile(file, `${JSON.stringify(oldest)}\n{"type":"assistant","uuid":"partial","message":{"content":[{"type":"text","text":"${"x".repeat(20_000)}`);
    const malformedTail = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: null, pageSize: 1, decode });
    assert.deepEqual(malformedTail.items.map(item => item.text), ["older"]);
    assert.ok(malformedTail.ignoredTrailingBytes > 20_000);
    assert.equal(malformedTail.nextCursor, null);
    assert.ok(malformedTail.bytesRead <= 1024 * 1024);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("valid records larger than the per-request budget fail explicitly instead of being skipped", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-oversized-record-"));
  const file = path.join(root, "session.jsonl");
  try {
    const oversized = { type: "user", uuid: "large", message: { content: [{ type: "text", text: "x".repeat(1024 * 1024 + 128) }] } };
    await writeFile(file, JSON.stringify(oversized));
    const decode = (row: unknown) => decodeClaudeRecord(sessionId, row);
    let cursor: string | null = null;
    let rejected = false;
    for (let pageNumber = 0; pageNumber < 4 && !rejected; pageNumber++) {
      try {
        const page = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize: 1, decode });
        assert.ok(page.bytesRead <= 1024 * 1024);
        assert.ok(page.nextCursor);
        cursor = page.nextCursor;
      } catch (error) {
        assert.match(String(error), /exceeds the 1 MiB logical page limit; no record was skipped/);
        rejected = true;
      }
    }
    assert.equal(rejected, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("large attachment records resume across changing runner page capacities and preserve paged continuation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-large-attachment-page-"));
  const file = path.join(root, "session.jsonl");
  try {
    const records = [
      { type: "user", uuid: "before-attachment", message: { content: [{ type: "text", text: "before" }] } },
      { type: "user", uuid: "large-attachment", message: { content: [
        { type: "text", text: "attached image" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(2 * 1024 * 1024) } },
      ] } },
      { type: "user", uuid: "after-attachment", message: { content: [{ type: "text", text: "after" }] } },
    ];
    assert.equal(decodeClaudeRecord(sessionId, records[1]).some(item => item.text === "attached image"), true);
    await writeFile(file, `${records.map(value => JSON.stringify(value)).join("\n")}\n`);
    const otherFile = path.join(root, "other-session.jsonl");
    await writeFile(otherFile, "\n");
    const decode = (row: unknown) => decodeClaudeRecord(sessionId, row);
    const texts: string[] = [];
    let cursor: string | null = null;
    let pageSize = 1;
    let progressPages = 0;
    let totalPages = 0;
    do {
      const readPage = () => readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize, decode });
      let page: Awaited<ReturnType<typeof readJsonlHistoryPage>>;
      if (cursor?.startsWith("hp:")) {
        await assert.rejects(readJsonlHistoryPage({ file, provider: "claude", sessionId: "another-session", cursor, pageSize: 1,
          decode: row => decodeClaudeRecord("another-session", row) }), /does not belong to this request/);
        await assert.rejects(readJsonlHistoryPage({ file, provider: "codex", sessionId, cursor, pageSize: 1, decode }), /does not belong to this request/);
        await assert.rejects(readJsonlHistoryPage({ file: otherFile, provider: "claude", sessionId, cursor, pageSize: 1, decode }), /does not belong to this request/);
        await assert.rejects(readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize: 1,
          decode: row => decodeClaudeRecord(sessionId, row) }), /does not belong to this request/);
        const [first, duplicate] = await Promise.all([readPage(), readPage()]);
        assert.deepEqual(duplicate.items, first.items);
        assert.equal(duplicate.nextCursor, first.nextCursor);
        assert.equal(duplicate.bytesRead, first.bytesRead);
        page = first;
      } else page = await readPage();
      totalPages++;
      assert.ok(page.bytesRead <= 1024 * 1024);
      assert.ok(page.items.length <= pageSize);
      if (!page.items.length) {
        progressPages++;
        assert.ok(page.nextCursor?.startsWith("hp:"));
        assert.equal(page.nextCursor?.includes("attached image"), false);
        assert.equal(page.nextCursor?.includes("AAAA"), false);
      }
      texts.unshift(...page.items.map(item => item.text));
      cursor = page.nextCursor;
      pageSize = pageSize === 1 ? 2 : 1;
    } while (cursor);
    assert.deepEqual(texts, ["before", "attached image", "after"]);
    assert.ok(progressPages >= 2);
    assert.ok(totalPages >= 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("abandoned large-record continuations are reclaimed by LRU while new history remains readable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-history-progress-capacity-"));
  const file = path.join(root, "session.jsonl");
  try {
    const row = { type: "user", uuid: "large-image", message: { content: [
      { type: "text", text: "image attached" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "A".repeat(2_500_000) } },
    ] } };
    await writeFile(file, `${JSON.stringify(row)}\n`);
    const decode = (value: unknown) => decodeClaudeRecord(sessionId, value);
    const cursors: string[] = [];
    for (let index = 0; index < 16; index++) {
      const page = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: null, pageSize: 1, decode });
      assert.equal(page.items.length, 0);
      assert.ok(page.bytesRead <= 1024 * 1024);
      assert.match(page.nextCursor ?? "", /^hp:/);
      cursors.push(page.nextCursor!);
    }
    const [refreshedLeastRecent, seventeenth] = await Promise.all([
      readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: cursors[0]!, pageSize: 1, decode }),
      readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: null, pageSize: 1, decode }),
    ]);
    assert.ok(refreshedLeastRecent.nextCursor);
    assert.ok(refreshedLeastRecent.bytesRead <= 1024 * 1024);
    assert.ok(seventeenth.nextCursor);
    assert.ok(seventeenth.bytesRead <= 1024 * 1024);
    await assert.rejects(readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor: cursors[1]!, pageSize: 1, decode }),
      /continuation cursor is invalid or expired/);
    let cursor: string | null = refreshedLeastRecent.nextCursor!;
    const continuedItems: NativeHistoryItem[] = [];
    let continuationPages = 0;
    while (cursor) {
      const continued = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize: 1, decode });
      assert.ok(continued.bytesRead <= 1024 * 1024);
      continuedItems.push(...continued.items);
      cursor = continued.nextCursor;
      assert.ok(++continuationPages <= 4);
    }
    assert.deepEqual(continuedItems.map(item => item.text), ["image attached"]);
    cursor = seventeenth.nextCursor!;
    continuedItems.length = 0;
    continuationPages = 0;
    while (cursor) {
      const continued = await readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize: 1, decode });
      assert.ok(continued.bytesRead <= 1024 * 1024);
      continuedItems.push(...continued.items);
      cursor = continued.nextCursor;
      assert.ok(++continuationPages <= 4);
    }
    assert.deepEqual(continuedItems.map(item => item.text), ["image attached"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex history strips large inline image URLs from response and user event records", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-large-image-url-history-"));
  const file = path.join(root, "session.jsonl");
  try {
    const dataUrl = `data:image/jpeg;base64,${"A".repeat(2_600_000)}`;
    const rows = [
      { type: "event_msg", payload: { type: "item_completed", item: { id: "before", type: "UserMessage", content: [{ type: "text", text: "before" }] } } },
      { type: "response_item", payload: { type: "message", role: "user", content: [
        { type: "input_text", text: "submitted prompt" }, { type: "input_image", image_url: dataUrl, source: "ordinary-field" },
        { type: "input_image", image_url: "https://example.test/image.jpg", source: "ordinary-url" },
      ] } },
      { type: "event_msg", payload: { type: "item_completed", item: { id: "image-user", type: "UserMessage", content: [
        { type: "text", text: "visible codex image" }, { type: "image", image_url: dataUrl, source: "ordinary-field" },
      ] } } },
      { type: "event_msg", payload: { type: "item_completed", item: { id: "after", type: "UserMessage", content: [{ type: "text", text: "after" }] } } },
    ];
    await writeFile(file, `${rows.map(value => JSON.stringify(value)).join("\n")}\n`);
    const decode = (raw: unknown) => {
      const row = raw as Record<string, unknown>;
      if (row.type === "response_item") {
        const content = ((row.payload as Record<string, unknown>).content as Array<Record<string, unknown>>);
        assert.equal(content[0]!.text, "submitted prompt");
        assert.equal(content[1]!.image_url, "");
        assert.equal(content[1]!.source, "ordinary-field");
        assert.equal(content[2]!.image_url, "https://example.test/image.jpg");
        assert.equal(content[2]!.source, "ordinary-url");
        return [];
      }
      return decodeCodexRecord(sessionId, raw);
    };
    const items: NativeHistoryItem[] = [];
    let cursor: string | null = null;
    let pageSize = 1;
    let pages = 0;
    do {
      const page = await readJsonlHistoryPage({ file, provider: "codex", sessionId, cursor, pageSize, decode,
        decoderKey: "codex-large-image-url-fixture" });
      assert.ok(page.bytesRead <= 1024 * 1024);
      items.unshift(...page.items);
      cursor = page.nextCursor;
      pageSize = pageSize === 1 ? 2 : 1;
      pages++;
      assert.ok(pages < 20, "large Codex image rows continue within the bounded read budget");
    } while (cursor);
    assert.deepEqual(items.map(item => item.text), ["before", "visible codex image", "after"]);
    assert.ok(pages > 6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex standalone tool outputs correlate with older calls after page merge", () => {
  const call: NativeHistoryItem = { id: "codex:item:call-1", sessionId: "codex-session", role: "assistant", kind: "tool_call", text: "Run command", createdAtMs: 1,
    toolCall: { callId: "call-1", name: "Run command", arguments: { command: "pwd" }, result: null, status: "running", resultTruncated: false } };
  const result: NativeHistoryItem = { ...call, createdAtMs: 2, toolCall: { ...call.toolCall!, name: "Tool result", arguments: null, result: "/workspace", status: "done" } };
  const merged = mergeOrderedHistoryItems([call, result]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.toolCall!.name, "Run command");
  assert.equal(merged[0]!.toolCall!.result, "/workspace");
  assert.equal(merged[0]!.toolCall!.status, "done");
});

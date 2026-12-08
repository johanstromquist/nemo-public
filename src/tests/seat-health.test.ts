import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { codexHomeDirectory } from "../paths.js";
import { rotateTranscriptArchive } from "../provider/transcript-archive.js";
import { claudeAuthPresence, checkSeatHealth, codexAuthPresence, codexRolloutExists, defaultSeatHealthChecks } from "../seat-health.js";
import { AgentStore } from "../store.js";
import type { AgentRecord } from "../types.js";

// The layout below is what Codex writes under CODEX_HOME, which Nemo sets to codexHomeDirectory(dataDirectory):
//   <data>/codex-home/sessions/YYYY/MM/DD/rollout-<YYYY-MM-DDThh-mm-ss>-<threadId>.jsonl
// (checked against a real codex-home); Codex's own archive moves a rollout to <codex-home>/archived_sessions/.
const THREAD = "01a2511b-cb50-7fd0-b3e5-35e033752d21";
const rolloutName = (threadId = THREAD) => `rollout-2026-12-07T15-25-05-${threadId}.jsonl`;
const rolloutRows = [
  { timestamp: "2026-12-07T15:25:05Z", type: "session_meta", payload: { id: THREAD } },
  { timestamp: "2026-12-07T15:25:06Z", type: "turn_context", payload: {} },
  { timestamp: "2026-12-07T15:25:07Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "text", text: "old" }] } },
  { timestamp: "2026-12-07T15:25:08Z", type: "compacted", payload: {} },
  { timestamp: "2026-12-07T15:25:09Z", type: "event_msg", payload: { event: "active" } },
];

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-seat-health-"));
  const data = path.join(root, "data");
  const codexHome = codexHomeDirectory(data);
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  return { root, data, codexHome, workspace, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const agent = (workspace: string, overrides: Partial<AgentRecord> = {}): AgentRecord => ({ id: "codex-seat", name: "Codex seat", provider: "codex", role: "worker",
  assignedRole: "default-worker", model: null, reportedModel: null, teamId: null, parentId: null, workspace, status: "idle", providerConversationId: THREAD,
  permissionProfile: "command", finishedReason: null, ...overrides });
const checks = (codexHome: string) => ({ ...defaultSeatHealthChecks({ codexHome, runtimes: {} }), cliFound: async () => true, auth: async () => "ok" as const });

test("Codex: a rollout in sessions/YYYY/MM/DD is found and the seat is healthy", async () => {
  const f = await fixture();
  try {
    const dir = path.join(f.codexHome, "sessions", "2026", "12", "07");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, rolloutName()), "{}\n");
    // Another thread's rollout in the same folder must not count for this thread.
    await writeFile(path.join(dir, rolloutName("11111111-2222-3333-4444-555555555555")), "{}\n");
    assert.equal(await codexRolloutExists(f.codexHome, THREAD), true);
    const health = await checkSeatHealth(agent(f.workspace), checks(f.codexHome));
    assert.equal(health.status, "ok"); assert.deepEqual(health.reasons, []);
  } finally { await f.cleanup(); }
});

test("Codex: the rollout stays found after Nemo's transcript archive rotation, which rewrites it in place", async () => {
  const f = await fixture();
  try {
    const dir = path.join(f.codexHome, "sessions", "2026", "12", "07");
    await mkdir(dir, { recursive: true });
    const sourcePath = path.join(dir, rolloutName());
    await writeFile(sourcePath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);
    let live = true;
    const result = await rotateTranscriptArchive({ dataDirectory: f.data, agentId: "codex-seat", provider: "codex", sessionId: THREAD, sourcePath,
      stopWriter: async () => { live = false; }, writerStopped: () => !live, resumeWriter: async () => { live = true; } });
    assert.equal(result.rotated, true, "the fixture really was rotated");
    assert.ok(result.archivedBytes > 0 && result.retainedBytes > 0);
    assert.equal(await codexRolloutExists(f.codexHome, THREAD), true, "the active rollout is still at its original path");
    assert.equal((await checkSeatHealth(agent(f.workspace), checks(f.codexHome))).status, "ok");
    // Leftover rotation helper files (.<name>.<token>.rollback / .retained) never end in .jsonl, so they cannot hide or fake a rollout.
    await writeFile(path.join(dir, `.${rolloutName()}.abc.rollback`), "{}\n");
  } finally { await f.cleanup(); }
});

test("Codex: a rollout moved to archived_sessions (flat or dated) is not reported missing", async () => {
  const f = await fixture();
  try {
    const flat = path.join(f.codexHome, "archived_sessions");
    await mkdir(flat, { recursive: true });
    await writeFile(path.join(flat, rolloutName()), "{}\n");
    assert.equal(await codexRolloutExists(f.codexHome, THREAD), true);
    await rename(path.join(flat, rolloutName()), path.join(flat, "moved.tmp"));
    assert.equal(await codexRolloutExists(f.codexHome, THREAD), false);
    const dated = path.join(flat, "2026", "12", "07");
    await mkdir(dated, { recursive: true });
    await writeFile(path.join(dated, rolloutName()), "{}\n");
    assert.equal(await codexRolloutExists(f.codexHome, THREAD), true);
  } finally { await f.cleanup(); }
});

test("Codex: a rollout that is genuinely missing warns, and a seat with no saved conversation is not checked", async () => {
  const f = await fixture();
  try {
    // No codex-home at all, then a sessions folder that only holds another thread.
    assert.deepEqual((await checkSeatHealth(agent(f.workspace), checks(f.codexHome))).reasons, ["Saved conversation file not found"]);
    const dir = path.join(f.codexHome, "sessions", "2026", "12", "07");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, rolloutName("11111111-2222-3333-4444-555555555555")), "{}\n");
    assert.equal(await codexRolloutExists(f.codexHome, THREAD), false);
    const missing = await checkSeatHealth(agent(f.workspace), checks(f.codexHome));
    assert.equal(missing.status, "warn");
    assert.deepEqual(missing.reasons, ["Saved conversation file not found"]);
    assert.equal((await checkSeatHealth(agent(f.workspace, { providerConversationId: null }), checks(f.codexHome))).status, "ok");
  } finally { await f.cleanup(); }
});

test("a seat switched from another runtime is checked against its new conversation only", async () => {
  const f = await fixture();
  const store = new AgentStore(path.join(f.root, "nemo.sqlite"));
  try {
    store.createAgent({ id: "switched", name: "Switched", provider: "claude", role: "worker", teamId: null, workspace: f.workspace,
      providerConversationId: "old-claude-session", permissionProfile: "command" });
    // A runtime switch clears the saved conversation id, so the old Claude session is never looked up as a Codex rollout.
    const switched = store.switchAgentRuntime("switched", "codex", null);
    assert.equal(switched.providerConversationId, null);
    assert.equal((await checkSeatHealth(switched, checks(f.codexHome))).status, "ok");
    const dir = path.join(f.codexHome, "sessions", "2026", "12", "07");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, rolloutName()), "{}\n");
    store.updateAgent("switched", { providerConversationId: THREAD });
    assert.equal((await checkSeatHealth(store.getAgent("switched")!, checks(f.codexHome))).status, "ok");
  } finally { store.close(); await f.cleanup(); }
});

test("Codex sign-in: auth.json in Nemo's codex-home counts; none is missing; a configured credential store is unknown", async () => {
  const f = await fixture();
  try {
    assert.equal(await codexAuthPresence(f.codexHome, {}), "missing");
    await mkdir(f.codexHome, { recursive: true });
    await writeFile(path.join(f.codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "x", refresh_token: "y" } }));
    assert.equal(await codexAuthPresence(f.codexHome, {}), "ok");
    await writeFile(path.join(f.codexHome, "auth.json"), "{}");
    assert.equal(await codexAuthPresence(f.codexHome, {}), "missing", "an empty auth.json holds no sign-in");
    assert.equal(await codexAuthPresence(f.codexHome, { OPENAI_API_KEY: "k" }), "ok");
    await rm(path.join(f.codexHome, "auth.json"));
    await writeFile(path.join(f.codexHome, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    assert.equal(await codexAuthPresence(f.codexHome, {}), "unknown", "the sign-in may live in the OS keyring");
  } finally { await f.cleanup(); }
});

test("Claude sign-in: environment token or credentials file counts; expiry only warns without a refresh token; macOS Keychain is unknown", async () => {
  const f = await fixture();
  try {
    const home = path.join(f.root, "home");
    const config = path.join(home, ".claude");
    assert.equal(await claudeAuthPresence({}, home, "win32"), "missing");
    assert.equal(await claudeAuthPresence({}, home, "darwin"), "unknown", "macOS keeps the sign-in in the Keychain");
    assert.equal(await claudeAuthPresence({ CLAUDE_CODE_OAUTH_TOKEN: "t" }, home, "win32"), "ok");
    await mkdir(config, { recursive: true });
    const now = 2_000_000;
    await writeFile(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", expiresAt: 1_000_000 } }));
    assert.equal(await claudeAuthPresence({}, home, "win32", () => now), "expired");
    await writeFile(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 1_000_000 } }));
    assert.equal(await claudeAuthPresence({}, home, "win32", () => now), "ok", "Claude Code refreshes an expired access token itself");
    await writeFile(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", expiresAt: 3_000_000 } }));
    assert.equal(await claudeAuthPresence({}, home, "win32", () => now), "ok");
    assert.equal(await claudeAuthPresence({ CLAUDE_CONFIG_DIR: path.join(f.root, "elsewhere") }, home, "win32", () => now), "missing", "CLAUDE_CONFIG_DIR moves the lookup");
  } finally { await f.cleanup(); }
});

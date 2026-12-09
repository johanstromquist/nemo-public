import { access, readdir, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findProviderExecutable } from "./paths.js";
import { providerMetadata } from "./provider/metadata.js";
import type { AgentRecord, Provider, RuntimeAdapter } from "./types.js";

/**
 * Zero-token seat health check. It runs at start-up for every seat that is not stopped and only looks at the local
 * machine: no model call, no network, no long-lived process. The result is advisory; a warning never blocks a
 * message, because the first real message is what actually resumes a seat. Every probe prefers "ok" or "unknown"
 * over a false warning.
 */
export interface SeatHealth {
  status: "ok" | "warn";
  /** Short reasons, empty when status is "ok". */
  reasons: string[];
  checkedAt: string;
}

/** The individual probes, injectable so tests need no CLI, sign-in or transcript on disk. */
export interface SeatHealthChecks {
  /** True when the provider's CLI can be found. */
  cliFound(provider: Provider): Promise<boolean>;
  /** True/false when the saved conversation file exists and is readable; null when the provider has none to check ("n/a"). */
  transcriptFound(agent: AgentRecord): Promise<boolean | null>;
  /** Sign-in state from local files only; "unknown" (for example Antigravity) is not a failure. */
  auth(provider: Provider): Promise<"ok" | "missing" | "expired" | "unknown">;
  workspaceExists(workspace: string): Promise<boolean>;
}

const name = (provider: Provider): string => providerMetadata(provider)?.displayName ?? provider;

/** Runs every probe in parallel and returns ok, or warn with a short reason per failed probe. A probe that throws counts as a failure of that probe only. */
export async function checkSeatHealth(agent: AgentRecord, checks: SeatHealthChecks, now: () => number = Date.now): Promise<SeatHealth> {
  const [cli, transcript, auth, workspace] = await Promise.all([
    checks.cliFound(agent.provider).catch(() => false),
    agent.providerConversationId ? checks.transcriptFound(agent).catch(() => false) : Promise.resolve(null),
    checks.auth(agent.provider).catch((): "unknown" => "unknown"),
    checks.workspaceExists(agent.workspace).catch(() => false),
  ]);
  const reasons: string[] = [];
  if (!cli) reasons.push(`${name(agent.provider)} CLI not found`);
  if (transcript === false) reasons.push("Saved conversation file not found");
  if (auth === "missing") reasons.push(`${name(agent.provider)} sign-in missing`);
  if (auth === "expired") reasons.push(`${name(agent.provider)} sign-in expired`);
  if (!workspace) reasons.push("Workspace folder missing");
  return { status: reasons.length ? "warn" : "ok", reasons, checkedAt: new Date(now()).toISOString() };
}

const readable = async (file: string): Promise<boolean> => { try { await access(file, constants.R_OK); return true; } catch { return false; } };

/**
 * Finds a Codex rollout for a thread without starting Codex. Codex (run by Nemo with CODEX_HOME set to its own
 * `codex-home`) writes `sessions/YYYY/MM/DD/rollout-<timestamp>-<threadId>.jsonl`, and its own thread archive moves
 * a rollout to `archived_sessions/` (flat or dated); a missing rollout makes Codex start a replacement thread, so
 * that is the case worth a warning. Nemo's transcript-archive rotation rewrites the rollout in place at the same
 * path (the older part goes to `transcript-archives/`), so it does not change where the file is. Matching is on
 * "contains the thread id and ends in .jsonl" so a future timestamp format cannot cause a false warning.
 */
export async function codexRolloutExists(codexHome: string, threadId: string): Promise<boolean> {
  if (!threadId) return false;
  const walk = async (directory: string, depth: number): Promise<boolean> => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(threadId)) return readable(path.join(directory, entry.name));
    }
    if (depth >= 4) return false;
    for (const entry of entries) if (entry.isDirectory() && await walk(path.join(directory, entry.name), depth + 1)) return true;
    return false;
  };
  for (const root of ["sessions", "archived_sessions"]) if (await walk(path.join(codexHome, root), 0)) return true;
  return false;
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

const filled = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

/**
 * Claude sign-in presence from local files and environment only. Signed-in means CLAUDE_CODE_OAUTH_TOKEN (or an API
 * key or auth token) is set, or `.credentials.json` under CLAUDE_CONFIG_DIR / ~/.claude holds an OAuth token. An
 * expired access token is "expired" only when no refresh token is saved, because Claude Code refreshes it itself.
 * macOS keeps Claude's sign-in in the Keychain, so a missing file there is "unknown", not "missing". Token values
 * are never returned or logged.
 */
export async function claudeAuthPresence(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform, now: () => number = Date.now): Promise<"ok" | "missing" | "expired" | "unknown"> {
  if (filled(env.CLAUDE_CODE_OAUTH_TOKEN) || filled(env.ANTHROPIC_API_KEY) || filled(env.ANTHROPIC_AUTH_TOKEN)) return "ok";
  const configDirectory = filled(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR!.trim() : path.join(home, ".claude");
  const oauth = (await readJson(path.join(configDirectory, ".credentials.json")))?.claudeAiOauth;
  if (oauth && typeof oauth === "object") {
    const record = oauth as Record<string, unknown>;
    if (filled(record.refreshToken)) return "ok";
    if (filled(record.accessToken)) return typeof record.expiresAt === "number" && now() >= record.expiresAt ? "expired" : "ok";
  }
  return platform === "darwin" ? "unknown" : "missing";
}

/**
 * Codex sign-in presence: `auth.json` in Nemo's `codex-home` (the CODEX_HOME Nemo runs Codex with) holding a token or
 * API key, or an API key in the environment. When no file exists but `config.toml` there selects a credential store
 * (`cli_auth_credentials_store`), the sign-in may live in the OS keyring, so the answer is "unknown".
 */
export async function codexAuthPresence(codexHome: string, env: NodeJS.ProcessEnv = process.env): Promise<"ok" | "missing" | "unknown"> {
  if (filled(env.OPENAI_API_KEY) || filled(env.CODEX_API_KEY)) return "ok";
  const auth = await readJson(path.join(codexHome, "auth.json"));
  if (auth) {
    const tokens = auth.tokens && typeof auth.tokens === "object" ? auth.tokens as Record<string, unknown> : {};
    if (filled(auth.OPENAI_API_KEY) || filled(tokens.access_token) || filled(tokens.refresh_token)) return "ok";
  }
  try { if (/cli_auth_credentials_store/.test(await readFile(path.join(codexHome, "config.toml"), "utf8"))) return "unknown"; } catch { /* no config file */ }
  return "missing";
}

/**
 * The real probes. The CLI probe reuses the provider executable discovery; sign-in is a local file or environment
 * presence check; Claude's transcript path is computed by its runtime, and Codex's rollout is looked up on disk
 * because asking Codex for it would start an app-server.
 */
export function defaultSeatHealthChecks(options: { codexHome: string; runtimes: Partial<Record<Provider, RuntimeAdapter>>; env?: NodeJS.ProcessEnv; home?: string }): SeatHealthChecks {
  const env = options.env ?? process.env;
  return {
    cliFound: async provider => { try { await findProviderExecutable(provider, env); return true; } catch { return false; } },
    transcriptFound: async agent => {
      if (!agent.providerConversationId) return null;
      if (agent.provider === "claude") {
        const runtime = options.runtimes.claude;
        if (!runtime?.transcriptPath) return null;
        return readable(await runtime.transcriptPath(agent.id, agent.providerConversationId, agent.workspace));
      }
      if (agent.provider === "codex") return codexRolloutExists(options.codexHome, agent.providerConversationId);
      return null;
    },
    auth: async provider => provider === "claude" ? claudeAuthPresence(env, options.home)
      : provider === "codex" ? codexAuthPresence(options.codexHome, env) : "unknown",
    workspaceExists: async workspace => { try { return (await stat(workspace)).isDirectory(); } catch { return false; } },
  };
}

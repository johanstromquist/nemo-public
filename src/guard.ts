import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isWithinPath } from "./paths.js";

export interface GuardContext {
  workspace: string;
  cwd: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  privateConfigRoot?: string;
}

export interface GuardDecision {
  allowed: boolean;
  reason: string | null;
}

const allow: GuardDecision = { allowed: true, reason: null };

/** Applies Nemo's workspace and destructive-operation checks before a provider tool executes. */
export async function checkPreToolUse(toolName: string, input: unknown, context: GuardContext): Promise<GuardDecision> {
  const record = asRecord(input);
  const platform = context.platform ?? process.platform;
  const env = context.env ?? process.env;
  const command = stringValue(record.command) ?? stringValue(record.cmd) ?? "";
  const targetText = [record.file_path, record.path, record.target, record.paths].flatMap(value =>
    Array.isArray(value) ? value.filter((part): part is string => typeof part === "string") : typeof value === "string" ? [value] : []).join(" ");
  const isShell = /^(bash|powershell|pwsh|shell|exec|command|cmd|run_command)$/i.test(toolName);

  if (context.privateConfigRoot && await referencesPrivateConfig(targetText, command, context, platform, env, isShell)) {
    return deny("Reading Nemo's private runtime configuration is blocked.");
  }

  if (/\bdiskpart(?:\.exe)?\b|\bformat-volume\b|\bformat(?:\.com)?\s+[a-z]:|\bclear-disk\b|\bremove-partition\b|\bdiskutil\s+(?:erase|partition)|\bmkfs(?:\.[\w-]+)?\b|\bdd\s+if=/i.test(command)) {
    return deny("Destructive disk and format operations are blocked by Nemo.");
  }
  if (/\b(?:claude|codex|az|docker|npm|yarn|pnpm)\s+(?:auth\s+)?(?:logout|sign-out|signout)\b|\b(?:gh\s+auth|aws\s+sso|gcloud\s+auth)\s+(?:logout|revoke)\b|\b(?:logout|sign-out|signout)\s+(?:claude|codex|azure|aws|docker|npm)\b|\bcmdkey\s+\/delete\b|\bsecurity\s+(?:delete-generic-password|delete-internet-password)\b|\bRemove-StoredCredential\b|\bcredential-manager\s+(?:clear|delete|remove)\b/i.test(command)) {
    return deny("Provider sign-out and credential-store deletion are blocked by Nemo.");
  }
  if (/\b(?:printenv|env)\s*(?:$|\|)|^\s*set\s*(?:$|\|)|\bGet-ChildItem\s+(?:Env:|Env:\\)|\b(?:gci|dir)\s+Env:|\[Environment\]::GetEnvironmentVariables|\b(?:Get-CimInstance|Get-WmiObject)\s+Win32_Process[^\n]*CommandLine|\bwmic\s+process[^\n]*commandline|\bGet-Process[^\n]*CommandLine|\bps\s+(?:aux(?:ww)?|ef|eww|axo\s+command)\b|\bdocker\s+inspect\b|\b(?:cmdkey\s+\/list|vaultcmd\s+\/listcreds|security\s+dump-keychain|security\s+find-[\w-]+[^\n]*(?:\s-g\b|\s-w\b)|Get-StoredCredential|git\s+credential\s+fill|gh\s+auth\s+token|az\s+account\s+get-access-token|aws\s+(?:configure\s+export-credentials|ecr\s+get-login-password))\b|\/proc\/[0-9]+\/environ\b/i.test(command)) {
    return deny("Bulk environment, process, or credential-store output is blocked by Nemo.");
  }

  const sensitiveRead = /(?:^|[\\/])\.claude(?:[\\/]?(?:auth\.json|\.credentials\.json|credentials)|\.json)(?:$|[\\/])|(?:^|[\\/])\.codex[\\/](?:auth\.json|\.credentials\.json|credentials)(?:$|[\\/])|(?:^|[\\/])\.aws[\\/]credentials(?:$|[\\/])|(?:^|[\\/])\.azure[\\/]accessTokens\.json(?:$|[\\/])|(?:^|[\\/])\.npmrc$/i;
  if (sensitiveRead.test(targetText) || (isShell && sensitiveRead.test(command))) {
    return deny("Reading a provider or local credential file is blocked by Nemo.");
  }

  if (!isRecursiveDelete(toolName, command, record)) return allow;
  const targets = extractDeleteTargets(toolName, command, record);
  if (targets.length === 0) return deny("Nemo could not resolve the target of a recursive deletion.");

  let workspace: string;
  try {
    workspace = await canonicalizePath(context.workspace, platform, env);
  } catch {
    return deny("Nemo could not resolve the selected workspace.");
  }
  const home = userHome(platform, env);
  const roots = platform === "win32" ? [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`) : ["/"];
  for (const target of targets) {
    let canonicalTarget: string;
    try {
      const expanded = expandPath(target, platform, env);
      const pathApi = platform === "win32" ? path.win32 : path;
      const targetPath = pathApi.isAbsolute(expanded) || (platform === "win32" && /^[A-Za-z]:[\\/]/.test(expanded))
        ? expanded
        : pathApi.resolve(context.cwd, expanded);
      canonicalTarget = await canonicalizePath(targetPath, platform, env);
    } catch {
      return deny("Nemo could not safely resolve a recursive deletion target.");
    }
    if (roots.some((root) => equalPath(canonicalTarget, root, platform))) {
      return deny("Recursive deletion of a drive root is blocked by Nemo.");
    }
    if (home && equalPath(canonicalTarget, await canonicalizePath(home, platform, env), platform)) {
      return deny("Recursive deletion of the user home is blocked by Nemo.");
    }
    if (!isWithinPath(canonicalTarget, workspace, platform)) {
      return deny("Recursive deletion outside the selected workspace is blocked by Nemo.");
    }
  }
  return allow;
}

async function referencesPrivateConfig(targetText: string, command: string, context: GuardContext, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, isShell: boolean): Promise<boolean> {
  const root = context.privateConfigRoot;
  if (!root) return false;
  const normalizedRoot = root.replaceAll("\\", "/").toLowerCase();
  if (`${targetText}\n${command}`.replaceAll("\\", "/").toLowerCase().includes(normalizedRoot)) return true;
  const tokens = [targetText, ...(isShell ? tokenize(command) : [])].flatMap(value => value.split(/\s+/)).filter(Boolean);
  for (const token of tokens) {
    if (!/[\\/]/.test(token) && !/^[A-Za-z]:/.test(token) && !token.startsWith("~")) continue;
    try {
      const expanded = expandPath(token.replace(/^['"`]|['"`]$/g, ""), platform, env);
      const pathApi = platform === "win32" ? path.win32 : path;
      const candidate = pathApi.isAbsolute(expanded) || (platform === "win32" && /^[A-Za-z]:[\\/]/.test(expanded)) ? expanded : pathApi.resolve(context.cwd, expanded);
      const canonical = await canonicalizePath(candidate, platform, env);
      const canonicalRoot = await canonicalizePath(root, platform, env);
      if (isWithinPath(canonical, canonicalRoot, platform)) return true;
    } catch { /* a path that cannot be resolved is not evidence of a private-config read */ }
  }
  return false;
}

function isRecursiveDelete(toolName: string, command: string, input: Record<string, unknown>): boolean {
  if (/^(delete|remove|filesystem\.delete)$/i.test(toolName) && (input.recursive === true || input.recurse === true)) return true;
  return /\brm\b[^\n]*(?:\s-[a-zA-Z]*r[a-zA-Z]*\b|--recursive\b)|\b(?:Remove-Item|del|erase)\b[^\n]*(?:-Recurse\b|-r\b|\/s\b)|\b(?:rmdir|rd)\b[^\n]*\/s\b/i.test(command);
}

function extractDeleteTargets(toolName: string, command: string, input: Record<string, unknown>): string[] {
  const direct = [input.path, input.file_path, input.target, input.paths].flatMap(value =>
    Array.isArray(value) ? value.filter((part): part is string => typeof part === "string") : typeof value === "string" ? [value] : []);
  if (direct.length) return direct;
  if (/^(delete|remove|filesystem\.delete)$/i.test(toolName)) return [];
  const tokens = tokenize(command);
  const commandName = tokens.shift()?.toLowerCase().split(/[\\/]/).pop() ?? "";
  const optionValue = new Set(["-path", "-literalpath", "/p"]);
  const targets: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (/^--?[a-z]/i.test(token) || /^\/[a-z]$/i.test(token)) {
      if (optionValue.has(token.toLowerCase()) && tokens[i + 1]) targets.push(tokens[++i]!);
      continue;
    }
    if (token.includes("=") && !path.isAbsolute(token) && !/^[A-Za-z]:[\\/]/.test(token)) continue;
    targets.push(token);
  }
  if (["remove-item", "del", "erase"].includes(commandName) && targets.length === 0) return [];
  return targets;
}

function tokenize(command: string): string[] {
  const result: string[] = [];
  const matcher = /"([^"`]*)"|'([^']*)'|`([^`]*)`|([^\s]+)/g;
  for (const match of command.matchAll(matcher)) result.push(match[1] ?? match[2] ?? match[3] ?? match[4]!);
  return result;
}

function expandPath(value: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  let result = value.trim();
  if (result === "~" || result.startsWith("~/") || result.startsWith("~\\")) {
    const home = userHome(platform, env);
    if (!home) throw new Error("home is unknown");
    result = path.join(home, result.slice(2));
  }
  result = result.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_whole, name: string) => {
    const value = env[name];
    if (!value) throw new Error("unresolved environment variable");
    return value;
  }).replace(/\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?/gi, (_whole, name: string) => {
    const value = env[name];
    if (!value) throw new Error("unresolved environment variable");
    return value;
  }).replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_whole, name: string) => {
    const value = name === "HOME" ? userHome(platform, env) : env[name];
    if (!value) throw new Error("unresolved environment variable");
    return value;
  });
  return result;
}

async function canonicalizePath(value: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<string> {
  const pathApi = platform === "win32" ? path.win32 : path;
  const absolute = pathApi.resolve(value);
  try { return await realpath(absolute); } catch { /* handle not-yet-created target below */ }
  let ancestor = absolute;
  const suffix: string[] = [];
  while (true) {
    try {
      await stat(ancestor);
      const realAncestor = await realpath(ancestor);
      return pathApi.join(realAncestor, ...suffix.reverse());
    } catch {
      const parent = pathApi.dirname(ancestor);
      if (parent === ancestor) throw new Error("no existing ancestor");
      suffix.push(pathApi.basename(ancestor));
      ancestor = parent;
    }
  }
}

function userHome(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  if (platform === "win32") return env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : null);
  return env.HOME ?? null;
}

function equalPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return (platform === "win32" ? a.toLowerCase() : a) === (platform === "win32" ? b.toLowerCase() : b);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}
function stringValue(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function deny(reason: string): GuardDecision { return { allowed: false, reason }; }

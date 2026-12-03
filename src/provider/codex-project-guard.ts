import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { commandLine } from "./config.js";
import { throwIfAborted as throwForAbort, waitWithAbort as waitForAbort } from "./abort.js";
import { windowsCodexGuardShim, type CodexGuardShimAdapter } from "./codex-guard-shim.js";
import { sharedWindowsGuardShimMutexKey, withWindowsNamedMutex } from "./windows-mutex.js";

interface HookApi {
  request(method: string, params: unknown): Promise<unknown>;
}

export interface CodexGuardSetupOptions {
  workspace: string;
  guardHookPath: string;
  statePath: string;
  signal?: AbortSignal;
  /** Injection point for base tests; production selects the Windows shim automatically. */
  shimAdapter?: CodexGuardShimAdapter;
}

export class CodexGuardUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = "CodexGuardUnavailableError"; }
}

interface TrustWrite {
  key: string;
  hash: string;
  previousPresent: boolean;
  previousValue: unknown;
}

interface SetupReceipt {
  workspace: string;
  hookFilePath: string;
  hookFileCreated: boolean;
  codexDirectoryCreated: boolean;
  previousHooksPresent: boolean;
  previousPreToolUsePresent: boolean;
  hookAction: "added" | "updated" | "existing";
  hookCommand: string;
  previousCommand: string | null;
  matcher: string;
  previousMatcher: string | null;
  timeout: number;
  previousTimeout: number | null;
  projectTrustChanged: boolean;
  projectEntryCreated: boolean;
  hookStateTableCreated?: boolean;
  previousProjectTrustPresent: boolean;
  previousProjectTrust: unknown;
  trustWrites: TrustWrite[];
  shimPath?: string;
  shimSha256?: string;
  shimOwnedByNemo?: boolean;
  shimTrusted?: boolean;
}

interface SetupState { workspaces: Record<string, SetupReceipt>; }
interface HookCandidate { groupIndex: number; handlerIndex: number; group: Record<string, unknown>; handler: Record<string, unknown>; }
interface HookFilePlan {
  filePath: string;
  codexDirectoryCreated: boolean;
  fileCreated: boolean;
  root: Record<string, unknown>;
  hooks: Record<string, unknown>;
  groups: unknown[];
  candidate: HookCandidate | null;
  needsHookChange: boolean;
  originalMode: number;
}

interface GuardSetupPlan {
  workspace: string;
  statePath: string;
  sourcePath: string;
  shimAdapter: CodexGuardShimAdapter | undefined;
  shimDefinition: Awaited<ReturnType<CodexGuardShimAdapter["describe"]>> | undefined;
  hookCommand: string;
  state: SetupState;
  previousReceipt: SetupReceipt | undefined;
  hookFile: HookFilePlan;
  config: Record<string, unknown>;
  project: Record<string, any>;
  shimKnownOwned: boolean;
  shimDefinitionChangedForExistingWorkspace: boolean;
  shimInspection: Awaited<ReturnType<CodexGuardShimAdapter["inspect"]>> | undefined;
  shimTrustedForWorkspace: boolean;
  shimNeedsUpdate: boolean;
  projectTrustChanged: boolean;
  previousProjectTrustPresent: boolean;
  previousProjectTrust: unknown;
}

const hookMatcher = ".*";
const hookTimeout = 10;
const locks = new Map<string, Promise<void>>();

export async function createCodexGuardCommand(guardHookPath: string, shimAdapter?: CodexGuardShimAdapter): Promise<string> {
  const adapter = shimAdapter ?? (process.platform === "win32" ? windowsCodexGuardShim : undefined);
  if (adapter) return (await adapter.describe(guardHookPath)).command;
  return createDirectCodexGuardCommand(guardHookPath);
}

async function createDirectCodexGuardCommand(guardHookPath: string): Promise<string> {
  const resolvedHookPath = await realpath(guardHookPath);
  const scriptHash = createHash("sha256").update(await readFile(resolvedHookPath)).digest("hex");
  return commandLine([process.execPath, resolvedHookPath, "--definition-sha256", scriptHash]);
}

/** Installs Nemo's workspace hook while recording prior config so owned changes can be safely restored. */
export async function ensureCodexProjectGuard(api: HookApi, options: CodexGuardSetupOptions): Promise<{ workspace: string; installed: boolean }> {
  const workspace = await realpath(options.workspace);
  const statePath = path.resolve(options.statePath);
  return withLock(statePath, async () => {
    const plan = await prepareCodexGuardSetup(api, options, workspace, statePath);
    return installCodexGuardSetup(api, options, plan);
  }, options.signal);
}

async function prepareCodexGuardSetup(api: HookApi, options: CodexGuardSetupOptions, workspace: string, statePath: string): Promise<GuardSetupPlan> {
  throwIfAborted(options.signal);
  const guardHookPath = await realpath(options.guardHookPath);
  const sourcePath = path.join(workspace, ".codex", "hooks.json");
  const shimAdapter = options.shimAdapter ?? (process.platform === "win32" ? windowsCodexGuardShim : undefined);
  const shimDefinition = shimAdapter ? await shimAdapter.describe(guardHookPath) : undefined;
  const hookCommand = shimDefinition?.command ?? await createDirectCodexGuardCommand(guardHookPath);
  const state = await readState(statePath);
  const previousReceipt = state.workspaces[workspace];
  const hookFile = await inspectHookFile(workspace, hookCommand, previousReceipt?.hookCommand);
  const config = await readConfig(api);
  const project = record(record(config.projects)[workspace]);
  const shimKnownOwned = shimDefinition !== undefined && Object.values(state.workspaces).some(receipt =>
    receipt.shimPath === shimDefinition.path && receipt.shimOwnedByNemo === true);
  const shimDefinitionChangedForExistingWorkspace = shimDefinition !== undefined && Object.values(state.workspaces).some(receipt =>
    receipt.shimPath === shimDefinition.path && receipt.shimSha256 !== shimDefinition.sha256);
  const shimInspection = shimDefinition && shimAdapter ? await shimAdapter.inspect(shimDefinition, shimKnownOwned) : undefined;
  if (shimInspection?.state === "conflict") {
    throw new Error("A non-Nemo file already exists at the shared guard shim path; refusing to overwrite it.");
  }
  const shimTrustedForWorkspace = !shimDefinition || (previousReceipt?.shimPath === shimDefinition.path
    && previousReceipt.shimSha256 === shimDefinition.sha256 && previousReceipt.shimTrusted === true);
  const shimNeedsUpdate = shimDefinition !== undefined && (!shimTrustedForWorkspace || shimInspection?.state !== "matching");
  throwIfAborted(options.signal);

  const currentProjectTrust = project.trust_level;
  const projectTrustChanged = currentProjectTrust !== "trusted";
  let previousProjectTrustPresent = previousReceipt?.previousProjectTrustPresent ?? Object.hasOwn(project, "trust_level");
  let previousProjectTrust = previousReceipt?.previousProjectTrust;
  if (!previousReceipt || (previousReceipt.projectTrustChanged && currentProjectTrust !== "trusted")) {
    previousProjectTrustPresent = Object.hasOwn(project, "trust_level");
    previousProjectTrust = project.trust_level;
  }
  return {
    workspace, statePath, sourcePath, shimAdapter, shimDefinition, hookCommand, state, previousReceipt, hookFile, config, project,
    shimKnownOwned, shimDefinitionChangedForExistingWorkspace, shimInspection, shimTrustedForWorkspace, shimNeedsUpdate,
    projectTrustChanged, previousProjectTrustPresent, previousProjectTrust,
  };
}

async function installCodexGuardSetup(api: HookApi, options: CodexGuardSetupOptions, plan: GuardSetupPlan): Promise<{ workspace: string; installed: boolean }> {
  const { workspace, statePath, sourcePath, shimAdapter, shimDefinition, hookCommand, state, previousReceipt, hookFile,
    config, project, shimKnownOwned, shimDefinitionChangedForExistingWorkspace, shimInspection, shimNeedsUpdate,
    projectTrustChanged, previousProjectTrustPresent, previousProjectTrust } = plan;
  let projectTrustWritten = false;
  const nativeHookTrustWrites: TrustWrite[] = [];
  let shimInstall: { created: boolean; ownershipReceiptChanged?: boolean } | undefined;
  let hookEdit: Awaited<ReturnType<typeof writeHookFile>> | undefined;
  try {
    if (shimDefinition && shimAdapter && shimInspection
      && (shimInspection.state !== "matching" || shimInspection.ownershipReceiptMatches === false)) {
      shimInstall = await shimAdapter.install(shimDefinition, shimInspection);
    }
    throwIfAborted(options.signal);
    if (shimDefinition && shimAdapter && !await shimAdapter.verify(shimDefinition)) {
      throw new Error("The installed Nemo guard shim did not match the reviewed definition.");
    }
    hookEdit = await writeHookFile(hookFile, hookCommand);
    throwIfAborted(options.signal);
    if (projectTrustChanged) {
      await writeNative(api, `projects.${tomlKey(workspace)}.trust_level`, "trusted");
      projectTrustWritten = true;
    }
    const hooks = await listHooks(api, workspace);
    throwIfAborted(options.signal);
    const hook = findNemoHook(hooks, sourcePath, hookCommand);
    if (!hook || typeof hook.key !== "string" || typeof hook.currentHash !== "string") {
      const warning = hooks.warnings.find(value => value.includes(sourcePath));
      throw new Error(warning ? `Codex could not load Nemo's project hook: ${warning}` : `Codex did not load Nemo's exact project hook from ${sourcePath}.`);
    }
    if (!hook.enabled) throw new Error("Codex reports the Nemo project hook as disabled.");

    const latestConfig = await readConfig(api);
    throwIfAborted(options.signal);
    const priorHookState = record(record(latestConfig.hooks).state)[hook.key];
    const hookStateTableCreated = previousReceipt?.hookStateTableCreated ?? !Object.hasOwn(record(latestConfig.hooks), "state");
    const priorTrustedHashPresent = Object.hasOwn(record(record(latestConfig.hooks).state), hook.key)
      && Object.hasOwn(record(priorHookState), "trusted_hash");
    const priorTrustedHash = record(priorHookState).trusted_hash;
    let trustWrites = previousReceipt?.trustWrites ?? [];
    if (hook.trustStatus !== "trusted" && hook.trustStatus !== "managed") {
      const oldWrite = trustWrites.find(write => write.key === hook.key);
      const prior = oldWrite && priorTrustedHash === oldWrite.hash
        ? oldWrite
        : { key: hook.key, hash: "", previousPresent: priorTrustedHashPresent, previousValue: priorTrustedHash };
      await writeNative(api, "hooks.state", { [hook.key]: { trusted_hash: hook.currentHash } }, "upsert");
      nativeHookTrustWrites.push({ ...prior, hash: hook.currentHash });
      trustWrites = trustWrites.filter(write => write.key !== hook.key);
      trustWrites.push({ ...prior, hash: hook.currentHash });
    }

    const verified = findNemoHook(await listHooks(api, workspace), sourcePath, hookCommand);
    if (!verified || (verified.trustStatus !== "trusted" && verified.trustStatus !== "managed") || verified.currentHash !== hook.currentHash) {
      throw new Error("Codex did not confirm trust for the exact Nemo project hook hash.");
    }

    if (!hookEdit) throw new Error("Nemo's project hook setup did not complete.");
    const shimOwnedByNemo = shimDefinition !== undefined
      && (shimKnownOwned || shimInspection?.nemoOwned === true || shimInstall?.created === true || previousReceipt?.shimOwnedByNemo === true);
    const receipt: SetupReceipt = {
      workspace,
      hookFilePath: sourcePath,
      hookFileCreated: previousReceipt?.hookFileCreated ?? hookFile.fileCreated,
      codexDirectoryCreated: previousReceipt?.codexDirectoryCreated ?? hookFile.codexDirectoryCreated,
      previousHooksPresent: previousReceipt?.previousHooksPresent ?? Object.hasOwn(hookFile.root, "hooks"),
      previousPreToolUsePresent: previousReceipt?.previousPreToolUsePresent ?? Object.hasOwn(hookFile.hooks, "PreToolUse"),
      hookAction: mergeHookAction(previousReceipt?.hookAction, hookEdit.action),
      hookCommand,
      previousCommand: previousReceipt?.hookAction === "added" ? null : previousReceipt?.hookAction === "updated" ? previousReceipt.previousCommand : hookEdit.previousCommand,
      matcher: hookMatcher,
      previousMatcher: previousReceipt?.hookAction === "added" ? null : previousReceipt?.hookAction === "updated" ? previousReceipt.previousMatcher : hookEdit.previousMatcher,
      timeout: hookEdit.timeout,
      previousTimeout: previousReceipt?.hookAction === "added" ? null : previousReceipt?.hookAction === "updated" ? previousReceipt.previousTimeout : hookEdit.previousTimeout,
      projectTrustChanged: previousReceipt?.projectTrustChanged || projectTrustChanged,
      projectEntryCreated: previousReceipt?.projectEntryCreated ?? !Object.hasOwn(record(config.projects), workspace),
      hookStateTableCreated,
      previousProjectTrustPresent,
      previousProjectTrust,
      trustWrites,
      ...(shimDefinition ? {
        shimPath: shimDefinition.path,
        shimSha256: shimDefinition.sha256,
        shimOwnedByNemo,
        shimTrusted: true,
      } : {}),
    };
    if (receipt.hookAction !== "existing" || receipt.projectTrustChanged || receipt.trustWrites.length || shimNeedsUpdate || shimInstall?.created) {
      if (shimDefinition && (shimDefinitionChangedForExistingWorkspace || shimInspection?.state !== "matching")) {
        for (const prior of Object.values(state.workspaces)) {
          if (prior.shimPath !== shimDefinition.path) continue;
          prior.shimSha256 = shimDefinition.sha256;
          prior.shimOwnedByNemo = shimOwnedByNemo;
          prior.shimTrusted = false;
        }
      }
      state.workspaces[workspace] = receipt;
      throwIfAborted(options.signal);
      await writeState(statePath, state);
    }
    return { workspace, installed: hookEdit.action !== "existing" || projectTrustChanged || nativeHookTrustWrites.length > 0
      || shimNeedsUpdate || shimInstall?.created === true || shimInstall?.ownershipReceiptChanged === true || shimInspection?.state === "changed" };
  } catch (error) {
    if (hookEdit) await rollbackHookFile(hookFile, hookEdit).catch(() => {});
    const rollbackConfig = await readConfig(api).catch((): Record<string, unknown> => ({}));
    const rollbackHookState = record(record(rollbackConfig.hooks).state);
    for (const trustWrite of nativeHookTrustWrites) {
      const current = record(rollbackHookState[trustWrite.key]);
      if (current.trusted_hash !== trustWrite.hash) continue;
      const removeCreatedEntry = !trustWrite.previousPresent && Object.keys(current).every(key => key === "trusted_hash");
      await writeNative(api, removeCreatedEntry ? `hooks.state.${tomlKey(trustWrite.key)}` : `hooks.state.${tomlKey(trustWrite.key)}.trusted_hash`,
        removeCreatedEntry ? null : trustWrite.previousPresent ? trustWrite.previousValue : null).catch(() => {});
    }
    if (projectTrustWritten) {
      const currentProject = record(record(rollbackConfig.projects)[workspace]);
      if (currentProject.trust_level !== "trusted") throw error;
      const removeCreatedEntry = !Object.hasOwn(record(config.projects), workspace) && Object.keys(currentProject).every(key => key === "trust_level");
      await writeNative(api, removeCreatedEntry ? `projects.${tomlKey(workspace)}` : `projects.${tomlKey(workspace)}.trust_level`,
        removeCreatedEntry ? null : Object.hasOwn(project, "trust_level") ? project.trust_level : null).catch(() => {});
    }
    if (shimDefinition && shimAdapter && shimInstall
      && (shimInstall.created || shimInstall.ownershipReceiptChanged || shimInspection?.state === "changed")) {
      await shimAdapter.restore(shimDefinition, shimInspection!).catch(() => {});
    }
    throw error;
  }
}

export async function verifyCodexGuardShim(guardHookPath: string, requestedWorkspace: string, statePath: string, shimAdapter?: CodexGuardShimAdapter): Promise<void> {
  const adapter = shimAdapter ?? (process.platform === "win32" ? windowsCodexGuardShim : undefined);
  if (!adapter) return;
  const workspace = await realpath(requestedWorkspace);
  const definition = await adapter.describe(await realpath(guardHookPath));
  const receipt = (await readState(path.resolve(statePath))).workspaces[workspace];
  if (!receipt || receipt.shimPath !== definition.path || receipt.shimSha256 !== definition.sha256
    || receipt.shimTrusted !== true || !await adapter.verify(definition)) {
    throw new Error("Nemo's shared Codex guard shim changed after workspace trust; automatic setup must establish trust again.");
  }
}

/** Removes only guard settings still matching Nemo's ownership receipt and restores prior values. */
export async function uninstallCodexProjectGuard(api: HookApi, requestedWorkspace: string, statePath: string, shimAdapter?: CodexGuardShimAdapter): Promise<string> {
  const workspace = await realpath(requestedWorkspace);
  const fullStatePath = path.resolve(statePath);
  return withLock(fullStatePath, async () => {
    const state = await readState(fullStatePath);
    const receipt = state.workspaces[workspace];
    if (!receipt) return `No Nemo-owned Codex guard setup is recorded for ${workspace}.`;

    await uninstallHookFile(receipt);
    const config = await readConfig(api);
    const project = record(record(config.projects)[workspace]);
    const edits: Array<{ keyPath: string; value: unknown; mergeStrategy: "replace" }> = [];
    if (receipt.projectTrustChanged && project.trust_level === "trusted") {
      const removeCreatedProject = receipt.projectEntryCreated && !receipt.previousProjectTrustPresent
        && Object.keys(project).every(key => key === "trust_level");
      edits.push({ keyPath: removeCreatedProject ? `projects.${tomlKey(workspace)}` : `projects.${tomlKey(workspace)}.trust_level`,
        value: removeCreatedProject ? null : receipt.previousProjectTrustPresent ? receipt.previousProjectTrust : null, mergeStrategy: "replace" });
    }
    const hookState = record(record(config.hooks).state);
    for (const trust of receipt.trustWrites) {
      const current = record(hookState[trust.key]);
      if (current.trusted_hash === trust.hash) {
        const removeCreatedHookState = !trust.previousPresent && Object.keys(current).length === 1;
        edits.push({ keyPath: removeCreatedHookState ? `hooks.state.${tomlKey(trust.key)}` : `hooks.state.${tomlKey(trust.key)}.trusted_hash`,
          value: removeCreatedHookState ? null : trust.previousPresent ? trust.previousValue : null, mergeStrategy: "replace" });
      }
    }
    if (edits.length) await writeNative(api, edits);
    if (receipt.hookStateTableCreated) {
      const afterLeafEdits = await readConfig(api);
      const currentHooks = record(afterLeafEdits.hooks);
      const currentState = record(currentHooks.state);
      if (!Object.hasOwn(currentHooks, "state") || Object.keys(currentState).length === 0) {
        await writeNative(api, "hooks.state", null);
      }
    }
    let shimCleanupMessage = "";
    if (receipt.shimPath && receipt.shimSha256 && receipt.shimOwnedByNemo) {
      const stillUsed = Object.entries(state.workspaces).some(([otherWorkspace, other]) => otherWorkspace !== workspace && other.shimPath === receipt.shimPath);
      if (!stillUsed) {
        const adapter = shimAdapter ?? windowsCodexGuardShim;
        const result = await adapter.remove({ command: "", path: receipt.shimPath, directory: path.dirname(receipt.shimPath), content: "",
          sha256: receipt.shimSha256, nodePath: "", scriptPath: "", scriptSha256: "" });
        if (result === "changed") shimCleanupMessage = " The shared guard shim had changed and was retained.";
      }
    }
    delete state.workspaces[workspace];
    await writeState(fullStatePath, state);
    return `Removed Nemo-owned Codex guard setup for ${workspace}.${shimCleanupMessage}`;
  });
}

export async function canonicalWorkspacePath(workspace: string): Promise<string> { return realpath(workspace); }

async function inspectHookFile(workspace: string, expectedCommand: string, previousCommand?: string): Promise<HookFilePlan> {
  const codexDirectory = path.join(workspace, ".codex");
  const filePath = path.join(codexDirectory, "hooks.json");
  let codexDirectoryCreated = false;
  let fileCreated = false;
  let originalMode = 0o600;
  let root: Record<string, unknown> = {};
  try {
    await stat(codexDirectory);
  } catch (error) {
    if (!isMissing(error)) throw error;
    codexDirectoryCreated = true;
  }
  try {
    const original = await readFile(filePath, "utf8");
    originalMode = (await stat(filePath)).mode & 0o777;
    const parsed: unknown = JSON.parse(original);
    if (!isRecord(parsed)) throw new Error("Codex project hooks file must contain a JSON object.");
    root = parsed;
  } catch (error) {
    if (isMissing(error)) fileCreated = true;
    else throw error;
  }
  if (root.hooks !== undefined && !isRecord(root.hooks)) throw new Error("Codex project hooks must be a JSON object.");
  const hooks = isRecord(root.hooks) ? root.hooks : {};
  if (hooks.PreToolUse !== undefined && !Array.isArray(hooks.PreToolUse)) throw new Error("Codex PreToolUse hooks must be a JSON array.");
  const groups = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];
  const candidates = findHookCandidates(groups, expectedCommand, previousCommand);
  if (candidates.length > 1) throw new Error("More than one Nemo guard hook is present in the project file; review the hooks before continuing.");
  const candidate = candidates[0] ?? null;
  const timeout = candidate?.handler.timeout;
  const needsHookChange = !candidate || candidate.handler.command !== expectedCommand || candidate.group.matcher !== hookMatcher
    || typeof timeout !== "number" || timeout < hookTimeout;
  return { filePath, codexDirectoryCreated, fileCreated, root, hooks, groups, candidate, needsHookChange, originalMode };
}

async function writeHookFile(plan: HookFilePlan, command: string): Promise<{ action: SetupReceipt["hookAction"]; command: string; previousCommand: string | null; previousMatcher: string | null; timeout: number; previousTimeout: number | null }> {
  if (!plan.needsHookChange) {
    const timeout = typeof plan.candidate?.handler.timeout === "number" ? plan.candidate.handler.timeout : hookTimeout;
    return { action: "existing", command, previousCommand: null, previousMatcher: null, timeout, previousTimeout: null };
  }
  let action: SetupReceipt["hookAction"];
  let previousCommand: string | null = null;
  let previousMatcher: string | null = null;
  let previousTimeout: number | null = null;
  let timeout = hookTimeout;
  const groups = [...plan.groups];
  if (plan.candidate) {
    action = "updated";
    previousCommand = typeof plan.candidate.handler.command === "string" ? plan.candidate.handler.command : null;
    previousMatcher = typeof plan.candidate.group.matcher === "string" ? plan.candidate.group.matcher : null;
    previousTimeout = typeof plan.candidate.handler.timeout === "number" ? plan.candidate.handler.timeout : null;
    timeout = previousTimeout !== null && previousTimeout >= hookTimeout ? previousTimeout : hookTimeout;
    const replacement = { ...plan.candidate.handler, type: "command", command, timeout };
    const handlers = [...plan.candidate.group.hooks as unknown[]];
    handlers[plan.candidate.handlerIndex] = replacement;
    groups[plan.candidate.groupIndex] = { ...plan.candidate.group, matcher: hookMatcher, hooks: handlers };
  } else {
    action = "added";
    timeout = hookTimeout;
    groups.push({ matcher: hookMatcher, hooks: [{ type: "command", command, timeout }] });
  }
  const content = `${JSON.stringify({ ...plan.root, hooks: { ...plan.hooks, PreToolUse: groups } }, null, 2)}\n`;
  await mkdir(path.dirname(plan.filePath), { recursive: true });
  const temporary = `${plan.filePath}.${process.pid}.tmp`;
  await writeFile(temporary, content, { mode: plan.originalMode });
  await rename(temporary, plan.filePath);
  return { action, command, previousCommand, previousMatcher, timeout, previousTimeout };
}

async function rollbackHookFile(plan: HookFilePlan, edit: { action: SetupReceipt["hookAction"]; command: string; previousCommand: string | null; previousMatcher: string | null; timeout: number; previousTimeout: number | null }): Promise<void> {
  if (edit.action === "existing") return;
  await uninstallHookFile({ workspace: "", hookFilePath: plan.filePath, hookFileCreated: plan.fileCreated, codexDirectoryCreated: plan.codexDirectoryCreated,
    hookAction: edit.action, hookCommand: edit.command, previousCommand: edit.previousCommand, matcher: hookMatcher, previousMatcher: edit.previousMatcher,
    previousHooksPresent: Object.hasOwn(plan.root, "hooks"), previousPreToolUsePresent: Object.hasOwn(plan.hooks, "PreToolUse"),
    timeout: edit.timeout, previousTimeout: edit.previousTimeout,
    projectTrustChanged: false, projectEntryCreated: false, previousProjectTrustPresent: false, previousProjectTrust: null, trustWrites: [] });
}

async function uninstallHookFile(receipt: SetupReceipt): Promise<void> {
  if (receipt.hookAction !== "added" && receipt.hookAction !== "updated") return;
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(receipt.hookFilePath, "utf8")); }
  catch (error) { if (isMissing(error)) return; throw error; }
  if (!isRecord(parsed) || !isRecord(parsed.hooks) || !Array.isArray(parsed.hooks.PreToolUse)) return;
  const groups = [...parsed.hooks.PreToolUse];
  const candidates = findHookCandidates(groups, receipt.hookCommand).filter(candidate => candidate.handler.command === receipt.hookCommand);
  if (candidates.length !== 1) return;
  const candidate = candidates[0]!;
  if (receipt.hookAction === "added") {
    const handlers = [...candidate.group.hooks as unknown[]];
    handlers.splice(candidate.handlerIndex, 1);
    if (handlers.length) groups[candidate.groupIndex] = { ...candidate.group, hooks: handlers };
    else groups.splice(candidate.groupIndex, 1);
  } else {
    if (receipt.previousCommand !== null) {
      const handlers = [...candidate.group.hooks as unknown[]];
      const restoredHandler: Record<string, unknown> = { ...candidate.handler };
      if (candidate.handler.command === receipt.hookCommand) restoredHandler.command = receipt.previousCommand;
      if (candidate.handler.timeout === receipt.timeout) {
        if (receipt.previousTimeout === null) delete restoredHandler.timeout;
        else restoredHandler.timeout = receipt.previousTimeout;
      }
      handlers[candidate.handlerIndex] = restoredHandler;
      const restoredGroup: Record<string, unknown> = { ...candidate.group, hooks: handlers };
      if (candidate.group.matcher === receipt.matcher) {
        if (receipt.previousMatcher === null) delete restoredGroup.matcher;
        else restoredGroup.matcher = receipt.previousMatcher;
      }
      groups[candidate.groupIndex] = restoredGroup;
    }
  }
  const hooks: Record<string, unknown> = { ...parsed.hooks, PreToolUse: groups };
  if (!groups.length) {
    if (receipt.previousPreToolUsePresent) hooks.PreToolUse = [];
    else delete hooks.PreToolUse;
  }
  const restored: Record<string, unknown> = { ...parsed };
  if (Object.keys(hooks).length > 0 || receipt.previousHooksPresent) restored.hooks = hooks;
  else delete restored.hooks;
  if (receipt.hookFileCreated && Object.keys(restored).length === 0) {
    await unlink(receipt.hookFilePath).catch(error => { if (!isMissing(error)) throw error; });
    if (receipt.codexDirectoryCreated) await rmdir(path.dirname(receipt.hookFilePath)).catch(() => {});
    return;
  }
  await writeFile(receipt.hookFilePath, `${JSON.stringify(restored, null, 2)}\n`, { mode: (await stat(receipt.hookFilePath)).mode & 0o777 });
}

function findHookCandidates(groups: unknown[], expectedCommand?: string, previousCommand?: string): HookCandidate[] {
  const result: HookCandidate[] = [];
  groups.forEach((entry, groupIndex) => {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) return;
    entry.hooks.forEach((handler, handlerIndex) => {
      if (isRecord(handler) && typeof handler.command === "string"
        && (handler.command.includes("guard-hook.js") || handler.command === expectedCommand || handler.command === previousCommand
          || handler.command.toLowerCase().includes("\\nemo\\bin\\nemo-guard.cmd"))) {
        result.push({ groupIndex, handlerIndex, group: entry, handler });
      }
    });
  });
  return result;
}

async function listHooks(api: HookApi, workspace: string): Promise<{ hooks: Record<string, unknown>[]; warnings: string[] }> {
  const result = record(await api.request("hooks/list", { cwds: [workspace] }));
  const entries = Array.isArray(result.data) ? result.data : [];
  const hooks = entries.flatMap(entry => Array.isArray(record(entry).hooks) ? record(entry).hooks as unknown[] : []).map(record);
  const warnings = entries.flatMap(entry => Array.isArray(record(entry).warnings) ? record(entry).warnings as unknown[] : []).filter((value): value is string => typeof value === "string");
  return { hooks, warnings };
}

function findNemoHook(listed: { hooks: Record<string, unknown>[]; warnings: string[] }, sourcePath: string, command: string): Record<string, unknown> | undefined {
  return listed.hooks.find(hook => String(hook.eventName).toLowerCase().replaceAll("_", "") === "pretooluse"
    && hook.sourcePath === sourcePath && hook.command === command && hook.matcher === hookMatcher);
}

async function readConfig(api: HookApi): Promise<Record<string, unknown>> { return record(record(await api.request("config/read", {})).config); }

async function writeNative(api: HookApi, keyPathOrEdits: string | Array<{ keyPath: string; value: unknown; mergeStrategy: "replace" }>, value?: unknown, mergeStrategy: "replace" | "upsert" = "replace"): Promise<void> {
  const edits = Array.isArray(keyPathOrEdits) ? keyPathOrEdits : [{ keyPath: keyPathOrEdits, value, mergeStrategy }];
  const response = record(await api.request("config/batchWrite", { edits, reloadUserConfig: true }));
  if (response.status !== "ok") throw new Error("Codex could not save the exact Nemo project trust settings.");
}

async function readState(statePath: string): Promise<SetupState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(statePath, "utf8"));
    const workspaces = record(record(parsed).workspaces);
    return { workspaces: workspaces as Record<string, SetupReceipt> };
  } catch (error) {
    if (isMissing(error)) return { workspaces: {} };
    throw error;
  }
}

async function writeState(statePath: string, state: SetupState): Promise<void> {
  await mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
  if (Object.keys(state.workspaces).length === 0) {
    await unlink(statePath).catch(error => { if (!isMissing(error)) throw error; });
    return;
  }
  const temporary = `${statePath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, statePath);
}

function mergeHookAction(previous: SetupReceipt["hookAction"] | undefined, current: SetupReceipt["hookAction"]): SetupReceipt["hookAction"] {
  if (previous === "added") return "added";
  if (previous === "updated" || current === "updated") return "updated";
  return current;
}

function tomlKey(value: string): string { return JSON.stringify(value); }
function record(value: unknown): Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, any> : {}; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isMissing(error: unknown): boolean { return isRecord(error) && error.code === "ENOENT"; }

async function withLock<T>(key: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => current);
  locks.set(key, queued);
  try {
    await waitWithAbort(previous, signal);
    throwIfAborted(signal);
    const crossProcessKey = process.platform === "win32" ? sharedWindowsGuardShimMutexKey() : key;
    return await withWindowsNamedMutex(crossProcessKey, action, signal);
  }
  finally { release(); if (locks.get(key) === queued) locks.delete(key); }
}

function throwIfAborted(signal?: AbortSignal): void { throwForAbort(signal, "Codex guard setup was cancelled."); }
function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return waitForAbort(promise, signal, "Codex guard setup was cancelled.");
}

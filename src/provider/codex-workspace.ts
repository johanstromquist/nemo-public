import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { isWithinPath } from "../paths.js";
import { CodexGuardUnavailableError } from "./codex-project-guard.js";

/** Canonicalizes a writable directory and refuses Codex workspaces outside Nemo's configured root. */
export async function resolveTrustedCodexWorkspace(workspace: string, nemoWorkspace: string): Promise<string> {
  let resolvedWorkspace = path.resolve(workspace);
  try {
    resolvedWorkspace = await realpath(workspace);
    const resolvedRoot = await realpath(nemoWorkspace);
    if (!isWithinPath(resolvedWorkspace, resolvedRoot)) {
      throw new CodexGuardUnavailableError(`Codex guard setup refused workspace outside Nemo's workspace: ${resolvedWorkspace}`);
    }
    if (!(await stat(resolvedWorkspace)).isDirectory()) throw new Error("workspace path is not a directory");
    await access(resolvedWorkspace, constants.R_OK | constants.W_OK | constants.X_OK);
    return resolvedWorkspace;
  } catch (error) {
    if (error instanceof CodexGuardUnavailableError) throw error;
    const detail = error instanceof Error ? error.message : "workspace could not be accessed";
    throw new CodexGuardUnavailableError(`Codex guard setup failed for ${resolvedWorkspace}: ${detail}. Start another turn to retry.`);
  }
}

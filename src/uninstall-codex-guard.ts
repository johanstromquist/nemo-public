import path from "node:path";
import { appDataDirectory, findProviderExecutable } from "./paths.js";
import { CodexRuntime } from "./provider/codex.js";

const workspace = process.argv[2];
if (!workspace) {
  process.stderr.write("Usage: npm run guard:uninstall -- <workspace>\n");
  process.exitCode = 2;
} else {
  try {
    await findProviderExecutable("codex");
    const data = process.env.NEMO_DATA_DIR || appDataDirectory();
    const runtime = new CodexRuntime(undefined, data);
    try {
      process.stdout.write(`${await runtime.uninstallWorkspaceGuard(workspace, path.join(data, "codex-guard-setups.json"))}\n`);
    } finally {
      await runtime.close();
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Codex guard uninstall failed"}\n`);
    process.exitCode = 1;
  }
}

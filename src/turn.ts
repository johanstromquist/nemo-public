import path from "node:path";
import { NemoRunner } from "./runner.js";
import { NemoDashboard } from "./dashboard.js";
import { createTailscalePlugin } from "./plugins/tailscale/plugin.js";

const args = process.argv.slice(2);
const resumeMode = args[0] === "--resume";
const workspace = path.resolve(args[0] ?? ".");
const remaining = args.slice(resumeMode ? 2 : 1);
const permissionProfile = !resumeMode && remaining[0] === "--read-only" ? "read-only" : "command";
const promptParts = permissionProfile === "read-only" ? remaining.slice(1) : remaining;
/** Supported startup forms; resume keeps the runner and dashboard open until a stop signal. */
const usage = "Usage: npm start -- [<workspace> [--read-only] [prompt]]\n       npm start -- --resume <agent-id> [prompt]\n";

if ((resumeMode && !args[1]) || ["claude", "codex"].includes(args[0] ?? "")) {
  process.stderr.write(usage);
  process.exitCode = 2;
} else {
  const runner = new NemoRunner({
    seatHealth: true,
    plugins: [createTailscalePlugin()],
    onTurn: (agent, result) => process.stdout.write(`${JSON.stringify({ agentId: agent.id, conversationId: result.conversationId, turnId: result.turnId,
      text: result.text, usage: result.usage, plan: result.plan, guardEvidence: result.guardEvidence,
      ...(result.guardLaunchDiagnostics ? { guardLaunchDiagnostics: result.guardLaunchDiagnostics } : {}) })}\n`),
    onError: (_agent, error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; },
  });
  const dashboard = new NemoDashboard(runner, undefined, { workspace, permissionProfile, prompt: promptParts.join(" ") });
  try {
    await runner.start();
    await dashboard.start();
    process.stderr.write(`Nemo dashboard: ${dashboard.url}\n`);
    if (resumeMode) {
      const agent = runner.store.getAgent(args[1]!);
      if (!agent || !agent.providerConversationId) throw new Error("Nemo agent or saved provider conversation was not found.");
      if (agent.status === "finished") throw new Error("This Nemo agent is stopped. Resurrect it through Nemo before resuming its conversation.");
      if (promptParts.length) {
        // Existing saved conversation resumes as a turn through the same live runner.
        await runner.runAgent(agent, promptParts.join(" "));
      }
      process.stderr.write(`Resumed Nemo agent ${agent.id}. Press Ctrl+C to stop Nemo.\n`);
    }
    await waitForStopSignal();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Nemo runner failed."}\n`);
    process.exitCode = 1;
  } finally {
    try { await dashboard.close(); } finally { await runner.close(); }
  }
}

function waitForStopSignal(): Promise<void> {
  return new Promise(resolve => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

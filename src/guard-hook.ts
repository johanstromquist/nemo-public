import { checkPreToolUse } from "./guard.js";
import { appendFile } from "node:fs/promises";
import { providerGuardResponse, unsupportedProviderGuardResponse } from "./provider/guard-response.js";
import { parseAntigravityGuardRequest } from "./provider/antigravity-guard.js";

const args = process.argv.slice(2);
const arg = (name: string): string => {
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1] ?? "";
  const environment: Record<string, string> = {
    "--workspace": "NEMO_GUARD_WORKSPACE",
    "--private-config-root": "NEMO_PRIVATE_CONFIG_ROOT",
    "--provider": "NEMO_GUARD_PROVIDER",
    "--evidence-path": "NEMO_GUARD_EVIDENCE_PATH",
  };
  return process.env[environment[name] ?? ""] ?? "";
};
const recordEvidence = async (result: "allowed" | "denied" | "failed"): Promise<void> => {
  const file = arg("--evidence-path");
  if (file) await appendFile(file, `${JSON.stringify({ result })}\n`, { mode: 0o600 });
};
let input = "";
for await (const chunk of process.stdin) input += chunk;
const provider = arg("--provider");
try {
  if (!providerGuardResponse(provider, "provider check")) {
    process.stdout.write(`${JSON.stringify(unsupportedProviderGuardResponse())}\n`);
    process.exit(0);
  }
  const event = JSON.parse(input) as Record<string, unknown>;
  const antigravity = provider === "antigravity";
  const parsed = antigravity ? parseAntigravityGuardRequest(event) : null;
  if (antigravity && !parsed) {
    await recordEvidence("failed");
    process.stdout.write(`${JSON.stringify(providerGuardResponse(provider, "Nemo could not parse this Antigravity tool call safely.")!)}\n`);
    process.exit(0);
  }
  const context = { workspace: arg("--workspace"), cwd: parsed?.cwd ?? (typeof event.cwd === "string" ? event.cwd : arg("--workspace")), privateConfigRoot: arg("--private-config-root") };
  const toolName = parsed?.toolName ?? (typeof event.tool_name === "string" ? event.tool_name : typeof event.toolName === "string" ? event.toolName : "");
  const decision = await checkPreToolUse(toolName, parsed?.toolInput ?? event.tool_input ?? event.input, context);
  await recordEvidence(decision.allowed ? "allowed" : "denied");
  if (decision.allowed) {
    if (antigravity) process.stdout.write(`${JSON.stringify({ decision: "allow", reason: "Allowed within workspace." })}\n`);
    process.exit(0);
  }
  const response = providerGuardResponse(provider, decision.reason ?? "Nemo blocked this tool call.");
  if (!response) {
    process.stdout.write(`${JSON.stringify(unsupportedProviderGuardResponse())}\n`);
    process.exit(0);
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
  process.exit(0);
} catch {
  await recordEvidence("failed").catch(() => {});
  process.stdout.write(`${JSON.stringify(provider === "antigravity"
    ? providerGuardResponse(provider, "Nemo could not evaluate this tool call safely.")
    : { decision: "block", reason: "Nemo could not evaluate this tool call safely." })}\n`);
  process.exit(0);
}

import { readFile } from "node:fs/promises";
import type { GuardEvidence } from "../types.js";

export async function readGuardEvidence(file: string): Promise<GuardEvidence> {
  const evidence: GuardEvidence = { evaluations: 0, denials: 0, failures: 0 };
  let contents: string;
  try { contents = await readFile(file, "utf8"); } catch { return evidence; }
  for (const line of contents.split(/\r?\n/).filter(Boolean)) {
    try {
      const result = (JSON.parse(line) as { result?: unknown }).result;
      if (result === "allowed") evidence.evaluations += 1;
      else if (result === "denied") { evidence.evaluations += 1; evidence.denials += 1; }
      else if (result === "failed") { evidence.evaluations += 1; evidence.failures += 1; }
    } catch { evidence.failures += 1; }
  }
  return evidence;
}

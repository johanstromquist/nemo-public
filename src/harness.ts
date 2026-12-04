import { providerMetadata } from "./provider/metadata.js";

export function harnessChipLabel(runtime: unknown): "CC" | "CX" | "AGY" | null {
  return providerMetadata(runtime)?.chipLabel as "CC" | "CX" | "AGY" | undefined ?? null;
}

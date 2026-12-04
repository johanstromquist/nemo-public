import { providerMetadata } from "./provider/metadata.js";

export function harnessChipLabel(runtime: unknown): "CC" | "CX" | "AG" | null {
  return providerMetadata(runtime)?.chipLabel as "CC" | "CX" | "AG" | undefined ?? null;
}

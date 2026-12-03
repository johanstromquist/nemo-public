export function harnessChipLabel(runtime: unknown): "CC" | "CX" | null {
  if (runtime === "claude") return "CC";
  if (runtime === "codex") return "CX";
  return null;
}

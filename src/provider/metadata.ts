import type { Provider, ProviderId } from "../types.js";

export type RegisteredProviderId = ProviderId;
/** Browser-safe provider facts stay independent of server runtime factories. */
export type ProviderMetadata = {
  id: RegisteredProviderId;
  displayName: string;
  modelLabel: string;
  chipLabel: string;
  capabilities: {
    auth: boolean;
    guard: boolean;
    attachments: boolean;
    history: boolean;
    archive: boolean;
    switch: boolean;
  };
  executable: {
    command: string;
    overrideEnvironmentVariable: string;
    userInstallDirectories: readonly string[];
    homebrewFallbacks: readonly string[];
    windowsNpmShim: boolean;
  } | null;
  guardProtocol: "claude" | "codex" | "antigravity" | null;
  attachmentPolicy: "claude" | "codex" | "antigravity" | null;
  archiveStrategy: "claude-prefix" | "codex-checkpoint" | null;
  archiveThresholdBytes: number | null;
  image: { maxDimension: number; maxEncodedBytes: number | null } | null;
  documents: { nativePdf: boolean; maxPdfPages: number | null } | null;
  nativeQueuedInput: boolean;
  authMode: "terminal" | "browser" | null;
  authRetryLabel?: string;
  authLinkLabel?: string;
  usageUnavailableMessage: string;
};

export const PROVIDER_METADATA: Readonly<Record<RegisteredProviderId, ProviderMetadata>> = {
  claude: {
    id: "claude", displayName: "Claude Code", modelLabel: "Claude Code model", chipLabel: "CC",
    capabilities: { auth: true, guard: true, attachments: true, history: true, archive: true, switch: true },
    executable: { command: "claude", overrideEnvironmentVariable: "NEMO_CLAUDE_PATH",
      userInstallDirectories: [".local/bin"], homebrewFallbacks: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"], windowsNpmShim: false },
    guardProtocol: "claude", attachmentPolicy: "claude", archiveStrategy: "claude-prefix", archiveThresholdBytes: 2_000_000_000,
    image: { maxDimension: 8000, maxEncodedBytes: 4_800_000 }, documents: { nativePdf: true, maxPdfPages: 100 }, nativeQueuedInput: false, authMode: "terminal", usageUnavailableMessage: "Claude usage and plan status have not been reported in this run.",
  },
  codex: {
    id: "codex", displayName: "Codex", modelLabel: "Codex model", chipLabel: "CX",
    capabilities: { auth: true, guard: true, attachments: true, history: true, archive: true, switch: true },
    executable: { command: "codex", overrideEnvironmentVariable: "NEMO_CODEX_PATH",
      userInstallDirectories: [".local/bin", ".cargo/bin"], homebrewFallbacks: ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"], windowsNpmShim: true },
    guardProtocol: "codex", attachmentPolicy: "codex", archiveStrategy: "codex-checkpoint", archiveThresholdBytes: 200_000_000,
    image: { maxDimension: 2048, maxEncodedBytes: null }, documents: { nativePdf: false, maxPdfPages: null }, nativeQueuedInput: true, authMode: "browser",
    authRetryLabel: "Retry Codex check", authLinkLabel: "Open Codex sign-in", usageUnavailableMessage: "Codex usage and plan status have not been reported in this run.",
  },
  antigravity: {
    id: "antigravity", displayName: "Antigravity", modelLabel: "Antigravity model", chipLabel: "AG",
    capabilities: { auth: true, guard: true, attachments: true, history: true, archive: false, switch: false },
    executable: { command: "agy", overrideEnvironmentVariable: "NEMO_ANTIGRAVITY_PATH",
      userInstallDirectories: [".local/bin"], homebrewFallbacks: [], windowsNpmShim: false },
    guardProtocol: "antigravity", attachmentPolicy: "antigravity", archiveStrategy: null, archiveThresholdBytes: null,
    image: null, documents: { nativePdf: false, maxPdfPages: null }, nativeQueuedInput: false, authMode: null,
    usageUnavailableMessage: "Antigravity usage and plan status have not been reported in this run.",
  },
};

// Metadata registration does not enable a runtime; only providers with a complete adapter enter this list.
export const RUNTIME_PROVIDER_IDS = ["claude", "codex", "antigravity"] as const satisfies readonly Provider[];

export function providerMetadata(provider: unknown): ProviderMetadata | undefined {
  return typeof provider === "string" && Object.hasOwn(PROVIDER_METADATA, provider)
    ? PROVIDER_METADATA[provider as RegisteredProviderId]
    : undefined;
}

export function isRuntimeProvider(provider: unknown): provider is Provider {
  return typeof provider === "string" && (RUNTIME_PROVIDER_IDS as readonly string[]).includes(provider);
}

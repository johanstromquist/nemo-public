import type { RemoteIngressHandle } from "../remote-access.js";

export type PluginStatus = { state: "disabled" | "starting" | "reconnecting" | "connected" | "error"; detail?: string };

/** Supplies a first-party plugin with its isolated config namespace and core-owned capabilities. */
export interface NemoPluginContext {
  readonly pluginId: string;
  readonly config: { read(): Promise<unknown>; write(value: unknown): Promise<void>; namespace: { read(): Promise<unknown>; write(value: unknown): Promise<void> } };
  readonly transport: { remote_ingress?: RemoteIngressHandle };
  readonly ui: { settings_panel: { register(panel: SettingsPanelDescriptor): void } };
  readonly storage: { listRemoteDevices(): ReturnType<import("../store.js").AgentStore["listRemoteDevices"]>; saveRemoteDevice(device: { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; label: string }): void; revokeAllRemoteDevices(): number; disconnectRemoteDevices(): void };
  readonly dataDirectory: string;
  readonly audit: { emit(event: { eventType: string; outcome: string; detail?: string }): void };
}

/** Describes a compiled first-party plugin; modules are never loaded dynamically from disk or network. */
export interface NemoPlugin {
  readonly id: string;
  readonly capabilities?: { remote_ingress?: boolean; settings_panel?: SettingsPanelDescriptor };
  /** Receives only the bridge-token-protected enrollment route from the trusted overlay hub. */
  readonly remotePairing?: { handle(body: unknown): { status: number; body: unknown } };
  /** Handles allowlisted dashboard actions after the core has checked the local desktop session. */
  readonly localApi?: { handle(action: string, body?: unknown): Promise<{ status: number; body: unknown }> | { status: number; body: unknown } };
  readonly lifecycle: {
    start(ctx: NemoPluginContext): Promise<void>;
    /** Rebinds a long-lived transport to the listener created after remote access is enabled. */
    setRemoteIngress?(handle?: RemoteIngressHandle): Promise<void>;
    stop(): Promise<void>;
    status(): PluginStatus;
  };
}

export interface SettingsPanelDescriptor {
  readonly title: string;
  readonly statusLabel?: string;
  readonly actions?: readonly { id: string; label: string; endpoint: string }[];
}

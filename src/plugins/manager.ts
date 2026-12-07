import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { NemoPlugin, NemoPluginContext, PluginStatus } from "./types.js";
import type { RemoteIngressHandle } from "../remote-access.js";
import type { AgentStore } from "../store.js";

/** Verifies a bundled helper against its release-pinned SHA-256 digest and fails closed on any mismatch. */
export async function verifyBinarySha256(filename: string, expectedHex: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex)) throw new Error("Invalid expected SHA-256 digest.");
  const actual = createHash("sha256").update(await readFile(filename)).digest();
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("Plugin helper SHA-256 verification failed.");
}

/** Starts statically registered plugins, exposes namespaced config and capabilities, and stops started plugins in reverse order. */
export class PluginManager {
  private readonly started: NemoPlugin[] = [];
  private readonly contexts = new Map<string, NemoPluginContext>();
  private readonly settingsPanels = new Map<string, import("./types.js").SettingsPanelDescriptor>();
  constructor(private readonly dataDirectory: string, private readonly plugins: readonly NemoPlugin[],
    private readonly options: { remoteIngress?: RemoteIngressHandle; store?: Pick<AgentStore, "listRemoteDevices" | "saveRemoteDevice" | "revokeAllRemoteDevices">; disconnectRemoteDevices?: () => void; audit?: (pluginId: string, eventType: string, outcome: string, detail?: string) => void } = {}) {
    const ids = new Set<string>();
    for (const plugin of plugins) {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(plugin.id) || ids.has(plugin.id)) throw new Error("Invalid or duplicate plugin ID.");
      ids.add(plugin.id);
    }
  }

  hasCapability(capability: "remote_ingress"): boolean {
    return this.plugins.some(plugin => capability === "remote_ingress" && plugin.capabilities?.remote_ingress === true);
  }

  get remoteIngressPluginIds(): string[] { return this.plugins.filter(plugin => plugin.capabilities?.remote_ingress).map(plugin => plugin.id); }
  getSettingsPanels(): Array<{ pluginId: string; panel: import("./types.js").SettingsPanelDescriptor }> { return [...this.settingsPanels].map(([pluginId, panel]) => ({ pluginId, panel })); }
  handleRemotePair(body: unknown): { status: number; body: unknown } | undefined {
    for (const plugin of this.started) if (plugin.remotePairing) return plugin.remotePairing.handle(body);
    return undefined;
  }

  async startEnabled(enabledIds: readonly string[], remoteIngress?: RemoteIngressHandle): Promise<void> {
    for (const plugin of this.plugins) {
      if (!enabledIds.includes(plugin.id)) continue;
      if (this.contexts.has(plugin.id)) {
        if (plugin.lifecycle.setRemoteIngress) { await plugin.lifecycle.setRemoteIngress(remoteIngress); continue; }
        this.contexts.delete(plugin.id);
        this.started.splice(this.started.indexOf(plugin), 1);
        await plugin.lifecycle.stop();
      }
      await this.startOne(plugin, remoteIngress);
    }
  }

  async startAll(): Promise<void> {
    for (const plugin of this.plugins) {
      // Older ingress plugins are initialized only after the listener exists; configurable transports may opt into early local Settings initialization.
      if (plugin.capabilities?.remote_ingress && !plugin.lifecycle.setRemoteIngress) continue;
      if (!this.contexts.has(plugin.id)) await this.startOne(plugin);
    }
  }

  async stopRemoteIngress(): Promise<void> {
    for (const plugin of [...this.started]) {
      if (plugin.lifecycle.setRemoteIngress) { await plugin.lifecycle.setRemoteIngress(undefined); continue; }
      this.contexts.delete(plugin.id);
      this.started.splice(this.started.indexOf(plugin), 1);
      await plugin.lifecycle.stop();
    }
  }

  async callLocalApi(pluginId: string, action: string, body?: unknown): Promise<{ status: number; body: unknown } | undefined> {
    const plugin = this.plugins.find(candidate => candidate.id === pluginId);
    if (!plugin?.localApi) return undefined;
    if (!this.contexts.has(pluginId)) return { status: 503, body: { error: "Plugin is not initialized." } };
    return plugin.localApi.handle(action, body);
  }

  private async startOne(plugin: NemoPlugin, remoteIngress?: RemoteIngressHandle): Promise<void> {
      const directory = path.join(this.dataDirectory, "plugins", plugin.id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const configPath = path.join(directory, "config.json");
      const ingress = remoteIngress ?? this.options.remoteIngress;
      const readConfig = async (): Promise<unknown> => { try { return JSON.parse(await readFile(configPath, "utf8")) as unknown; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; } };
      const writeConfig = async (value: unknown): Promise<void> => { await writeFile(configPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); };
      const ctx: NemoPluginContext = {
        pluginId: plugin.id,
        config: { read: readConfig, write: writeConfig, namespace: { read: readConfig, write: writeConfig } },
        transport: plugin.capabilities?.remote_ingress && ingress ? { remote_ingress: ingress } : {},
        ui: { settings_panel: { register: panel => { this.settingsPanels.set(plugin.id, panel); } } },
        storage: {
          listRemoteDevices: () => this.options.store?.listRemoteDevices() ?? [],
          saveRemoteDevice: device => { if (!this.options.store) throw new Error("Plugin storage is unavailable."); this.options.store.saveRemoteDevice(device); },
          revokeAllRemoteDevices: () => this.options.store?.revokeAllRemoteDevices() ?? 0,
          disconnectRemoteDevices: () => this.options.disconnectRemoteDevices?.(),
        },
        dataDirectory: this.dataDirectory,
        audit: { emit: event => this.options.audit?.(plugin.id, event.eventType, event.outcome, event.detail) },
      };
      await plugin.lifecycle.start(ctx);
      this.contexts.set(plugin.id, ctx);
      if (plugin.capabilities?.settings_panel) this.settingsPanels.set(plugin.id, plugin.capabilities.settings_panel);
      this.started.push(plugin);
  }

  statuses(): Record<string, PluginStatus> { return Object.fromEntries(this.plugins.map(plugin => [plugin.id, plugin.lifecycle.status()])); }

  async stopAll(): Promise<void> {
    const errors: unknown[] = [];
    for (const plugin of this.started.splice(0).reverse()) try { await plugin.lifecycle.stop(); } catch (error) { errors.push(error); }
    this.contexts.clear();
    this.settingsPanels.clear();
    if (errors.length) throw new AggregateError(errors, "One or more Nemo plugins failed to stop cleanly.");
  }
}

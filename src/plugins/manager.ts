import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { NemoPlugin, NemoPluginContext, PluginStatus } from "./types.js";
import type { RemoteIngressHandle } from "../remote-access.js";

/** Verifies a bundled helper against its release-pinned SHA-256 digest and fails closed on any mismatch. */
export async function verifyBinarySha256(filename: string, expectedHex: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex)) throw new Error("Invalid expected SHA-256 digest.");
  const actual = createHash("sha256").update(await readFile(filename)).digest();
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("Plugin helper SHA-256 verification failed.");
}

/** Starts and stops only statically registered first-party plugins and isolates their config files. */
export class PluginManager {
  private readonly started: NemoPlugin[] = [];
  constructor(private readonly dataDirectory: string, private readonly plugins: readonly NemoPlugin[],
    private readonly options: { remoteIngress?: RemoteIngressHandle; audit?: (pluginId: string, eventType: string, outcome: string, detail?: string) => void } = {}) {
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

  async startEnabled(enabledIds: readonly string[], remoteIngress?: RemoteIngressHandle): Promise<void> {
    for (const plugin of this.plugins) {
      if (!enabledIds.includes(plugin.id)) continue;
      const directory = path.join(this.dataDirectory, "plugins", plugin.id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const configPath = path.join(directory, "config.json");
      const ctx: NemoPluginContext = {
        pluginId: plugin.id,
        config: {
          read: async () => { try { return JSON.parse(await readFile(configPath, "utf8")) as unknown; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; } },
          write: async value => { await writeFile(configPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); },
        },
        transport: plugin.capabilities?.remote_ingress && (remoteIngress ?? this.options.remoteIngress)
          ? { remote_ingress: remoteIngress ?? this.options.remoteIngress } : {},
        audit: { emit: event => this.options.audit?.(plugin.id, event.eventType, event.outcome, event.detail) },
      };
      await plugin.lifecycle.start(ctx);
      this.started.push(plugin);
    }
  }

  statuses(): Record<string, PluginStatus> { return Object.fromEntries(this.plugins.map(plugin => [plugin.id, plugin.lifecycle.status()])); }

  async stopAll(): Promise<void> {
    const errors: unknown[] = [];
    for (const plugin of this.started.splice(0).reverse()) try { await plugin.lifecycle.stop(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "One or more Nemo plugins failed to stop cleanly.");
  }
}

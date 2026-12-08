import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { spawnOwned, stopProcessTree } from "../../process.js";
import { verifyBinarySha256 } from "../manager.js";
import type { NemoPlugin, NemoPluginContext, PluginStatus } from "../types.js";
import { DesktopPairing, PairingError, type PairingRequest } from "./pairing.js";

const EXPECTED_HELPER_SHA256: Readonly<Record<string, string>> = {
  "darwin-arm64": "90c458f15288762cea42b61dff7ec1969314b3f121a1c55331fbb024322b5517",
  "darwin-amd64": "ec9c6856ff6902c3ae1c8496b7bf4a1eb56f46071d9c7a01a360aceddd475dfb",
  "windows-amd64": "72c51097c297e4612a57cfc384845ae83998ea947a833ecb3e0fbf8ec3f5a7a1",
};
const DEFAULT_CONTROL_URL = "https://hs.praxisnow.cc";
const DEFAULT_HUB_URL = "https://nemo.praxisnow.cc";
const DEFAULT_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export interface TailscalePluginOptions {
  helperPath?: string;
  expectedSha256?: string;
  spawn?: typeof spawnOwned;
  verify?: typeof verifyBinarySha256;
  stop?: typeof stopProcessTree;
  restartBackoffMs?: readonly number[];
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
}
interface TailscaleConfig { controlUrl: string; hubUrl: string; authKey?: string; installationId?: string; }

/** Registers Nemo's desktop-controlled Tailscale transport and pairing panel. */
export function createTailscalePlugin(options: TailscalePluginOptions = {}): NemoPlugin {
  let context: NemoPluginContext | undefined;
  let ingress: import("../../remote-access.js").RemoteIngressHandle | undefined;
  let child: ChildProcess | undefined;
  let status: PluginStatus = { state: "disabled" };
  let config: TailscaleConfig = { controlUrl: DEFAULT_CONTROL_URL, hubUrl: DEFAULT_HUB_URL };
  let pairing: DesktopPairing | undefined;
  let outputCarry = "";
  let helperGeneration = 0;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let restartAttempt = 0;

  const stateDirectory = (): string => path.join(context!.dataDirectory, "plugins", "tailscale", "tsnet-state");
  const persistConfig = async (): Promise<void> => { await context!.config.namespace.write(config); };

  const cancelRestart = (): void => {
    if (restartTimer) (options.clearTimeout ?? clearTimeout)(restartTimer);
    restartTimer = undefined;
    restartAttempt = 0;
  };

  const queueRestart = (generation: number): void => {
    if (generation !== helperGeneration || !context || !ingress || child || restartTimer) return;
    const delays = options.restartBackoffMs?.length ? options.restartBackoffMs : DEFAULT_RESTART_BACKOFF_MS;
    const delay = delays[Math.min(restartAttempt, delays.length - 1)];
    restartAttempt = Math.min(restartAttempt + 1, delays.length - 1);
    status = { state: "reconnecting" };
    restartTimer = (options.setTimeout ?? setTimeout)(() => {
      restartTimer = undefined;
      if (generation !== helperGeneration || !context || !ingress || child) return;
      void startHelper(true).catch(() => undefined);
    }, delay);
  };

  const stopHelper = async (): Promise<void> => {
    cancelRestart();
    helperGeneration++;
    const process = child;
    child = undefined;
    if (!process) { status = { state: "disabled" }; return; }
    process.stdin?.end();
    try { await (options.stop ?? stopProcessTree)(process); }
    catch (error) { status = { state: "error", detail: "Tailscale helper shutdown could not be confirmed." }; throw error; }
    status = { state: "disabled" };
  };

  const startHelper = async (restarting = false): Promise<void> => {
    if (!context || !ingress || child) return;
    if (!restarting) cancelRestart();
    const generation = ++helperGeneration;
    status = { state: restarting ? "reconnecting" : "starting" };
    try {
      const stateDir = stateDirectory();
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const arch = process.arch === "x64" ? "amd64" : process.arch;
      const goOs = process.platform === "win32" ? "windows" : process.platform;
      const key = `${goOs}-${arch}`;
      const expected = options.expectedSha256 ?? EXPECTED_HELPER_SHA256[key];
      if (!expected) throw new Error("No verified Tailscale helper is available for this platform.");
      const executable = options.helperPath ?? defaultHelperPath(key);
      await (options.verify ?? verifyBinarySha256)(executable, expected);
      if (generation !== helperGeneration || !context || !ingress) return;
      const minimalEnv: NodeJS.ProcessEnv = process.platform === "win32"
        ? { SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? "C:\\Windows", WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? "C:\\Windows" }
        : { HOME: path.dirname(context.dataDirectory) };
      const owned = (options.spawn ?? spawnOwned)({ executable, args: [], cwd: context.dataDirectory, env: minimalEnv });
      child = owned;
      outputCarry = "";
      const isCurrent = (): boolean => generation === helperGeneration && child === owned;
      owned.stdout?.setEncoding("utf8");
      owned.stderr?.resume(); // Provider diagnostics may contain credentials, so they are intentionally discarded.
      owned.stdout?.on("data", chunk => { if (isCurrent()) consumeStatusLines(String(chunk), restarting); });
      owned.once("error", () => { if (isCurrent()) { child = undefined; queueRestart(generation); } });
      owned.once("exit", () => { if (isCurrent()) { child = undefined; queueRestart(generation); } });
      const startup = { controlUrl: config.controlUrl, hostname: safeHostname(os.hostname()), stateDir,
        ...(config.authKey ? { authKey: config.authKey } : {}), bridgeUrl: ingress.url, bridgeToken: ingress.bridgeToken,
        allowedPeerTags: ["tag:nemo-hub"] };
      if (!owned.stdin?.write(`${JSON.stringify(startup)}\n`)) await new Promise<void>(resolve => owned.stdin?.once("drain", resolve));
    } catch (error) {
      if (generation !== helperGeneration) return;
      if (child) {
        const spawned = child;
        child = undefined;
        helperGeneration++;
        try { spawned.stdin?.end(); await (options.stop ?? stopProcessTree)(spawned); } catch { /* report the original launch failure */ }
      }
      status = { state: "error", detail: error instanceof Error ? error.message : "Tailscale helper failed to start." };
      throw error;
    }
  };

  const api = async (action: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    try {
      if (action === "config") return { status: 200, body: { controlUrl: config.controlUrl, hubUrl: config.hubUrl, stateDir: context ? stateDirectory() : "", status } };
      if (action === "configure") {
        if (!isRecord(body) || typeof body.controlUrl !== "string" || typeof body.hubUrl !== "string") return { status: 400, body: { error: "Control and hub URLs are required." } };
        const controlUrl = validateHttpsUrl(body.controlUrl);
        const hubUrl = validateHttpsUrl(body.hubUrl);
        const changedControl = controlUrl !== config.controlUrl;
        if (changedControl && body.confirmControlUrlChange !== true) return { status: 409, body: { error: "Changing the control server requires explicit confirmation." } };
        if (changedControl) {
          await stopHelper();
          await rm(stateDirectory(), { recursive: true, force: true });
          context!.storage.revokeAllRemoteDevices();
          context!.storage.disconnectRemoteDevices();
          pairing?.clear();
        }
        if (changedControl) { const { authKey: _oldAuthKey, ...withoutOldKey } = config; config = { ...withoutOldKey, controlUrl, hubUrl }; }
        else config = { ...config, controlUrl, hubUrl };
        await persistConfig();
        if (changedControl) context!.audit.emit({ eventType: "tailscale-control-changed", outcome: "success", detail: "state-cleared-devices-revoked" });
        if (ingress) await startHelper();
        return { status: 200, body: { controlUrl, hubUrl, status } };
      }
      if (action === "pair/start") {
        if (!pairing) return { status: 503, body: { error: "Pairing is unavailable." } };
        const result = pairing.start();
        context?.audit.emit({ eventType: "tailscale-pair-code", outcome: "success", detail: "five-minute-single-use" });
        return { status: 200, body: result };
      }
      if (action === "pair/pending") return { status: 200, body: { requests: pairing?.listPending() ?? [] } };
      if (action === "pair/approve" || action === "pair/reject") {
        if (!isRecord(body) || typeof body.deviceId !== "string") return { status: 400, body: { error: "Device ID is required." } };
        const changed = action.endsWith("approve") ? pairing?.approve(body.deviceId) : pairing?.reject(body.deviceId);
        if (changed) context?.audit.emit({ eventType: `tailscale-pair-${action.endsWith("approve") ? "approved" : "rejected"}`, outcome: "success" });
        return changed ? { status: 200, body: { ok: true } } : { status: 404, body: { error: "Pairing request is unavailable." } };
      }
      return { status: 404, body: { error: "Tailscale action was not found." } };
    } catch (error) {
      if (error instanceof PairingError) return { status: error.status, body: { error: error.message } };
      return { status: 400, body: { error: error instanceof Error ? error.message : "Tailscale request failed." } };
    }
  };

  const pairRequest = (body: unknown): { status: number; body: unknown } => {
    if (!pairing || !isRecord(body)) return { status: 503, body: { error: "Pairing is unavailable." } };
    const result = pairing.redeem(body as unknown as PairingRequest);
    context?.audit.emit({ eventType: "tailscale-pair-request", outcome: result.status === 202 ? "pending" : "rejected", detail: `http-${result.status}` });
    return result;
  };

  return {
    id: "tailscale",
    capabilities: { remote_ingress: true, settings_panel: { title: "Tailscale", statusLabel: "Secure remote access", actions: [
      { id: "pair-start", label: "Start device pairing", endpoint: "/api/remote/tailscale/pair/start" },
    ] } },
    remotePairing: { handle: pairRequest },
    localApi: { handle: api },
    lifecycle: {
      async start(ctx) {
        context = ctx;
        const saved = await ctx.config.namespace.read();
        config = normalizeConfig(saved);
        if (!config.installationId) { config.installationId = randomUUID(); await persistConfig(); }
        pairing = new DesktopPairing(config.installationId, device => ctx.storage.saveRemoteDevice(device));
        ctx.ui.settings_panel.register({ title: "Tailscale", statusLabel: "Secure remote access" });
        if (ctx.transport.remote_ingress) { ingress = ctx.transport.remote_ingress; await startHelper(); }
      },
      async setRemoteIngress(handle) {
        if (!handle) { ingress = undefined; pairing?.clear(); await stopHelper(); return; }
        ingress = handle;
        await startHelper();
      },
      async stop() { ingress = undefined; pairing?.clear(); await stopHelper(); context = undefined; pairing = undefined; },
      status: () => status,
    },
  };

  function consumeStatusLines(chunk: string, restarting: boolean): void {
    outputCarry += chunk;
    if (outputCarry.length > 32_768) { outputCarry = ""; status = { state: "error", detail: "Tailscale helper status exceeded its limit." }; return; }
    const lines = outputCarry.split("\n"); outputCarry = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const event = JSON.parse(line) as { type?: string; state?: string; error?: string };
        if (event.type !== "status") continue;
        if (event.state === "starting") status = { state: restarting ? "reconnecting" : "starting" };
        else if (event.state === "connected") { restartAttempt = 0; status = { state: "connected" }; }
        else if (event.state === "error") status = { state: "error", detail: event.error ?? "Tailscale helper reported an error." };
      } catch { status = { state: "error", detail: "Tailscale helper returned invalid status." }; }
    }
  }
}

function defaultHelperPath(platformKey: string): string {
  const suffix = platformKey.startsWith("windows-") ? ".exe" : "";
  return fileURLToPath(new URL(`../../helpers/nemo-tsnet-helper-${platformKey}${suffix}`, import.meta.url));
}
function normalizeConfig(value: unknown): TailscaleConfig {
  const config = isRecord(value) ? value : {};
  const controlUrl = config.controlUrl === undefined ? DEFAULT_CONTROL_URL : validateHttpsUrl(typeof config.controlUrl === "string" ? config.controlUrl : "");
  const hubUrl = config.hubUrl === undefined ? DEFAULT_HUB_URL : validateHttpsUrl(typeof config.hubUrl === "string" ? config.hubUrl : "");
  return { controlUrl, hubUrl,
    ...(typeof config.authKey === "string" && config.authKey ? { authKey: config.authKey } : {}),
    ...(typeof config.installationId === "string" && /^[0-9a-f-]{36}$/i.test(config.installationId) ? { installationId: config.installationId } : {}) };
}
function validateHttpsUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Tailscale URLs must be valid HTTPS URLs."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Tailscale URLs must be HTTPS origins without credentials, path, query, or fragment.");
  return url.origin;
}
function safeHostname(value: string): string { return `nemo-${value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "desktop"}`; }
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }

import { AgentNameInvalidError, DuplicateAgentNameError, DuplicateTeamNameError } from "./store.js";
import { canAssignRoleToAgent, defaultProviderForRole, modelForRole, resolveSpawnRole } from "./roles.js";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isWithinPath } from "./paths.js";
import { classifyArtifact } from "./artifacts.js";
import { AgentStoppedError, AgentWorkspaceChangeConflictError, type NemoRunner } from "./runner.js";
import { dashboardPage } from "./dashboard-page.js";
import { isAccent } from "./accent.js";
import { diffDashboardState, readDashboardState, type DashboardState } from "./dashboard-state.js";
import { redactSecretShaped } from "./provider/diagnostics.js";
import { MAX_MESSAGE_LENGTH } from "./message-limits.js";
import { fullModelId, setupConfirmationsMatch, setupRolesReady } from "./setup-wizard.js";
import { MAX_PDF_BYTES } from "./chat-attachments.js";
import type { Provider, RoleDefinition } from "./types.js";
import { providerMetadata, isRuntimeProvider, RUNTIME_PROVIDER_IDS } from "./provider/metadata.js";
import { AUTO_EFFORT, effortForRole } from "./roles.js";
import { EFFORT_LEVELS } from "./effort-levels.js";
import { openExternalUrl } from "./open-browser.js";
import { pickFolder } from "./pick-folder.js";
import { CodexGuardUnavailableError } from "./provider/codex-project-guard.js";
import { RemoteIngressListener, RemoteSessionAuth } from "./remote-access.js";
import type { WebAuthnAssertion } from "./webauthn.js";

const MAX_REQUEST_BYTES = 256 * 1024;
const SSE_KEEPALIVE_INTERVAL_MS = 25_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardIcons = new Map([
  ["/icons/nemo-helmet-16.png", "nemo-helmet-16.png"],
  ["/icons/nemo-helmet-32.png", "nemo-helmet-32.png"],
  ["/icons/nemo-helmet-header-1x.png", "nemo-helmet-header-1x.png"],
  ["/icons/nemo-helmet-header-2x.png", "nemo-helmet-header-2x.png"],
]);

class DashboardClientError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Serves the dashboard and its authenticated local HTTP API on loopback. */
export class NemoDashboard {
  private readonly server: Server;
  private readonly sessionToken = randomBytes(32).toString("base64url");
  private readonly pageNonce = randomBytes(18).toString("base64url");
  private readonly sockets = new Set<import("node:net").Socket>();
  private readonly stateSubscribers = new Set<(state: DashboardState, changedAgentId?: string) => void>();
  private unsubscribeStoreState: (() => void) | null = null;
  private unsubscribeModelCatalogs: (() => void) | null = null;
  private modelInfo: Awaited<ReturnType<NemoRunner["providerModelDisplayInfo"]>> | null = null;
  private modelInfoGeneration = -1;
  private modelInfoPromise: Promise<void> | null = null;
  private catalogGeneration = 0;
  private subscriptionGeneration = 0;
  private storeGeneration = 0;
  private projectedState: DashboardState | null = null;
  private projectedCatalogGeneration = -1;
  private projectedStoreGeneration = -1;
  private portValue: number | null = null;
  private setupFinishedThisRun = false;
  private startingControl = false;
  private codexBrowserOpened = false;
  private codexBrowserError: string | undefined;
  private remoteListener: RemoteIngressListener | null = null;

  constructor(private readonly runner: NemoRunner, private readonly portOverride?: number,
    private readonly startup?: { workspace: string; permissionProfile: "command" | "read-only"; prompt: string },
    private readonly externalUrlOpener: (url: string) => Promise<void> = openExternalUrl,
    private readonly folderPicker: () => Promise<string | null> = pickFolder,
    private readonly hubOriginProvider: () => Promise<string> = () => runner.remoteHubOrigin()) {
    this.server = createServer((request, response) => { void this.handle(request, response); });
    this.server.on("connection", socket => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.runner.setRemoteIngressShutdown(async () => { await this.remoteListener?.close(); this.remoteListener = null; });
  }

  /** Returns the loopback dashboard URL after the server has started. */
  get url(): string {
    if (this.portValue === null) throw new Error("Nemo dashboard has not started.");
    return `http://127.0.0.1:${this.portValue}/`;
  }

  /** Binds the dashboard to loopback, using NEMO_PORT when configured. */
  async start(): Promise<void> {
    if (this.server.listening) return;
    const requestedPort = this.portOverride ?? dashboardPortFromEnvironment();
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        this.server.off("error", onError);
        reject(error.code === "EADDRINUSE" && requestedPort !== 0
          ? new Error(`Nemo dashboard port ${requestedPort} is already in use.`)
          : error);
      };
      this.server.once("error", onError);
      this.server.listen(requestedPort, "127.0.0.1", () => { this.server.off("error", onError); resolve(); });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Nemo dashboard did not receive a TCP port.");
    this.portValue = address.port;
    if (this.runner.store.remoteAccessEnabled() && this.runner.hasRemoteIngressPlugin) await this.startRemoteIngress();
  }

  /** Closes connected clients and releases state subscriptions and the listener. */
  async close(): Promise<void> {
    await this.stopRemoteIngress();
    if (!this.server.listening) return;
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
    this.clearStateSubscriptions();
    this.portValue = null;
  }

  private async startRemoteIngress(): Promise<void> {
    if (this.remoteListener || !this.runner.store.remoteAccessEnabled()) return;
    if (!this.runner.hasRemoteIngressPlugin) throw new DashboardClientError(409, "No remote-ingress transport plugin is available.");
    const sessions = new RemoteSessionAuth(this.runner.store, this.hubOriginProvider);
    const listener = new RemoteIngressListener(this.runner.store, (request, response) => {
      const host = `127.0.0.1:${this.portValue}`;
      request.headers.host = host;
      request.headers.origin = `http://${host}`;
      request.headers["x-nemo-session"] = this.sessionToken;
      request.headers["x-nemo-remote-session"] = "true";
      void this.handle(request, response);
    }, body => this.runner.handleRemotePairing(body), sessions);
    this.remoteListener = listener;
    this.runner.setRemoteDeviceDisconnect(() => listener.revokeAllSessions());
    try {
      const handle = await listener.listen();
      await this.runner.startRemoteIngressPlugins(handle);
      this.runner.setRemoteIngressShutdown(async () => { await listener.close(); if (this.remoteListener === listener) this.remoteListener = null; });
    } catch (error) { await listener.close(); this.remoteListener = null; throw error; }
  }

  private async stopRemoteIngress(): Promise<void> {
    const listener = this.remoteListener;
    this.remoteListener = null;
    this.runner.setRemoteDeviceDisconnect(undefined);
    if (listener) await listener.close();
  }

  private stopRemoteIngressPluginsSafely(): void {
    void Promise.resolve().then(() => this.runner.stopRemoteIngressPlugins()).catch(() => {
      // Listener teardown and the persisted disabled state must not depend on a plugin's stop hook.
      this.runner.store.recordRemoteAudit({ eventType: "remote-plugin-stop-failed", method: "POST", pathname: "/api/remote/kill", outcome: "failure", detail: "plugin-stop-failed" });
      console.error("[nemo] Remote ingress plugin shutdown failed.");
    });
  }

  private subscribeState(listener: (state: DashboardState, changedAgentId?: string) => void): () => void {
    if (this.stateSubscribers.size === 0) {
      this.unsubscribeStoreState = this.runner.store.subscribe(changedAgentId => this.storeStateChanged(changedAgentId));
      this.unsubscribeModelCatalogs = this.runner.subscribeModelCatalogChanges(() => this.modelCatalogChanged());
    }
    this.stateSubscribers.add(listener);
    return () => {
      this.stateSubscribers.delete(listener);
      if (this.stateSubscribers.size === 0) this.clearStateSubscriptions();
    };
  }

  private clearStateSubscriptions(): void {
    this.unsubscribeStoreState?.();
    this.unsubscribeModelCatalogs?.();
    this.unsubscribeStoreState = null;
    this.unsubscribeModelCatalogs = null;
    this.subscriptionGeneration++;
    this.invalidateModelInfo();
    this.invalidateProjectedState();
  }

  private invalidateModelInfo(): void {
    this.catalogGeneration++;
    this.modelInfo = null;
    this.modelInfoGeneration = -1;
    this.modelInfoPromise = null;
  }

  private invalidateProjectedState(): void {
    this.projectedState = null;
    this.projectedCatalogGeneration = -1;
    this.projectedStoreGeneration = -1;
  }

  private storeStateChanged(changedAgentId?: string): void {
    this.storeGeneration++;
    this.invalidateProjectedState();
    if (this.modelInfo) this.publishSharedState(changedAgentId);
  }

  private modelCatalogChanged(): void {
    this.invalidateModelInfo();
    this.invalidateProjectedState();
    void this.refreshSharedModelInfo();
  }

  private async ensureModelInfo(): Promise<Awaited<ReturnType<NemoRunner["providerModelDisplayInfo"]>> | null> {
    const subscriptionGeneration = this.subscriptionGeneration;
    while (!this.modelInfo || this.modelInfoGeneration !== this.catalogGeneration) {
      if (subscriptionGeneration !== this.subscriptionGeneration || !this.stateSubscribers.size) return null;
      const generation = this.catalogGeneration;
      let pending = this.modelInfoPromise;
      if (!pending) {
        pending = this.runner.providerModelDisplayInfo().then(info => {
          if (generation === this.catalogGeneration && subscriptionGeneration === this.subscriptionGeneration && this.stateSubscribers.size) {
            this.modelInfo = info;
            this.modelInfoGeneration = generation;
          }
        });
        this.modelInfoPromise = pending;
      }
      try { await pending; }
      finally { if (this.modelInfoPromise === pending) this.modelInfoPromise = null; }
      if (subscriptionGeneration !== this.subscriptionGeneration || !this.stateSubscribers.size) return null;
    }
    return this.modelInfo;
  }

  private async refreshSharedModelInfo(): Promise<void> {
    const modelInfo = await this.ensureModelInfo();
    if (modelInfo && this.stateSubscribers.size) this.publishSharedState();
  }

  private readSharedState(): DashboardState {
    const modelInfo = this.modelInfo;
    if (!modelInfo) throw new Error("Dashboard state model metadata is not ready.");
    if (this.projectedState && this.projectedCatalogGeneration === this.modelInfoGeneration
      && this.projectedStoreGeneration === this.storeGeneration) return this.projectedState;
    const state = readDashboardState(this.runner.store, modelInfo.defaults, modelInfo.names, this.runner.dashboardLastErrors,
      this.runner.dashboardUsage, this.runner.dashboardPlans, this.runner.dashboardHealth, this.runner.dashboardRestartCard);
    this.projectedState = state;
    this.projectedCatalogGeneration = this.modelInfoGeneration;
    this.projectedStoreGeneration = this.storeGeneration;
    return state;
  }

  private publishSharedState(changedAgentId?: string): void {
    if (!this.stateSubscribers.size || !this.modelInfo) return;
    const state = this.readSharedState();
    for (const listener of this.stateSubscribers) {
      try { listener(state, changedAgentId); } catch {}
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.headers(response);
    try {
      if (!this.isLocalHost(request.headers.host)) { this.fail(response, 403, "Local dashboard host required."); return; }
      const url = new URL(request.url ?? "/", this.url);
      if (request.method === "GET" && url.pathname === "/") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.setHeader("X-Frame-Options", "DENY");
        response.setHeader("Content-Security-Policy", `default-src 'self'; script-src 'self' 'nonce-${this.pageNonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`);
        response.end(dashboardPage(this.sessionToken, this.pageNonce, request.headers["x-nemo-remote-session"] === "true", this.runner.store.getAccent())); return;
      }
      const icon = request.method === "GET" ? dashboardIcons.get(url.pathname) : undefined;
      if (icon) {
        const file = path.resolve(here, "../src/assets", icon);
        const info = await stat(file).catch(() => null);
        if (!info?.isFile()) { this.fail(response, 404, "Dashboard icon was not found."); return; }
        response.setHeader("Content-Type", "image/png");
        response.setHeader("Cache-Control", "public, max-age=3600");
        createReadStream(file).on("error", error => response.destroy(error)).pipe(response); return;
      }
      if (request.method === "GET" && url.pathname === "/dashboard.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "dashboard-client.js"))); return;
      }
      if (request.method === "GET" && (url.pathname === "/accent.js" || url.pathname === "/helmet-mark.js")) {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, url.pathname.slice(1)))); return;
      }
      if (request.method === "GET" && url.pathname === "/dashboard-settings.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "dashboard-settings.js"))); return;
      }
      // Static module with the effort ladder, shared with the settings panel's cap choices.
      if (request.method === "GET" && url.pathname === "/effort-levels.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "effort-levels.js"))); return;
      }
      // Static module imported by the dashboard's tree context menu; no behaviour beyond serving the compiled file.
      if (request.method === "GET" && url.pathname === "/dashboard-context-menu.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "dashboard-context-menu.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/composer-drafts.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "composer-drafts.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/conversation-timeline.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "conversation-timeline.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/markdown.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "markdown.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/harness.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "harness.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/provider/metadata.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "provider", "metadata.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/model-display.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "model-display.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/model-viewer.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "model-viewer.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/setup-wizard.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "setup-wizard.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/dashboard-model-options.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "dashboard-model-options.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/dashboard-restart-card.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "dashboard-restart-card.js"))); return;
      }
      if (request.method === "GET" && url.pathname === "/roles.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(await readFile(path.join(here, "roles.js"))); return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/vendor/three/")) { await this.serveThreeModule(url.pathname, response); return; }
      // GET /api/state returns the current agent, role, usage, plan, and diagnostic projection.
      if (request.method === "GET" && url.pathname === "/api/remote/status") {
        if (!this.isLocalHost(request.headers.host)) { this.fail(response, 403, "Local dashboard host required."); return; }
        this.json(response, 200, { enabled: this.runner.store.remoteAccessEnabled(), listening: Boolean(this.remoteListener),
          devices: this.runner.store.listRemoteDevices().map(({ publicKey: _key, ...device }) => device), sessions: this.remoteListener?.activeSessions() ?? [] }); return;
      }
      // Paired devices may poll pending requests only for their own authenticated OIDC owner; all desktop-wide pairing administration remains local-only.
      if (request.method === "GET" && url.pathname === "/api/remote/pair/pending") {
        const deviceId = request.headers["x-nemo-remote-device-id"];
        const ownerSub = request.headers["x-nemo-remote-owner-sub"];
        const device = typeof deviceId === "string" ? this.runner.store.getRemoteDevice(deviceId) : undefined;
        if (request.headers["x-nemo-remote-session"] !== "true" || typeof ownerSub !== "string" || !device || device.ownerSub !== ownerSub) {
          this.fail(response, 403, "This route requires a paired device for the matching owner."); return;
        }
        const result = await this.runner.callPluginLocalApi("tailscale", "pair/pending");
        const resultBody = result?.body && typeof result.body === "object" ? result.body as { requests?: unknown } : undefined;
        if (result?.status !== 200 || !Array.isArray(resultBody?.requests)) {
          this.json(response, result?.status ?? 404, resultBody ?? { error: "Tailscale plugin is unavailable." }); return;
        }
        const requests = resultBody.requests.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
          .filter(item => item.ownerSub === ownerSub && typeof item.deviceId === "string" && typeof item.label === "string" && typeof item.sas === "string")
          .map(({ deviceId: pendingDeviceId, label, sas }) => ({ deviceId: pendingDeviceId, label, sas }));
        this.json(response, 200, { requests }); return;
      }
      // GET /api/remote/tailscale* exposes connection settings and approval requests only to the loopback desktop.
      if (request.method === "GET" && (url.pathname === "/api/remote/tailscale" || url.pathname === "/api/remote/tailscale/pair/pending")) {
        if (!this.isLocalHost(request.headers.host)) { this.fail(response, 403, "Local dashboard host required."); return; }
        const action = url.pathname.endsWith("/pending") ? "pair/pending" : "config";
        const result = await this.runner.callPluginLocalApi("tailscale", action);
        this.json(response, result?.status ?? 404, result?.body ?? { error: "Tailscale plugin is unavailable." }); return;
      }
      if (request.method === "GET" && url.pathname === "/api/state") {
        const modelInfo = await this.runner.providerModelDisplayInfo();
        this.json(response, 200, readDashboardState(this.runner.store, modelInfo.defaults, modelInfo.names, this.runner.dashboardLastErrors,
          this.runner.dashboardUsage, this.runner.dashboardPlans, this.runner.dashboardHealth, this.runner.dashboardRestartCard)); return;
      }
      // GET /api/setup returns provider readiness, saved project root, and wizard visibility state.
      if (request.method === "GET" && url.pathname === "/api/setup") {
        const setup = await this.runner.setupStatus();
        const needsControl = Boolean(this.startup && !this.runner.store.getMaster());
        const projectRoot = this.runner.store.getProjectRoot() ?? this.runner.store.getMaster()?.workspace ?? "";
        this.json(response, 200, { ...setup, projectRoot, needsControl, shouldOpen: needsControl || (!this.setupFinishedThisRun && setup.modelsUnset) }); return;
      }
      // GET /api/setup/codex-login reports Codex login status without exposing credentials.
      if (request.method === "GET" && url.pathname === "/api/setup/codex-login") {
        this.json(response, 200, { ...this.runner.codexLoginState(), browserOpened: this.codexBrowserOpened,
          ...(this.codexBrowserError ? { browserError: this.codexBrowserError } : {}) }); return;
      }
      // GET /api/models/:provider returns that runtime's cached catalog.
      const models = /^\/api\/models\/([a-z]+)$/.exec(url.pathname);
      if (request.method === "GET" && models) {
        if (!isRuntimeProvider(models[1])) { this.fail(response, 404, "Provider model catalog was not found."); return; }
        this.json(response, 200, await this.runner.listProviderModels(models[1])); return;
      }
      // GET /api/agents/:id/talk returns one native-history page. Cursor continuation may return an empty page.
      const conversation = /^\/api\/agents\/([^/]+)\/talk$/.exec(url.pathname);
      if (request.method === "GET" && conversation) {
        const agentId = decodeURIComponent(conversation[1]!);
        if (!this.runner.store.getAgent(agentId)) { this.fail(response, 404, "Nemo agent was not found."); return; }
        const cursor = url.searchParams.get("cursor");
        let page;
        try { page = await this.runner.conversationHistoryPage(agentId, cursor); }
        catch (error) {
          if (error instanceof Error && /cursor is invalid|cursor no longer matches/i.test(error.message)) { throw new DashboardClientError(400, error.message); }
          if (error instanceof Error && /Native transcript history is unavailable for this existing chat/.test(error.message)) {
            throw new DashboardClientError(409, error.message);
          }
          throw error;
        }
        this.json(response, 200, { agentId, ...page }); return;
      }
      // GET /events streams an initial state snapshot followed by scoped dashboard patches.
      if (request.method === "GET" && url.pathname === "/events") { await this.streamState(request, response); return; }
      // GET /api/artifacts/:id serves only files recorded in Nemo's artefact library.
      if (request.method === "GET" && url.pathname.startsWith("/api/artifacts/")) {
        await this.serveArtifact(url.pathname, response); return;
      }
      const attachmentMatch = /^\/api\/chat-attachments\/([0-9a-f-]{36})$/i.exec(url.pathname);
      if (request.method === "GET" && attachmentMatch) {
        if (!this.authorizedAttachmentRead(request)) { this.fail(response, 403, "Dashboard session check failed."); return; }
        await this.serveChatAttachment(attachmentMatch[1]!, response); return;
      }
      const upload = /^\/api\/agents\/([^/]+)\/attachments$/.exec(url.pathname);
      if (request.method === "POST" && upload) {
        if (!this.authorizedMutation(request)) { this.fail(response, 403, "Dashboard session check failed."); return; }
        const agentId = decodeURIComponent(upload[1]!);
        if (!this.runner.store.getAgent(agentId)) { this.fail(response, 404, "Nemo agent was not found."); return; }
        const encodedName = request.headers["x-nemo-filename"];
        let name = "";
        try { name = decodeURIComponent(typeof encodedName === "string" ? encodedName : ""); }
        catch { throw new DashboardClientError(400, "Attachment filename is invalid."); }
        const bytes = await readBinaryBody(request, MAX_PDF_BYTES);
        try { this.json(response, 201, { attachment: await this.runner.stageChatAttachment(agentId, name, bytes) }); }
        catch (error) { throw new DashboardClientError(400, safeDashboardFailure(error)); }
        return;
      }
      // Every POST requires the same-origin dashboard session token before parsing its body.
      if (request.method === "POST") {
        if (!this.authorizedMutation(request)) { this.fail(response, 403, "Dashboard session check failed."); return; }
        const body = await readJsonBody(request, url.pathname === "/api/remote/pair/start");
        // These mutation routes inherit the same-origin session check; only the core passkey approval routes are remote exceptions.
        // POST /api/remote/tailscale/config and /pair/* require the local dashboard session.
        const tailscaleRoutes: Record<string, string> = {
          "/api/remote/tailscale/config": "configure", "/api/remote/tailscale/pair/start": "pair/start",
          "/api/remote/pair/start": "pair/start",
          "/api/remote/tailscale/pair/approve": "pair/approve", "/api/remote/tailscale/pair/reject": "pair/reject",
        };
        const tailscaleAction = tailscaleRoutes[url.pathname];
        if (tailscaleAction) {
          const result = await this.runner.callPluginLocalApi("tailscale", tailscaleAction, body);
          if (tailscaleAction === "pair/approve" && result?.status === 200) {
            this.runner.store.recordRemoteAudit({ deviceId: "local-desktop", eventType: "device-approved", method: "POST", pathname: url.pathname, outcome: "success" });
          }
          this.json(response, result?.status ?? 404, result?.body ?? { error: "Tailscale plugin is unavailable." }); return;
        }
        if (url.pathname === "/api/remote/pair/approve/challenge" || url.pathname === "/api/remote/pair/approve") {
          if (request.headers["x-nemo-remote-session"] !== "true") { this.fail(response, 403, "This route requires a paired remote device."); return; }
          const approvingDeviceId = request.headers["x-nemo-remote-device-id"];
          const newDeviceId = body.new_device_id;
          if (typeof approvingDeviceId !== "string" || typeof newDeviceId !== "string") { this.fail(response, 400, "Approving and new device IDs are required."); return; }
          const pendingResponse = await this.runner.callPluginLocalApi("tailscale", "pair/pending");
          const requests = pendingResponse?.body && typeof pendingResponse.body === "object" && Array.isArray((pendingResponse.body as { requests?: unknown }).requests)
            ? (pendingResponse.body as { requests: Array<{ deviceId?: unknown; ownerSub?: unknown }> }).requests : [];
          const pending = requests.find(item => item.deviceId === newDeviceId);
          if (!pending || typeof pending.ownerSub !== "string") { this.fail(response, 404, "The pending device request was not found."); return; }
          const approver = this.runner.store.getRemoteDevice(approvingDeviceId);
          if (!approver || approver.ownerSub !== pending.ownerSub) { this.fail(response, 403, "The pending device belongs to a different owner."); return; }
          if (url.pathname.endsWith("/challenge")) {
            const result = this.remoteListener?.issuePairApprovalChallenge(approvingDeviceId, newDeviceId, pending.ownerSub);
            if (!result) { this.fail(response, 503, "Remote session approval is unavailable."); return; }
            if (!result.ok) { this.fail(response, result.status, result.reason); return; }
            this.runner.store.recordRemoteAudit({ deviceId: approvingDeviceId, ownerSub: approver.ownerSub, eventType: "device-approval-challenge", method: "POST", pathname: url.pathname, outcome: "success" });
            const rpId = new URL(await this.hubOriginProvider()).hostname;
            this.json(response, 200, { challengeId: result.challengeId, publicKey: { challenge: result.challenge, rpId,
              userVerification: "required", allowCredentials: [{ type: "public-key", id: result.credentialId }] } }); return;
          }
          if (typeof body.challengeId !== "string" || typeof body.credential_id !== "string" || typeof body.authenticatorData !== "string"
            || typeof body.clientDataJSON !== "string" || typeof body.signature !== "string") { this.fail(response, 400, "A WebAuthn assertion is required."); return; }
          const assertion: WebAuthnAssertion = { credentialId: body.credential_id, authenticatorData: body.authenticatorData, clientDataJSON: body.clientDataJSON, signature: body.signature };
          const verified = await this.remoteListener?.approvePairedDevice(approvingDeviceId, newDeviceId, pending.ownerSub, body.challengeId, assertion);
          if (!verified) { this.fail(response, 503, "Remote session approval is unavailable."); return; }
          if (!verified.ok) { this.fail(response, verified.status, verified.reason); return; }
          const approved = await this.runner.callPluginLocalApi("tailscale", "pair/approve", { deviceId: newDeviceId });
          this.runner.store.recordRemoteAudit({ deviceId: approvingDeviceId, ownerSub: approver.ownerSub, eventType: "device-approved", method: "POST", pathname: url.pathname, outcome: approved?.status === 200 ? "success" : "failure" });
          this.json(response, approved?.status ?? 404, approved?.body ?? { error: "Tailscale plugin is unavailable." }); return;
        }
        if (url.pathname === "/api/remote/enable") {
          this.runner.store.setRemoteAccessEnabled(true);
          try { await this.startRemoteIngress(); } catch (error) { this.runner.store.setRemoteAccessEnabled(false); throw error; }
          this.runner.store.recordRemoteAudit({ eventType: "remote-enable", method: "POST", pathname: url.pathname, outcome: "success" });
          this.json(response, 200, { enabled: true, listening: Boolean(this.remoteListener) }); return;
        }
        if (url.pathname === "/api/remote/disable" || url.pathname === "/api/remote/kill") {
          this.runner.store.setRemoteAccessEnabled(false);
          await this.stopRemoteIngress();
          this.runner.store.recordRemoteAudit({ eventType: url.pathname.endsWith("kill") ? "remote-kill" : "remote-disable", method: "POST", pathname: url.pathname, outcome: "success" });
          this.stopRemoteIngressPluginsSafely();
          this.json(response, 200, { enabled: false }); return;
        }
        // POST /api/pick-folder opens the native picker and returns null when canceled.
        if (url.pathname === "/api/pick-folder") {
          try { this.json(response, 200, { workspace: await this.folderPicker() }); }
          catch { throw new DashboardClientError(500, "The folder picker could not be opened."); }
          return;
        }
        // POST /api/setup/codex-login starts the provider's interactive login flow.
        if (url.pathname === "/api/setup/codex-login") {
          const login = await this.runner.startCodexLogin();
          this.codexBrowserOpened = false; this.codexBrowserError = undefined;
          if (login.authUrl) {
            try { await this.externalUrlOpener(login.authUrl); this.codexBrowserOpened = true; }
            catch (error) { this.codexBrowserError = error instanceof Error ? error.message : "The sign-in page could not be opened."; }
          }
          this.json(response, 200, { ...login, browserOpened: this.codexBrowserOpened,
            ...(this.codexBrowserError ? { browserError: this.codexBrowserError } : {}) }); return;
        }
        // POST /api/setup/project-root saves an existing canonical directory as the new-agent default.
        if (url.pathname === "/api/setup/project-root") {
          if (typeof body.projectRoot !== "string" || !body.projectRoot.trim()) { this.fail(response, 400, "Project root is required."); return; }
          const resolved = await realpath(path.resolve(body.projectRoot.trim())).catch(() => null);
          const info = resolved ? await stat(resolved).catch(() => null) : null;
          if (!resolved || !info?.isDirectory()) { this.fail(response, 400, "Project root must be an existing directory."); return; }
          this.runner.store.setProjectRoot(resolved);
          this.json(response, 200, { projectRoot: resolved }); return;
        }
        // POST /api/agents/:id/workspace changes an idle seat's workspace and starts its next turn fresh.
        const workspaceChange = /^\/api\/agents\/([^/]+)\/workspace$/.exec(url.pathname);
        if (workspaceChange) {
          if (typeof body.workspace !== "string" || !body.workspace.trim()) { this.fail(response, 400, "Workspace path is required."); return; }
          const agentId = decodeURIComponent(workspaceChange[1]!);
          const current = this.runner.store.getAgent(agentId);
          if (!current) { this.fail(response, 404, "Nemo agent was not found."); return; }
          if (current.status === "working") { this.fail(response, 409, "Stop the agent's current turn first"); return; }
          if (current.status !== "idle") { this.fail(response, 409, "Only an idle agent can change workspace."); return; }
          const resolved = await realpath(path.resolve(body.workspace.trim())).catch(() => null);
          const info = resolved ? await stat(resolved).catch(() => null) : null;
          if (!resolved || !info?.isDirectory()) { this.fail(response, 400, "Workspace must be an existing directory."); return; }
          try {
            const updated = await this.runner.changeAgentWorkspace(agentId, resolved);
            this.json(response, 200, { workspace: updated.workspace, reportedModel: updated.reportedModel });
          }
          catch (error) {
            if (error instanceof AgentWorkspaceChangeConflictError) { this.fail(response, 409, error.message); return; }
            if (error instanceof CodexGuardUnavailableError) { this.fail(response, 400, error.message); return; }
            throw error;
          }
          return;
        }
        // POST /api/setup/finish validates current signed-in model choices before starting a missing master.
        if (url.pathname === "/api/setup/finish") {
          const needsControl = Boolean(this.startup && !this.runner.store.getMaster());
          if (needsControl && this.startingControl) { this.fail(response, 409, "Nemo Control is already starting."); return; }
          if (needsControl) this.startingControl = true;
          try {
            const setup = await this.runner.setupStatus();
            const projectRoot = this.runner.store.getProjectRoot() ?? this.runner.store.getMaster()?.workspace;
            if (!projectRoot || !setupRolesReady(setup.roles, setup.providers)
              || !setupConfirmationsMatch(setup.roles, setup.providers, body.confirmedChoices)) {
              this.fail(response, 400, "Confirm the current model for every signed-in provider and the default harness for every role before finishing setup."); return;
            }
            if (needsControl) {
              const role = setup.roles.find(item => item.key === "nemo-control")!;
              const provider = defaultProviderForRole(role);
              const status = provider && setup.providers[provider];
              if (!provider || !status || !status.installed || status.signedIn !== true || !modelForRole(provider, role)) {
                this.fail(response, 400, "Choose a default model from a signed-in provider for Nemo Control."); return;
              }
              await this.runner.startMaster(provider, projectRoot, this.startup!.prompt, this.startup!.permissionProfile);
            }
            this.setupFinishedThisRun = true;
            this.json(response, 200, { finished: true }); return;
          } finally {
            if (needsControl) this.startingControl = false;
          }
        }
        // POST /api/settings/accent {"accent": tone} saves the dashboard accent in app settings, so every window, browser profile and restart shows it. 400 for a tone that is not offered.
        if (url.pathname === "/api/settings/accent") {
          if (!isAccent(body.accent)) { this.fail(response, 400, "Accent is not supported."); return; }
          this.runner.store.setAccent(body.accent);
          this.json(response, 200, { accent: this.runner.store.getAccent() }); return;
        }
        // POST /api/providers/:provider/available clears a provider's usage-limit hold so agent messages resume; "cleared" is false when none was in force.
        const available = /^\/api\/providers\/([^/]+)\/available$/.exec(url.pathname);
        if (available) {
          const provider = decodeURIComponent(available[1]!);
          if (!(RUNTIME_PROVIDER_IDS as readonly string[]).includes(provider)) { this.fail(response, 400, "Provider is not supported."); return; }
          this.json(response, 200, { cleared: this.runner.markProviderAvailable(provider as Provider) }); return;
        }
        // POST /api/teams creates an unassigned team and returns 409 if the name is taken.
        if (url.pathname === "/api/teams") {
          if (typeof body.name !== "string" || !body.name.trim()) { this.fail(response, 400, "Team name is required."); return; }
          this.json(response, 201, this.runner.createDashboardTeam(body.name)); return;
        }
        // POST /api/settings/effort-cap stores the installation-wide maximum for agent-selected effort; null removes it. The cap is unset by default.
        if (url.pathname === "/api/settings/effort-cap") {
          if (body.effortCap !== null && (typeof body.effortCap !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(body.effortCap))) {
            this.fail(response, 400, "Effort cap must be No cap or a supported level."); return;
          }
          this.runner.store.setGlobalEffortCap(body.effortCap as string | null);
          this.json(response, 200, { effortCap: this.runner.store.getGlobalEffortCap() }); return;
        }
        // POST /api/roles creates one custom worker role from its model and instruction settings.
        if (url.pathname === "/api/roles") {
          const role = roleInput(body);
          if (!role.key || !role.name) { this.fail(response, 400, "Custom role name is required."); return; }
          const previous = this.runner.store.getRoleDefinition(role.key);
          const { effortCapSpecified: _effortCapSpecified, ...roleValues } = role;
          const mergedRole = previous ? { ...roleValues, providerModels: { ...previous.providerModels, ...role.providerModels }, providerEfforts: { ...previous.providerEfforts, ...role.providerEfforts } } : roleValues;
          await validateRoleEfforts(this.runner, mergedRole, role.key);
          const effortResets = await roleModelEffortFallbacks(this.runner, mergedRole, previous);
          const saved = this.runner.store.saveCustomRole(mergedRole, effortResets);
          this.json(response, 201, saved); return;
        }
        // POST /api/roles/:key updates a custom role or an editable built-in role.
        const roleMatch = /^\/api\/roles\/([a-z0-9-]+)$/.exec(url.pathname);
        if (roleMatch) {
          const current = this.runner.store.getRoleDefinition(roleMatch[1]!);
          if (!current) { this.fail(response, 404, "Role was not found."); return; }
          const values = roleInput(body);
          await validateRoleEfforts(this.runner, values, current.key);
          const savedValues = { ...values, key: current.key, providerModels: { ...current.providerModels, ...values.providerModels }, providerEfforts: { ...current.providerEfforts, ...values.providerEfforts } };
          const effortResets = await roleModelEffortFallbacks(this.runner, savedValues, current);
          // A save that omits effortCap leaves the role's cap as it was; null clears it.
          const { effortCapSpecified: _effortCapSpecified, ...roleValues } = values;
          const saved = current.kind === "custom-worker"
            ? this.runner.store.saveCustomRole({ ...roleValues, key: current.key, name: values.name || current.name,
              effortCap: values.effortCapSpecified ? values.effortCap : current.effortCap ?? null }, effortResets)
            : this.runner.store.updateBuiltinRole({ key: current.key, claudeModel: values.claudeModel, codexModel: values.codexModel,
              claudeEffort: values.claudeEffort, codexEffort: values.codexEffort, providerModels: savedValues.providerModels,
              providerEfforts: savedValues.providerEfforts, instructions: values.instructions,
              effortCap: values.effortCapSpecified ? values.effortCap : current.effortCap ?? null,
              ...(values.defaultProvider ? { defaultProvider: values.defaultProvider } : {}) }, effortResets);
          this.json(response, 200, saved); return;
        }
        // POST /api/agents creates a lead or worker and submits its required initial task.
        if (url.pathname === "/api/agents") {
          const { name, provider, role, model, teamRole, teamId, workspace, prompt } = body;
          const defaultWorkspace = this.runner.store.getProjectRoot() ?? this.runner.store.getMaster()?.workspace;
          const selectedWorkspace = workspace === undefined ? defaultWorkspace : workspace;
          if (typeof name !== "string" || !name.trim() || (provider !== undefined && !isRuntimeProvider(provider))
            || (role !== undefined && typeof role !== "string") || (model !== undefined && typeof model !== "string")
            || (teamRole !== undefined && teamRole !== "lead" && teamRole !== "worker")
            || typeof teamId !== "string" || !teamId || typeof selectedWorkspace !== "string" || !selectedWorkspace.trim()
            || typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_MESSAGE_LENGTH || name.length > 200) {
            this.fail(response, 400, "Agent name, team, workspace and initial task are required. Provider override, role and model must be valid if supplied."); return;
          }
          if (role === undefined && model === undefined) { this.fail(response, 400, "Set a role or model to spawn an agent."); return; }
          let selection: ReturnType<typeof resolveSpawnRole>;
          try { selection = resolveSpawnRole(provider, { role, model, teamRole }, this.runner.store.listRoleDefinitions()); }
          catch (error) { this.fail(response, 400, error instanceof Error ? error.message : "Choose a valid agent role and model."); return; }
          if (!this.runner.store.getTeam(teamId)) { this.fail(response, 404, "Team was not found."); return; }
          const agent = await this.runner.spawnDashboardAgent({ name, teamId, workspace: selectedWorkspace, prompt, ...(provider ? { provider } : {}),
            ...(typeof role === "string" ? { role } : {}), ...(typeof model === "string" ? { model } : {}),
            ...(teamRole === "lead" || teamRole === "worker" ? { teamRole } : {}) }, selection);
          this.json(response, 201, agent); return;
        }
        // A harness and model change use the same verified stop/start and rollback as MCP.
        const runtimeSwitch = /^\/api\/agents\/([^/]+)\/runtime$/.exec(url.pathname);
        if (runtimeSwitch) {
          if (!isRuntimeProvider(body.provider) ||
            (body.model !== null && (typeof body.model !== "string" || !body.model.trim() || body.model.length > 200))) {
            this.fail(response, 400, "Choose a harness and model."); return;
          }
          this.json(response, 200, await this.runner.changeAgentRuntime(decodeURIComponent(runtimeSwitch[1]!),
            body.provider, false, typeof body.model === "string" ? body.model.trim() : null));
          return;
        }
        // POST /api/agents/:id/preferences saves role/model choices and applies the next eligible model.
        const preferences = /^\/api\/agents\/([^/]+)\/preferences$/.exec(url.pathname);
        if (preferences) {
          if ((body.assignedRole !== undefined && typeof body.assignedRole !== "string")
            || (body.model !== undefined && body.model !== null && (typeof body.model !== "string" || !body.model.trim() || body.model.length > 200))
            || (body.effort !== undefined && body.effort !== null && (typeof body.effort !== "string" || body.effort.length > 40))
            || (body.assignedRole === undefined && body.model === undefined && body.effort === undefined)) {
            this.fail(response, 400, "Choose a role, model or effort preference."); return;
          }
          const agentId = decodeURIComponent(preferences[1]!);
          const current = this.runner.store.getAgent(agentId);
          if (!current) { this.fail(response, 404, "Nemo agent was not found."); return; }
          if (typeof body.assignedRole === "string" && !canAssignRoleToAgent(current.role, this.runner.store.getRoleDefinition(body.assignedRole))) {
            this.fail(response, 400, "The selected role is not available for this agent position."); return;
          }
          const targetRole = this.runner.store.getRoleDefinition(typeof body.assignedRole === "string" ? body.assignedRole : current.assignedRole)!;
          const effectiveModel = body.model === null ? modelForRole(current.provider, targetRole)
            : typeof body.model === "string" ? body.model
              : body.assignedRole !== undefined && !current.modelOverride ? modelForRole(current.provider, targetRole) : current.model;
          let selectedEffort: string | null | undefined = body.effort === null ? null
            : typeof body.effort === "string" ? body.effort.trim() : undefined;
          const modelChangeRequested = body.model !== undefined || (body.assignedRole !== undefined
            && body.assignedRole !== current.assignedRole && !current.modelOverride);
          if (selectedEffort === undefined && current.effortOverride && current.effort && modelChangeRequested) {
            const currentRole = this.runner.store.getRoleDefinition(current.assignedRole)!;
            const previousModel = current.modelOverride ? current.model : modelForRole(current.provider, currentRole);
            const modelChanged = await effectiveModelsDiffer(this.runner, current.provider, previousModel, effectiveModel);
            if (modelChanged) {
              if (await supportsEffort(this.runner, current.provider, effectiveModel, current.effort)) selectedEffort = current.effort;
              else {
                const inherited = effortForRole(current.provider, targetRole) ?? "";
                selectedEffort = inherited && !await supportsEffort(this.runner, current.provider, effectiveModel, inherited) ? "" : null;
              }
            }
          }
          if (selectedEffort) await validateEffort(this.runner, current.provider, effectiveModel, selectedEffort);
          else if (selectedEffort !== "" && (body.model !== undefined || body.effort === null || (!current.effortOverride && body.assignedRole !== undefined))) {
            const inherited = effortForRole(current.provider, targetRole) ?? "";
            if (inherited && !await supportsEffort(this.runner, current.provider, effectiveModel, inherited)) selectedEffort = "";
          }
          const agent = await this.runner.updateAgentPreferences(agentId, {
            ...(typeof body.assignedRole === "string" ? { assignedRole: body.assignedRole } : {}),
            ...(body.model === null || typeof body.model === "string" ? { model: body.model } : {}),
            ...(selectedEffort !== undefined ? { effort: selectedEffort } : {}),
          });
          this.json(response, 200, agent); return;
        }
        // POST /api/agents/:id/startup-turn sets one seat's "Startup turn on restart" with {"enabled": true|false|null}; null clears it so the seat uses its role's setting. Answers 400 for another value and 404 for an unknown seat.
        const seatStartup = /^\/api\/agents\/([^/]+)\/startup-turn$/.exec(url.pathname);
        if (seatStartup) {
          if (body.enabled !== true && body.enabled !== false && body.enabled !== null) { this.fail(response, 400, "Startup turn must be on, off or inherited."); return; }
          const agentId = decodeURIComponent(seatStartup[1]!);
          if (!this.runner.store.getAgent(agentId)) { this.fail(response, 404, "Nemo agent was not found."); return; }
          this.json(response, 200, this.runner.store.setAgentStartupTurn(agentId, body.enabled)); return;
        }
        // POST /api/roles/:key/startup-turn sets a role's default "Startup turn on restart" with {"enabled": true|false}. Answers 400 for another value and 404 for an unknown role.
        const roleStartup = /^\/api\/roles\/([a-z0-9-]+)\/startup-turn$/.exec(url.pathname);
        if (roleStartup) {
          if (typeof body.enabled !== "boolean") { this.fail(response, 400, "Startup turn must be on or off."); return; }
          if (!this.runner.store.getRoleDefinition(roleStartup[1]!)) { this.fail(response, 404, "Role was not found."); return; }
          this.json(response, 200, this.runner.store.setRoleStartupTurn(roleStartup[1]!, body.enabled)); return;
        }
        // POST /api/agents/:id/talk submits native input and returns the accepted entry with HTTP 202.
        const talk = /^\/api\/agents\/([^/]+)\/talk$/.exec(url.pathname);
        if (talk) {
          const attachmentIds = body.attachmentIds === undefined ? [] : body.attachmentIds;
          if (typeof body.text !== "string" || body.text.length > MAX_MESSAGE_LENGTH
            || (!body.text.trim() && (!Array.isArray(attachmentIds) || attachmentIds.length === 0))) { this.fail(response, 400, "Message text is required and must be within the supported size limit."); return; }
          if (!Array.isArray(attachmentIds) || attachmentIds.some(id => typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))) {
            this.fail(response, 400, "Attachment selection is invalid."); return;
          }
          const agentId = decodeURIComponent(talk[1]!);
          if (!this.runner.store.getAgent(agentId)) { this.fail(response, 404, "Nemo agent was not found."); return; }
          const entry = await this.runner.talkToAgent(agentId, body.text, attachmentIds as string[]);
          this.json(response, 202, { entry }); return;
        }
        // Seat and team menu actions. They sit inside this POST block, so the same-origin session check above has already passed,
        // and they are desktop-only (isDesktopOnlyRoute) so a paired remote session cannot reach them.
        // POST /api/agents/:id/team, /name, /archive-history and POST /api/teams/:id/lead reuse the MCP tools' store and runner rules.
        const seatAction = /^\/api\/agents\/([^/]+)\/(team|name|archive-history)$/.exec(url.pathname);
        const teamLead = /^\/api\/teams\/([^/]+)\/lead$/.exec(url.pathname);
        if (seatAction || teamLead) {
          const id = decodeURIComponent((seatAction ?? teamLead)![1]!);
          const store = this.runner.store;
          if (seatAction && !store.getAgent(id)) { this.fail(response, 404, "Nemo agent was not found."); return; }
          // Rule violations (master move, lead move, unknown team) surface as 409; the typed errors keep their own status below.
          const rule = async <T>(work: () => T | Promise<T>): Promise<T> => {
            try { return await work(); } catch (error) {
              if (error instanceof DuplicateAgentNameError || error instanceof AgentNameInvalidError || error instanceof AgentStoppedError) throw error;
              throw new DashboardClientError(409, error instanceof Error ? error.message : "Action is not allowed.");
            }
          };
          if (teamLead) {
            if (typeof body.agentId !== "string") { this.fail(response, 400, "Choose a team member."); return; }
            this.json(response, 200, await rule(() => store.setTeamLeadRole(id, body.agentId as string))); return;
          }
          const action = seatAction![2];
          if (action === "team") {
            if (body.teamId !== null && typeof body.teamId !== "string") { this.fail(response, 400, "Choose a team or no team."); return; }
            this.json(response, 200, await rule(() => store.moveAgentToTeam(id, body.teamId as string | null))); return;
          }
          if (action === "name") {
            if (typeof body.name !== "string") { this.fail(response, 400, "Name must be text."); return; }
            this.json(response, 200, await rule(() => store.renameAgent(id, body.name as string))); return;
          }
          const master = store.getMaster();
          if (!master) { this.fail(response, 409, "Nemo Control is unavailable."); return; }
          this.json(response, 200, await rule(() => this.runner.archiveAgentHistory(master.id, id))); return;
        }
        // POST /api/agents/:id/stop stops and decommissions the agent while retaining its conversation.
        const stop = /^\/api\/agents\/([^/]+)\/stop$/.exec(url.pathname);
        if (stop) {
          const agentId = decodeURIComponent(stop[1]!);
          if (!this.runner.store.getAgent(agentId)) { this.fail(response, 404, "Nemo agent was not found."); return; }
          await this.runner.stopAgent(agentId); this.json(response, 200, { stopped: true }); return;
        }
      }
      const revokeRemoteDevice = /^\/api\/remote\/devices\/([^/]+)$/.exec(url.pathname);
      if (request.method === "DELETE" && revokeRemoteDevice) {
        if (!this.authorizedMutation(request)) { this.fail(response, 403, "Dashboard session check failed."); return; }
        const deviceId = decodeURIComponent(revokeRemoteDevice[1]!);
        const revoked = this.runner.store.revokeRemoteDevice(deviceId);
        this.remoteListener?.revokeSession(deviceId);
        this.runner.store.recordRemoteAudit({ deviceId, eventType: "device-revoke", method: "DELETE", pathname: url.pathname, outcome: revoked ? "success" : "not-found" });
        this.json(response, revoked ? 200 : 404, { revoked }); return;
      }
      const stagedAttachment = /^\/api\/agents\/([^/]+)\/attachments\/([0-9a-f-]{36})$/i.exec(url.pathname);
      if (request.method === "DELETE" && stagedAttachment) {
        if (!this.authorizedMutation(request)) { this.fail(response, 403, "Dashboard session check failed."); return; }
        await this.runner.removeStagedChatAttachment(decodeURIComponent(stagedAttachment[1]!), stagedAttachment[2]!);
        this.json(response, 200, { removed: true }); return;
      }
      // DELETE /api/roles/:key removes a custom worker role. Built-in roles cannot be deleted.
      if (request.method === "DELETE" && url.pathname.startsWith("/api/roles/")) {
        if (!this.authorizedMutation(request)) { this.fail(response, 403, "Dashboard session check failed."); return; }
        const match = /^\/api\/roles\/([a-z0-9-]+)$/.exec(url.pathname);
        if (!match) { this.fail(response, 404, "Dashboard resource was not found."); return; }
        this.runner.store.deleteCustomRole(match[1]!); this.json(response, 200, { removed: true }); return;
      }
      this.fail(response, 404, "Dashboard resource was not found.");
    } catch (error) {
      if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
      if (error instanceof AgentStoppedError) {
        this.fail(response, 409, "This agent is stopped and cannot receive messages.");
        return;
      }
      if (error instanceof AgentNameInvalidError) {
        this.fail(response, 400, error.message);
        return;
      }
      if (error instanceof DuplicateAgentNameError || error instanceof DuplicateTeamNameError) {
        this.fail(response, 409, error.message);
        return;
      }
      if (error instanceof DashboardClientError) {
        this.fail(response, error.status, error.message);
      } else {
        this.fail(response, 500, safeDashboardFailure(error));
      }
    }
  }

  private async serveArtifact(urlPath: string, response: ServerResponse): Promise<void> {
    const resourceMatch = /^\/api\/artifacts\/([0-9a-f-]{36})\/files\/(.+)$/i.exec(urlPath);
    if (resourceMatch) {
      const artifact = this.runner.store.getArtifact(resourceMatch[1]!);
      if (!artifact) { this.fail(response, 404, "Artefact was not found."); return; }
      const root = path.join(path.dirname(artifact.storagePath), "files");
      const candidate = path.resolve(root, resourceMatch[2]!);
      if (!isWithinPath(candidate, root)) { this.fail(response, 403, "Artefact resource path is outside its stored package."); return; }
      const resolvedRoot = await realpath(root).catch(() => null);
      const actual = await realpath(candidate).catch(() => null);
      if (!actual || !resolvedRoot) { this.fail(response, 404, "Artefact resource was not found."); return; }
      if (!isWithinPath(actual, resolvedRoot)) { this.fail(response, 403, "Artefact resource path is outside its stored package."); return; }
      const info = await stat(actual).catch(() => null);
      if (!info?.isFile()) { this.fail(response, 404, "Artefact resource is not a file."); return; }
      response.setHeader("Content-Type", classifyArtifact(actual).mediaType);
      response.setHeader("Content-Length", info.size);
      response.setHeader("Content-Disposition", `inline; filename="${safeHeaderName(path.basename(actual))}"`);
      createReadStream(actual).on("error", error => response.destroy(error)).pipe(response); return;
    }
    const match = /^\/api\/artifacts\/([0-9a-f-]{36})\/(content|download)$/i.exec(urlPath);
    if (!match) { this.fail(response, 404, "Artefact was not found."); return; }
    const artifact = this.runner.store.getArtifact(match[1]!);
    if (!artifact) { this.fail(response, 404, "Artefact was not found."); return; }
    const info = await stat(artifact.storagePath).catch(() => null);
    if (!info?.isFile()) { this.fail(response, 404, "Artefact file is missing."); return; }
    const download = match[2] === "download" || artifact.preview === "download";
    const disposition = download ? "attachment" : "inline";
    response.setHeader("Content-Type", artifact.mediaType);
    response.setHeader("Content-Length", info.size);
    response.setHeader("Content-Disposition", `${disposition}; filename="${safeHeaderName(artifact.name)}"; filename*=UTF-8''${encodeURIComponent(artifact.name)}`);
    if (artifact.preview === "html") {
      response.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'");
    }
    createReadStream(artifact.storagePath).on("error", error => response.destroy(error)).pipe(response);
  }

  private async serveChatAttachment(id: string, response: ServerResponse): Promise<void> {
    const attachment = this.runner.store.getChatAttachment(id);
    if (!attachment) { this.fail(response, 404, "Chat attachment was not found."); return; }
    const root = await realpath(this.runner.chatAttachmentDirectory).catch(() => null);
    const actual = await realpath(attachment.storagePath).catch(() => null);
    if (!root || !actual || !isWithinPath(actual, root)) { this.fail(response, 404, "Chat attachment was not found."); return; }
    const info = await stat(actual).catch(() => null);
    if (!info?.isFile()) { this.fail(response, 404, "Chat attachment was not found."); return; }
    response.setHeader("Content-Type", attachment.mediaType);
    response.setHeader("Content-Length", info.size);
    response.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(attachment.name)}`);
    response.setHeader("X-Content-Type-Options", "nosniff");
    createReadStream(actual).on("error", error => response.destroy(error)).pipe(response);
  }

  private async serveThreeModule(urlPath: string, response: ServerResponse): Promise<void> {
    const vendorRoot = path.resolve(here, "../node_modules/three");
    const relative = urlPath.slice("/vendor/three/".length);
    if (!relative.endsWith(".js") || relative.includes("\\")) { this.fail(response, 404, "Viewer module was not found."); return; }
    const file = path.resolve(vendorRoot, relative);
    if (!isWithinPath(file, vendorRoot)) { this.fail(response, 404, "Viewer module was not found."); return; }
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) { this.fail(response, 404, "Viewer module was not found."); return; }
    response.setHeader("Content-Type", "text/javascript; charset=utf-8");
    response.setHeader("Cache-Control", "public, max-age=3600");
    createReadStream(file).on("error", error => response.destroy(error)).pipe(response);
  }

  private async streamState(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
    let previous: DashboardState | null = null;
    let closed = response.destroyed;
    let cleaned = false;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let unsubscribe = (): void => {};
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      closed = true;
      if (keepalive) clearInterval(keepalive);
      unsubscribe();
    };
    const onRequestClose = (): void => { if (request.aborted || !request.complete) cleanup(); };
    const publishState = (current: DashboardState, changedAgentId?: string): void => {
      // Ignore changes until the initial snapshot establishes the diff baseline.
      if (closed || !previous) return;
      const patch = diffDashboardState(previous, current);
      previous = current;
      if (Object.keys(patch).length || changedAgentId) response.write(`data: ${JSON.stringify({ type: "patch", state: patch, ...(changedAgentId ? { changedAgentId } : {}) })}\n\n`);
    };
    response.once("close", cleanup);
    request.once("close", onRequestClose);
    request.once("aborted", cleanup);
    if (closed) { cleanup(); return; }
    // Keep idle SSE streams alive through tunnels that drop connections after roughly 100 seconds without bytes.
    keepalive = setInterval(() => {
      if (closed || response.destroyed) { cleanup(); return; }
      response.write(": keepalive\n\n");
    }, SSE_KEEPALIVE_INTERVAL_MS);
    keepalive.unref?.();
    // Subscribe before provider metadata loads so a catalog change cannot be missed at stream startup.
    unsubscribe = this.subscribeState(publishState);
    try {
      const modelInfo = await this.ensureModelInfo();
      if (closed || !modelInfo) { cleanup(); return; }
      previous = this.readSharedState();
      response.write(`data: ${JSON.stringify({ type: "snapshot", state: previous })}\n\n`);
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  /** Accepts writes only from this loopback origin with the page's per-run session token. */
  private authorizedMutation(request: IncomingMessage): boolean {
    const host = request.headers.host;
    const origin = request.headers.origin;
    const token = request.headers["x-nemo-session"];
    return this.isLocalHost(host) && origin === `http://${host}` && typeof token === "string" && token === this.sessionToken;
  }

  private authorizedAttachmentRead(request: IncomingMessage): boolean {
    return this.isLocalHost(request.headers.host) && request.headers["x-nemo-session"] === this.sessionToken;
  }

  private isLocalHost(host: string | undefined): boolean {
    return host === `127.0.0.1:${this.portValue}` || host === `localhost:${this.portValue}`;
  }

  private headers(response: ServerResponse): void {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");
  }

  private json(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(value));
  }

  private fail(response: ServerResponse, status: number, message: string): void {
    this.json(response, status, { error: message });
  }
}

/** Uses an OS-selected port when unset. A configured port must be an integer from 1 through 65535. */
function dashboardPortFromEnvironment(): number {
  const value = process.env.NEMO_PORT;
  if (value === undefined) return 0;
  if (!/^[0-9]+$/.test(value)) throw new Error("NEMO_PORT must be an integer between 1 and 65535.");
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("NEMO_PORT must be an integer between 1 and 65535.");
  return port;
}

async function readJsonBody(request: IncomingMessage, allowEmpty = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_REQUEST_BYTES) throw new DashboardClientError(413, "Dashboard request is too large.");
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks, size);
  if (allowEmpty && bytes.length === 0) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); }
  catch { throw new DashboardClientError(400, "Dashboard request must contain valid JSON."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new DashboardClientError(400, "Dashboard request must be a JSON object.");
  return parsed as Record<string, unknown>;
}

async function readBinaryBody(request: IncomingMessage, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maximum) throw new DashboardClientError(413, "Attachment exceeds the supported file size limit.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

function roleInput(body: Record<string, unknown>): { key: string; name: string; claudeModel: string; codexModel: string; claudeEffort: string; codexEffort: string; providerModels: Record<string, string>; providerEfforts: Record<string, string>; instructions: string; effortCap: string | null; effortCapSpecified?: boolean; defaultProvider?: Provider } {
  const key = typeof body.key === "string" ? body.key.trim() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const claudeModel = typeof body.claudeModel === "string" ? body.claudeModel.trim() : "";
  const codexModel = typeof body.codexModel === "string" ? body.codexModel.trim() : "";
  const claudeEffort = typeof body.claudeEffort === "string" ? body.claudeEffort.trim() : "";
  const codexEffort = typeof body.codexEffort === "string" ? body.codexEffort.trim() : "";
  const providerModels = readProviderRoleValues(body.providerModels, { claude: claudeModel, codex: codexModel });
  const providerEfforts = readProviderRoleValues(body.providerEfforts, { claude: claudeEffort, codex: codexEffort });
  const instructions = typeof body.instructions === "string" ? body.instructions : "";
  const effortCap = body.effortCap === undefined || body.effortCap === null || body.effortCap === "" ? null : body.effortCap;
  if (effortCap !== null && (typeof effortCap !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(effortCap))) {
    throw new DashboardClientError(400, "Role effort cap must be No cap or a supported level.");
  }
  if ((key && !/^[a-z0-9][a-z0-9-]{1,63}$/.test(key)) || name.length > 80 || claudeModel.length > 200 || codexModel.length > 200
    || claudeEffort.length > 40 || codexEffort.length > 40 || instructions.length > 20_000) {
    throw new DashboardClientError(400, "Role key, name, model or instructions exceed the supported format.");
  }
  if ([body.key, body.name, body.claudeModel, body.codexModel, body.claudeEffort, body.codexEffort, body.instructions].some(value => value !== undefined && typeof value !== "string")) {
    throw new DashboardClientError(400, "Role fields must be strings.");
  }
  const defaultProvider = body.defaultProvider;
  if (defaultProvider !== undefined && !isRuntimeProvider(defaultProvider)) {
    throw new DashboardClientError(400, "Default provider must be a supported harness.");
  }
  if (defaultProvider !== undefined && !(providerModels[defaultProvider] ?? "").trim()) {
    throw new DashboardClientError(400, "Choose a model for the default provider.");
  }
  return { key, name, claudeModel: providerModels.claude ?? claudeModel, codexModel: providerModels.codex ?? codexModel,
    claudeEffort: providerEfforts.claude ?? claudeEffort, codexEffort: providerEfforts.codex ?? codexEffort,
    providerModels, providerEfforts, instructions, effortCap, effortCapSpecified: Object.hasOwn(body, "effortCap"), ...(defaultProvider ? { defaultProvider } : {}) };
}

function readProviderRoleValues(value: unknown, legacy: Record<string, string>): Record<string, string> {
  const values = { ...legacy };
  if (value === undefined) return values;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DashboardClientError(400, "Provider role values must be an object.");
  for (const [provider, entry] of Object.entries(value)) {
    if (!providerMetadata(provider) || typeof entry !== "string" || entry.trim().length > 200) {
      throw new DashboardClientError(400, "Provider role values contain an unsupported provider or value.");
    }
    values[provider] = entry.trim();
  }
  return values;
}

async function validateEffort(runner: NemoRunner, provider: Provider, modelValue: string | null, effort: string): Promise<void> {
  if (!await supportsEffort(runner, provider, modelValue, effort)) throw new DashboardClientError(400, "The selected effort level is not supported by this model.");
}

async function supportsEffort(runner: NemoRunner, provider: Provider, modelValue: string | null, effort: string): Promise<boolean> {
  const catalog = await runner.listProviderModels(provider);
  const selectedModel = modelValue?.trim() || catalog.defaultModel;
  if (!selectedModel) return false;
  const model = catalog.models.find(item => item.value === selectedModel || item.resolvedModel === selectedModel || fullModelId(provider, item) === selectedModel);
  // Auto is a mode rather than a provider level, so any model that exposes effort levels can run it.
  if (effort === AUTO_EFFORT) return Boolean(model?.supportedEffortLevels?.length);
  return Boolean(model?.supportedEffortLevels?.includes(effort));
}

async function effectiveModelsDiffer(runner: NemoRunner, provider: Provider, current: string | null, next: string | null): Promise<boolean> {
  return await resolvedModelForCatalog(runner, provider, current) !== await resolvedModelForCatalog(runner, provider, next);
}

async function resolvedModelForCatalog(runner: NemoRunner, provider: Provider, modelValue: string | null): Promise<string | null> {
  const catalog = await runner.listProviderModels(provider);
  const selectedModel = modelValue?.trim() || catalog.defaultModel;
  if (!selectedModel) return null;
  const model = catalog.models.find(item => item.value === selectedModel || item.resolvedModel === selectedModel || fullModelId(provider, item) === selectedModel);
  return model ? fullModelId(provider, model) ?? model.resolvedModel ?? model.value : selectedModel;
}

async function validateRoleEfforts(runner: NemoRunner, role: ReturnType<typeof roleInput>, roleKey: string): Promise<void> {
  for (const provider of RUNTIME_PROVIDER_IDS) {
    const model = modelForRole(provider, role);
    const effort = effortForRole(provider, role);
    if (!effort) continue;
    await validateEffort(runner, provider, model || null, effort);
    for (const agent of runner.store.listAgents().filter(item => item.assignedRole === roleKey && item.provider === provider && !item.effortOverride)) {
      const effectiveModel = agent.modelOverride ? agent.model : model || null;
      if (!await supportsEffort(runner, provider, effectiveModel, effort)) {
        throw new DashboardClientError(400, "Role effort is not supported by every assigned agent's effective model.");
      }
    }
  }
}

async function roleModelEffortFallbacks(runner: NemoRunner, role: ReturnType<typeof roleInput>, previous: RoleDefinition | undefined): Promise<Map<string, string | null>> {
  const resets = new Map<string, string | null>();
  if (!previous) return resets;
  for (const provider of RUNTIME_PROVIDER_IDS) {
    const model = modelForRole(provider, role) ?? "";
    const priorModel = modelForRole(provider, previous) ?? "";
    const effort = effortForRole(provider, role);
    const affectedAgents = runner.store.listAgents().filter(item => item.assignedRole === role.key && item.provider === provider
      && !item.modelOverride && item.effortOverride && item.effort);
    if (!affectedAgents.length) continue;
    if (priorModel.trim() === model.trim()) continue;
    if (!await effectiveModelsDiffer(runner, provider, priorModel || null, model || null)) continue;
    for (const agent of affectedAgents) {
      if (await supportsEffort(runner, provider, model || null, agent.effort!)) continue;
      const fallback = effort && await supportsEffort(runner, provider, model || null, effort) ? effort : null;
      resets.set(agent.id, fallback);
    }
  }
  return resets;
}

function safeDashboardFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unknown dashboard failure.";
  const safe = redactSecretShaped(raw)
    .replace(/(?:[A-Za-z]:\\(?:[^\\\s]+\\)*[^\\\s]*|\/(?:[^\s/:]+\/)*[^\s/:]+)/g, "[path]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 400)
    .trim();
  return `${safe || "Dashboard operation failed."} Retry the request; if it persists, inspect Nemo's local log.`;
}

function safeHeaderName(value: string): string {
  return value.replace(/[\r\n"\\]/g, "_").replace(/[^\x20-\x7e]/g, "_").slice(0, 180) || "artifact";
}

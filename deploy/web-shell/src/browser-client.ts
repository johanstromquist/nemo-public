export interface AssertionPayload {
  credential_id: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

/** Encodes the WebAuthn assertion fields Nemo verifies without persisting authenticator material. */
export function assertionPayload(credential: Pick<PublicKeyCredential, "rawId" | "response">): AssertionPayload {
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    credential_id: base64Url(new Uint8Array(credential.rawId)),
    authenticatorData: base64Url(new Uint8Array(response.authenticatorData)),
    clientDataJSON: base64Url(new Uint8Array(response.clientDataJSON)),
    signature: base64Url(new Uint8Array(response.signature)),
  };
}

/** Parses standard WebAuthn get options into browser-native buffers. */
export function publicKeyRequestOptions(value: unknown, defaultRpId = typeof location === "undefined" ? "" : location.hostname): PublicKeyCredentialRequestOptions {
  if (!value || typeof value !== "object") throw new Error("Nemo returned invalid passkey request options.");
  const raw = value as Record<string, unknown>;
  const challenge = decodeBase64Url(String(raw.challenge ?? ""));
  const rpId = typeof raw.rpId === "string" ? raw.rpId : defaultRpId;
  const allowCredentials = Array.isArray(raw.allowCredentials) ? raw.allowCredentials.map(item => {
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string") throw new Error("Nemo returned an invalid passkey credential ID.");
    return { type: "public-key" as const, id: decodeBase64Url(entry.id) };
  }) : undefined;
  return { challenge, rpId, userVerification: "required", ...(allowCredentials ? { allowCredentials } : {}), timeout: 60_000 };
}

/** Registers a synced or device-bound passkey and extracts its COSE public key from the attestation authenticator data. */
export async function registerPasskey(deviceLabel: string, rpId: string, credentials: Pick<CredentialsContainer, "create"> = navigator.credentials): Promise<{ credentialId: string; cosePublicKey: string }> {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(32));
  const created = await credentials.create({ publicKey: {
    challenge, rp: { id: rpId, name: "Nemo" }, user: { id: userId, name: deviceLabel, displayName: deviceLabel },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
    attestation: "none", timeout: 60_000,
  } });
  if (!created || !("rawId" in created) || !("response" in created)) throw new Error("A passkey registration is required.");
  const response = created.response as AuthenticatorAttestationResponse;
  const attestation = new Uint8Array(response.attestationObject);
  const rawId = new Uint8Array(created.rawId as ArrayBuffer);
  const credentialId = credentialIdFromAttestation(attestation);
  if (!sameBytes(rawId, credentialId)) throw new Error("Passkey credential ID does not match its attestation.");
  return { credentialId: base64Url(credentialId), cosePublicKey: base64Url(coseFromAttestation(attestation)) };
}

/** Reads the COSE key that follows the credential ID in WebAuthn authenticator data. */
export function coseFromAttestation(attestationObject: Uint8Array): Uint8Array {
  const authData = authenticatorDataFromAttestation(attestationObject);
  const idLength = (authData[53]! << 8) | authData[54]!;
  const coseStart = 55 + idLength;
  if (coseStart >= authData.length) throw new Error("Passkey attestation has no COSE public key.");
  const coseEnd = readCbor(authData, coseStart).end;
  if (coseEnd <= coseStart) throw new Error("Passkey attestation has an invalid COSE public key.");
  return authData.slice(coseStart, coseEnd);
}

function credentialIdFromAttestation(attestationObject: Uint8Array): Uint8Array {
  const authData = authenticatorDataFromAttestation(attestationObject);
  const idLength = (authData[53]! << 8) | authData[54]!;
  if (idLength === 0 || 55 + idLength > authData.length) throw new Error("Passkey attestation has an invalid credential ID.");
  return authData.slice(55, 55 + idLength);
}

function authenticatorDataFromAttestation(attestationObject: Uint8Array): Uint8Array {
  const decoded = readCbor(attestationObject, 0);
  if (!(decoded.value instanceof Map)) throw new Error("Passkey attestation is malformed.");
  const authData = decoded.value.get("authData");
  if (!(authData instanceof Uint8Array) || authData.length < 55 || (authData[32]! & 0x40) === 0) throw new Error("Passkey attestation has no credential data.");
  return authData;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean { return left.length === right.length && left.every((value, index) => value === right[index]); }

function readCbor(bytes: Uint8Array, start: number): { value: unknown; end: number } {
  if (start >= bytes.length) throw new Error("Passkey attestation CBOR is truncated.");
  const initial = bytes[start]!; const major = initial >> 5; const additional = initial & 31;
  let offset = start + 1; let length: number;
  if (additional < 24) length = additional;
  else if (additional === 24) { length = bytes[offset++]!; }
  else if (additional === 25) { length = (bytes[offset++]! << 8) | bytes[offset++]!; }
  else if (additional === 26) { length = bytes[offset++]! * 0x1000000 + (bytes[offset++]! << 16) + (bytes[offset++]! << 8) + bytes[offset++]!; }
  else if (additional === 31 && (major === 4 || major === 5)) {
    const collection = major === 4 ? [] as unknown[] : new Map<unknown, unknown>();
    while (offset < bytes.length && bytes[offset] !== 0xff) {
      const keyOrValue = readCbor(bytes, offset); offset = keyOrValue.end;
      if (major === 4) (collection as unknown[]).push(keyOrValue.value);
      else { const value = readCbor(bytes, offset); offset = value.end; (collection as Map<unknown, unknown>).set(keyOrValue.value, value.value); }
    }
    if (bytes[offset] !== 0xff) throw new Error("Passkey attestation CBOR collection is unterminated.");
    return { value: collection, end: offset + 1 };
  } else throw new Error("Passkey attestation uses unsupported CBOR encoding.");
  if (major === 0) return { value: length, end: offset };
  if (major === 1) return { value: -1 - length, end: offset };
  if (major === 2 || major === 3) {
    const end = offset + length; if (end > bytes.length) throw new Error("Passkey attestation CBOR value is truncated.");
    return { value: major === 2 ? bytes.slice(offset, end) : new TextDecoder().decode(bytes.slice(offset, end)), end };
  }
  if (major === 4 || major === 5) {
    const collection = major === 4 ? [] as unknown[] : new Map<unknown, unknown>();
    for (let index = 0; index < length; index++) {
      const keyOrValue = readCbor(bytes, offset); offset = keyOrValue.end;
      if (major === 4) (collection as unknown[]).push(keyOrValue.value);
      else { const value = readCbor(bytes, offset); offset = value.end; (collection as Map<unknown, unknown>).set(keyOrValue.value, value.value); }
    }
    return { value: collection, end: offset };
  }
  if (major === 7) return { value: additional === 20 ? false : additional === 21 ? true : additional === 22 ? null : undefined, end: offset };
  throw new Error("Passkey attestation uses unsupported CBOR data.");
}

declare global {
  interface Window { __nemoRemoteSessionCredential?: string; __nemoRemoteNemoId?: string; }
}

let pageSessionCredential: string | null = null;

/** Replies to worker requests from page memory, including after a worker process has restarted. */
export function handleSessionCredentialRequest(message: unknown, reply: (value: { credential: string | null }) => void,
  nemoId: string | null, credential: string | null): void {
  const request = message as { type?: unknown; nemoId?: unknown } | null;
  if (request?.type !== "nemo-session-request" || typeof request.nemoId !== "string") return;
  reply({ credential: request.nemoId === nemoId ? credential : null });
}

/** Requests a one-use desktop challenge, asks the authenticator for user verification, and opens an in-memory session. */
export async function openPasskeySession(nemoId: string, fetcher: typeof fetch = fetch,
  credentials: Pick<CredentialsContainer, "get"> = navigator.credentials): Promise<string> {
  const challengeResponse = await fetcher("/api/remote/session/challenge", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ nemoId }) });
  const challengeBody = await challengeResponse.json() as { publicKey?: unknown; challengeId?: unknown; error?: string };
  if (!challengeResponse.ok || typeof challengeBody.challengeId !== "string") throw new Error(challengeBody.error || "Could not get a Nemo passkey challenge.");
  const assertion = await getAssertion(challengeBody.publicKey, credentials);
  const opened = await fetcher("/api/remote/session/open", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ nemoId, challengeId: challengeBody.challengeId, ...assertion }) });
  if (!opened.ok) { const body = await opened.json() as { error?: string }; throw new Error(body.error || "Nemo did not open a remote session."); }
  const sessionCredential = opened.headers.get("X-Nemo-Remote-Session") ?? "";
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(sessionCredential)) throw new Error("Nemo did not return a remote session credential.");
  pageSessionCredential = sessionCredential;
  if (typeof window !== "undefined") window.__nemoRemoteNemoId = nemoId;
  return pageSessionCredential;
}

/** Requires a new passkey assertion naming the pending device before submitting its approval. */
export async function approvePairedDevice(newDeviceId: string, fetcher: typeof fetch = fetch,
  credentials: Pick<CredentialsContainer, "get"> = navigator.credentials): Promise<void> {
  const challenge = await fetcher("/api/remote/pair/approve/challenge", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ new_device_id: newDeviceId }) });
  const challengeBody = await challenge.json() as { publicKey?: unknown; challengeId?: string; error?: string };
  if (!challenge.ok || !challengeBody.challengeId) throw new Error(challengeBody.error || "Could not get an approval challenge.");
  const assertion = await getAssertion(challengeBody.publicKey, credentials);
  const approved = await fetcher("/api/remote/pair/approve", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ new_device_id: newDeviceId, challengeId: challengeBody.challengeId, ...assertion }) });
  const reply = await approved.json() as { error?: string };
  if (!approved.ok) throw new Error(reply.error || "Device approval failed.");
}

async function getAssertion(publicKey: unknown, credentials: Pick<CredentialsContainer, "get">): Promise<AssertionPayload> {
  const assertion = await credentials.get({ publicKey: publicKeyRequestOptions(publicKey) });
  if (!assertion || !("rawId" in assertion) || !("response" in assertion)) throw new Error("A passkey assertion is required.");
  return assertionPayload(assertion as PublicKeyCredential);
}

class FetchEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readyState = FetchEventSource.CONNECTING;
  private stopped = false;
  private retryMs = 500;
  private controller: AbortController | null = null;
  readonly url: string;
  readonly withCredentials: boolean;

  constructor(url: string | URL, init: EventSourceInit = {}) { super(); this.url = String(url); this.withCredentials = Boolean(init.withCredentials); void this.connect(); }
  close(): void { this.stopped = true; this.readyState = FetchEventSource.CLOSED; this.controller?.abort(); }

  private async connect(): Promise<void> {
    while (!this.stopped) {
      try {
        this.controller = new AbortController();
        const url = new URL(this.url, location.href);
        const headers = sessionHeaders(); headers.set("Accept", "text/event-stream");
        const response = await nativeFetch(proxyUrl(url), { method: "GET", headers, credentials: this.withCredentials ? "include" : "same-origin", cache: "no-store", signal: this.controller.signal });
        if (!response.ok || !response.body) throw new Error("Nemo event stream is unavailable.");
        this.readyState = FetchEventSource.OPEN;
        const opened = new Event("open"); this.dispatchEvent(opened); this.onopen?.(opened);
        await parseSseStream(response.body, parsed => {
          this.retryMs = 500;
          const message = new MessageEvent(parsed.event, { data: parsed.data, lastEventId: parsed.id ?? "" });
          this.dispatchEvent(message); if (parsed.event === "message") this.onmessage?.(message);
        }, this.controller.signal);
      } catch {
        if (this.stopped) return;
        this.readyState = FetchEventSource.CONNECTING;
        const error = new Event("error"); this.dispatchEvent(error); this.onerror?.(error);
      }
      if (this.stopped) return;
      await new Promise(resolve => setTimeout(resolve, this.retryMs));
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    }
  }
}

const originalFetch = typeof window === "undefined" ? undefined : window.fetch.bind(window);
function nativeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!originalFetch) throw new Error("Browser fetch is unavailable.");
  return originalFetch(input, init);
}
function proxyUrl(url: URL): URL {
  const nemoId = currentNemoId();
  if (!nemoId) return url;
  const prefix = `/n/${encodeURIComponent(nemoId)}`;
  if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) return url;
  return new URL(`${prefix}${url.pathname === "/" ? "/" : url.pathname}${url.search}`, location.origin);
}
function sessionHeaders(): Headers {
  const credential = pageSessionCredential ?? (typeof window !== "undefined" ? window.__nemoRemoteSessionCredential ?? null : null);
  if (!credential) throw new Error("Open this Nemo session with your passkey first.");
  const headers = new Headers(); headers.set("X-Nemo-Remote-Session", credential); return headers;
}
function currentNemoId(): string | null { return typeof window === "undefined" ? null : window.__nemoRemoteNemoId ?? new URL(import.meta.url).searchParams.get("nemo"); }

export interface SseEvent { event: string; data: string; id?: string; }
/** Parses arbitrarily chunked SSE data while preserving multiline data and event names. */
export async function parseSseStream(stream: ReadableStream<Uint8Array>, emit: (event: SseEvent) => void, signal?: AbortSignal): Promise<void> {
  const reader = stream.getReader(); const decoder = new TextDecoder(); let buffer = ""; let data: string[] = []; let event = "message"; let id: string | undefined;
  const line = (value: string): void => {
    if (value === "") { if (data.length) emit({ event, data: data.join("\n"), ...(id === undefined ? {} : { id }) }); data = []; event = "message"; return; }
    if (value.startsWith(":")) return;
    const split = value.indexOf(":"); const field = split < 0 ? value : value.slice(0, split); const content = split < 0 ? "" : value.slice(split + 1).replace(/^ /, "");
    if (field === "data") data.push(content); else if (field === "event") event = content || "message"; else if (field === "id" && !content.includes("\0")) id = content;
  };
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read(); buffer += decoder.decode(value, { stream: !done }); const lines = buffer.split(/\r?\n/); buffer = lines.pop() ?? "";
      for (const item of lines) line(item); if (done) { if (buffer) line(buffer); line(""); return; }
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

function installSessionResponder(): void {
  if (!window.navigator.serviceWorker) return;
  pageSessionCredential = window.__nemoRemoteSessionCredential ?? null;
  window.navigator.serviceWorker.addEventListener("message", event => {
    const port = event.ports[0]; if (!port) return;
    handleSessionCredentialRequest(event.data, value => port.postMessage(value), currentNemoId(), pageSessionCredential ?? window.__nemoRemoteSessionCredential ?? null);
  });
}

function installAddDevice(nemoId: string): void {
  const install = (): void => {
    if (!document.body || document.querySelector("#nemo-add-device")) return;
    const section = document.createElement("section"); section.id = "nemo-add-device";
    const button = document.createElement("button"); button.type = "button"; button.textContent = "Add device";
    const status = document.createElement("p"); status.setAttribute("aria-live", "polite"); section.append(button, status); document.body.prepend(section);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const response = await fetch("/api/remote/pair/start", { method: "POST" }); const body = await response.json() as { pairingCode?: string; error?: string };
        if (!response.ok || !body.pairingCode) throw new Error(body.error || "Could not start pairing.");
        status.textContent = `Enter this single-use code on the new device: ${body.pairingCode}. Waiting for its SAS…`;
        await waitForPending(status);
      } catch (error) { status.textContent = error instanceof Error ? error.message : "Could not add a device."; }
      finally { button.disabled = false; }
    });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install, { once: true }); else install();
}

async function waitForPending(status: HTMLElement): Promise<void> {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    const response = await fetch("/api/remote/pair/pending");
    if (!response.ok) throw new Error("Could not check pending device requests.");
    const result = await response.json() as { requests?: Array<{ deviceId: string; label: string; sas: string }> };
    const pending = result.requests?.[0];
    if (pending) {
      status.textContent = `${pending.label} is requesting access. Match SAS ${pending.sas} on desktop, then approve here.`;
      const approve = document.createElement("button"); approve.type = "button"; approve.textContent = "Approve device"; status.after(approve);
      approve.addEventListener("click", async () => {
        approve.disabled = true;
        try {
          await approvePairedDevice(pending.deviceId);
          status.textContent = `${pending.label} approved.`; approve.remove();
        } catch (error) { status.textContent = error instanceof Error ? error.message : "Device approval failed."; approve.disabled = false; }
      });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  status.textContent = "Pairing request expired. Start a new pairing.";
}

if (typeof window !== "undefined") {
  installSessionResponder();
  const nemoId = currentNemoId();
  if (nemoId && originalFetch) {
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init); const url = new URL(request.url, location.href);
      if (url.origin !== location.origin || ["/sw.js", "/nemo-client.js", "/browser-client.js"].includes(url.pathname)) return nativeFetch(request);
      const headers = new Headers(request.headers); sessionHeaders().forEach((value, name) => headers.set(name, value));
      const target = proxyUrl(url);
      const forwarded = new Request(target, { method: request.method, headers, body: request.body, credentials: request.credentials,
        cache: request.cache, redirect: request.redirect, referrer: request.referrer, integrity: request.integrity, keepalive: request.keepalive,
        signal: request.signal, ...(request.body ? { duplex: "half" } as RequestInit & { duplex: "half" } : {}) });
      return nativeFetch(forwarded);
    };
    window.EventSource = class extends FetchEventSource {} as unknown as typeof EventSource;
    installAddDevice(nemoId);
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function decodeBase64Url(value: string): ArrayBuffer {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  return Uint8Array.from(binary, char => char.charCodeAt(0)).buffer;
}

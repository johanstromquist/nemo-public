export interface SigningInput {
  privateKey: CryptoKey;
  deviceId: string;
  ownerSub: string;
  method: string;
  pathAndQuery: string;
  body: Uint8Array;
  timestamp: string;
  nonce: string;
}

/** Signs the exact canonical request accepted by Nemo's remote-access verifier. */
export async function signedRequestHeaders(input: SigningInput): Promise<Headers> {
  const bodyBuffer = input.body.buffer.slice(input.body.byteOffset, input.body.byteOffset + input.body.byteLength) as ArrayBuffer;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bodyBuffer));
  const digestHex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const canonical = `${input.method.toUpperCase()}\n${input.pathAndQuery}\n${digestHex}\n${input.timestamp}\n${input.nonce}\n${input.deviceId}\n${input.ownerSub}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, input.privateKey, new TextEncoder().encode(canonical)));
  const headers = new Headers();
  headers.set("X-Nemo-Device-Id", input.deviceId);
  headers.set("X-Nemo-Timestamp", input.timestamp);
  headers.set("X-Nemo-Nonce", input.nonce);
  headers.set("X-Nemo-Signature", base64Url(signature));
  headers.set("X-Nemo-Owner-Sub", input.ownerSub);
  return headers;
}

/** Parses arbitrarily chunked SSE data while preserving multiline data and event names. */
export async function parseSseStream(stream: ReadableStream<Uint8Array>, emit: (event: { event: string; data: string; id?: string }) => void, signal?: AbortSignal): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  let event = "message";
  let id: string | undefined;
  const line = (value: string): void => {
    if (value === "") {
      if (data.length) emit({ event, data: data.join("\n"), ...(id === undefined ? {} : { id }) });
      data = []; event = "message";
      return;
    }
    if (value.startsWith(":")) return;
    const split = value.indexOf(":");
    const field = split < 0 ? value : value.slice(0, split);
    const content = split < 0 ? "" : value.slice(split + 1).replace(/^ /, "");
    if (field === "data") data.push(content);
    else if (field === "event") event = content || "message";
    else if (field === "id" && !content.includes("\0")) id = content;
  };
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const item of lines) line(item);
      if (done) { if (buffer) line(buffer); line(""); return; }
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

interface StoredDevice { privateKey: CryptoKey; deviceId: string; ownerSub: string; }

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function nonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return base64Url(bytes);
}

async function loadDevice(nemoId: string): Promise<StoredDevice> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("nemo-web-shell", 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<StoredDevice>((resolve, reject) => {
      const request = db.transaction("device-keys", "readonly").objectStore("device-keys").get(nemoId);
      request.onsuccess = () => request.result ? resolve(request.result as StoredDevice) : reject(new Error("This browser is not paired with the selected Nemo."));
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

async function authHeaders(nemoId: string, method: string, pathAndQuery: string, body: Uint8Array): Promise<Headers> {
  const device = await loadDevice(nemoId);
  return signedRequestHeaders({ ...device, method, pathAndQuery, body, timestamp: String(Date.now()), nonce: nonce() });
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

  constructor(url: string | URL, init: EventSourceInit = {}, private readonly nemoId: string) {
    super(); this.url = String(url); this.withCredentials = Boolean(init.withCredentials); void this.connect();
  }

  close(): void { this.stopped = true; this.readyState = FetchEventSource.CLOSED; this.controller?.abort(); }

  private async connect(): Promise<void> {
    while (!this.stopped) {
      try {
        this.controller = new AbortController();
        const url = new URL(this.url, location.href);
        const pathAndQuery = `${url.pathname}${url.search}`;
        const headers = await authHeaders(this.nemoId, "GET", pathAndQuery, new Uint8Array());
        headers.set("Accept", "text/event-stream");
        const response = await nativeFetch(proxyUrl(this.nemoId, url), { method: "GET", headers, credentials: this.withCredentials ? "include" : "same-origin", cache: "no-store", signal: this.controller.signal });
        if (!response.ok || !response.body) throw new Error("Nemo event stream is unavailable.");
        this.readyState = FetchEventSource.OPEN;
        const opened = new Event("open"); this.dispatchEvent(opened); this.onopen?.(opened);
        await parseSseStream(response.body, parsed => {
          this.retryMs = 500;
          const message = new MessageEvent(parsed.event, { data: parsed.data, lastEventId: parsed.id ?? "" });
          this.dispatchEvent(message);
          if (parsed.event === "message") this.onmessage?.(message);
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

function proxyUrl(nemoId: string, url: URL): URL {
  const target = new URL(`/n/${encodeURIComponent(nemoId)}${url.pathname}${url.search}`, location.origin);
  return target;
}

function installBrowserClient(): void {
  const params = new URL(import.meta.url).searchParams;
  const nemoId = params.get("nemo");
  if (!nemoId) return;
  const pairedNemoId = nemoId;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return nativeFetch(request);
    const body = request.method === "GET" || request.method === "HEAD" ? new Uint8Array() : new Uint8Array(await request.clone().arrayBuffer());
    const headers = new Headers(request.headers);
    const signed = await authHeaders(pairedNemoId, request.method, `${url.pathname}${url.search}`, body);
    signed.forEach((value, name) => headers.set(name, value));
    const target = proxyUrl(pairedNemoId, url);
    const forwarded = new Request(target, { method: request.method, headers, ...(body.length ? { body } : {}), credentials: request.credentials,
      cache: request.cache, redirect: request.redirect, referrer: request.referrer, integrity: request.integrity, keepalive: request.keepalive, signal: request.signal });
    return nativeFetch(forwarded);
  };
  window.EventSource = class extends FetchEventSource {
    constructor(url: string | URL, init?: EventSourceInit) {
      super(url, init, pairedNemoId);
    }
  } as unknown as typeof EventSource;
}

if (typeof window !== "undefined") installBrowserClient();

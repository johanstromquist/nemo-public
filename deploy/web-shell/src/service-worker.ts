import { signedRequestHeaders } from "./browser-client.js";

export interface PairedBrowserDevice { privateKey: CryptoKey; deviceId: string; ownerSub: string; }
export interface RoutedNemoRequest { target: URL; pathAndQuery: string; }

/** Maps a shell URL to one Nemo path while retaining the exact upstream path used for signing. */
export function routeNemoRequest(requestUrl: string | URL, nemoId: string): RoutedNemoRequest {
  const url = new URL(requestUrl);
  const prefix = `/n/${encodeURIComponent(nemoId)}`;
  const upstreamPath = url.pathname === prefix ? "/" : url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : url.pathname;
  const target = new URL(url);
  target.pathname = `${prefix}${upstreamPath === "/" ? "/" : upstreamPath}`;
  return { target, pathAndQuery: `${upstreamPath}${url.search}` };
}

/** Signs and forwards any dashboard navigation, asset, API, or event-stream request without changing Nemo core authorization. */
export async function signNemoRequest(request: Request, nemoId: string, device: PairedBrowserDevice, fetcher: typeof fetch = fetch): Promise<Response> {
  const { target, pathAndQuery } = routeNemoRequest(request.url, nemoId);
  const body = request.method === "GET" || request.method === "HEAD" ? new Uint8Array() : new Uint8Array(await request.clone().arrayBuffer());
  const headers = new Headers(request.headers);
  const signed = await signedRequestHeaders({ ...device, method: request.method, pathAndQuery, body,
    timestamp: String(Date.now()), nonce: randomNonce() });
  signed.forEach((value, name) => headers.set(name, value));
  const forwarded = new Request(target, { method: request.method, headers, ...(body.length ? { body } : {}), credentials: request.credentials,
    cache: request.cache, redirect: request.redirect, referrer: request.referrer, integrity: request.integrity, keepalive: request.keepalive,
    signal: request.signal, mode: request.mode === "navigate" ? "same-origin" : request.mode });
  return fetcher(forwarded);
}

/** Forwards requests outside the shell origin without adding device credentials. */
export async function forwardScopedNemoRequest(request: Request, workerOrigin: string, nemoId: string,
  device: PairedBrowserDevice, fetcher: typeof fetch = fetch): Promise<Response> {
  if (new URL(request.url).origin !== workerOrigin) return fetcher(request);
  return signNemoRequest(request, nemoId, device, fetcher);
}

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function nemoIdFromPath(pathname: string): string | null {
  const match = /^\/n\/([A-Za-z0-9_-]{1,80})(?:\/|$)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function nemoIdFromClientUrl(url: string): string | null {
  try { return nemoIdFromPath(new URL(url).pathname); } catch { return null; }
}

async function loadPairedDevice(nemoId: string): Promise<PairedBrowserDevice | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open("nemo-web-shell", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("device-keys");
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  try {
    return await new Promise<PairedBrowserDevice | null>((resolve, reject) => {
      const request = db.transaction("device-keys", "readonly").objectStore("device-keys").get(nemoId);
      request.onsuccess = () => resolve(request.result as PairedBrowserDevice | null);
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

interface FetchEventLike extends Event { request: Request; clientId: string; respondWith(response: Promise<Response>): void; waitUntil?(promise: Promise<unknown>): void; }
interface WorkerClients { get(id: string): Promise<{ url: string } | undefined>; }
interface WorkerScope { clients: WorkerClients; location: { origin: string }; addEventListener(type: string, listener: (event: FetchEventLike) => void): void; }

const worker = globalThis as typeof globalThis & Partial<WorkerScope>;
if (worker.clients && worker.addEventListener) {
  const addWorkerListener = worker.addEventListener.bind(worker) as unknown as (type: string, listener: (event: FetchEventLike) => void) => void;
  addWorkerListener("install", event => { event.waitUntil?.(Promise.resolve()); });
  addWorkerListener("activate", event => {
    event.waitUntil?.((worker.clients as WorkerClients & { claim?: () => Promise<void> }).claim?.() ?? Promise.resolve());
  });
  addWorkerListener("fetch", event => {
    const requestUrl = new URL(event.request.url);
    if (requestUrl.origin !== worker.location?.origin) return;
    if (requestUrl.pathname === "/sw.js" || requestUrl.pathname === "/nemo-client.js") return;
    event.respondWith((async () => {
      let nemoId = nemoIdFromPath(requestUrl.pathname);
      if (!nemoId && event.clientId) nemoId = nemoIdFromClientUrl((await worker.clients!.get(event.clientId))?.url ?? "");
      if (!nemoId) return fetch(event.request);
      const device = await loadPairedDevice(nemoId);
      if (!device) return new Response(JSON.stringify({ error: "This browser is not paired with the selected Nemo." }), { status: 401, headers: { "content-type": "application/json" } });
      return forwardScopedNemoRequest(event.request, worker.location!.origin, nemoId, device);
    })());
  });
}

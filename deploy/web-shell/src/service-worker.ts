export interface SessionPageClient { postMessage(message: unknown, transfer: MessagePort[]): void; }
export interface RoutedNemoRequest { target: URL; pathAndQuery: string; }

/** Adds the Nemo prefix to shell API requests while leaving already-scoped page and asset URLs intact. */
export function routeNemoRequest(requestUrl: string | URL, nemoId: string): RoutedNemoRequest {
  const url = new URL(requestUrl);
  const prefix = `/n/${encodeURIComponent(nemoId)}`;
  if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
    const pathAndQuery = `${url.pathname.slice(prefix.length) || "/"}${url.search}`;
    return { target: url, pathAndQuery };
  }
  const pathAndQuery = `${url.pathname}${url.search}`;
  const target = new URL(url);
  target.pathname = `${prefix}${url.pathname === "/" ? "/" : url.pathname}`;
  return { target, pathAndQuery };
}

/** Retrieves the active credential from the controlled page on every request, so worker restarts need no durable state. */
export function requestPageSessionCredential(client: SessionPageClient, nemoId: string, timeoutMs = 2_000): Promise<string | null> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    let settled = false;
    const finish = (credential: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.close();
      resolve(credential);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    channel.port1.onmessage = event => {
      const credential = (event.data as { credential?: unknown } | null)?.credential;
      finish(typeof credential === "string" && credential.length > 0 ? credential : null);
    };
    try { client.postMessage({ type: "nemo-session-request", nemoId }, [channel.port2]); }
    catch { finish(null); }
  });
}

/** Forwards same-origin Nemo requests with the page-held session credential. */
export async function forwardNemoRequest(request: Request, workerOrigin: string, nemoId: string,
  client: SessionPageClient | undefined, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (url.origin !== workerOrigin) return fetcher(request);
  if (!client) return unauthorized();
  const credential = await requestPageSessionCredential(client, nemoId);
  if (!credential) return unauthorized();
  const { target } = routeNemoRequest(request.url, nemoId);
  const headers = new Headers(request.headers);
  headers.set("X-Nemo-Remote-Session", credential);
  const forwarded = new Request(target, { method: request.method, headers, body: request.body, credentials: request.credentials,
    cache: request.cache, redirect: request.redirect, referrer: request.referrer, integrity: request.integrity,
    keepalive: request.keepalive, signal: request.signal, mode: request.mode === "navigate" ? "same-origin" : request.mode,
    ...(request.body ? { duplex: "half" } as RequestInit & { duplex: "half" } : {}) });
  return fetcher(forwarded);
}

function unauthorized(): Response { return new Response(JSON.stringify({ error: "Open this Nemo session with your passkey first." }), { status: 401, headers: { "content-type": "application/json" } }); }

function nemoIdFromPath(pathname: string): string | null {
  const match = /^\/n\/([A-Za-z0-9_-]{1,80})(?:\/|$)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

interface FetchEventLike extends Event { request: Request; clientId: string; respondWith(response: Promise<Response>): void; waitUntil?(promise: Promise<unknown>): void; }
interface WorkerClients { get(id: string): Promise<SessionPageClient | undefined>; }
interface WorkerScope { clients: WorkerClients; location: { origin: string }; addEventListener(type: string, listener: (event: FetchEventLike) => void): void; }

const worker = globalThis as typeof globalThis & Partial<WorkerScope>;
if (worker.clients && worker.addEventListener) {
  const addWorkerListener = worker.addEventListener.bind(worker) as unknown as (type: string, listener: (event: FetchEventLike) => void) => void;
  addWorkerListener("install", event => { event.waitUntil?.(Promise.resolve()); });
  addWorkerListener("activate", event => { event.waitUntil?.((worker.clients as WorkerClients & { claim?: () => Promise<void> }).claim?.() ?? Promise.resolve()); });
  addWorkerListener("fetch", event => {
    const requestUrl = new URL(event.request.url);
    // Cross-origin bypass comes before client lookup or session-message handling.
    if (requestUrl.origin !== worker.location?.origin) return;
    if (requestUrl.pathname === "/sw.js" || requestUrl.pathname === "/app.js" || requestUrl.pathname === "/nemo-client.js") return;
    const nemoId = nemoIdFromPath(requestUrl.pathname);
    if (!nemoId) return;
    event.respondWith((async () => {
      const client = event.clientId ? await worker.clients!.get(event.clientId) : undefined;
      return forwardNemoRequest(event.request, worker.location!.origin, nemoId, client);
    })());
  });
}

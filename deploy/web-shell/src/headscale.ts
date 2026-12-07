import type { Config } from "./config.js";
import type { HeadscaleClient, HeadscaleNode } from "./types.js";
import { isOverlayOrigin } from "./pairing.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function idString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : null;
}

/** Calls the pinned Headscale v1 REST API without logging API keys, pre-auth keys, or response bodies. */
export class HeadscaleRestClient implements HeadscaleClient {
  constructor(private readonly config: Config, private readonly fetcher: typeof fetch = fetch) {}

  async ensureUser(name: string): Promise<{ id: string }> {
    const id = await this.findUser(name);
    if (id) return { id };

    try {
      const created = await this.request("/api/v1/user", { method: "POST", body: JSON.stringify({ name }) });
      const user = object(created.user) ?? created;
      const createdId = idString(user.id);
      if (!createdId || (typeof user.name === "string" && user.name !== name)) throw new Error("Headscale returned an invalid user record");
      return { id: createdId };
    } catch (createError) {
      // A concurrent first login can create this deterministic namespace between our read and create.
      const racedId = await this.findUser(name);
      if (racedId) return { id: racedId };
      throw createError;
    }
  }

  async createPreAuthKey(userId: string, expiresAt: Date): Promise<string> {
    const result = await this.request("/api/v1/preauthkey", {
      method: "POST",
      body: JSON.stringify({ user: userId, reusable: false, ephemeral: false, expiration: expiresAt.toISOString(), aclTags: ["tag:nemo-node"] }),
    });
    const key = object(result.preAuthKey) ?? result;
    if (typeof key.key !== "string" || key.reusable !== false || !Array.isArray(key.aclTags) || !key.aclTags.includes("tag:nemo-node")) {
      throw new Error("Headscale returned an invalid pre-auth key");
    }
    return key.key;
  }

  async listNodes(userName: string): Promise<HeadscaleNode[]> {
    // Tagged nodes belong to Headscale's tagged-device owner, so account association is read from the
    // pre-auth key's recorded user and checked locally rather than trusting the node's tagged owner.
    const result = await this.request("/api/v1/node");
    const nodes = Array.isArray(result.nodes) ? result.nodes : [];
    return nodes.map((value): HeadscaleNode | null => {
      const node = object(value);
      if (!node) return null;
      const id = idString(node.id);
      const name = typeof node.givenName === "string" ? node.givenName : typeof node.name === "string" ? node.name : null;
      const ips = Array.isArray(node.ipAddresses) ? node.ipAddresses : Array.isArray(node.ip_addresses) ? node.ip_addresses : [];
      const preAuthKey = object(node.preAuthKey);
      const keyUser = preAuthKey ? preAuthKey.user : undefined;
      const owner = typeof keyUser === "string" ? keyUser : object(keyUser)?.name;
      const tags = Array.isArray(node.tags) ? node.tags : Array.isArray(preAuthKey?.aclTags) ? preAuthKey.aclTags : [];
      if (owner !== userName || !tags.includes("tag:nemo-node")) return null;
      if (!id || !name || ips.some((ip) => typeof ip !== "string")) return null;
      const overlayIps = (ips as string[]).filter((ip) => isOverlayOrigin(`https://${ip.includes(":") ? `[${ip}]` : ip}`));
      if (!overlayIps.length) return null;
      return { id, name, online: node.online === true, ipAddresses: overlayIps };
    }).filter((node): node is HeadscaleNode => node !== null);
  }

  private async findUser(name: string): Promise<string | null> {
    const query = new URLSearchParams({ name });
    let result: JsonObject;
    try { result = await this.request(`/api/v1/user?${query}`); }
    catch (error) {
      if (error instanceof Error && /HTTP 404$/.test(error.message)) return null;
      throw error;
    }
    const users = Array.isArray(result.users) ? result.users : [result.user ?? result];
    const found = users.map(object).find((user) => user && user.name === name);
    return found ? idString(found.id) : null;
  }

  private async request(path: string, init: RequestInit = {}): Promise<JsonObject> {
    const response = await this.fetcher(new URL(path, this.config.headscaleUrl), {
      ...init,
      headers: { authorization: `Bearer ${this.config.headscaleApiKey}`, "content-type": "application/json", ...init.headers },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Headscale API returned HTTP ${response.status}`);
    const body = object(await response.json());
    if (!body) throw new Error("Headscale API returned an invalid response");
    return body;
  }
}

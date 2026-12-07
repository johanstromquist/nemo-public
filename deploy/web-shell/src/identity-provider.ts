import { jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { Config } from "./config.js";

export interface AuthenticatedIdentity { stableSubject: string; displayName: string; }

/** Applies provider-specific stable identity and allowlist rules after generic OIDC token verification. */
export interface OidcIdentityPolicy {
  resolve(payload: JWTPayload, accessToken: string | undefined, keys: JWTVerifyGetKey): Promise<AuthenticatedIdentity>;
}

class PorterIdentityPolicy implements OidcIdentityPolicy {
  async resolve(payload: JWTPayload): Promise<AuthenticatedIdentity> {
    if (typeof payload.sub !== "string") throw new Error("OIDC subject is missing");
    return { stableSubject: payload.sub, displayName: typeof payload.name === "string" ? payload.name : payload.sub };
  }
}

class EntraIdentityPolicy implements OidcIdentityPolicy {
  constructor(private readonly config: Config, private readonly fetcher: typeof fetch) {}

  async resolve(payload: JWTPayload, accessToken: string | undefined, keys: JWTVerifyGetKey): Promise<AuthenticatedIdentity> {
    if (payload.tid !== this.config.entraTenantId || typeof payload.oid !== "string" || !isGuid(payload.oid)) throw new Error("Entra tenant or object ID did not match configured tenant");
    if (this.config.requiredGroups.length === 0) throw new Error("Entra group allowlist is empty");
    let groups = Array.isArray(payload.groups) ? payload.groups.filter((value): value is string => typeof value === "string") : [];
    const claimNames = payload._claim_names as Record<string, unknown> | undefined;
    if (payload.hasgroups === true || typeof claimNames?.groups === "string") {
      if (!accessToken) throw new Error("Entra group overage cannot be resolved safely");
      const { payload: accessClaims } = await jwtVerify(accessToken, keys, {
        audience: ["https://graph.microsoft.com", "00000003-0000-0000-c000-000000000000"],
        issuer: [`https://login.microsoftonline.com/${this.config.entraTenantId}/v2.0`, `https://sts.windows.net/${this.config.entraTenantId}/`],
        algorithms: ["RS256"],
      });
      if (accessClaims.tid !== this.config.entraTenantId || accessClaims.oid !== payload.oid) throw new Error("Graph access token tenant or user did not match configured identity");
      groups = await this.graphGroups(accessToken, payload.oid);
    }
    if (!groups.some((group) => this.config.requiredGroups.includes(group))) throw new Error("User is not in an allowed Entra group");
    return { stableSubject: `${payload.oid}|${payload.tid}`, displayName: typeof payload.name === "string" ? payload.name : payload.sub! };
  }

  private async graphGroups(accessToken: string, oid: string): Promise<string[]> {
    const endpoint = new URL(`/v1.0/users/${encodeURIComponent(oid)}/transitiveMemberOf/microsoft.graph.group?$select=id`, "https://graph.microsoft.com");
    const groups: string[] = [];
    let next: URL | undefined = endpoint;
    while (next) {
      if (next.protocol !== "https:" || next.hostname !== "graph.microsoft.com" || next.port || next.username || next.password) throw new Error("Graph pagination escaped the fixed Microsoft Graph origin");
      const response = await this.fetcher(next, { headers: { authorization: `Bearer ${accessToken}` }, redirect: "error" });
      if (!response.ok) throw new Error(`Microsoft Graph group lookup failed with HTTP ${response.status}`);
      const page = await response.json() as { value?: Array<{ id?: unknown }>; "@odata.nextLink"?: string };
      for (const item of page.value ?? []) if (typeof item.id === "string") groups.push(item.id);
      next = page["@odata.nextLink"] ? new URL(page["@odata.nextLink"]) : undefined;
    }
    return groups;
  }
}

function isGuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }

export function createIdentityPolicy(config: Config, fetcher: typeof fetch): OidcIdentityPolicy {
  return config.provider === "entra" ? new EntraIdentityPolicy(config, fetcher) : new PorterIdentityPolicy();
}

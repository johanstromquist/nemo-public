import { readFileSync } from "node:fs";

export interface Config {
  publicOrigin: URL;
  issuer: URL;
  provider: "porter" | "entra";
  clientId: string;
  clientSecret: string;
  databaseUrl: string;
  sessionIdleMs: number;
  sessionAbsoluteMs: number;
  entraTenantId?: string;
  requiredGroups: string[];
  oidcBackchannelBaseUrl?: URL;
  headscaleUrl: URL;
  headscaleApiKey: string;
  port: number;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function secret(env: NodeJS.ProcessEnv): string {
  const value = env.NEMO_OIDC_CLIENT_SECRET_FILE ? readFileSync(env.NEMO_OIDC_CLIENT_SECRET_FILE, "utf8").trim() : required(env, "NEMO_OIDC_CLIENT_SECRET");
  if (!value) throw new Error("OIDC client secret is empty");
  return value;
}

function valueOrFile(env: NodeJS.ProcessEnv, valueKey: string, fileKey: string): string {
  if (env[fileKey]) return readFileSync(env[fileKey]!, "utf8").trim();
  return required(env, valueKey);
}

function httpsUrl(value: string, key: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error(`${key} must be an HTTPS origin or URL without credentials, query, or fragment`);
  return url;
}

function backchannelUrl(value: string): URL {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash) throw new Error("NEMO_OIDC_BACKCHANNEL_BASE_URL must use HTTPS or loopback HTTP without credentials, query, or fragment");
  return url;
}

/** Loads required OIDC, persistence, and public-origin settings; production cookies require HTTPS. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicOrigin = httpsUrl(required(env, "NEMO_WEB_PUBLIC_ORIGIN"), "NEMO_WEB_PUBLIC_ORIGIN");
  if (publicOrigin.pathname !== "/") throw new Error("NEMO_WEB_PUBLIC_ORIGIN must be an origin without a path");
  const provider = required(env, "NEMO_OIDC_PROVIDER");
  if (provider !== "porter" && provider !== "entra") throw new Error("NEMO_OIDC_PROVIDER must be porter or entra");
  const issuer = httpsUrl(required(env, "NEMO_OIDC_ISSUER"), "NEMO_OIDC_ISSUER");
  const headscaleUrl = httpsUrl(required(env, "HEADSCALE_URL"), "HEADSCALE_URL");
  if (headscaleUrl.pathname !== "/") throw new Error("HEADSCALE_URL must be an origin without a path");
  const tenantId = provider === "entra" ? required(env, "NEMO_ENTRA_TENANT_ID") : undefined;
  if (tenantId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId)) throw new Error("NEMO_ENTRA_TENANT_ID must be a tenant GUID");
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 through 65535");
  const databaseUrl = valueOrFile(env, "DATABASE_URL", "DATABASE_URL_FILE");
  if (!/^postgres(?:ql)?:\/\//i.test(databaseUrl)) throw new Error("DATABASE_URL must use PostgreSQL");
  return {
    publicOrigin, issuer, provider,
    clientId: required(env, "NEMO_OIDC_CLIENT_ID"), clientSecret: secret(env),
    databaseUrl,
    sessionIdleMs: 8 * 60 * 60_000,
    sessionAbsoluteMs: 24 * 60 * 60_000,
    entraTenantId: tenantId,
    requiredGroups: (env.NEMO_OIDC_REQUIRED_GROUPS ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    oidcBackchannelBaseUrl: env.NEMO_OIDC_BACKCHANNEL_BASE_URL ? backchannelUrl(env.NEMO_OIDC_BACKCHANNEL_BASE_URL) : undefined,
    headscaleUrl,
    headscaleApiKey: valueOrFile(env, "HEADSCALE_API_KEY", "HEADSCALE_API_KEY_FILE"),
    port,
  };
}

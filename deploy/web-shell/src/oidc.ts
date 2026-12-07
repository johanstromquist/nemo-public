import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from "jose";
import { createHash } from "node:crypto";
import type { Config } from "./config.js";
import { equalSecret, randomToken, tokenHash } from "./crypto.js";
import { createIdentityPolicy, type OidcIdentityPolicy } from "./identity-provider.js";
import type { OidcIdentity, WebShellStore } from "./types.js";

interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; end_session_endpoint?: string; }
interface TokenResponse { id_token?: string; access_token?: string; }
type Fetcher = typeof fetch;
type KeyResolver = JWTVerifyGetKey;
export interface OidcTestHooks { fetcher?: Fetcher; now?: () => number; keyResolver?: (url: URL) => KeyResolver; identityPolicy?: OidcIdentityPolicy; }

function endpointUrl(url: string, backchannel?: URL): URL {
  const parsed = new URL(url);
  if (!backchannel) return parsed;
  // Keep the issuer-provided path while routing only server-to-server traffic through the private origin.
  return new URL(`${parsed.pathname}${parsed.search}`, backchannel);
}

async function jsonResponse<T>(response: Response, description: string): Promise<T> {
  if (!response.ok) throw new Error(`${description} failed with HTTP ${response.status}`);
  return await response.json() as T;
}

export class OidcService {
  private readonly cache = new Map<string, { discovery: Discovery; fetchedAt: number }>();
  private readonly fetcher: Fetcher;
  private readonly now: () => number;
  private readonly keyResolver: (url: URL) => KeyResolver;
  private readonly identityPolicy: OidcIdentityPolicy;
  constructor(private readonly config: Config, private readonly store: WebShellStore, hooks: OidcTestHooks = {}) {
    this.fetcher = hooks.fetcher ?? fetch;
    this.now = hooks.now ?? Date.now;
    this.keyResolver = hooks.keyResolver ?? ((url) => createRemoteJWKSet(url, { [customFetch]: (input, init) => fetch(input, { ...init, redirect: "error" }) }));
    this.identityPolicy = hooks.identityPolicy ?? createIdentityPolicy(config, this.fetcher);
  }

  private async discovery(): Promise<Discovery> {
    const key = this.config.issuer.href;
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.fetchedAt < 5 * 60_000) return cached.discovery;
    const url = new URL(".well-known/openid-configuration", `${this.config.issuer.href.replace(/\/$/, "")}/`);
    const result = await jsonResponse<Discovery>(await this.fetcher(endpointUrl(url.href, this.config.oidcBackchannelBaseUrl), { redirect: "error" }), "OIDC discovery");
    if (result.issuer !== this.config.issuer.href) throw new Error("OIDC discovery issuer did not match configured issuer");
    for (const endpoint of [result.authorization_endpoint, result.token_endpoint, result.jwks_uri]) {
      if (new URL(endpoint).protocol !== "https:") throw new Error("OIDC endpoints must use HTTPS");
    }
    if (result.end_session_endpoint && new URL(result.end_session_endpoint).protocol !== "https:") throw new Error("OIDC logout endpoint must use HTTPS");
    this.cache.set(key, { discovery: result, fetchedAt: this.now() });
    return result;
  }

  async beginLogin(): Promise<{ location: string; state: string }> {
    const discovery = await this.discovery();
    const state = randomToken(32);
    const nonce = randomToken(32);
    const verifier = randomToken(48);
    await this.store.saveTransaction(tokenHash(state), { nonce, verifier, expiresAt: this.now() + 10 * 60_000 });
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorize = new URL(discovery.authorization_endpoint);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", this.config.clientId);
    authorize.searchParams.set("redirect_uri", new URL("/auth/callback", this.config.publicOrigin).href);
    authorize.searchParams.set("scope", this.config.provider === "entra" ? "openid profile email User.Read" : "openid profile email");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("nonce", nonce);
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    return { location: authorize.href, state };
  }

  async logoutUrl(): Promise<string | undefined> {
    const endpoint = (await this.discovery()).end_session_endpoint;
    if (!endpoint) return undefined;
    const logout = new URL(endpoint);
    logout.searchParams.set("client_id", this.config.clientId);
    logout.searchParams.set("post_logout_redirect_uri", new URL("/", this.config.publicOrigin).href);
    return logout.href;
  }

  async completeLogin(code: string, queryState: string, cookieState: string): Promise<OidcIdentity> {
    if (!equalSecret(queryState, cookieState)) throw new Error("OIDC state did not match browser transaction");
    const transaction = await this.store.consumeTransaction(tokenHash(queryState), this.now());
    if (!transaction) throw new Error("OIDC state is unknown, expired, or already used");
    const discovery = await this.discovery();
    const tokenUrl = endpointUrl(discovery.token_endpoint, this.config.oidcBackchannelBaseUrl);
    const form = new URLSearchParams({ grant_type: "authorization_code", code, client_id: this.config.clientId, client_secret: this.config.clientSecret, redirect_uri: new URL("/auth/callback", this.config.publicOrigin).href, code_verifier: transaction.verifier });
    const tokens = await jsonResponse<TokenResponse>(await this.fetcher(tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "error" }), "OIDC token exchange");
    if (!tokens.id_token) throw new Error("OIDC token response did not contain an ID token");
    const jwks = this.keyResolver(endpointUrl(discovery.jwks_uri, this.config.oidcBackchannelBaseUrl));
    const { payload } = await jwtVerify(tokens.id_token, jwks, { issuer: this.config.issuer.href, audience: this.config.clientId, algorithms: ["RS256", "ES256"] });
    if (payload.nonce !== transaction.nonce || typeof payload.sub !== "string" || Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== this.config.clientId) throw new Error("OIDC nonce, authorized party, or subject validation failed");
    const resolved = await this.identityPolicy.resolve(payload, tokens.access_token, jwks);
    return { issuer: this.config.issuer.href, subject: payload.sub, ...resolved };
  }
}

import { isIP } from "node:net";
import postgres, { type Sql } from "postgres";
import type { OidcTransaction, PairedNemo, WebSession, WebShellStore } from "./types.js";

/** Persists revocable sessions and owner-scoped Nemo registrations in PostgreSQL. */
export class PostgresStore implements WebShellStore {
  private constructor(private readonly sql: Sql) {}

  static async connect(databaseUrl: string): Promise<PostgresStore> {
    const store = new PostgresStore(postgres(databaseUrl, { max: 10, idle_timeout: 20, ssl: resolvePostgresSsl(databaseUrl, process.env.NODE_ENV) }));
    await store.initialize();
    return store;
  }

  async close(): Promise<void> { await this.sql.end({ timeout: 5 }); }

  private async initialize(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS web_sessions (
        session_hash TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL,
        stable_subject TEXT NOT NULL, display_name TEXT NOT NULL,
        created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL, absolute_expires_at BIGINT NOT NULL
      )`;
    await this.sql`
      CREATE TABLE IF NOT EXISTS oidc_transactions (
        state_hash TEXT PRIMARY KEY, nonce TEXT NOT NULL, verifier TEXT NOT NULL, expires_at BIGINT NOT NULL
      )`;
    await this.sql`
      CREATE TABLE IF NOT EXISTS paired_nemos (
        nemo_id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, label TEXT NOT NULL,
        overlay_origin TEXT NOT NULL, online BOOLEAN NOT NULL DEFAULT FALSE, created_at BIGINT NOT NULL
      )`;
    await this.sql`CREATE INDEX IF NOT EXISTS paired_nemos_owner_idx ON paired_nemos(owner_sub, created_at)`;
    await this.sql`
      CREATE TABLE IF NOT EXISTS paired_nemo_credentials (
        nemo_id TEXT NOT NULL REFERENCES paired_nemos(nemo_id) ON DELETE CASCADE,
        owner_sub TEXT NOT NULL, credential_id TEXT NOT NULL,
        PRIMARY KEY (nemo_id, credential_id)
      )`;
  }

  async saveTransaction(stateHash: string, transaction: OidcTransaction): Promise<void> {
    await this.sql`DELETE FROM oidc_transactions WHERE expires_at <= ${transaction.expiresAt - 10 * 60_000}`;
    await this.sql`INSERT INTO oidc_transactions (state_hash, nonce, verifier, expires_at) VALUES (${stateHash}, ${transaction.nonce}, ${transaction.verifier}, ${transaction.expiresAt})`;
  }

  async consumeTransaction(stateHash: string, now: number): Promise<OidcTransaction | null> {
    const [row] = await this.sql`DELETE FROM oidc_transactions WHERE state_hash = ${stateHash} AND expires_at > ${now} RETURNING nonce, verifier, expires_at`;
    return row ? { nonce: row.nonce, verifier: row.verifier, expiresAt: Number(row.expires_at) } : null;
  }

  async createSession(session: WebSession): Promise<void> {
    await this.sql`DELETE FROM web_sessions WHERE absolute_expires_at <= ${session.createdAt} OR last_seen_at <= ${session.createdAt - 8 * 60 * 60_000}`;
    await this.sql`INSERT INTO web_sessions (session_hash, issuer, subject, stable_subject, display_name, created_at, last_seen_at, absolute_expires_at)
      VALUES (${session.sessionHash}, ${session.issuer}, ${session.subject}, ${session.stableSubject}, ${session.displayName}, ${session.createdAt}, ${session.lastSeenAt}, ${session.absoluteExpiresAt})`;
  }

  async getSession(sessionHash: string, now: number): Promise<WebSession | null> {
    const [row] = await this.sql`UPDATE web_sessions SET last_seen_at = ${now}
      WHERE session_hash = ${sessionHash} AND absolute_expires_at > ${now} AND last_seen_at > ${now - 8 * 60 * 60_000}
      RETURNING session_hash, issuer, subject, stable_subject, display_name, created_at, last_seen_at, absolute_expires_at`;
    if (!row) await this.sql`DELETE FROM web_sessions WHERE session_hash = ${sessionHash} AND (absolute_expires_at <= ${now} OR last_seen_at <= ${now - 8 * 60 * 60_000})`;
    return row ? {
      sessionHash: row.session_hash, issuer: row.issuer, subject: row.subject, stableSubject: row.stable_subject,
      displayName: row.display_name, createdAt: Number(row.created_at), lastSeenAt: Number(row.last_seen_at), absoluteExpiresAt: Number(row.absolute_expires_at),
    } : null;
  }

  async revokeSession(sessionHash: string): Promise<void> { await this.sql`DELETE FROM web_sessions WHERE session_hash = ${sessionHash}`; }

  async listNemos(ownerSub: string): Promise<PairedNemo[]> {
    const rows = await this.sql`SELECT nemo_id, owner_sub, label, overlay_origin, online FROM paired_nemos WHERE owner_sub = ${ownerSub} ORDER BY created_at, nemo_id`;
    const credentials = await this.sql`SELECT nemo_id, credential_id FROM paired_nemo_credentials WHERE owner_sub = ${ownerSub}`;
    const ids = new Map<string, string[]>();
    for (const row of credentials) ids.set(row.nemo_id, [...(ids.get(row.nemo_id) ?? []), row.credential_id]);
    return rows.map((row) => ({ id: row.nemo_id, ownerSub: row.owner_sub, label: row.label, overlayOrigin: row.overlay_origin, online: row.online, credentialIds: ids.get(row.nemo_id) ?? [] }));
  }

  async getNemo(id: string): Promise<PairedNemo | null> {
    const [row] = await this.sql`SELECT nemo_id, owner_sub, label, overlay_origin, online FROM paired_nemos WHERE nemo_id = ${id}`;
    if (!row) return null;
    const credentials = await this.sql`SELECT credential_id FROM paired_nemo_credentials WHERE nemo_id = ${id} AND owner_sub = ${row.owner_sub}`;
    return { id: row.nemo_id, ownerSub: row.owner_sub, label: row.label, overlayOrigin: row.overlay_origin, online: row.online, credentialIds: credentials.map(item => item.credential_id) };
  }

  async saveNemo(nemo: PairedNemo): Promise<void> {
    const rows = await this.sql`INSERT INTO paired_nemos (nemo_id, owner_sub, label, overlay_origin, online, created_at)
      VALUES (${nemo.id}, ${nemo.ownerSub}, ${nemo.label}, ${nemo.overlayOrigin}, ${nemo.online}, ${Date.now()})
      ON CONFLICT (nemo_id) DO UPDATE SET label = EXCLUDED.label, overlay_origin = EXCLUDED.overlay_origin, online = EXCLUDED.online
      WHERE paired_nemos.owner_sub = EXCLUDED.owner_sub RETURNING nemo_id`;
    if (rows.length === 0) throw new Error("Nemo ID is already paired to another owner");
    for (const credentialId of nemo.credentialIds ?? []) {
      await this.sql`INSERT INTO paired_nemo_credentials (nemo_id, owner_sub, credential_id) VALUES (${nemo.id}, ${nemo.ownerSub}, ${credentialId}) ON CONFLICT (nemo_id, credential_id) DO NOTHING`;
    }
  }
}

/** Production connections require TLS unless the database URL explicitly selects a private container-only connection. */
export function resolvePostgresSsl(databaseUrl: string, nodeEnv: string | undefined): false | "require" | undefined {
  const url = new URL(databaseUrl);
  if (url.searchParams.get("sslmode") === "disable") {
    if (nodeEnv === "production" && !isPrivatePostgresHost(url.hostname)) {
      throw new Error("sslmode=disable is allowed in production only for private PostgreSQL hosts");
    }
    return false;
  }
  return nodeEnv === "production" ? "require" : undefined;
}

function isPrivatePostgresHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || (/^127(?:\.\d{1,3}){3}$/.test(host) && isIP(host) === 4)) return true;
  if (isIP(host) === 4) {
    const [first, second] = host.split(".").map(Number);
    return first === 10 || (first === 172 && second! >= 16 && second! <= 31) || (first === 192 && second === 168);
  }
  return isIP(host) === 0 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host);
}

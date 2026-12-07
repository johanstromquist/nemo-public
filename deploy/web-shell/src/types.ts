export interface OidcIdentity {
  issuer: string;
  subject: string;
  stableSubject: string;
  displayName: string;
}

export interface OidcTransaction {
  nonce: string;
  verifier: string;
  expiresAt: number;
}

export interface WebSession extends OidcIdentity {
  sessionHash: string;
  createdAt: number;
  lastSeenAt: number;
  absoluteExpiresAt: number;
}

export interface PairedNemo {
  id: string;
  ownerSub: string;
  label: string;
  overlayOrigin: string;
  online: boolean;
  /** Owner-bound passkey credential IDs accepted by this desktop. */
  credentialIds?: string[];
}

export interface HeadscaleNode {
  id: string;
  name: string;
  online: boolean;
  ipAddresses: string[];
}

/** Stores one-time OIDC transactions, revocable sessions, and owner-bound Nemo registrations. */
export interface WebShellStore {
  saveTransaction(stateHash: string, transaction: OidcTransaction): Promise<void>;
  consumeTransaction(stateHash: string, now: number): Promise<OidcTransaction | null>;
  createSession(session: WebSession): Promise<void>;
  getSession(sessionHash: string, now: number): Promise<WebSession | null>;
  revokeSession(sessionHash: string): Promise<void>;
  listNemos(ownerSub: string): Promise<PairedNemo[]>;
  getNemo(id: string): Promise<PairedNemo | null>;
  saveNemo(nemo: PairedNemo): Promise<void>;
}

/** Resolves the authenticated account's Headscale namespace and its enrolled nodes. */
export interface HeadscaleClient {
  ensureUser(name: string): Promise<{ id: string }>;
  createPreAuthKey(userId: string, expiresAt: Date): Promise<string>;
  listNodes(userId: string): Promise<HeadscaleNode[]>;
}

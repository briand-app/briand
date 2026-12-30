/**
 * Connector registration entries, actor provenance, and shared WebCrypto primitives.
 */

export const ACTOR_ORIGIN_CLASSES = ['user', 'tool', 'external', 'agent'] as const;
export type ActorOriginClass = (typeof ACTOR_ORIGIN_CLASSES)[number];
export type ConnectorMemoryScope = 'fact' | 'preference' | 'decision' | 'constraint' | 'session' | '*';

export const DEFAULT_CONNECTOR_MEMORY_SCOPES: readonly ConnectorMemoryScope[] = [
  'fact',
  'preference',
  'decision',
  'constraint',
  'session',
];

const CONNECTOR_CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface ActorProvenance {
  actorId: string;
  originClass: ActorOriginClass;
  registrationEntryId?: string;
  grantGeneration?: number;
  clientId?: string;
  displayName?: string;
  verifiedOrigin?: string;
  recordedAt?: string;
}

export async function sha256Hex(value: string | Uint8Array | undefined): Promise<string> {
  const bytes =
    value === undefined ? new Uint8Array(0) : typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function ownerDidHash(ownerDid: string): Promise<string> {
  if (typeof ownerDid !== 'string' || !ownerDid.startsWith('did:')) {
    throw new Error('Invalid owner DID.');
  }
  return sha256Hex(ownerDid);
}

/**
 * Registration entry binding an external MCP Connector (`claude-code`,
 * `codex`, `cursor`, OAuth 2.1 client, etc.) to a scoped connector identity,
 * allowed protocol/memory scopes, and revocable `grantGeneration`.
 */
export interface ConnectorRegistrationEntry {
  entryId: string;
  ownerDid: string;
  spiffeId: string;
  clientId: string;
  displayName: string;
  /** Verified HTTPS origin for CIMD-backed OAuth clients; omitted for unverified DCR or local CLI clients. */
  verifiedOrigin?: string;
  allowedProtocols: string[];
  allowedMemoryScopes: ConnectorMemoryScope[];
  /** Owner-approved OAuth operation scopes bound to this connector registration. */
  grantedScopes?: string[];
  /** Owner-approved access through the account worker for this connection lineage. */
  moduleAccess?: Record<string, 'read' | 'write'>;
  grantGeneration: number;
  /** Stable connection lineage preserved across OAuth scope upgrades and rotated on revoke/replace. Defaults to `grantGeneration` when absent. */
  lineageGeneration?: number;
  defaultTtlSeconds: number;
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Returns the stable connection lineage for continuity checks (apps, jobs, collections, idempotency). */
export function connectorLineageGeneration(
  entry: Pick<ConnectorRegistrationEntry, 'grantGeneration' | 'lineageGeneration'>,
): number {
  return entry.lineageGeneration ?? entry.grantGeneration;
}

export function assertValidConnectorClientId(clientId: string): string {
  if (typeof clientId !== 'string' || !CONNECTOR_CLIENT_ID_PATTERN.test(clientId) || clientId.includes('..')) {
    throw new Error('Invalid connector clientId for SPIFFE ID; expected 1-64 lowercase [a-z0-9._-] characters.');
  }
  return clientId;
}

export function buildConnectorSpiffeId(ownerHash: string, clientId: string): string {
  if (!/^[a-f0-9]{16,64}$/.test(ownerHash)) throw new Error('Invalid owner hash for connector ID.');
  const validClient = assertValidConnectorClientId(clientId);
  return `spiffe://enbox.id/owner/${ownerHash}/connector/${validClient}`;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid base64url string.');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

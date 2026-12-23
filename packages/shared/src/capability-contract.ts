/**
 * SPIFFE/SPIRE-inspired connector registration entries, actor provenance,
 * machine-enclave session sealing, and shared WebCrypto primitives.
 *
 * Trust Hierarchy:
 * - Trust domain: `enbox.id`
 * - Coordinator SPIFFE IDs: `spiffe://enbox.id/owner/<hash>/coordinator/<id>`
 * - Connector SPIFFE IDs: `spiffe://enbox.id/owner/<hash>/connector/<clientId>`
 */

export const SPIFFE_TRUST_DOMAIN = 'enbox.id';

export const WORKLOAD_KINDS = ['worker', 'coordinator', 'connector'] as const;
export type WorkloadKind = (typeof WORKLOAD_KINDS)[number];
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

export const CONNECTOR_CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface SpiffeActorProvenance {
  spiffeId: string;
  workloadKind: WorkloadKind;
  originClass: ActorOriginClass;
  parentSpiffeId?: string;
  registrationEntryId?: string;
  grantGeneration?: number;
  svidId?: string;
  clientId?: string;
  displayName?: string;
  verifiedOrigin?: string;
  taintLabels?: string[];
  recordedAt: string;
}

export async function sha256Hex(value: string | Uint8Array | undefined): Promise<string> {
  const bytes =
    value === undefined ? new Uint8Array(0) : typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function ownerDidHash(ownerDid: string): Promise<string> {
  if (typeof ownerDid !== 'string' || !ownerDid.startsWith('did:')) {
    throw new Error('Invalid owner DID for SPIFFE provenance.');
  }
  return sha256Hex(ownerDid);
}

const SPIFFE_ACTOR_ID_PATTERN = new RegExp(
  `^spiffe://${SPIFFE_TRUST_DOMAIN.replace(/\./g, '\\.')}/owner/([a-f0-9]{6,64})/(worker|coordinator|connector)/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})$`,
);

export function validateSpiffeActorProvenance(value: unknown): { valid: boolean; reason?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { valid: false, reason: 'Provenance must be an object.' };
  }
  const prov = value as Partial<SpiffeActorProvenance>;
  const match = typeof prov.spiffeId === 'string' ? SPIFFE_ACTOR_ID_PATTERN.exec(prov.spiffeId) : null;
  if (!match || match[3].includes('..')) {
    return {
      valid: false,
      reason: `Provenance spiffeId must be a valid actor ID in trust domain "${SPIFFE_TRUST_DOMAIN}".`,
    };
  }
  if (!(WORKLOAD_KINDS as readonly string[]).includes(String(prov.workloadKind))) {
    return { valid: false, reason: 'Invalid provenance workloadKind.' };
  }
  if (match[2] !== prov.workloadKind) {
    return { valid: false, reason: 'Provenance spiffeId workload segment must match workloadKind.' };
  }
  if (!(ACTOR_ORIGIN_CLASSES as readonly string[]).includes(String(prov.originClass))) {
    return { valid: false, reason: 'Invalid provenance originClass.' };
  }
  if (typeof prov.recordedAt !== 'string' || !Number.isFinite(Date.parse(prov.recordedAt))) {
    return { valid: false, reason: 'Invalid provenance recordedAt timestamp.' };
  }
  return { valid: true };
}

/**
 * SPIRE-style Registration Entry binding an external MCP Connector (`claude-code`,
 * `codex`, `cursor`, OAuth 2.1 client, etc.) to a scoped `spiffe://enbox.id` identity,
 * allowed protocol/memory scopes, and revocable `grantGeneration`.
 */
export interface ConnectorRegistrationEntry {
  entryId: string;
  ownerDid: string;
  parentSpiffeId: string;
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

export function buildCoordinatorSpiffeId(ownerHash: string, coordinatorId = 'coordinator'): string {
  if (!/^[a-f0-9]{16,64}$/.test(ownerHash)) throw new Error('Invalid owner hash for SPIFFE ID.');
  if (!/^[a-z0-9_-]{1,64}$/i.test(coordinatorId)) throw new Error('Invalid coordinator ID for SPIFFE ID.');
  return `spiffe://${SPIFFE_TRUST_DOMAIN}/owner/${ownerHash}/coordinator/${coordinatorId}`;
}

export function buildConnectorSpiffeId(ownerHash: string, clientId: string): string {
  if (!/^[a-f0-9]{16,64}$/.test(ownerHash)) throw new Error('Invalid owner hash for SPIFFE ID.');
  const validClient = assertValidConnectorClientId(clientId);
  return `spiffe://${SPIFFE_TRUST_DOMAIN}/owner/${ownerHash}/connector/${validClient}`;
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

export async function generateEd25519KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  privateKeyJwk: JsonWebKey;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const [privateKeyJwk, exportedPublic] = await Promise.all([
    crypto.subtle.exportKey('jwk', pair.privateKey),
    crypto.subtle.exportKey('jwk', pair.publicKey),
  ]);
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privateKeyJwk,
    publicKeyJwk: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: String(exportedPublic.x),
    },
  };
}

const svidVerifyKeyCache = new Map<string, Promise<CryptoKey>>();

export function getCachedEd25519VerifyKey(x: string): Promise<CryptoKey> {
  let cached = svidVerifyKeyCache.get(x);
  if (!cached) {
    if (svidVerifyKeyCache.size >= 256) {
      const oldest = svidVerifyKeyCache.keys().next().value;
      if (oldest !== undefined) svidVerifyKeyCache.delete(oldest);
    }
    cached = crypto.subtle
      .importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x }, { name: 'Ed25519' }, false, ['verify'])
      .catch(err => {
        svidVerifyKeyCache.delete(x);
        throw err;
      });
    svidVerifyKeyCache.set(x, cached);
  }
  return cached;
}

const machineEcdhKeyCache = new Map<string, Promise<CryptoKey>>();

function getCachedMachineEcdhPublicKey(machinePublicKeyJwk: JsonWebKey): Promise<CryptoKey> {
  const cacheKey = `${machinePublicKeyJwk.kty ?? ''}:${machinePublicKeyJwk.crv ?? ''}:${machinePublicKeyJwk.x ?? ''}:${machinePublicKeyJwk.y ?? ''}`;
  let cached = machineEcdhKeyCache.get(cacheKey);
  if (!cached) {
    if (machineEcdhKeyCache.size >= 64) {
      const oldest = machineEcdhKeyCache.keys().next().value;
      if (oldest !== undefined) machineEcdhKeyCache.delete(oldest);
    }
    cached = crypto.subtle
      .importKey('jwk', machinePublicKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
      .catch(err => {
        machineEcdhKeyCache.delete(cacheKey);
        throw err;
      });
    machineEcdhKeyCache.set(cacheKey, cached);
  }
  return cached;
}

/**
 * Enclave-sealed envelope for a delegated remote DWN read session (`@enbox/connect`),
 * ensuring the multi-tenant Gateway cannot decrypt user DWN records without the
 * owner's isolated Worker Machine enclave key.
 */
export interface SealedMachineDelegatedSessionEnvelope {
  version: 1;
  ownerDid: string;
  contextId: string;
  grantGeneration: number;
  machineId?: string;
  epk: JsonWebKey;
  iv: string;
  ciphertext: string;
  sealedAt: string;
}

function buildDelegatedSessionAad(ownerDid: string, contextId: string, grantGeneration: number): Uint8Array {
  return new TextEncoder().encode(`enbox-delegated-dwn-session-v1\0${ownerDid}\0${contextId}\0${grantGeneration}`);
}

export async function sealDelegatedSessionForMachine<TPayload = Record<string, unknown>>(params: {
  ownerDid: string;
  contextId: string;
  grantGeneration: number;
  machineId?: string;
  sessionPayload: TPayload;
  machinePublicKeyJwk: JsonWebKey;
  sealedAt?: string;
}): Promise<SealedMachineDelegatedSessionEnvelope> {
  const machinePubKey = await getCachedMachineEcdhPublicKey(params.machinePublicKeyJwk);
  const ephemeralPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
  ])) as CryptoKeyPair;
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: machinePubKey },
    ephemeralPair.privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = buildDelegatedSessionAad(params.ownerDid, params.contextId, params.grantGeneration);
  const plaintext = new TextEncoder().encode(JSON.stringify(params.sessionPayload));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad as BufferSource }, aesKey, plaintext),
  );
  const epk = await crypto.subtle.exportKey('jwk', ephemeralPair.publicKey);
  return {
    version: 1,
    ownerDid: params.ownerDid,
    contextId: params.contextId,
    grantGeneration: params.grantGeneration,
    ...(params.machineId ? { machineId: params.machineId } : {}),
    epk,
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(encrypted),
    sealedAt: params.sealedAt ?? new Date().toISOString(),
  };
}

export async function unsealDelegatedSessionInMachine<TPayload = Record<string, unknown>>(
  envelope: SealedMachineDelegatedSessionEnvelope,
  machinePrivateKey: CryptoKey,
  expectations?: {
    expectedOwnerDid?: string;
    expectedContextId?: string;
    expectedGrantGeneration?: number;
  },
): Promise<TPayload> {
  if (
    !envelope ||
    envelope.version !== 1 ||
    typeof envelope.ownerDid !== 'string' ||
    typeof envelope.contextId !== 'string'
  ) {
    throw new Error('Invalid SealedMachineDelegatedSessionEnvelope.');
  }
  if (expectations?.expectedOwnerDid && envelope.ownerDid !== expectations.expectedOwnerDid) {
    throw new Error('Delegated session envelope ownerDid mismatch.');
  }
  if (expectations?.expectedContextId && envelope.contextId !== expectations.expectedContextId) {
    throw new Error('Delegated session envelope contextId mismatch.');
  }
  if (
    expectations?.expectedGrantGeneration !== undefined &&
    envelope.grantGeneration !== expectations.expectedGrantGeneration
  ) {
    throw new Error('Delegated session envelope grantGeneration mismatch.');
  }
  const epk = await crypto.subtle.importKey('jwk', envelope.epk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: epk },
    machinePrivateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const iv = fromBase64Url(envelope.iv);
  const ciphertext = fromBase64Url(envelope.ciphertext);
  const aad = buildDelegatedSessionAad(envelope.ownerDid, envelope.contextId, envelope.grantGeneration);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
    aesKey,
    ciphertext as BufferSource,
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as TPayload;
}

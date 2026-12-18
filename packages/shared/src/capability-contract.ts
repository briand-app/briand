/**
 * SPIFFE/SPIRE-inspired workload attestation, registration entries, FIDES
 * information-flow control, and Capability SVID contract.
 *
 * Trust Hierarchy:
 * - Trust domain: `enbox.id`
 * - Workload SPIFFE IDs: `spiffe://enbox.id/owner/<hash>/lot/<slot>/worker/<did>`
 * - Coordinator SPIFFE IDs: `spiffe://enbox.id/owner/<hash>/coordinator/<id>`
 * - Capability SPIFFE IDs: `spiffe://enbox.id/owner/<hash>/capability/<id>`
 * - Connector SPIFFE IDs: `spiffe://enbox.id/owner/<hash>/connector/<clientId>`
 */

export const SPIFFE_TRUST_DOMAIN = 'enbox.id';

export type StandardCapabilityId =
  | 'inference'
  | 'search'
  | 'media'
  | 'sandbox-parser'
  | 'validator'
  | 'aggregator';

export type CustomCapabilityId = `custom:${string}`;
export type CapabilityId = StandardCapabilityId | CustomCapabilityId;

export type FidesTaintLabel = 'private-dwn' | 'untrusted-external' | 'cross-slot';
export type TaintedSearchMode = 'quarantined-preplan' | 'strict-block';
export type JevSafetyStage = 'input' | 'context' | 'tool' | 'tool-result' | 'output' | 'memory';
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
  taintLabels?: FidesTaintLabel[];
  recordedAt: string;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function ownerDidHash(ownerDid: string): Promise<string> {
  if (typeof ownerDid !== 'string' || !ownerDid.startsWith('did:')) {
    throw new Error('Invalid owner DID for SPIFFE provenance.');
  }
  return sha256Hex(ownerDid);
}

export function validateSpiffeActorProvenance(value: unknown): { valid: boolean; reason?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { valid: false, reason: 'Provenance must be an object.' };
  }
  const prov = value as Partial<SpiffeActorProvenance>;
  if (typeof prov.spiffeId !== 'string' || !prov.spiffeId.startsWith(`spiffe://${SPIFFE_TRUST_DOMAIN}/owner/`)) {
    return { valid: false, reason: `Provenance spiffeId must belong to trust domain "${SPIFFE_TRUST_DOMAIN}".` };
  }
  if (!(WORKLOAD_KINDS as readonly string[]).includes(String(prov.workloadKind))) {
    return { valid: false, reason: 'Invalid provenance workloadKind.' };
  }
  if (!(ACTOR_ORIGIN_CLASSES as readonly string[]).includes(String(prov.originClass))) {
    return { valid: false, reason: 'Invalid provenance originClass.' };
  }
  if (typeof prov.recordedAt !== 'string' || !Number.isFinite(Date.parse(prov.recordedAt))) {
    return { valid: false, reason: 'Invalid provenance recordedAt timestamp.' };
  }
  return { valid: true };
}

export interface StandardCapabilitySpec {
  /** Capability identifier used in protocol schemas and SVIDs. */
  capabilityId: StandardCapabilityId;
  /** Canonical slug for the capability. */
  slug: 'inference' | 'web-search' | 'media-analysis' | 'document-parser' | 'schema-validator' | 'structured-aggregator';
  /** Human-readable display name. */
  displayName:
    | 'Reasoning & Synthesis'
    | 'Web Search'
    | 'Media Analysis'
    | 'Document Parser'
    | 'Schema Validator'
    | 'Structured Aggregator';
  /** Short description of what the capability does. */
  summary: string;
  /** Execution isolation & egress profile. */
  executionMode: 'provider-api' | 'ephemeral-sandbox' | 'in-process-deterministic';
  /** Whether the capability makes external network requests. */
  externalNetwork: boolean;
  /** Whether the capability consumes metered LLM/provider budget. */
  meteredBudget: boolean;
  /** Whether a worker tainted with `private-dwn` can invoke this capability without explicit declassification. */
  allowWithPrivateDwnTaint: boolean;
  /** FIDES taint labels added to the worker run after invoking this capability. */
  taintAdded: readonly FidesTaintLabel[];
  /** Jev safety classifier stages enforced around this capability. */
  jevStages: readonly JevSafetyStage[];
}

export const STANDARD_CAPABILITIES: Record<StandardCapabilityId, StandardCapabilitySpec> = {
  inference: {
    capabilityId: 'inference',
    slug: 'inference',
    displayName: 'Reasoning & Synthesis',
    summary: 'Stateless LLM reasoning, specialist synthesis, and write-back proposal drafting.',
    executionMode: 'provider-api',
    externalNetwork: false,
    meteredBudget: true,
    allowWithPrivateDwnTaint: true,
    taintAdded: [],
    jevStages: ['input', 'context', 'output', 'memory'],
  },
  search: {
    capabilityId: 'search',
    slug: 'web-search',
    displayName: 'Web Search',
    summary: 'Guarded public web search with citation extraction; requires outbound slip inspection when run carries private-dwn taint.',
    executionMode: 'provider-api',
    externalNetwork: true,
    meteredBudget: true,
    allowWithPrivateDwnTaint: false,
    taintAdded: ['untrusted-external'],
    jevStages: ['tool', 'tool-result'],
  },
  media: {
    capabilityId: 'media',
    slug: 'media-analysis',
    displayName: 'Media Analysis',
    summary: 'Stateless multimodal attachment, image, audio, and PDF inspection.',
    executionMode: 'provider-api',
    externalNetwork: false,
    meteredBudget: true,
    allowWithPrivateDwnTaint: true,
    taintAdded: ['untrusted-external'],
    jevStages: ['tool', 'tool-result', 'output'],
  },
  'sandbox-parser': {
    capabilityId: 'sandbox-parser',
    slug: 'document-parser',
    displayName: 'Document Parser',
    summary: 'Disposable, air-gapped micro-sandbox for untrusted file, JSON, CSV, and snippet parsing.',
    executionMode: 'ephemeral-sandbox',
    externalNetwork: false,
    meteredBudget: false,
    allowWithPrivateDwnTaint: true,
    taintAdded: ['untrusted-external'],
    jevStages: ['tool', 'tool-result'],
  },
  validator: {
    capabilityId: 'validator',
    slug: 'schema-validator',
    displayName: 'Schema Validator',
    summary: 'Deterministic air-gapped JSON Schema, DWN protocol, and structural payload validator.',
    executionMode: 'in-process-deterministic',
    externalNetwork: false,
    meteredBudget: false,
    allowWithPrivateDwnTaint: true,
    taintAdded: [],
    jevStages: ['tool', 'memory'],
  },
  aggregator: {
    capabilityId: 'aggregator',
    slug: 'structured-aggregator',
    displayName: 'Structured Aggregator',
    summary: 'Deterministic local numeric/table aggregator (sums, counts, group-bys) over DWN records before LLM formatting.',
    executionMode: 'in-process-deterministic',
    externalNetwork: false,
    meteredBudget: false,
    allowWithPrivateDwnTaint: true,
    taintAdded: [],
    jevStages: ['tool', 'tool-result'],
  },
};

/**
 * Declarative specification for a User-Created Capability.
 * Stored encrypted in the owner's `worker-fleet/v1` DWN under the `capability` record type.
 */
export interface UserCapabilitySpec {
  schemaVersion: 1;
  capabilityId: CustomCapabilityId;
  name: string;
  description: string;
  driver: 'http-webhook' | 'mcp-stdio' | 'wasm-module' | 'sandbox-script';
  /** Target HTTPS endpoint when `driver === 'http-webhook'`. Hostname must appear in `egressPolicy.allowedHosts`. */
  webhookUrl?: string;
  /** Inline JavaScript module/body executed inside an air-gapped sandbox when `driver === 'sandbox-script'`. */
  scriptBody?: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  egressPolicy: {
    allowNetwork: boolean;
    /** Exact HTTPS hostnames permitted when `allowNetwork` is true. Wildcards (`*`) are forbidden. */
    allowedHosts: string[];
  };
  fidesPolicy: {
    /** Networked user capabilities must default to `false` so `private-dwn` taint cannot exfiltrate. */
    allowWithPrivateDwnTaint: boolean;
    taintAdded: FidesTaintLabel[];
  };
  /** Jev safety checkpoints required when invoking this user capability. */
  jevStages: JevSafetyStage[];
  maxTimeoutMs: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PeerCredentials {
  pid: number;
  uid: number;
  gid: number;
  cgroupPath: string;
  /** Set only when kernel procfs Unix-socket peer fd inspection proves the peer belongs to this spawned lot slot. */
  verifiedSocketSlotIndex?: number;
}

/**
 * SPIRE-style Workload Registration Entry binding a Parent Coordinator SPIFFE ID
 * and kernel/DWN selectors to a Worker Node's SPIFFE ID and allowed capabilities.
 */
export interface WorkloadRegistrationEntry {
  entryId: string;
  ownerDid: string;
  parentSpiffeId: string;
  spiffeId: string;
  slotIndex: number;
  workerDid: string;
  selectors: {
    cgroupPath: string;
    slotIndex: number;
    workerDid: string;
  };
  allowedCapabilities: CapabilityId[];
  allowedProtocols: string[];
  taintedSearchMode?: TaintedSearchMode;
  defaultTtlSeconds: number;
  createdAt: string;
  updatedAt: string;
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
  allowedCapabilities: CapabilityId[];
  fidesPolicy: {
    allowWithPrivateDwnTaint: boolean;
    taintAdded: FidesTaintLabel[];
  };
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

export interface WorkloadAttestationResult {
  attested: boolean;
  spiffeId?: string;
  parentSpiffeId?: string;
  registrationEntryId?: string;
  attestationSelector?: string;
  slotIndex?: number;
  reason?: string;
}

export function assertValidConnectorClientId(clientId: string): string {
  if (
    typeof clientId !== 'string' ||
    !CONNECTOR_CLIENT_ID_PATTERN.test(clientId) ||
    clientId.includes('..')
  ) {
    throw new Error('Invalid connector clientId for SPIFFE ID; expected 1-64 lowercase [a-z0-9._-] characters.');
  }
  return clientId;
}

export function buildWorkerSpiffeId(ownerHash: string, slotIndex: number, workerDid: string): string {
  if (!/^[a-f0-9]{16,64}$/.test(ownerHash)) throw new Error('Invalid owner hash for SPIFFE ID.');
  if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 100) throw new Error('Invalid slot index for SPIFFE ID.');
  if (!workerDid.startsWith('did:')) throw new Error('Invalid worker DID for SPIFFE ID.');
  return `spiffe://${SPIFFE_TRUST_DOMAIN}/owner/${ownerHash}/lot/${slotIndex}/worker/${encodeURIComponent(workerDid)}`;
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

/** Verifies Linux kernel SO_PEERCRED + /proc/<pid>/cgroup selector for a Worker lot,
 * optionally matching against a SPIRE WorkloadRegistrationEntry. */
export function attestWorkloadSocket(
  peer: PeerCredentials,
  expectedSlotIndex: number,
  ownerHash: string,
  workerDid: string,
  registrationEntry?: WorkloadRegistrationEntry,
): WorkloadAttestationResult {
  if (!Number.isSafeInteger(peer.pid) || peer.pid <= 0 || !Number.isSafeInteger(peer.uid) || peer.uid < 0) {
    return { attested: false, reason: 'Invalid kernel SO_PEERCRED process credentials.' };
  }
  if (peer.verifiedSocketSlotIndex !== undefined && peer.verifiedSocketSlotIndex !== expectedSlotIndex) {
    return {
      attested: false,
      reason: `Kernel procfs Unix-socket peer belongs to slot ${peer.verifiedSocketSlotIndex}, not expected slot ${expectedSlotIndex}.`,
    };
  }
  const expectedSegment = `/lots/slot-${String(expectedSlotIndex).padStart(2, '0')}`;
  const cgroupMatches = typeof peer.cgroupPath === 'string' && peer.cgroupPath.includes(expectedSegment);
  const procfsSocketMatches = peer.verifiedSocketSlotIndex === expectedSlotIndex;
  if (!cgroupMatches && !procfsSocketMatches) {
    return {
      attested: false,
      reason: `Process cgroup "${peer.cgroupPath}" does not match expected lot selector "${expectedSegment}".`,
    };
  }
  const spiffeId = buildWorkerSpiffeId(ownerHash, expectedSlotIndex, workerDid);
  if (registrationEntry) {
    const entrySelectorMatches =
      (typeof peer.cgroupPath === 'string' && peer.cgroupPath.includes(registrationEntry.selectors.cgroupPath)) ||
      (procfsSocketMatches && registrationEntry.slotIndex === expectedSlotIndex);
    if (
      registrationEntry.slotIndex !== expectedSlotIndex ||
      registrationEntry.workerDid !== workerDid ||
      registrationEntry.spiffeId !== spiffeId ||
      !entrySelectorMatches
    ) {
      return {
        attested: false,
        reason: `Workload does not match SPIRE registration entry "${registrationEntry.entryId}".`,
      };
    }
  }
  return {
    attested: true,
    slotIndex: expectedSlotIndex,
    spiffeId,
    parentSpiffeId: registrationEntry?.parentSpiffeId ?? buildCoordinatorSpiffeId(ownerHash),
    registrationEntryId: registrationEntry?.entryId,
    attestationSelector: cgroupMatches
      ? `cgroup:${expectedSegment}`
      : `procfs-unix-peer:slot-${String(expectedSlotIndex).padStart(2, '0')}`,
  };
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
  const pair = (await crypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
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

function getCachedEd25519VerifyKey(x: string): Promise<CryptoKey> {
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

/**
 * Sealed ECDH-ES (P-256) + AES-256-GCM key envelope used by the browser client to
 * deliver a Worker's PortableIdentity into the personal machine's `/lots/slot-XX/vault`
 * without ever transmitting raw `privateKeys` in plaintext JSON.
 */
export interface SealedWorkerVaultEnvelope {
  version: 1;
  workerDid: string;
  epk: JsonWebKey;
  iv: string;
  ciphertext: string;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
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

export async function sealWorkerIdentityForMachine(
  workerDid: string,
  portableIdentity: Record<string, unknown>,
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string },
  machinePublicKeyJwk: JsonWebKey,
): Promise<SealedWorkerVaultEnvelope> {
  const machinePubKey = await getCachedMachineEcdhPublicKey(machinePublicKeyJwk);
  const ephemeralPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey'],
  ) as CryptoKeyPair;
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: machinePubKey },
    ephemeralPair.privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(portableIdentity));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(workerDid) },
      aesKey,
      plaintext,
    ),
  );
  const epk = await crypto.subtle.exportKey('jwk', ephemeralPair.publicKey);
  return {
    version: 1,
    workerDid,
    epk,
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(encrypted),
    publicKeyJwk,
  };
}

export async function unsealWorkerIdentityInMachine(
  envelope: SealedWorkerVaultEnvelope,
  machinePrivateKey: CryptoKey,
): Promise<Record<string, unknown>> {
  if (!envelope || envelope.version !== 1 || typeof envelope.workerDid !== 'string') {
    throw new Error('Invalid SealedWorkerVaultEnvelope version or workerDid.');
  }
  const epk = await crypto.subtle.importKey(
    'jwk',
    envelope.epk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: epk },
    machinePrivateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const iv = fromBase64Url(envelope.iv);
  const ciphertext = fromBase64Url(envelope.ciphertext);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode(envelope.workerDid) },
    aesKey,
    ciphertext as BufferSource,
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as Record<string, unknown>;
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
  return new TextEncoder().encode(
    `enbox-delegated-dwn-session-v1\0${ownerDid}\0${contextId}\0${grantGeneration}`,
  );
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
  const ephemeralPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey'],
  )) as CryptoKeyPair;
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
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad as BufferSource },
      aesKey,
      plaintext,
    ),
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
  if (!envelope || envelope.version !== 1 || typeof envelope.ownerDid !== 'string' || typeof envelope.contextId !== 'string') {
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
  const epk = await crypto.subtle.importKey(
    'jwk',
    envelope.epk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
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

export function canonicalProposalSignBytes(input: {
  proposalId: string;
  runId: string;
  workerDid: string;
  slotIndex: number;
  targetProtocol: string;
  targetPath: string;
  recordData: Record<string, unknown>;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      purpose: 'enbox-worker-proposal-v1',
      proposalId: input.proposalId,
      runId: input.runId,
      workerDid: input.workerDid,
      slotIndex: input.slotIndex,
      targetProtocol: input.targetProtocol,
      targetPath: input.targetPath,
      recordData: input.recordData,
    }),
  );
}

export function extractEd25519PublicKeyFromDidJwk(
  did: string,
): { kty: 'OKP'; crv: 'Ed25519'; x: string } | null {
  try {
    if (typeof did !== 'string' || !did.startsWith('did:jwk:')) return null;
    const encoded = did.slice('did:jwk:'.length).split('#')[0];
    if (!encoded) return null;
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(encoded))) as Record<string, unknown>;
    if (
      parsed &&
      parsed.kty === 'OKP' &&
      parsed.crv === 'Ed25519' &&
      typeof parsed.x === 'string' &&
      parsed.x.length >= 42 &&
      !('d' in parsed)
    ) {
      return { kty: 'OKP', crv: 'Ed25519', x: parsed.x };
    }
    return null;
  } catch {
    return null;
  }
}

export async function signWorkerProposal(
  input: {
    proposalId: string;
    runId: string;
    workerDid: string;
    slotIndex: number;
    targetProtocol: string;
    targetPath: string;
    recordData: Record<string, unknown>;
  },
  privateKeyOrJwk: CryptoKey | JsonWebKey,
): Promise<string> {
  const privKey =
    privateKeyOrJwk instanceof CryptoKey
      ? privateKeyOrJwk
      : await crypto.subtle.importKey(
          'jwk',
          privateKeyOrJwk,
          { name: 'Ed25519' },
          false,
          ['sign'],
        );
  const sig = new Uint8Array(
    await crypto.subtle.sign('Ed25519', privKey, canonicalProposalSignBytes(input) as BufferSource),
  );
  return toBase64Url(sig);
}

export async function verifyWorkerProposalSignature(input: {
  proposalId: string;
  runId: string;
  workerDid: string;
  slotIndex: number;
  targetProtocol: string;
  targetPath: string;
  recordData: Record<string, unknown>;
  workerSignature: string;
  workerPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}): Promise<boolean> {
  try {
    if (typeof input.workerPublicKeyJwk?.x !== 'string' || !input.workerPublicKeyJwk.x) return false;
    const pubKey = await getCachedEd25519VerifyKey(input.workerPublicKeyJwk.x);
    const sigBytes = fromBase64Url(input.workerSignature);
    if (sigBytes.length !== 64) return false;
    return await crypto.subtle.verify(
      'Ed25519',
      pubKey,
      sigBytes as BufferSource,
      canonicalProposalSignBytes(input) as BufferSource,
    );
  } catch {
    return false;
  }
}

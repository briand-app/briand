import { createHash } from 'node:crypto';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '../../shared/src/briand-private-protocol.js';
import { decodeBase64Url, type SealedWorkerCredentialsEnvelope } from '../../shared/src/confidential-channel.js';
import { validateKeyLockerDelegatedScope } from '../../shared/src/key-locker-scope.js';
import { REKOR_COOLING_OFF_SECONDS } from '../../shared/src/rekor-proof.js';

/**
 * Maximum allowed size of a static `{ delegatedDwnSession, K_user }` bundle (768 KiB).
 * Sized from measured Enbox SDK signed JWS grant chains across full multi-collection workspaces
 * (~472 KiB for all 63 catalog collections after stripping self-revocation grants, with headroom
 * for custom collections) while strictly rejecting mutable multi-MB database/record snapshots.
 */
export const MAX_LOCKER_BUNDLE_BYTES = 786_432;
/** Minimum distinct pinned Ed25519 cosigners required on every worker or Key Locker release manifest. */
export const KEY_LOCKER_MIN_RELEASE_SIGNATURES = 2;
/** Mandatory Rekor transparency-log cooling-off window enforced against enclave clock (48 hours, no config bypass). */
export const KEY_LOCKER_COOLING_OFF_SECONDS = REKOR_COOLING_OFF_SECONDS;

export type WakeReason = 'routine' | 'memory.dream' | 'push' | 'mcp' | 'interactive_recovery';
export type KeyLockerRole = 'active' | 'backup';
export type ChallengePurpose = 'wake' | 'peer_handoff' | 'worker_auth';

/**
 * Derives the exact opaque workspace identifier used by `private-api` and `ConfidentialWorkerRuntime`
 * (`ws_` + first 32 hex chars of SHA-256(`briand-private-workspace-v1:${ownerDid}`)), so Cloudflare
 * never stores or transmits plaintext `ownerDid` values for unattended wakes.
 */
export function deriveConfidentialWorkspaceId(ownerDid: string): string {
  const digest = createHash('sha256').update(`briand-private-workspace-v1:${ownerDid}`, 'utf8').digest('hex');
  return `ws_${digest.slice(0, 32)}`;
}

/**
 * Extracts bounded grant record IDs from a `delegatedDwnSession` for live DWN revocation checks,
 * prioritizing `briand-private/v1` core grants first so revocation checks stay fast and under DWN burst limits.
 */
export function extractBundleGrantRecordIds(delegatedDwnSession: Record<string, unknown>): string[] {
  const grants = delegatedDwnSession.delegateGrants;
  if (!Array.isArray(grants)) return [];
  const privateIds: string[] = [];
  const otherIds: string[] = [];
  const seen = new Set<string>();
  for (const grant of grants) {
    if (!grant || typeof grant !== 'object') continue;
    const rec = grant as Record<string, unknown>;
    const id =
      typeof rec.recordId === 'string' && rec.recordId.length > 0
        ? rec.recordId
        : typeof rec.id === 'string' && rec.id.length > 0
          ? rec.id
          : undefined;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let isPrivate = false;
    if (typeof rec.encodedData === 'string' && rec.encodedData.length > 0) {
      try {
        const decoded = JSON.parse(Buffer.from(rec.encodedData, 'base64url').toString('utf8')) as {
          scope?: { module?: string; protocol?: string };
        };
        const mod = decoded?.scope?.module ?? decoded?.scope?.protocol;
        if (mod === BRIAND_PRIVATE_PROTOCOL_URI) isPrivate = true;
      } catch {
        // Ignore unparseable preview; scope validator enforces validity on bundle ingestion.
      }
    }
    if (isPrivate) privateIds.push(id);
    else otherIds.push(id);
  }
  return [...privateIds, ...otherIds];
}

export function extractBundleDwnEndpoints(delegatedDwnSession: Record<string, unknown>): string[] {
  const endpoints = delegatedDwnSession.dwnEndpoints;
  if (!Array.isArray(endpoints)) return [];
  return endpoints.filter((url): url is string => typeof url === 'string' && url.trim().length > 0);
}

export interface StaticCredentialBundle {
  ownerDid: string;
  keyId: string;
  /** Base64url-encoded 32-byte K_user from `workspace-secrets/v1`. */
  kUser: string;
  /** Static exported Enbox delegated DWN session (never SQLite snapshots or user records). */
  delegatedDwnSession: Record<string, unknown>;
  allowedProtocols: string[];
  grantGeneration: number;
  issuedAt: number; // Unix ms
  expiresAt: number; // Unix ms
  permittedWakeReasons: WakeReason[];
}

export interface WrappedBundleRecord {
  ownerDid: string;
  keyVersion: number;
  keyId: string;
  grantGeneration: number;
  expiresAt: number;
  permittedWakeReasons: WakeReason[];
  updatedAt: number;
  nonce: string; // b64url 12B
  ciphertext: string; // b64url AES-256-GCM + 16B tag
  /** Non-secret grant record IDs used for live DWN revocation verification without unwrapping. */
  grantRecordIds?: string[];
  /** Optional owner DWN endpoint hints used alongside DID resolution for live revocation checks. */
  dwnEndpoints?: string[];
}

export interface ActiveLease {
  ownerDid: string;
  sessionId: string;
  leaseId: string;
  grantGeneration: number;
  wakeReason: WakeReason;
  issuedAtMs: number;
  expiresAtMs: number;
  /** Ephemeral per-lease bearer token authenticating worker lease renewal/release with zero static secrets. */
  leaseToken?: string;
}

export interface KeyLockerOwnerStatus {
  enrolled: boolean;
  zeroStorageOptOut: boolean;
  /** Minimum valid grantGeneration for the next `put_bundle` (monotonically advances past purged generations). */
  nextGrantGeneration: number;
  keyVersion?: number;
  grantGeneration?: number;
  expiresAt?: number;
  permittedWakeReasons?: WakeReason[];
  updatedAt?: number;
  activeLease?: {
    leaseId: string;
    wakeReason: WakeReason;
    expiresAtMs: number;
  };
}

/** Browser-originated mutation sealed directly to Key Locker's attested X25519 public key (opaque to worker VM). */
export type BrowserKeyLockerAction =
  | {
      action: 'put_bundle';
      bundle: StaticCredentialBundle;
      /** Deprecated optional wire field ignored by Key Locker (kept for rolling-deploy compatibility). */
      interactiveDelegateDid?: string;
    }
  | {
      action: 'set_opt_out';
      ownerDid: string;
      optOut: boolean;
    }
  | {
      action: 'purge';
      ownerDid: string;
      shredNow?: boolean;
      grantGeneration?: number;
    };

export interface KeyLockerAttestationResponse {
  sessionId: string;
  challengeB: string;
  pkKL: string;
  evidence: AttestationEvidenceBundle;
}

/** Matches `ConfidentialSessionCredentials` expected by `ConfidentialWorkerRuntime.activateFromWakeGrant`. */
export interface ConfidentialWakeCredentials {
  ownerDid: string;
  grantGeneration: number;
  allowedProtocols: string[];
  delegatedDwnSession: Record<string, unknown>;
  kUser: string;
  keyId: string;
  peerTimeSeconds: number;
  wake: {
    reason: WakeReason;
    leaseId: string;
    leaseExpiresAtMs: number;
    keyLockerEpoch: number;
  };
}

export type SealedWorkerWakeBundle = SealedWorkerCredentialsEnvelope;

export interface AttestationEvidence {
  quote: string; // b64url
  mrOwner: string; // hex
  mrTd: string; // hex
  pkW: string; // b64url 32B X25519
  sessionId: string;
  role: 'worker' | 'key-locker';
  challengeB?: string;
  guestTimeSeconds: number;
  imageBuildTimeSeconds: number;
  /** Full signed TDX attestation evidence bundle (required by the production Key Locker verifier). */
  bundle?: AttestationEvidenceBundle;
}

export interface AttestationVerificationResult {
  ok: boolean;
  quoteHash?: string;
  code?: string;
  reason?: string;
  /** Distinct verified Ed25519 release-manifest signer keyIds (must be >= 2). */
  verifiedKeyIds?: string[];
  /** Authenticated Sigstore Rekor integratedTime (Unix seconds; must be >= 48h old). */
  rekorIntegratedTimeSeconds?: number;
  /** Verified manifest enclave role ('worker' | 'key-locker'). */
  verifiedRole?: 'worker' | 'key-locker';
  /** Key Locker's attested X25519 public key (`localPkB`) committed in the peer TDX quote's report_data. */
  verifiedPkB?: string;
}

/**
 * Structurally enforces release-governance invariants on every attested unwrap and peer handoff:
 *   1. Exact enclave role match (`worker` vs `key-locker`).
 *   2. At least 2 distinct pinned release cosigners (`KEY_LOCKER_MIN_RELEASE_SIGNATURES`).
 *   3. Authenticated Rekor transparency-log timestamp at least 48 hours old (zero emergency bypass).
 */
export function assertReleaseGovernanceResult(
  check: AttestationVerificationResult,
  expectedRole: 'worker' | 'key-locker',
  referenceTimeSeconds: number,
): void {
  if (check.verifiedRole !== expectedRole) {
    throw new KeyLockerError(
      `Verified release manifest role "${check.verifiedRole ?? 'unset'}" does not match expected role "${expectedRole}".`,
      'ROLE_MISMATCH',
      403,
    );
  }
  const distinctKeys = new Set(
    Array.isArray(check.verifiedKeyIds)
      ? check.verifiedKeyIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [],
  );
  if (distinctKeys.size < KEY_LOCKER_MIN_RELEASE_SIGNATURES) {
    throw new KeyLockerError(
      `Release manifest requires at least ${KEY_LOCKER_MIN_RELEASE_SIGNATURES} distinct cosigners; verified ${distinctKeys.size}.`,
      'MANIFEST_QUORUM_NOT_MET',
      403,
    );
  }
  if (!Number.isSafeInteger(check.rekorIntegratedTimeSeconds) || (check.rekorIntegratedTimeSeconds ?? 0) <= 0) {
    throw new KeyLockerError(
      'Release manifest verification did not include an authenticated Rekor transparency timestamp.',
      'TRANSPARENCY_PROOF_MISSING',
      403,
    );
  }
  const ageSeconds = referenceTimeSeconds - check.rekorIntegratedTimeSeconds!;
  if (!Number.isFinite(ageSeconds) || ageSeconds < KEY_LOCKER_COOLING_OFF_SECONDS) {
    throw new KeyLockerError(
      `Release manifest cooling-off period has not elapsed (${Math.max(0, Math.floor(ageSeconds))}s < ${KEY_LOCKER_COOLING_OFF_SECONDS}s).`,
      'COOLING_OFF_PERIOD_NOT_ELAPSED',
      403,
    );
  }
}

export interface AttestationVerifier {
  verify(input: {
    evidence: AttestationEvidence;
    expectedRole: 'worker' | 'key-locker';
    expectedChallengeB?: string;
    referenceTimeSeconds: number;
    maxClockSkewSeconds?: number;
  }): Promise<AttestationVerificationResult>;
}

export interface RevocationCheckResult {
  revoked: boolean;
  reason?: 'revoked' | 'expired' | 'unreachable';
}

export interface RevocationCheckContext {
  grantRecordIds?: readonly string[];
  dwnEndpoints?: readonly string[];
}

export interface RevocationChecker {
  check(ownerDid: string, grantGeneration: number, context?: RevocationCheckContext): Promise<RevocationCheckResult>;
}

export interface EncryptedBackupSnapshot {
  snapshotVersion: 1;
  createdAtMs: number;
  activeKeyVersion: number;
  records: WrappedBundleRecord[];
  /** Intentionally excludes wrapping keys so key rotation yields cryptographic shredding. */
}

export interface KeyLockerPeerState {
  clusterEpoch?: number;
  stateRevision?: number;
  globalWakeFenceUntilMs?: number;
  activeKeyVersion: number;
  wrappingKeys: Array<{ version: number; keyBase64Url: string }>;
  records: WrappedBundleRecord[];
  zeroStorageOptOuts: string[];
  purgedOwners: Record<string, number>; // ownerDid -> minGrantGeneration allowed (epoch)
  leases: ActiveLease[];
}

export interface KeyLockerRefereeStatusResult {
  leaderNodeId: string | null;
  term: number;
  clusterEpoch: number;
  minSafeRevision: number;
  expiresAtMs: number;
  remainingMs: number;
}

export interface KeyLockerRefereeLeaseGrant {
  ok: true;
  term: number;
  clusterEpoch: number;
  minSafeRevision: number;
  leaseTtlMs: number;
  expiresAtMs: number;
}

export type KeyLockerRefereeAcquireResult =
  | KeyLockerRefereeLeaseGrant
  | {
      ok: false;
      reason: 'lease_held' | 'stale_state';
      leaderNodeId?: string | null;
      term: number;
      clusterEpoch: number;
      minSafeRevision: number;
      retryAfterMs?: number;
    };

export type KeyLockerRefereeRenewResult =
  | KeyLockerRefereeLeaseGrant
  | {
      ok: false;
      reason: 'lease_lost';
    };

export interface KeyLockerRefereeClient {
  readonly nodeId: string;
  status(options?: { signal?: AbortSignal }): Promise<KeyLockerRefereeStatusResult>;
  acquire(input: {
    clusterEpoch: number;
    stateRevision: number;
    allowFreshEpoch?: boolean;
    signal?: AbortSignal;
  }): Promise<KeyLockerRefereeAcquireResult>;
  renew(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<KeyLockerRefereeRenewResult>;
  release(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<{ ok: boolean }>;
  zeroize?(): void;
}

export class KeyLockerError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 403,
  ) {
    super(message);
    this.name = 'KeyLockerError';
  }
}

const FORBIDDEN_BUNDLE_KEYS = new Set([
  'sqlite',
  'snapshot',
  'brst01',
  'brst02',
  'messages',
  'memories',
  'records',
  'conversations',
  'wal',
  'database',
]);

export function assertStaticCredentialBundle(bundle: StaticCredentialBundle): Uint8Array {
  if (
    !bundle ||
    typeof bundle.ownerDid !== 'string' ||
    !bundle.ownerDid.startsWith('did:') ||
    typeof bundle.keyId !== 'string' ||
    !bundle.keyId ||
    typeof bundle.kUser !== 'string' ||
    !bundle.kUser ||
    !bundle.delegatedDwnSession ||
    typeof bundle.delegatedDwnSession !== 'object' ||
    Array.isArray(bundle.delegatedDwnSession) ||
    !Array.isArray(bundle.allowedProtocols) ||
    !Number.isSafeInteger(bundle.grantGeneration) ||
    bundle.grantGeneration < 1 ||
    !Number.isFinite(bundle.issuedAt) ||
    !Number.isFinite(bundle.expiresAt) ||
    !Array.isArray(bundle.permittedWakeReasons)
  ) {
    throw new KeyLockerError('Invalid static credential bundle.', 'INVALID_BUNDLE_PAYLOAD', 400);
  }
  let kUserRaw: Uint8Array | undefined;
  try {
    kUserRaw = decodeBase64Url(bundle.kUser, 32);
  } catch {
    throw new KeyLockerError('Bundle kUser must be 32 raw bytes.', 'INVALID_KEY_LENGTH', 400);
  } finally {
    kUserRaw?.fill(0);
  }
  for (const key of Object.keys(bundle)) {
    if (FORBIDDEN_BUNDLE_KEYS.has(key.toLowerCase())) {
      throw new KeyLockerError(
        `Forbidden mutable state field "${key}" in Key Locker bundle.`,
        'INVALID_BUNDLE_PAYLOAD',
        400,
      );
    }
  }
  const scopeCheck = validateKeyLockerDelegatedScope(bundle.delegatedDwnSession, bundle.allowedProtocols);
  if (!scopeCheck.ok) {
    throw new KeyLockerError(
      scopeCheck.reason ?? 'Credential bundle exceeds Key Locker least-privilege scope.',
      scopeCheck.code ?? 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
      403,
    );
  }
  const encoded = new TextEncoder().encode(JSON.stringify(bundle));
  if (encoded.byteLength > MAX_LOCKER_BUNDLE_BYTES) {
    encoded.fill(0);
    throw new KeyLockerError(
      `Key Locker stores only static bundles up to ${MAX_LOCKER_BUNDLE_BYTES} bytes.`,
      'BUNDLE_TOO_LARGE',
      413,
    );
  }
  return encoded;
}

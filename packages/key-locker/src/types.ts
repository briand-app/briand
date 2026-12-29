import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import type { SealedWorkerCredentialsEnvelope } from '../../shared/src/confidential-channel.js';
import { assertDedicatedKeyLockerDelegateSession } from '../../shared/src/key-locker-scope.js';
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
export type ChallengePurpose = 'wake' | 'peer_handoff';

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
}

export interface ActiveLease {
  ownerDid: string;
  sessionId: string;
  leaseId: string;
  wakeReason: WakeReason;
  issuedAtMs: number;
  expiresAtMs: number;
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

export interface RevocationChecker {
  check(ownerDid: string, grantGeneration: number): Promise<RevocationCheckResult>;
}

export interface EncryptedBackupSnapshot {
  snapshotVersion: 1;
  createdAtMs: number;
  activeKeyVersion: number;
  records: WrappedBundleRecord[];
  /** Intentionally excludes wrapping keys so key rotation yields cryptographic shredding. */
}

export interface KeyLockerPeerState {
  activeKeyVersion: number;
  wrappingKeys: Array<{ version: number; keyBase64Url: string }>;
  records: WrappedBundleRecord[];
  zeroStorageOptOuts: string[];
  purgedOwners: Record<string, number>; // ownerDid -> minGrantGeneration allowed (epoch)
  leases: ActiveLease[];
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

export function assertStaticCredentialBundle(
  bundle: StaticCredentialBundle,
  interactiveDelegateDid?: string,
): Uint8Array {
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
  const kUserRaw = Buffer.from(bundle.kUser, 'base64url');
  if (kUserRaw.byteLength !== 32) {
    throw new KeyLockerError('Bundle kUser must be 32 raw bytes.', 'INVALID_KEY_LENGTH', 400);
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
  const scopeCheck = assertDedicatedKeyLockerDelegateSession(
    bundle.delegatedDwnSession,
    bundle.allowedProtocols,
    interactiveDelegateDid,
  );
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

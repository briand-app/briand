import type { SealedWorkerCredentialsEnvelope } from '../../shared/src/confidential-channel.js';

/** Maximum allowed size of a static `{ delegatedDwnSession, K_user }` bundle. */
export const MAX_LOCKER_BUNDLE_BYTES = 16_384;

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
}

export interface AttestationVerificationResult {
  ok: boolean;
  quoteHash?: string;
  code?: string;
  reason?: string;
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

import type {
  PinnedManifestPublicKey,
  ReleaseManifestPayload,
  TdxVerifierBackend,
} from '../../shared/src/confidential-attestation.js';
import { createEnclaveAttestationVerifier } from '../../shared/src/enclave-verifier.js';
import type { PinnedRekorLogKey, PinnedRekorLoggingKey } from '../../shared/src/rekor-proof.js';
import { KEY_LOCKER_MIN_RELEASE_SIGNATURES, KeyLockerError, type AttestationVerifier } from './types.js';

export interface KeyLockerAttestationVerifierConfig {
  /** Key Locker VM's own base64url raw 32-byte X25519 public key bound in peer TDX quotes' `report_data`. */
  localPkB: string;
  /** Independent release cosigning Ed25519 public keys (at least 2 distinct keys required). */
  pinnedManifestKeys: readonly PinnedManifestPublicKey[];
  /** Pinned Sigstore Rekor transparency-log verification keys (non-empty, mandatory). */
  pinnedRekorLogs: readonly PinnedRekorLogKey[];
  /** Pinned ECDSA P-256 Rekor logging keys authorized to sign `hashedrekord` entries (non-empty, mandatory). */
  pinnedRekorLoggingKeys: readonly PinnedRekorLoggingKey[];
  /** Pinned 64-hex SHA-256 trust roots digest baked into the UKI. */
  expectedTrustRootsSha256: string;
  /** Offline Intel DCAP TDX quote + PCS collateral + CCEL verifier backend. */
  verifierBackend: TdxVerifierBackend;
  /** Release channel to accept (defaults to `'private-experimental'`). */
  expectedChannel?: ReleaseManifestPayload['channel'];
  /** Require ACPI CCEL event-log verification (defaults to `true`). */
  requireCcel?: boolean;
}

function createConfiguredKeyLockerAttestationVerifier(
  config: KeyLockerAttestationVerifierConfig,
  requireRekorCoolingOff: boolean,
): AttestationVerifier {
  const shared = createEnclaveAttestationVerifier<'worker' | 'key-locker'>({
    ...config,
    localRole: 'key-locker',
    minSignatures: KEY_LOCKER_MIN_RELEASE_SIGNATURES,
    defaultRequireRekorCoolingOff: requireRekorCoolingOff,
    createError: (msg, code, status) => new KeyLockerError(msg, code, status),
  });

  return {
    async verify({ evidence, expectedRole, expectedChallengeB, referenceTimeSeconds, maxClockSkewSeconds }) {
      if (!expectedChallengeB) {
        return { ok: false, code: 'CHALLENGE_INVALID', reason: 'Missing expected freshness challenge.' };
      }
      if (!evidence?.bundle) {
        return {
          ok: false,
          code: 'INVALID_EVIDENCE',
          reason: 'AttestationEvidence.bundle is required for production Key Locker verification.',
        };
      }
      if (
        evidence.role !== expectedRole ||
        evidence.bundle.role !== expectedRole ||
        evidence.bundle.pkW !== evidence.pkW ||
        evidence.bundle.sessionId !== evidence.sessionId ||
        evidence.bundle.quote !== evidence.quote
      ) {
        return {
          ok: false,
          code: 'CHANNEL_MISMATCH',
          reason: 'AttestationEvidence fields do not match inner AttestationEvidenceBundle.',
        };
      }
      const res = await shared.verify({
        bundle: evidence.bundle,
        expectedRole,
        expectedChallengeB,
        referenceTimeSeconds,
        maxClockSkewSeconds,
        requireRekorCoolingOff,
      });
      if (!res.ok) return { ok: false, code: res.code, reason: res.reason };
      return {
        ...res,
        verifiedRole: res.verifiedRole === 'worker' || res.verifiedRole === 'key-locker' ? res.verifiedRole : undefined,
      };
    },
  };
}

/**
 * Production Key Locker TDX attestation verifier for unattended wakes and peer handoffs.
 * Unconditionally enforces the 48-hour Sigstore Rekor cooling-off window (`requireRekorCoolingOff: true`).
 */
export function createKeyLockerAttestationVerifier(config: KeyLockerAttestationVerifierConfig): AttestationVerifier {
  return createConfiguredKeyLockerAttestationVerifier(config, true);
}

/**
 * Interactive worker-auth TDX verifier used ONLY for `/kl/v1/worker-auth`.
 * Still enforces full TDX quote + PCS + CCEL + Custom Secure Boot + 2-of-3 cosigning + Rekor proof.
 * Never used for `/kl/v1/wake` or `/kl/v1/peer/*`.
 */
export function createInteractiveWorkerAttestationVerifier(
  config: KeyLockerAttestationVerifierConfig,
): AttestationVerifier {
  return createConfiguredKeyLockerAttestationVerifier(config, false);
}

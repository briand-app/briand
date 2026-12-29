import {
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type TdxVerifierBackend,
  verifyAttestationEvidence,
} from '../../shared/src/confidential-attestation.js';
import type { PinnedRekorLogKey, PinnedRekorLoggingKey } from '../../shared/src/rekor-proof.js';
import { KEY_LOCKER_MIN_RELEASE_SIGNATURES, KeyLockerError, type AttestationVerifier } from './types.js';

const HEX_64_RE = /^[a-f0-9]{64}$/;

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

/**
 * Production Key Locker TDX attestation verifier wrapping `@briand/shared/confidential-attestation`.
 *
 * Hard-enforces:
 * - Full TDX quote, PCS collateral, MR_TD, RTMR0-2, MR_OWNER, CCEL cmdline + dm-verity, and custom-uefi Secure Boot.
 * - Independent 2-of-N release manifest cosigning (`minSignatures: 2`, deduplicated by `keyId` and raw key `x`).
 * - Exact enclave role binding (`payload.role` + `briand.role=<role>` in CCEL-verified `expectedCmdline`).
 * - Offline Sigstore Rekor v1 transparency proof (`hashedrekord` + RFC 6962 Merkle + C2SP checkpoint + SET)
 *   with a mandatory, non-bypassable 48-hour cooling-off window.
 */
function createConfiguredKeyLockerAttestationVerifier(
  config: KeyLockerAttestationVerifierConfig,
  requireRekorCoolingOff: boolean,
): AttestationVerifier {
  if (!config || typeof config !== 'object') {
    throw new KeyLockerError('Missing Key Locker verifier configuration.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  const localPkBytes = Buffer.from(config.localPkB ?? '', 'base64url');
  if (localPkBytes.byteLength !== 32) {
    throw new KeyLockerError('localPkB must be a 32-byte base64url X25519 public key.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  const validPinnedKeys = (config.pinnedManifestKeys ?? []).filter(
    k =>
      k &&
      typeof k.keyId === 'string' &&
      k.keyId.length > 0 &&
      k.publicKeyJwk?.kty === 'OKP' &&
      k.publicKeyJwk?.crv === 'Ed25519' &&
      typeof k.publicKeyJwk?.x === 'string' &&
      k.publicKeyJwk.x.length > 0,
  );
  const distinctKeyIds = new Set(validPinnedKeys.map(k => k.keyId));
  if (distinctKeyIds.size !== validPinnedKeys.length) {
    throw new KeyLockerError('pinnedManifestKeys contains duplicate keyIds.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  const distinctPinnedKeys = new Set(validPinnedKeys.map(k => k.publicKeyJwk.x));
  if (distinctPinnedKeys.size < KEY_LOCKER_MIN_RELEASE_SIGNATURES) {
    throw new KeyLockerError(
      `Key Locker verifier requires at least ${KEY_LOCKER_MIN_RELEASE_SIGNATURES} distinct pinned Ed25519 manifest keys.`,
      'INVALID_VERIFIER_CONFIG',
      500,
    );
  }
  if (!Array.isArray(config.pinnedRekorLogs) || config.pinnedRekorLogs.length === 0) {
    throw new KeyLockerError(
      'Key Locker verifier requires at least one pinned Rekor log key.',
      'INVALID_VERIFIER_CONFIG',
      500,
    );
  }
  if (!Array.isArray(config.pinnedRekorLoggingKeys) || config.pinnedRekorLoggingKeys.length === 0) {
    throw new KeyLockerError(
      'Key Locker verifier requires at least one pinned ECDSA P-256 Rekor logging key.',
      'INVALID_VERIFIER_CONFIG',
      500,
    );
  }
  const normalizedTrustRoots = (config.expectedTrustRootsSha256 ?? '').trim().toLowerCase();
  if (!HEX_64_RE.test(normalizedTrustRoots)) {
    throw new KeyLockerError(
      'expectedTrustRootsSha256 must be 64 lowercase hex chars.',
      'INVALID_VERIFIER_CONFIG',
      500,
    );
  }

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

      const result = await verifyAttestationEvidence(
        evidence.bundle,
        {
          challengeB: expectedChallengeB,
          pkB: config.localPkB,
          sessionId: evidence.sessionId,
          localRole: 'key-locker',
          expectedRole,
          expectedManifestRole: expectedRole,
          pinnedManifestKeys: config.pinnedManifestKeys,
          browserTimeSeconds: referenceTimeSeconds,
          maxClockSkewSeconds,
          expectedChannel: config.expectedChannel ?? 'private-experimental',
          expectedTrustRootsSha256: normalizedTrustRoots,
          requireCcel: config.requireCcel ?? true,
          minSignatures: KEY_LOCKER_MIN_RELEASE_SIGNATURES,
          pinnedRekorLogs: config.pinnedRekorLogs,
          pinnedRekorLoggingKeys: config.pinnedRekorLoggingKeys,
          requireRekorCoolingOff,
        },
        config.verifierBackend,
      );

      if (!result.ok) {
        return { ok: false, code: result.code, reason: result.reason };
      }

      const verifiedRole =
        result.verifiedManifest.role === 'worker' || result.verifiedManifest.role === 'key-locker'
          ? result.verifiedManifest.role
          : undefined;
      return {
        ok: true,
        quoteHash: result.quoteHash,
        verifiedKeyIds: result.verifiedKeyIds,
        rekorIntegratedTimeSeconds: result.rekorIntegratedTimeSeconds,
        verifiedRole,
        verifiedPkB: config.localPkB,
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
 * Interactive worker-auth TDX verifier used ONLY for `/kl/v1/worker-auth` so newly rolled-out
 * interactive worker VMs can immediately proxy browser-sealed Key Locker actions (which remain
 * end-to-end HPKE-encrypted to Key Locker's attested key) and query non-secret enrollment status.
 * Still enforces full TDX quote + PCS + CCEL + Custom Secure Boot + 2-of-3 cosigning + Rekor proof.
 * Never used for `/kl/v1/wake` or `/kl/v1/peer/*`.
 */
export function createInteractiveWorkerAttestationVerifier(
  config: KeyLockerAttestationVerifierConfig,
): AttestationVerifier {
  return createConfiguredKeyLockerAttestationVerifier(config, false);
}

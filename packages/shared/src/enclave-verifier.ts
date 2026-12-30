import {
  PRODUCTION_MIN_MANIFEST_SIGNATURES,
  verifyAttestationEvidence,
  type AttestationEvidenceBundle,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type ReleaseManifestRole,
  type TdxVerifierBackend,
} from './confidential-attestation.js';
import { decodeBase64Url, type ConfidentialChannelRole } from './confidential-channel.js';
import { defaultEnclaveErrorFactory, type EnclaveErrorFactory } from './enclave-referee-client.js';
import type { PinnedRekorLogKey, PinnedRekorLoggingKey } from './rekor-proof.js';

const HEX_64_RE = /^[a-f0-9]{64}$/;

export interface EnclaveAttestationVerifierConfig {
  /** Local enclave's base64url raw 32-byte X25519 public key bound in peer TDX quotes' `report_data`. */
  localPkB: string;
  /** Local enclave role verifying peer quotes (`'key-locker'`, `'mcp-ingress'`, `'worker'`). */
  localRole: ConfidentialChannelRole;
  /** Independent release cosigning Ed25519 public keys (at least `minSignatures` distinct keys required). */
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
  /** Minimum distinct Ed25519 release cosigners (defaults to `PRODUCTION_MIN_MANIFEST_SIGNATURES = 2`). */
  minSignatures?: number;
  /** Default Rekor 48h cooling-off requirement if omitted per-call (defaults to `true`). */
  defaultRequireRekorCoolingOff?: boolean;
  /** Optional error factory so callers receive their domain error class on invalid config. */
  createError?: EnclaveErrorFactory;
}

export interface EnclaveAttestationVerifyInput<TRole extends ReleaseManifestRole = ReleaseManifestRole> {
  bundle: AttestationEvidenceBundle;
  expectedRole: TRole;
  expectedChallengeB: string;
  expectedSessionId?: string;
  expectedInstanceId?: string;
  expectedZone?: string;
  referenceTimeSeconds: number;
  maxClockSkewSeconds?: number;
  requireRekorCoolingOff?: boolean;
}

export interface EnclaveAttestationVerifyResult<TRole extends ReleaseManifestRole = ReleaseManifestRole> {
  ok: boolean;
  quoteHash?: string;
  code?: string;
  reason?: string;
  verifiedKeyIds?: string[];
  rekorIntegratedTimeSeconds?: number;
  verifiedRole?: TRole;
  verifiedPkB?: string;
}

export interface EnclaveAttestationVerifier<TRole extends ReleaseManifestRole = ReleaseManifestRole> {
  verify(input: EnclaveAttestationVerifyInput<TRole>): Promise<EnclaveAttestationVerifyResult<TRole>>;
}

/**
 * Shared production Intel TDX attestation verifier wrapping `verifyAttestationEvidence`.
 * Enforces TDX quote + PCS collateral + MR_TD/RTMR/MR_OWNER/CCEL + custom-uefi Secure Boot +
 * 2-of-N release cosigning + exact role + Rekor transparency proof (+ optional 48h cooling-off
 * and optional `(sessionId, instanceId, zone)` binding).
 */
export function createEnclaveAttestationVerifier<TRole extends ReleaseManifestRole = ReleaseManifestRole>(
  config: EnclaveAttestationVerifierConfig,
): EnclaveAttestationVerifier<TRole> {
  const err = config?.createError ?? defaultEnclaveErrorFactory;
  if (!config || typeof config !== 'object') {
    throw err('Missing enclave attestation verifier configuration.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  try {
    decodeBase64Url(config.localPkB ?? '', 32);
  } catch {
    throw err('localPkB must be a 32-byte base64url X25519 public key.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  const minSignatures = Math.max(
    PRODUCTION_MIN_MANIFEST_SIGNATURES,
    config.minSignatures ?? PRODUCTION_MIN_MANIFEST_SIGNATURES,
  );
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
  if (new Set(validPinnedKeys.map(k => k.keyId)).size !== validPinnedKeys.length) {
    throw err('pinnedManifestKeys contains duplicate keyIds.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  if (new Set(validPinnedKeys.map(k => k.publicKeyJwk.x)).size < minSignatures) {
    throw err(
      `Verifier requires at least ${minSignatures} distinct pinned Ed25519 manifest keys.`,
      'INVALID_VERIFIER_CONFIG',
      500,
    );
  }
  if (!Array.isArray(config.pinnedRekorLogs) || config.pinnedRekorLogs.length === 0) {
    throw err('Verifier requires at least one pinned Rekor log key.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  if (!Array.isArray(config.pinnedRekorLoggingKeys) || config.pinnedRekorLoggingKeys.length === 0) {
    throw err('Verifier requires at least one pinned ECDSA P-256 Rekor logging key.', 'INVALID_VERIFIER_CONFIG', 500);
  }
  const expectedTrustRootsSha256 = (config.expectedTrustRootsSha256 ?? '').trim().toLowerCase();
  if (!HEX_64_RE.test(expectedTrustRootsSha256)) {
    throw err('expectedTrustRootsSha256 must be 64 lowercase hex chars.', 'INVALID_VERIFIER_CONFIG', 500);
  }

  return {
    async verify({
      bundle,
      expectedRole,
      expectedChallengeB,
      expectedSessionId,
      expectedInstanceId,
      expectedZone,
      referenceTimeSeconds,
      maxClockSkewSeconds,
      requireRekorCoolingOff,
    }) {
      if (!expectedChallengeB) {
        return { ok: false, code: 'CHALLENGE_INVALID', reason: 'Missing expected freshness challenge.' };
      }
      if (!bundle || typeof bundle !== 'object') {
        return { ok: false, code: 'INVALID_EVIDENCE', reason: 'Missing AttestationEvidenceBundle.' };
      }
      if (bundle.role !== expectedRole) {
        return { ok: false, code: 'ROLE_MISMATCH', reason: `Expected evidence role "${expectedRole}".` };
      }
      if (expectedSessionId !== undefined && bundle.sessionId !== expectedSessionId) {
        return { ok: false, code: 'CHANNEL_MISMATCH', reason: 'Evidence sessionId mismatch.' };
      }
      if (
        (expectedInstanceId !== undefined && bundle.gcpPzid?.instanceId !== expectedInstanceId) ||
        (expectedZone !== undefined && bundle.gcpPzid?.zone !== expectedZone)
      ) {
        return { ok: false, code: 'GCP_PZID_REJECTED', reason: 'Evidence GCP PZID does not match expected target.' };
      }

      const result = await verifyAttestationEvidence(
        bundle,
        {
          challengeB: expectedChallengeB,
          pkB: config.localPkB,
          sessionId: bundle.sessionId,
          localRole: config.localRole,
          expectedRole,
          expectedManifestRole: expectedRole,
          pinnedManifestKeys: config.pinnedManifestKeys,
          browserTimeSeconds: referenceTimeSeconds,
          maxClockSkewSeconds,
          expectedChannel: config.expectedChannel ?? 'private-experimental',
          expectedTrustRootsSha256,
          requireCcel: config.requireCcel ?? true,
          minSignatures,
          pinnedRekorLogs: config.pinnedRekorLogs,
          pinnedRekorLoggingKeys: config.pinnedRekorLoggingKeys,
          requireRekorCoolingOff: requireRekorCoolingOff ?? config.defaultRequireRekorCoolingOff ?? true,
        },
        config.verifierBackend,
      );
      if (!result.ok) {
        return { ok: false, code: result.code, reason: result.reason };
      }
      return {
        ok: true,
        quoteHash: result.quoteHash,
        verifiedKeyIds: result.verifiedKeyIds,
        rekorIntegratedTimeSeconds: result.rekorIntegratedTimeSeconds,
        verifiedRole: result.verifiedManifest.role as TRole,
        verifiedPkB: config.localPkB,
      };
    },
  };
}

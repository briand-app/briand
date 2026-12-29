import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  type ConfidentialChannelRole,
  computeReportDataCommitment,
  decodeBase64Url,
  encodeBase64Url,
} from './confidential-channel.js';
import {
  DEFAULT_PINNED_REKOR_LOGGING_KEYS,
  DEFAULT_PINNED_REKOR_LOGS,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type RekorTransparencyProof,
  verifyRekorTransparencyProof,
} from './rekor-proof.js';

/** Minimum distinct Ed25519 cosigners unconditionally required on every production release manifest. */
export const PRODUCTION_MIN_MANIFEST_SIGNATURES = 2;

/** Default 2-of-3 pinned Ed25519 release-manifest cosigner public keys for `private-experimental`. */
export const DEFAULT_PINNED_MANIFEST_KEYS: readonly PinnedManifestPublicKey[] = [
  {
    keyId: 'briand-release-2026-12',
    publicKeyJwk: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: 'ysVBoGHMjqP8s9rsB-_nJ7RoCPrgqnyHPSvVAVUZpn0',
    },
  },
  {
    keyId: 'briand-release-cosign-2',
    publicKeyJwk: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: '0R-jFNhHutSs2QQe5-3KicbFGcvTCaHkB1GC6_DnO-g',
    },
  },
  {
    keyId: 'briand-release-cosign-3',
    publicKeyJwk: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: 'Ilbq-H6j7sNgK1MMTBHtEZlztMcLzDbHE9RCv6cPFKM',
    },
  },
];

export const CLOCK_SKEW_MIN_SECONDS = 300;
export const CLOCK_SKEW_DEFAULT_SECONDS = 450;
export const CLOCK_SKEW_MAX_SECONDS = 600;

export const RELEASE_MANIFEST_DOMAIN = 'briand-release-manifest-v1';

const HEX_96_RE = /^[a-f0-9]{96}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;
const DECIMAL_UINT_RE = /^(0|[1-9][0-9]*)$/;
const textEncoder = new TextEncoder();

/**
 * Computes the exact GCP Confidential VM Intel TDX `MR_OWNER` (PZID) digest:
 * `SHA-384('{"instanceId":<int>,"numericalProjectId":<int>,"zone":"<short-zone>"}')`.
 *
 * Verified byte-for-byte against live GCP `c3-standard-4` TDX quotes (`google/go-tdx-guest/gce/pzid.go`).
 * Formats 64-bit `instanceId` and `projectNumber` as raw decimal integer tokens so values exceeding
 * `Number.MAX_SAFE_INTEGER` (e.g. `2388010074548373083`) never suffer IEEE-754 rounding.
 */
export async function computeGcpMrOwner(pzid: {
  projectNumber: string | number | bigint;
  zone: string;
  instanceId: string | number | bigint;
}): Promise<string> {
  const projectNumber = String(pzid.projectNumber);
  const instanceId = String(pzid.instanceId);
  if (!DECIMAL_UINT_RE.test(projectNumber)) {
    throw new Error('GCP PZID projectNumber must be an unsigned decimal integer.');
  }
  if (!DECIMAL_UINT_RE.test(instanceId)) {
    throw new Error('GCP PZID instanceId must be an unsigned decimal integer.');
  }
  if (!pzid.zone || typeof pzid.zone !== 'string' || !/^[a-z]+-[a-z0-9]+-[a-z]$/.test(pzid.zone)) {
    throw new Error('GCP PZID zone must be a short zone name (e.g. us-central1-a).');
  }
  const canonical = `{"instanceId":${instanceId},"numericalProjectId":${projectNumber},"zone":${JSON.stringify(pzid.zone)}}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-384', textEncoder.encode(canonical) as BufferSource));
  let out = '';
  for (const byte of digest) out += byte.toString(16).padStart(2, '0');
  return out;
}

export interface PinnedManifestPublicKey {
  keyId: string;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

export interface ReleaseManifestMeasurements {
  /** Expected 48-byte Intel TDX MR_TD (96 lowercase hex chars). */
  mrTd: string;
  rtMr0?: string;
  rtMr1?: string;
  rtMr2?: string;
  rtMr3?: string;
  /** Expected kernel command line verified via CCEL replay. */
  expectedCmdline: string;
  /** Expected SHA-256 dm-verity root hash (64 lowercase hex chars) verified via CCEL replay. */
  expectedDmVerityRootHash: string;
  /** Allowed 48-byte MR_OWNER values (96 lowercase hex chars, binding GCP PZID). */
  allowedMrOwners?: string[];
  allowedGcpProjects?: string[];
  allowedGcpZones?: string[];
  /** Optional 48-byte MR_CONFIG_ID (96 lowercase hex chars). */
  mrConfigId?: string;
}

export interface ReleaseManifestTdAttributesPolicy {
  requireDebugOff: true;
  requirePerfmonOff: true;
  requireSeptVeDisable: true;
  /** Reject migratable TDs by default. */
  rejectMigratable?: boolean;
}

export type ReleaseManifestRole = 'worker' | 'key-locker' | 'mcp-ingress';

export interface ReleaseManifestPayload {
  schemaVersion: 1;
  releaseId: string;
  channel: 'private-experimental' | 'private-staging' | 'private-dev';
  /** Optional enclave role bound to `expectedCmdline` (`briand.role=<role>`), mandatory for Key Locker governance. */
  role?: ReleaseManifestRole;
  /** Build timestamp (epoch seconds); acts as the hard guest & browser clock floor. */
  imageBuildTimeSeconds: number;
  /** Manifest expiry (epoch seconds). */
  expiresAtSeconds: number;
  measurements: ReleaseManifestMeasurements;
  tdAttributesPolicy: ReleaseManifestTdAttributesPolicy;
  /** SHA-256 of pinned Tinfoil & trust roots baked into the UKI. */
  trustRootsSha256: string;
  secureBootMode?: 'custom-uefi' | 'off';
  /** Allowed Intel TCB statuses (defaults to `['UpToDate']` if omitted). */
  allowedTcbStatuses?: string[];
  /** Published release fingerprint for external watchdog verification. */
  buildFingerprint: string;
}

export interface ReleaseManifestSignature {
  keyId: string;
  /** Base64url-encoded 64-byte Ed25519 signature over domain-separated canonical JSON payload. */
  signature: string;
}

export interface SignedReleaseManifest {
  payload: ReleaseManifestPayload;
  /** Primary signer keyId (mirrors `signatures[0].keyId` when cosigned). */
  keyId: string;
  /** Base64url-encoded 64-byte Ed25519 signature over domain-separated canonical JSON payload. */
  signature: string;
  /** Optional list of independent Ed25519 cosignatures for M-of-N release governance. */
  signatures?: ReleaseManifestSignature[];
  /** Optional offline-verifiable Sigstore Rekor v1 transparency proof (mandatory for Key Locker). */
  transparencyProof?: RekorTransparencyProof;
}

/**
 * Bundled Intel PCS collateral matching `dcap-qvl` 0.7.1 `QuoteCollateralV3`.
 * Carried alongside the quote so browsers verify 100% offline with zero calls to Intel.
 */
export interface TdxQuoteCollateralBundle {
  pckCrlIssuerChain: string;
  /** Base64-encoded (or PEM) DER Intel SGX Root CA CRL. */
  rootCaCrl: string;
  /** Base64-encoded (or PEM) DER Intel PCK CRL. */
  pckCrl: string;
  tcbInfoIssuerChain: string;
  /** Raw JSON string of signed Intel TCB Info v3. */
  tcbInfo: string;
  /** Base64-encoded signature bytes (64B raw r||s or DER) over `tcbInfo`. */
  tcbInfoSignature: string;
  qeIdentityIssuerChain: string;
  /** Raw JSON string of signed Intel QE Identity v2. */
  qeIdentity: string;
  /** Base64-encoded signature bytes (64B raw r||s or DER) over `qeIdentity`. */
  qeIdentitySignature: string;
  /** Optional PEM PCK certificate chain (used when quote cert_data type is 3 instead of 5). */
  pckCertificateChain?: string;
}

export interface GcpPzidClaim {
  projectId?: string;
  projectNumber?: string;
  zone: string;
  instanceId: string;
}

export interface AttestationEvidenceBundle {
  schemaVersion: 1;
  /** Base64url-encoded raw Intel TDX Quote v4 or v5 bytes. */
  quote: string;
  /** Base64url-encoded raw ACPI CCEL event log bytes. */
  ccel?: string;
  /** Base64url-encoded raw ACPI CCEL table header (optional). */
  ccelTable?: string;
  collateral: TdxQuoteCollateralBundle;
  /** Guest wall-clock timestamp (epoch seconds) when the evidence was generated. */
  guestTimeSeconds: number;
  gcpPzid?: GcpPzidClaim;
  /** Worker ephemeral raw 32-byte X25519 public key (base64url) bound in report_data. */
  pkW: string;
  sessionId: string;
  role: ConfidentialChannelRole;
  manifest: SignedReleaseManifest;
  source?: 'configfs-tsm';
}

export interface TdxVerifyRequest {
  quoteBytes: Uint8Array;
  collateral: TdxQuoteCollateralBundle;
  /** Effective verification timestamp in Unix seconds. */
  nowSeconds: number;
  expectedReportData: Uint8Array;
  expectedMrTd: string;
  expectedRtMrs?: { rtMr0?: string; rtMr1?: string; rtMr2?: string; rtMr3?: string };
  allowedMrOwners?: string[];
  expectedMrConfigId?: string;
  ccelBytes?: Uint8Array;
  requireCcel: boolean;
  expectedCmdline: string;
  expectedDmVerityRootHash: string;
  rejectMigratable: boolean;
  allowedTcbStatuses: string[];
}

export type TdxVerifyBackendResult =
  | {
      ok: true;
      tcbStatus: string;
      advisoryIds: string[];
      mrTd: string;
      mrOwner: string;
      rtMrs: { rtMr0: string; rtMr1: string; rtMr2: string; rtMr3: string };
      quoteVersion: number;
      ccelVerified: boolean;
    }
  | {
      ok: false;
      code: string;
      reason: string;
    };

export interface TdxVerifierBackend {
  verify(request: TdxVerifyRequest): Promise<TdxVerifyBackendResult> | TdxVerifyBackendResult;
}

export type AttestationFailureCode =
  | 'INVALID_EVIDENCE'
  | 'INVALID_MANIFEST'
  | 'INVALID_POLICY'
  | 'MANIFEST_KEY_UNTRUSTED'
  | 'MANIFEST_SIGNATURE_INVALID'
  | 'MANIFEST_QUORUM_NOT_MET'
  | 'MANIFEST_EXPIRED'
  | 'MANIFEST_POLICY_WEAK'
  | 'ROLE_MISMATCH'
  | 'TRANSPARENCY_PROOF_MISSING'
  | 'TRANSPARENCY_PROOF_INVALID'
  | 'COOLING_OFF_PERIOD_NOT_ELAPSED'
  | 'CLOCK_INVALID'
  | 'CLOCK_BEFORE_IMAGE_BUILD'
  | 'BROWSER_CLOCK_BEFORE_IMAGE_BUILD'
  | 'CLOCK_SKEW_EXCEEDED'
  | 'CHANNEL_MISMATCH'
  | 'INSECURE_BOOT_MODE'
  | 'TRUST_ROOTS_MISMATCH'
  | 'GCP_PZID_REJECTED'
  | 'CCEL_MISSING'
  | 'QUOTE_VERIFICATION_FAILED';

export type ClockSanityResult =
  | { ok: true; skewSeconds: number }
  | {
      ok: false;
      code: Extract<
        AttestationFailureCode,
        'CLOCK_INVALID' | 'CLOCK_BEFORE_IMAGE_BUILD' | 'BROWSER_CLOCK_BEFORE_IMAGE_BUILD' | 'CLOCK_SKEW_EXCEEDED'
      >;
      reason: string;
      userMessage: string;
    };

export type ManifestVerificationResult =
  | {
      ok: true;
      payload: ReleaseManifestPayload;
      keyId: string;
      verifiedKeyIds: string[];
      rekorIntegratedTimeSeconds?: number;
    }
  | { ok: false; code: AttestationFailureCode; reason: string };

export type AttestationVerificationResult =
  | {
      ok: true;
      quoteHash: string;
      binding: ConfidentialChannelBinding;
      verifiedManifest: ReleaseManifestPayload;
      verifiedKeyIds: string[];
      rekorIntegratedTimeSeconds?: number;
      tcbStatus: string;
      advisoryIds: string[];
      mrTd: string;
      mrOwner: string;
      rtMrs: { rtMr0: string; rtMr1: string; rtMr2: string; rtMr3: string };
      pkW: string;
      quoteVersion: number;
      ccelVerified: boolean;
    }
  | {
      ok: false;
      code: AttestationFailureCode | string;
      reason: string;
      userMessage: string;
    };

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalizeJson(entry);
    }
    return out;
  }
  return value;
}

export function serializeReleaseManifestPayload(payload: ReleaseManifestPayload): Uint8Array {
  return textEncoder.encode(`${RELEASE_MANIFEST_DOMAIN}\0${JSON.stringify(canonicalizeJson(payload))}`);
}

/** Signs a `ReleaseManifestPayload` with an Ed25519 private key. */
export async function signReleaseManifest(
  payload: ReleaseManifestPayload,
  privateKey: CryptoKey,
  keyId: string,
): Promise<SignedReleaseManifest> {
  if (!keyId || typeof keyId !== 'string') throw new Error('Manifest keyId is required.');
  const message = serializeReleaseManifestPayload(payload);
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, message as BufferSource));
  return {
    payload,
    keyId,
    signature: encodeBase64Url(sig),
  };
}

/**
 * Cosigns a `ReleaseManifestPayload` with one or more independent Ed25519 signers.
 * Populates `signatures[]` and mirrors `signatures[0]` into top-level `keyId`/`signature`
 * for backwards compatibility with legacy single-signature verifiers.
 */
export async function cosignReleaseManifest(
  payload: ReleaseManifestPayload,
  signers: ReadonlyArray<{ keyId: string; privateKey: CryptoKey }>,
  options?: { transparencyProof?: RekorTransparencyProof },
): Promise<SignedReleaseManifest> {
  if (!Array.isArray(signers) || signers.length === 0) {
    throw new Error('At least one manifest signer is required.');
  }
  const message = serializeReleaseManifestPayload(payload);
  const signatures: ReleaseManifestSignature[] = [];
  for (const signer of signers) {
    if (!signer.keyId || typeof signer.keyId !== 'string') {
      throw new Error('Manifest signer keyId is required.');
    }
    const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', signer.privateKey, message as BufferSource));
    signatures.push({ keyId: signer.keyId, signature: encodeBase64Url(sig) });
  }
  return {
    payload,
    keyId: signatures[0]!.keyId,
    signature: signatures[0]!.signature,
    signatures,
    ...(options?.transparencyProof ? { transparencyProof: options.transparencyProof } : {}),
  };
}

function validateManifestPayload(payload: ReleaseManifestPayload): string | undefined {
  if (!payload || typeof payload !== 'object') return 'Missing manifest payload.';
  if (payload.schemaVersion !== 1) return 'Unsupported manifest schemaVersion.';
  if (typeof payload.releaseId !== 'string' || !payload.releaseId) return 'Missing releaseId.';
  if (!['private-experimental', 'private-staging', 'private-dev'].includes(payload.channel)) {
    return 'Invalid manifest channel.';
  }
  if (
    payload.role !== undefined &&
    payload.role !== 'worker' &&
    payload.role !== 'key-locker' &&
    payload.role !== 'mcp-ingress'
  ) {
    return 'Invalid manifest role; expected "worker", "key-locker", or "mcp-ingress".';
  }
  if (!Number.isFinite(payload.imageBuildTimeSeconds) || payload.imageBuildTimeSeconds <= 0) {
    return 'Invalid imageBuildTimeSeconds.';
  }
  if (!Number.isFinite(payload.expiresAtSeconds) || payload.expiresAtSeconds <= payload.imageBuildTimeSeconds) {
    return 'Invalid expiresAtSeconds.';
  }
  if (!payload.measurements || typeof payload.measurements !== 'object') return 'Missing measurements.';
  if (!HEX_96_RE.test(payload.measurements.mrTd)) return 'mrTd must be 96 lowercase hex chars.';
  for (const field of ['rtMr0', 'rtMr1', 'rtMr2', 'rtMr3', 'mrConfigId'] as const) {
    const val = payload.measurements[field];
    if (val !== undefined && !HEX_96_RE.test(val)) return `${field} must be 96 lowercase hex chars.`;
  }
  if (typeof payload.measurements.expectedCmdline !== 'string' || payload.measurements.expectedCmdline.length === 0) {
    return 'expectedCmdline is required.';
  }
  if (!HEX_64_RE.test(payload.measurements.expectedDmVerityRootHash)) {
    return 'expectedDmVerityRootHash must be 64 lowercase hex chars.';
  }
  if (payload.measurements.allowedMrOwners !== undefined) {
    if (
      !Array.isArray(payload.measurements.allowedMrOwners) ||
      payload.measurements.allowedMrOwners.some(v => typeof v !== 'string' || !HEX_96_RE.test(v))
    ) {
      return 'allowedMrOwners entries must be 96 lowercase hex chars.';
    }
  }
  if (!HEX_64_RE.test(payload.trustRootsSha256)) return 'trustRootsSha256 must be 64 lowercase hex chars.';
  if (
    payload.secureBootMode !== undefined &&
    payload.secureBootMode !== 'custom-uefi' &&
    payload.secureBootMode !== 'off'
  ) {
    return 'secureBootMode must be "custom-uefi" or "off" when specified.';
  }
  if (typeof payload.buildFingerprint !== 'string' || !payload.buildFingerprint) {
    return 'buildFingerprint is required.';
  }
  return undefined;
}

function isProductionManifestPolicy(
  payloadChannel: ReleaseManifestPayload['channel'],
  expectedChannel?: ReleaseManifestPayload['channel'],
): boolean {
  if (expectedChannel === 'private-experimental') return true;
  if (expectedChannel === 'private-dev' || expectedChannel === 'private-staging') {
    return payloadChannel !== expectedChannel;
  }
  return payloadChannel === 'private-experimental';
}

function isValidShortGcpZone(zone: unknown): zone is string {
  return typeof zone === 'string' && /^[a-z]+-[a-z0-9]+-[a-z]$/.test(zone);
}

function validateStrictProductionPolicy(payload: ReleaseManifestPayload): string | undefined {
  const { measurements, tdAttributesPolicy } = payload;
  if (
    !measurements.rtMr0 ||
    !HEX_96_RE.test(measurements.rtMr0) ||
    !measurements.rtMr1 ||
    !HEX_96_RE.test(measurements.rtMr1) ||
    !measurements.rtMr2 ||
    !HEX_96_RE.test(measurements.rtMr2)
  ) {
    return 'Production release manifest must pin mrTd, rtMr0, rtMr1, and rtMr2.';
  }
  if (measurements.expectedCmdline.toLowerCase().includes('systemd.verity=0')) {
    return 'Production release manifest must not disable dm-verity (systemd.verity=0).';
  }
  const expectedRootToken = `roothash=${measurements.expectedDmVerityRootHash}`;
  const rootHashTokens = measurements.expectedCmdline
    .split(/\s+/)
    .map(token => token.replace(/^["']|["']$/g, ''))
    .filter(token => token.startsWith('roothash='));
  if (rootHashTokens.length !== 1 || rootHashTokens[0] !== expectedRootToken) {
    return 'Production expectedCmdline must contain exactly one roothash=<expectedDmVerityRootHash> token.';
  }
  if (payload.role !== 'worker' && payload.role !== 'key-locker' && payload.role !== 'mcp-ingress') {
    return 'Production release manifest must declare role ("worker", "key-locker", or "mcp-ingress").';
  }
  const expectedRoleToken = `briand.role=${payload.role}`;
  const roleTokens = measurements.expectedCmdline
    .split(/\s+/)
    .map(token => token.replace(/^["']|["']$/g, ''))
    .filter(token => token.startsWith('briand.role='));
  if (roleTokens.length !== 1 || roleTokens[0] !== expectedRoleToken) {
    return `Production expectedCmdline must contain exactly one "${expectedRoleToken}" token.`;
  }
  if (
    !Array.isArray(measurements.allowedGcpProjects) ||
    measurements.allowedGcpProjects.length === 0 ||
    measurements.allowedGcpProjects.some(p => typeof p !== 'string' || !DECIMAL_UINT_RE.test(p))
  ) {
    return 'Production release manifest must specify non-empty numeric allowedGcpProjects.';
  }
  if (
    !Array.isArray(measurements.allowedGcpZones) ||
    measurements.allowedGcpZones.length === 0 ||
    measurements.allowedGcpZones.some(z => !isValidShortGcpZone(z))
  ) {
    return 'Production release manifest must specify non-empty valid short allowedGcpZones.';
  }
  if (tdAttributesPolicy.rejectMigratable === false) {
    return 'Production release manifest must reject migratable TDs.';
  }
  return undefined;
}

function constantTimeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verifies a `SignedReleaseManifest` strictly against caller-pinned Ed25519 public keys.
 * Enforces `DEBUG=0`, `PERFMON=0`, `SEPT_VE_DISABLE=1`, channel match, manifest expiry,
 * and full production policy whenever `private-experimental` is active or expected.
 */
export async function verifySignedReleaseManifest(
  manifest: SignedReleaseManifest,
  pinnedPublicKeys: readonly PinnedManifestPublicKey[],
  options?: {
    nowSeconds?: number;
    expectedChannel?: ReleaseManifestPayload['channel'];
    skipExpiryCheck?: boolean;
    expectedTrustRootsSha256?: string;
    /** Minimum number of distinct pinned Ed25519 signers required (default 1; Key Locker enforces 2). */
    minSignatures?: number;
    /** When set, requires `payload.role === expectedRole` AND `briand.role=<expectedRole>` in `expectedCmdline`. */
    expectedRole?: ReleaseManifestRole;
    /** Pinned Sigstore Rekor log keys used when `requireRekorCoolingOff` is enabled. */
    pinnedRekorLogs?: readonly PinnedRekorLogKey[];
    /** Pinned ECDSA P-256 Rekor logging keys authorized to sign `hashedrekord` entries. */
    pinnedRekorLoggingKeys?: readonly PinnedRekorLoggingKey[];
    /** When true, requires a valid offline Rekor v1 proof at least 48h old (no config bypass). */
    requireRekorCoolingOff?: boolean;
  },
): Promise<ManifestVerificationResult> {
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, code: 'INVALID_MANIFEST', reason: 'Missing signed release manifest.' };
  }
  if (
    !Object.keys(manifest).every(
      k => k === 'payload' || k === 'keyId' || k === 'signature' || k === 'signatures' || k === 'transparencyProof',
    )
  ) {
    return { ok: false, code: 'INVALID_MANIFEST', reason: 'Manifest contains unexpected top-level keys.' };
  }
  const shapeErr = validateManifestPayload(manifest.payload);
  if (shapeErr) {
    return { ok: false, code: 'INVALID_MANIFEST', reason: shapeErr };
  }
  const expectedChannel = options?.expectedChannel ?? 'private-experimental';
  const isProduction = isProductionManifestPolicy(manifest.payload.channel, expectedChannel);
  const minSignatures = options?.minSignatures ?? (isProduction ? PRODUCTION_MIN_MANIFEST_SIGNATURES : 1);
  if (
    !Number.isSafeInteger(minSignatures) ||
    minSignatures < 1 ||
    (isProduction && minSignatures < PRODUCTION_MIN_MANIFEST_SIGNATURES)
  ) {
    return {
      ok: false,
      code: 'INVALID_POLICY',
      reason: isProduction
        ? `Production release manifests require at least ${PRODUCTION_MIN_MANIFEST_SIGNATURES} distinct cosigners.`
        : 'minSignatures must be a positive integer.',
    };
  }

  const candidates: ReleaseManifestSignature[] = [];
  if (manifest.signatures !== undefined) {
    if (!Array.isArray(manifest.signatures) || manifest.signatures.length === 0 || manifest.signatures.length > 16) {
      return { ok: false, code: 'INVALID_MANIFEST', reason: 'Manifest signatures array must contain 1–16 entries.' };
    }
    const seenEntryKeyIds = new Set<string>();
    for (const entry of manifest.signatures) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !Object.keys(entry).every(k => k === 'keyId' || k === 'signature') ||
        typeof entry.keyId !== 'string' ||
        !entry.keyId ||
        seenEntryKeyIds.has(entry.keyId) ||
        typeof entry.signature !== 'string'
      ) {
        return { ok: false, code: 'INVALID_MANIFEST', reason: 'Malformed entry in manifest signatures.' };
      }
      seenEntryKeyIds.add(entry.keyId);
      candidates.push({ keyId: entry.keyId, signature: entry.signature });
    }
    if (
      typeof manifest.keyId !== 'string' ||
      !manifest.keyId ||
      typeof manifest.signature !== 'string' ||
      !manifest.signature ||
      !candidates.some(c => c.keyId === manifest.keyId && c.signature === manifest.signature)
    ) {
      return {
        ok: false,
        code: 'INVALID_MANIFEST',
        reason: 'Top-level manifest keyId/signature must match an entry in signatures[].',
      };
    }
  } else {
    if (typeof manifest.keyId !== 'string' || !manifest.keyId || typeof manifest.signature !== 'string') {
      return { ok: false, code: 'INVALID_MANIFEST', reason: 'Missing manifest keyId or signature.' };
    }
    candidates.push({ keyId: manifest.keyId, signature: manifest.signature });
  }

  const message = serializeReleaseManifestPayload(manifest.payload);
  const verifiedKeyIds: string[] = [];
  const verifiedKeyIdsSet = new Set<string>();
  const verifiedPubKeysX = new Set<string>();
  let matchedPinnedKey = false;

  for (const candidate of candidates) {
    const pinned = pinnedPublicKeys.find(entry => entry.keyId === candidate.keyId);
    if (!pinned || pinned.publicKeyJwk.kty !== 'OKP' || pinned.publicKeyJwk.crv !== 'Ed25519') {
      continue;
    }
    matchedPinnedKey = true;
    let sigBytes: Uint8Array;
    try {
      sigBytes = decodeBase64Url(candidate.signature, 64);
    } catch {
      return { ok: false, code: 'MANIFEST_SIGNATURE_INVALID', reason: 'Malformed Ed25519 manifest signature.' };
    }
    let verifyKey: CryptoKey;
    try {
      verifyKey = await crypto.subtle.importKey('jwk', pinned.publicKeyJwk, { name: 'Ed25519' }, false, ['verify']);
    } catch {
      return { ok: false, code: 'MANIFEST_SIGNATURE_INVALID', reason: 'Failed to import pinned Ed25519 manifest key.' };
    }
    const valid = await crypto.subtle.verify('Ed25519', verifyKey, sigBytes as BufferSource, message as BufferSource);
    if (!valid) {
      return {
        ok: false,
        code: 'MANIFEST_SIGNATURE_INVALID',
        reason: `Release manifest signature verification failed for keyId "${candidate.keyId}".`,
      };
    }
    // Deduplicate by BOTH keyId AND raw Ed25519 public key material (`x`) so a single key
    // registered under multiple aliases cannot inflate the quorum count.
    if (!verifiedKeyIdsSet.has(pinned.keyId) && !verifiedPubKeysX.has(pinned.publicKeyJwk.x)) {
      verifiedKeyIdsSet.add(pinned.keyId);
      verifiedPubKeysX.add(pinned.publicKeyJwk.x);
      verifiedKeyIds.push(pinned.keyId);
    }
  }

  if (!matchedPinnedKey) {
    return { ok: false, code: 'MANIFEST_KEY_UNTRUSTED', reason: `Untrusted manifest keyId: ${manifest.keyId}.` };
  }
  if (verifiedKeyIds.length < minSignatures) {
    return {
      ok: false,
      code: 'MANIFEST_QUORUM_NOT_MET',
      reason: `Release manifest has ${verifiedKeyIds.length} valid distinct cosigner(s); ${minSignatures} required.`,
    };
  }
  const policy = manifest.payload.tdAttributesPolicy;
  if (
    !policy ||
    policy.requireDebugOff !== true ||
    policy.requirePerfmonOff !== true ||
    policy.requireSeptVeDisable !== true
  ) {
    return {
      ok: false,
      code: 'MANIFEST_POLICY_WEAK',
      reason: 'Release manifest must require DEBUG=0, PERFMON=0, and SEPT_VE_DISABLE=1.',
    };
  }
  if (manifest.payload.measurements.allowedMrOwners?.length === 0) {
    return {
      ok: false,
      code: 'INVALID_POLICY',
      reason: 'allowedMrOwners must not be empty when specified.',
    };
  }
  if (manifest.payload.channel !== expectedChannel) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST',
      reason: `Manifest channel mismatch: expected ${expectedChannel}, got ${manifest.payload.channel}.`,
    };
  }
  if (options?.expectedRole !== undefined) {
    if (manifest.payload.role !== options.expectedRole) {
      return {
        ok: false,
        code: 'ROLE_MISMATCH',
        reason: `Manifest role mismatch: expected "${options.expectedRole}", got "${manifest.payload.role ?? 'unset'}".`,
      };
    }
    const expectedRoleToken = `briand.role=${options.expectedRole}`;
    const roleTokens = manifest.payload.measurements.expectedCmdline
      .split(/\s+/)
      .map(token => token.replace(/^["']|["']$/g, ''))
      .filter(token => token.startsWith('briand.role='));
    if (roleTokens.length !== 1 || roleTokens[0] !== expectedRoleToken) {
      return {
        ok: false,
        code: 'ROLE_MISMATCH',
        reason: `Manifest expectedCmdline must contain exactly one "${expectedRoleToken}" token.`,
      };
    }
  }
  if (isProduction) {
    const strictErr = validateStrictProductionPolicy(manifest.payload);
    if (strictErr) {
      return { ok: false, code: 'MANIFEST_POLICY_WEAK', reason: strictErr };
    }
    if (manifest.payload.secureBootMode !== 'custom-uefi') {
      return {
        ok: false,
        code: 'INSECURE_BOOT_MODE',
        reason: 'Production release manifest must enforce secureBootMode="custom-uefi".',
      };
    }
  }
  if (options?.expectedTrustRootsSha256 !== undefined) {
    const expectedTrustRoots = options.expectedTrustRootsSha256.trim().toLowerCase();
    if (
      !HEX_64_RE.test(expectedTrustRoots) ||
      !constantTimeEqualStr(manifest.payload.trustRootsSha256, expectedTrustRoots)
    ) {
      return {
        ok: false,
        code: 'TRUST_ROOTS_MISMATCH',
        reason: 'Release manifest trustRootsSha256 does not match the pinned trust roots digest.',
      };
    }
  }
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!options?.skipExpiryCheck) {
    if (!Number.isFinite(nowSeconds) || nowSeconds > manifest.payload.expiresAtSeconds) {
      return { ok: false, code: 'MANIFEST_EXPIRED', reason: 'Release manifest has expired.' };
    }
  }
  let rekorIntegratedTimeSeconds: number | undefined;
  const requireRekorProof = isProduction || options?.requireRekorCoolingOff === true;
  if (requireRekorProof) {
    const pinnedRekorLogs = options?.pinnedRekorLogs ?? DEFAULT_PINNED_REKOR_LOGS;
    const pinnedRekorLoggingKeys = options?.pinnedRekorLoggingKeys ?? DEFAULT_PINNED_REKOR_LOGGING_KEYS;
    if (!pinnedRekorLogs || pinnedRekorLogs.length === 0) {
      return {
        ok: false,
        code: 'INVALID_POLICY',
        reason: 'pinnedRekorLogs must be non-empty when Rekor verification is enabled.',
      };
    }
    if (!pinnedRekorLoggingKeys || pinnedRekorLoggingKeys.length === 0) {
      return {
        ok: false,
        code: 'INVALID_POLICY',
        reason: 'pinnedRekorLoggingKeys must be non-empty when Rekor verification is enabled.',
      };
    }
    const rekor = await verifyRekorTransparencyProof({
      manifestBytes: message,
      proof: manifest.transparencyProof,
      pinnedLogs: pinnedRekorLogs,
      pinnedLoggingKeys: pinnedRekorLoggingKeys,
      referenceTimeSeconds: nowSeconds,
      enforceCoolingOff: options?.requireRekorCoolingOff === true,
    });
    if (!rekor.ok) {
      return { ok: false, code: rekor.code, reason: rekor.reason };
    }
    rekorIntegratedTimeSeconds = rekor.integratedTime;
  }
  return {
    ok: true,
    payload: manifest.payload,
    keyId: verifiedKeyIds[0]!,
    verifiedKeyIds,
    ...(rekorIntegratedTimeSeconds !== undefined ? { rekorIntegratedTimeSeconds } : {}),
  };
}

/**
 * Clock sanity gate executed before collateral and quote expiry verification.
 * Requires both guest and browser clocks to be at or after `imageBuildTimeSeconds`
 * and within `±maxSkewSeconds` (default 450s / 7.5 min, hard cap 600s / 10 min).
 */
export function checkClockSanity(params: {
  guestTimeSeconds: number;
  browserTimeSeconds: number;
  imageBuildTimeSeconds: number;
  maxSkewSeconds?: number;
}): ClockSanityResult {
  const { guestTimeSeconds, browserTimeSeconds, imageBuildTimeSeconds } = params;
  const maxSkewSeconds = params.maxSkewSeconds ?? CLOCK_SKEW_DEFAULT_SECONDS;
  if (
    !Number.isFinite(guestTimeSeconds) ||
    !Number.isFinite(browserTimeSeconds) ||
    !Number.isFinite(imageBuildTimeSeconds) ||
    guestTimeSeconds <= 0 ||
    browserTimeSeconds <= 0 ||
    imageBuildTimeSeconds <= 0
  ) {
    return {
      ok: false,
      code: 'CLOCK_INVALID',
      reason: 'One or more clock timestamps are invalid.',
      userMessage: 'Check your device time — clock verification received an invalid timestamp.',
    };
  }
  if (!Number.isFinite(maxSkewSeconds) || maxSkewSeconds < 0 || maxSkewSeconds > CLOCK_SKEW_MAX_SECONDS) {
    return {
      ok: false,
      code: 'CLOCK_INVALID',
      reason: `maxSkewSeconds must be between 0 and ${CLOCK_SKEW_MAX_SECONDS}.`,
      userMessage: 'Check your device time — invalid clock tolerance configuration.',
    };
  }
  if (browserTimeSeconds < imageBuildTimeSeconds) {
    return {
      ok: false,
      code: 'BROWSER_CLOCK_BEFORE_IMAGE_BUILD',
      reason: `Browser time (${browserTimeSeconds}) is earlier than image build time (${imageBuildTimeSeconds}).`,
      userMessage: 'Check your device time — your device clock appears to be set behind the release build date.',
    };
  }
  if (guestTimeSeconds < imageBuildTimeSeconds) {
    return {
      ok: false,
      code: 'CLOCK_BEFORE_IMAGE_BUILD',
      reason: `Guest clock (${guestTimeSeconds}) is earlier than image build time (${imageBuildTimeSeconds}).`,
      userMessage: 'Check your device time — the enclave clock is earlier than its build date.',
    };
  }
  const skewSeconds = guestTimeSeconds - browserTimeSeconds;
  if (Math.abs(skewSeconds) > maxSkewSeconds) {
    return {
      ok: false,
      code: 'CLOCK_SKEW_EXCEEDED',
      reason: `Guest/browser clock skew (${Math.round(skewSeconds)}s) exceeds ±${maxSkewSeconds}s.`,
      userMessage: 'Check your device time — your device clock differs too far from the enclave clock.',
    };
  }
  return { ok: true, skewSeconds };
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  let out = '';
  for (const byte of digest) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * Full offline attestation verification pipeline:
 * 1. Verify signed release manifest against pinned public keys.
 * 2. Check guest/browser clock sanity (image build floor + ±5–10 min buffer).
 * 3. Enforce manifest GCP PZID constraints if present.
 * 4. Compute 64-byte `report_data` commitment binding `(challenge_B, PK_B, PK_W, sessionId, role, version)`.
 * 5. Delegate quote, PCS collateral (`TCB Info v3`, `QE Identity`, `PCK CRL`, `Root CA CRL`),
 *    `TDATTRIBUTES`, `MR_OWNER`, and `CCEL` replay verification to the WASM `dcap-qvl` backend.
 *    Collateral validity is anchored to `browserTimeSeconds` so a backdated guest clock cannot bypass CRL/TCB expiry.
 */
export async function verifyAttestationEvidence(
  bundle: AttestationEvidenceBundle,
  params: {
    challengeB: string;
    pkB: string;
    sessionId: string;
    localRole?: ConfidentialChannelRole;
    expectedRole: ConfidentialChannelRole;
    pinnedManifestKeys: readonly PinnedManifestPublicKey[];
    browserTimeSeconds: number;
    maxClockSkewSeconds?: number;
    expectedChannel?: ReleaseManifestPayload['channel'];
    expectedTrustRootsSha256?: string;
    requireCcel?: boolean;
    minSignatures?: number;
    expectedManifestRole?: ReleaseManifestRole;
    pinnedRekorLogs?: readonly PinnedRekorLogKey[];
    pinnedRekorLoggingKeys?: readonly PinnedRekorLoggingKey[];
    requireRekorCoolingOff?: boolean;
  },
  verifierBackend: TdxVerifierBackend,
): Promise<AttestationVerificationResult> {
  if (!bundle || typeof bundle !== 'object' || bundle.schemaVersion !== 1) {
    return {
      ok: false,
      code: 'INVALID_EVIDENCE',
      reason: 'Missing or unsupported AttestationEvidenceBundle.',
      userMessage: 'Private session verification failed due to malformed attestation evidence.',
    };
  }
  if (bundle.sessionId !== params.sessionId || bundle.role !== params.expectedRole) {
    return {
      ok: false,
      code: 'CHANNEL_MISMATCH',
      reason: 'Evidence sessionId or role does not match expected handshake parameters.',
      userMessage: 'Private session verification failed because the enclave session binding did not match.',
    };
  }

  const expectedChannel = params.expectedChannel ?? 'private-experimental';
  const effectiveManifestRole =
    params.expectedManifestRole ??
    (params.expectedRole === 'worker' || params.expectedRole === 'key-locker' || params.expectedRole === 'mcp-ingress'
      ? params.expectedRole
      : undefined);
  const manifestResult = await verifySignedReleaseManifest(bundle.manifest, params.pinnedManifestKeys, {
    nowSeconds: params.browserTimeSeconds,
    expectedChannel,
    expectedTrustRootsSha256: params.expectedTrustRootsSha256,
    skipExpiryCheck: true,
    minSignatures: params.minSignatures,
    expectedRole: effectiveManifestRole,
    pinnedRekorLogs: params.pinnedRekorLogs,
    pinnedRekorLoggingKeys: params.pinnedRekorLoggingKeys,
    requireRekorCoolingOff: params.requireRekorCoolingOff,
  });
  if (!manifestResult.ok) {
    return {
      ok: false,
      code: manifestResult.code,
      reason: manifestResult.reason,
      userMessage: 'Private session verification failed because the enclave release manifest could not be trusted.',
    };
  }
  const manifest = manifestResult.payload;

  const clockResult = checkClockSanity({
    guestTimeSeconds: bundle.guestTimeSeconds,
    browserTimeSeconds: params.browserTimeSeconds,
    imageBuildTimeSeconds: manifest.imageBuildTimeSeconds,
    maxSkewSeconds: params.maxClockSkewSeconds,
  });
  if (!clockResult.ok) {
    return {
      ok: false,
      code: clockResult.code,
      reason: clockResult.reason,
      userMessage: clockResult.userMessage,
    };
  }

  if (!Number.isFinite(params.browserTimeSeconds) || params.browserTimeSeconds > manifest.expiresAtSeconds) {
    return {
      ok: false,
      code: 'MANIFEST_EXPIRED',
      reason: 'Release manifest has expired.',
      userMessage: 'Private session verification failed because the enclave release manifest has expired.',
    };
  }

  const strictProductionPolicy = isProductionManifestPolicy(manifest.channel, expectedChannel);
  const requireCompletePzid =
    strictProductionPolicy ||
    Boolean(manifest.measurements.allowedGcpProjects && manifest.measurements.allowedGcpProjects.length > 0) ||
    Boolean(manifest.measurements.allowedGcpZones && manifest.measurements.allowedGcpZones.length > 0);
  const hasAnyPzidField =
    bundle.gcpPzid !== undefined &&
    (bundle.gcpPzid.projectId !== undefined ||
      bundle.gcpPzid.projectNumber !== undefined ||
      bundle.gcpPzid.zone !== undefined ||
      bundle.gcpPzid.instanceId !== undefined);

  let claimedMrOwner: string | undefined;
  if (requireCompletePzid || hasAnyPzidField) {
    const projectNumber = bundle.gcpPzid?.projectNumber;
    const zone = bundle.gcpPzid?.zone;
    const instanceId = bundle.gcpPzid?.instanceId;
    if (!projectNumber || !zone || !instanceId) {
      return {
        ok: false,
        code: 'GCP_PZID_REJECTED',
        reason: 'Incomplete GCP PZID claim: projectNumber, zone, and instanceId are all required.',
        userMessage: 'Private session verification failed because the enclave cloud identity was incomplete.',
      };
    }
    try {
      claimedMrOwner = await computeGcpMrOwner({ projectNumber, zone, instanceId });
    } catch (err) {
      return {
        ok: false,
        code: 'GCP_PZID_REJECTED',
        reason: err instanceof Error ? err.message : 'Invalid GCP PZID claim.',
        userMessage: 'Private session verification failed because the enclave cloud identity was malformed.',
      };
    }
    if (
      manifest.measurements.allowedGcpProjects &&
      manifest.measurements.allowedGcpProjects.length > 0 &&
      !manifest.measurements.allowedGcpProjects.includes(projectNumber)
    ) {
      return {
        ok: false,
        code: 'GCP_PZID_REJECTED',
        reason: 'Enclave GCP projectNumber is not in the manifest allowlist.',
        userMessage: 'Private session verification failed because the enclave cloud location is not approved.',
      };
    }
    if (
      manifest.measurements.allowedGcpZones &&
      manifest.measurements.allowedGcpZones.length > 0 &&
      !manifest.measurements.allowedGcpZones.includes(zone)
    ) {
      return {
        ok: false,
        code: 'GCP_PZID_REJECTED',
        reason: 'Enclave GCP zone is not in the manifest allowlist.',
        userMessage: 'Private session verification failed because the enclave cloud zone is not approved.',
      };
    }
    if (
      manifest.measurements.allowedMrOwners &&
      manifest.measurements.allowedMrOwners.length > 0 &&
      !manifest.measurements.allowedMrOwners.includes(claimedMrOwner)
    ) {
      return {
        ok: false,
        code: 'GCP_PZID_REJECTED',
        reason: 'Claimed GCP PZID MR_OWNER digest is not in the manifest allowlist.',
        userMessage: 'Private session verification failed because the enclave cloud identity is not approved.',
      };
    }
  }

  let quoteBytes: Uint8Array;
  let ccelBytes: Uint8Array | undefined;
  let expectedReportData: Uint8Array;
  try {
    quoteBytes = decodeBase64Url(bundle.quote);
    ccelBytes = bundle.ccel ? decodeBase64Url(bundle.ccel) : undefined;
    expectedReportData = await computeReportDataCommitment({
      challengeB: params.challengeB,
      pkB: params.pkB,
      pkW: bundle.pkW,
      sessionId: params.sessionId,
      role: params.expectedRole,
      version: CONFIDENTIAL_CHANNEL_VERSION,
    });
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_EVIDENCE',
      reason: err instanceof Error ? err.message : 'Failed to decode attestation evidence.',
      userMessage: 'Private session verification failed due to malformed attestation evidence.',
    };
  }

  const requireCcel = params.requireCcel ?? true;
  if (requireCcel && (!ccelBytes || ccelBytes.byteLength === 0)) {
    return {
      ok: false,
      code: 'CCEL_MISSING',
      reason: 'ACPI CCEL event log is required to verify cmdline and dm-verity root hash.',
      userMessage: 'Private session verification failed because boot measurement logs were missing.',
    };
  }

  const verifyResult = await verifierBackend.verify({
    quoteBytes,
    collateral: bundle.collateral,
    // Anchor collateral/CRL expiry strictly to the authenticated browser time.
    nowSeconds: Math.floor(params.browserTimeSeconds),
    expectedReportData,
    expectedMrTd: manifest.measurements.mrTd,
    expectedRtMrs: {
      rtMr0: manifest.measurements.rtMr0,
      rtMr1: manifest.measurements.rtMr1,
      rtMr2: manifest.measurements.rtMr2,
      rtMr3: manifest.measurements.rtMr3,
    },
    allowedMrOwners: manifest.measurements.allowedMrOwners,
    expectedMrConfigId: manifest.measurements.mrConfigId,
    ccelBytes,
    requireCcel,
    expectedCmdline: manifest.measurements.expectedCmdline,
    expectedDmVerityRootHash: manifest.measurements.expectedDmVerityRootHash,
    rejectMigratable: manifest.tdAttributesPolicy.rejectMigratable ?? true,
    allowedTcbStatuses: manifest.allowedTcbStatuses ?? ['UpToDate'],
  });

  if (!verifyResult.ok) {
    return {
      ok: false,
      code: verifyResult.code || 'QUOTE_VERIFICATION_FAILED',
      reason: verifyResult.reason,
      userMessage: 'Private session verification failed because the enclave attestation proof was rejected.',
    };
  }
  if (claimedMrOwner && verifyResult.mrOwner.toLowerCase() !== claimedMrOwner) {
    return {
      ok: false,
      code: 'GCP_PZID_REJECTED',
      reason: 'Quoted MR_OWNER does not match claimed GCP PZID digest.',
      userMessage: 'Private session verification failed because the enclave cloud identity did not match its quote.',
    };
  }

  const quoteHash = await sha256HexBytes(quoteBytes);
  const localRole = params.localRole ?? 'browser';
  const binding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId: params.sessionId,
    quoteHash,
    challengeB: params.challengeB,
    pkB: params.pkB,
    pkW: bundle.pkW,
    role: localRole,
    peerRole: params.expectedRole,
  };

  return {
    ok: true,
    quoteHash,
    binding,
    verifiedManifest: manifest,
    verifiedKeyIds: manifestResult.verifiedKeyIds,
    ...(manifestResult.rekorIntegratedTimeSeconds !== undefined
      ? { rekorIntegratedTimeSeconds: manifestResult.rekorIntegratedTimeSeconds }
      : {}),
    tcbStatus: verifyResult.tcbStatus,
    advisoryIds: verifyResult.advisoryIds,
    mrTd: verifyResult.mrTd,
    mrOwner: verifyResult.mrOwner,
    rtMrs: verifyResult.rtMrs,
    pkW: bundle.pkW,
    quoteVersion: verifyResult.quoteVersion,
    ccelVerified: verifyResult.ccelVerified,
  };
}

import { useSyncExternalStore } from 'react';
import {
  getBuildFingerprint,
  getConfidentialApiOrigin,
  getExpectedReleaseChannel,
  getExpectedTrustRootsSha256,
  getImageBuildTimeSeconds,
  getPinnedManifestKeys,
  getPinnedRekorLoggingKeys,
  getPinnedRekorLogs,
} from './config';
import {
  CLOCK_SKEW_DEFAULT_SECONDS,
  PRODUCTION_MIN_MANIFEST_SIGNATURES,
  constantTimeEqual,
  verifyAttestationEvidence,
  type AttestationEvidenceBundle,
  type ConfidentialChannelBinding,
  type ConfidentialChannelRole,
  type PinnedManifestPublicKey,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type ReleaseManifestPayload,
  type TdxVerifierBackend,
} from './contracts';

export type ConfidentialVerificationPhase = 'idle' | 'verifying' | 'active' | 'failed';

export interface ConfidentialVerificationSnapshot {
  phase: ConfidentialVerificationPhase;
  sessionId?: string;
  quoteHash?: string;
  mrTd?: string;
  mrOwner?: string;
  tcbStatus?: string;
  clockSkewSeconds?: number;
  verifiedAt?: string;
  buildFingerprint?: string;
  error?: string;
  errorCode?: string;
}

let backendOverride: TdxVerifierBackend | undefined;
let loaderOverride: (() => Promise<TdxVerifierBackend>) | undefined;
let wasmBackendPromise: Promise<TdxVerifierBackend> | undefined;

export function setTdxVerifierBackendForTesting(backend: TdxVerifierBackend | undefined): void {
  backendOverride = backend;
}

export function setTdxVerifierLoaderForTesting(loader: (() => Promise<TdxVerifierBackend>) | undefined): void {
  loaderOverride = loader;
}

interface LocalDevAttestationConfig {
  devMockAttestation: true;
  channel: 'private-dev';
  manifestKey: PinnedManifestPublicKey;
  mrTd: string;
  mrOwner: string;
  buildFingerprint: string;
  imageBuildTimeSeconds: number;
}

let cachedLocalDevConfig: { origin: string; config: LocalDevAttestationConfig } | undefined;

function bytesToHexLower(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1';
}

async function fetchLocalDevAttestationConfig(forceRefresh = false): Promise<LocalDevAttestationConfig> {
  const origin = getConfidentialApiOrigin();
  const baseOrigin = origin || (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
  let resolved: URL;
  try {
    resolved = new URL('/api/dev/attestation-config', baseOrigin);
  } catch {
    throw new Error('Local dev attestation config requires a loopback origin.');
  }
  if (!isLoopbackHost(resolved.hostname)) {
    throw new Error(`Refusing local dev attestation config from non-loopback host: ${resolved.hostname}`);
  }
  if (!forceRefresh && cachedLocalDevConfig && cachedLocalDevConfig.origin === origin) {
    return cachedLocalDevConfig.config;
  }
  const url = origin ? resolved.toString() : '/api/dev/attestation-config';
  const res = await fetch(url, { credentials: origin ? 'omit' : 'same-origin', cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Local dev attestation config unavailable (${res.status}).`);
  }
  const data = (await res.json()) as Partial<LocalDevAttestationConfig>;
  if (
    data.devMockAttestation !== true ||
    data.channel !== 'private-dev' ||
    !data.manifestKey ||
    typeof data.manifestKey.keyId !== 'string' ||
    data.manifestKey.publicKeyJwk?.kty !== 'OKP' ||
    data.manifestKey.publicKeyJwk?.crv !== 'Ed25519' ||
    typeof data.manifestKey.publicKeyJwk?.x !== 'string'
  ) {
    throw new Error('Malformed local dev attestation config.');
  }
  const config = data as LocalDevAttestationConfig;
  cachedLocalDevConfig = { origin, config };
  return config;
}

function createLocalDevMockTdxVerifierBackend(): TdxVerifierBackend {
  return {
    async verify(req) {
      const q = req.quoteBytes;
      if (q.byteLength < 48 + 584 + 32) {
        return { ok: false, code: 'INVALID_QUOTE', reason: 'Synthetic dev quote too short.' };
      }
      const view = new DataView(q.buffer, q.byteOffset, q.byteLength);
      if (view.getUint16(0, true) !== 4 || view.getUint32(4, true) !== 0x81) {
        return { ok: false, code: 'UNSUPPORTED_TEE', reason: 'Expected TDX v4 synthetic dev quote.' };
      }
      const bodyEnd = 48 + 584;
      const expectedTag = new Uint8Array(await crypto.subtle.digest('SHA-256', q.subarray(0, bodyEnd) as BufferSource));
      const actualTag = q.subarray(bodyEnd, bodyEnd + 32);
      if (!constantTimeEqual(expectedTag, actualTag)) {
        return { ok: false, code: 'QUOTE_VERIFICATION_FAILED', reason: 'Synthetic dev quote checksum mismatch.' };
      }
      const tdAttributesLow = view.getUint32(48 + 112, true);
      if ((tdAttributesLow & 1) !== 0) {
        return { ok: false, code: 'TD_DEBUG_ENABLED', reason: 'Synthetic dev quote has DEBUG enabled.' };
      }
      const mrTd = bytesToHexLower(q.subarray(48 + 136, 48 + 184));
      if (mrTd !== req.expectedMrTd.toLowerCase()) {
        return { ok: false, code: 'MR_TD_MISMATCH', reason: 'Synthetic dev quote MR_TD mismatch.' };
      }
      const mrOwner = bytesToHexLower(q.subarray(48 + 232, 48 + 280));
      if (req.allowedMrOwners?.length && !req.allowedMrOwners.includes(mrOwner)) {
        return { ok: false, code: 'MR_OWNER_MISMATCH', reason: 'Synthetic dev quote MR_OWNER mismatch.' };
      }
      const reportData = q.subarray(48 + 520, 48 + 584);
      if (!constantTimeEqual(reportData, req.expectedReportData)) {
        return { ok: false, code: 'REPORT_DATA_MISMATCH', reason: 'Synthetic dev quote report_data mismatch.' };
      }
      const zero48 = '00'.repeat(48);
      return {
        ok: true,
        tcbStatus: 'UpToDate',
        advisoryIds: [],
        mrTd,
        mrOwner,
        rtMrs: { rtMr0: zero48, rtMr1: zero48, rtMr2: zero48, rtMr3: zero48 },
        quoteVersion: 4,
        ccelVerified: false,
      };
    },
  };
}

/**
 * Loads the reviewed offline Rust/WASM Intel TDX verifier (`@briand/tdx-verifier`).
 * Never hand-rolls quote or X.509 parsing in TypeScript: fails closed if WASM verifier
 * is unavailable.
 */
export async function loadTdxVerifierBackend(): Promise<TdxVerifierBackend> {
  if (backendOverride) return backendOverride;
  if (loaderOverride) return loaderOverride();
  if (!wasmBackendPromise) {
    wasmBackendPromise = (async () => {
      try {
        const mod = (await import('@briand/tdx-verifier')) as {
          initTdxVerifier?: () => Promise<void>;
          createWasmTdxVerifierBackend?: () => TdxVerifierBackend;
        };
        if (typeof mod.initTdxVerifier === 'function') {
          await mod.initTdxVerifier();
        }
        if (typeof mod.createWasmTdxVerifierBackend === 'function') {
          return mod.createWasmTdxVerifierBackend();
        }
      } catch (err) {
        wasmBackendPromise = undefined;
        throw new Error(`Offline TDX WASM verifier unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      wasmBackendPromise = undefined;
      throw new Error('Offline TDX WASM verifier module did not export createWasmTdxVerifierBackend.');
    })();
  }
  return wasmBackendPromise;
}

class VerificationStateStore {
  private snapshot: ConfidentialVerificationSnapshot = {
    phase: 'idle',
    buildFingerprint: getBuildFingerprint(),
  };
  private readonly listeners = new Set<() => void>();

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  publish(next: ConfidentialVerificationSnapshot) {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
  reset() {
    this.publish({ phase: 'idle', buildFingerprint: getBuildFingerprint() });
  }
}

export const verificationStore = new VerificationStateStore();

export function useConfidentialVerification(): ConfidentialVerificationSnapshot {
  return useSyncExternalStore(
    verificationStore.subscribe,
    verificationStore.getSnapshot,
    verificationStore.getSnapshot,
  );
}

type AttestationVerificationResult =
  | {
      ok: true;
      quoteHash: string;
      binding: ConfidentialChannelBinding;
      verifiedManifest: ReleaseManifestPayload;
      clockSkewSeconds: number;
      mrOwner: string;
      mrTd: string;
      tcbStatus: string;
    }
  | { ok: false; code: string; reason: string; userMessage: string };

async function verifyLocalDevMockAttestation(
  params: Parameters<typeof verifyWorkerAttestation>[0],
  publish: (next: ConfidentialVerificationSnapshot) => void,
): Promise<AttestationVerificationResult> {
  const browserTimeSeconds = params.browserTimeSeconds ?? Math.floor(Date.now() / 1000);
  let cfg: LocalDevAttestationConfig;
  try {
    cfg = await fetchLocalDevAttestationConfig(false);
    if (params.evidence?.manifest?.keyId && cfg.manifestKey.keyId !== params.evidence.manifest.keyId) {
      cfg = await fetchLocalDevAttestationConfig(true);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Local dev attestation config unavailable.';
    const userMessage = 'Local dev workspace verification failed — dev server attestation config unavailable.';
    publish({
      phase: 'failed',
      sessionId: params.sessionId,
      buildFingerprint: getBuildFingerprint(),
      error: userMessage,
      errorCode: 'VERIFIER_UNAVAILABLE',
    });
    return { ok: false, code: 'VERIFIER_UNAVAILABLE', reason, userMessage };
  }

  const expectedRole = params.expectedRole ?? 'worker';
  const result = await verifyAttestationEvidence(
    params.evidence,
    {
      challengeB: params.challengeB,
      pkB: params.pkB,
      sessionId: params.sessionId,
      expectedRole,
      expectedManifestRole: expectedRole === 'worker' || expectedRole === 'key-locker' ? expectedRole : undefined,
      pinnedManifestKeys: [cfg.manifestKey],
      minSignatures: 1,
      requireRekorCoolingOff: false,
      browserTimeSeconds,
      maxClockSkewSeconds: params.maxClockSkewSeconds ?? CLOCK_SKEW_DEFAULT_SECONDS,
      expectedChannel: 'private-dev',
      expectedTrustRootsSha256: undefined,
      requireCcel: false,
    },
    createLocalDevMockTdxVerifierBackend(),
  );

  if (!result.ok) {
    if (!params.suppressFailureCodes?.includes(result.code)) {
      publish({
        phase: 'failed',
        sessionId: params.sessionId,
        buildFingerprint: getBuildFingerprint(),
        error: result.userMessage,
        errorCode: result.code,
      });
    }
    return result;
  }

  const clockSkewSeconds = params.evidence.guestTimeSeconds - browserTimeSeconds;
  publish({
    phase: 'active',
    sessionId: params.sessionId,
    quoteHash: result.quoteHash,
    mrTd: result.mrTd,
    mrOwner: result.mrOwner,
    tcbStatus: result.tcbStatus,
    clockSkewSeconds,
    verifiedAt: new Date().toISOString(),
    buildFingerprint: result.verifiedManifest.buildFingerprint ?? cfg.buildFingerprint ?? getBuildFingerprint(),
  });
  return { ...result, clockSkewSeconds };
}

export async function verifyWorkerAttestation(params: {
  evidence: AttestationEvidenceBundle;
  challengeB: string;
  pkB: string;
  sessionId: string;
  expectedRole?: ConfidentialChannelRole;
  pinnedManifestKeys?: readonly PinnedManifestPublicKey[];
  pinnedRekorLogs?: readonly PinnedRekorLogKey[];
  pinnedRekorLoggingKeys?: readonly PinnedRekorLoggingKey[];
  browserTimeSeconds?: number;
  maxClockSkewSeconds?: number;
  expectedChannel?: ReleaseManifestPayload['channel'];
  expectedTrustRootsSha256?: string;
  requireCcel?: boolean;
  shouldPublish?: () => boolean;
  suppressFailureCodes?: readonly string[];
}): Promise<AttestationVerificationResult> {
  const publish = (next: ConfidentialVerificationSnapshot) => {
    if (!params.shouldPublish || params.shouldPublish()) {
      verificationStore.publish(next);
    }
  };

  publish({
    phase: 'verifying',
    sessionId: params.sessionId,
    buildFingerprint: getBuildFingerprint(),
  });

  if (
    import.meta.env &&
    import.meta.env.DEV &&
    import.meta.env.VITE_DEV_MOCK_ATTESTATION === '1' &&
    !backendOverride &&
    !loaderOverride &&
    !params.pinnedManifestKeys
  ) {
    return verifyLocalDevMockAttestation(params, publish);
  }

  let backend: TdxVerifierBackend;
  try {
    backend = await loadTdxVerifierBackend();
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'WASM verifier could not be loaded.';
    const userMessage = 'Private workspace verification failed — offline verifier unavailable.';
    publish({
      phase: 'failed',
      sessionId: params.sessionId,
      buildFingerprint: getBuildFingerprint(),
      error: userMessage,
      errorCode: 'VERIFIER_UNAVAILABLE',
    });
    return { ok: false, code: 'VERIFIER_UNAVAILABLE', reason, userMessage };
  }

  const pinnedManifestKeys = params.pinnedManifestKeys ?? getPinnedManifestKeys();
  const browserTimeSeconds = params.browserTimeSeconds ?? Math.floor(Date.now() / 1000);
  const imageBuildFloor = getImageBuildTimeSeconds();

  // Fail closed if manifest tries to claim an image built before our pinned floor.
  if (
    params.evidence?.manifest?.payload &&
    Number.isFinite(params.evidence.manifest.payload.imageBuildTimeSeconds) &&
    params.evidence.manifest.payload.imageBuildTimeSeconds < imageBuildFloor
  ) {
    const userMessage =
      'Your private workspace is running an older version. Click Restart on new version to switch (this will end your previous workspace session).';
    if (!params.suppressFailureCodes?.includes('IMAGE_TOO_OLD')) {
      publish({
        phase: 'failed',
        sessionId: params.sessionId,
        buildFingerprint: getBuildFingerprint(),
        error: userMessage,
        errorCode: 'IMAGE_TOO_OLD',
      });
    }
    return {
      ok: false,
      code: 'IMAGE_TOO_OLD',
      reason: `Image build date ${params.evidence.manifest.payload.imageBuildTimeSeconds} precedes floor ${imageBuildFloor}.`,
      userMessage,
    };
  }

  const expectedRole = params.expectedRole ?? 'worker';
  const expectedChannel = params.expectedChannel ?? getExpectedReleaseChannel();
  const result = await verifyAttestationEvidence(
    params.evidence,
    {
      challengeB: params.challengeB,
      pkB: params.pkB,
      sessionId: params.sessionId,
      expectedRole,
      expectedManifestRole: expectedRole === 'worker' || expectedRole === 'key-locker' ? expectedRole : undefined,
      pinnedManifestKeys,
      minSignatures: expectedChannel === 'private-experimental' ? PRODUCTION_MIN_MANIFEST_SIGNATURES : undefined,
      pinnedRekorLogs: params.pinnedRekorLogs ?? getPinnedRekorLogs(),
      pinnedRekorLoggingKeys: params.pinnedRekorLoggingKeys ?? getPinnedRekorLoggingKeys(),
      requireRekorCoolingOff: false,
      browserTimeSeconds,
      maxClockSkewSeconds: params.maxClockSkewSeconds ?? CLOCK_SKEW_DEFAULT_SECONDS,
      expectedChannel,
      expectedTrustRootsSha256: params.expectedTrustRootsSha256 ?? getExpectedTrustRootsSha256(),
      requireCcel: params.requireCcel ?? true,
    },
    backend,
  );

  if (!result.ok) {
    if (!params.suppressFailureCodes?.includes(result.code)) {
      publish({
        phase: 'failed',
        sessionId: params.sessionId,
        buildFingerprint: getBuildFingerprint(),
        error: result.userMessage,
        errorCode: result.code,
      });
    }
    return result;
  }

  const clockSkewSeconds = params.evidence.guestTimeSeconds - browserTimeSeconds;
  publish({
    phase: 'active',
    sessionId: params.sessionId,
    quoteHash: result.quoteHash,
    mrTd: result.mrTd,
    mrOwner: result.mrOwner,
    tcbStatus: result.tcbStatus,
    clockSkewSeconds,
    verifiedAt: new Date().toISOString(),
    buildFingerprint: result.verifiedManifest.buildFingerprint ?? getBuildFingerprint(),
  });

  return { ...result, clockSkewSeconds };
}

/**
 * Verifies a Key Locker VM's hardware Intel TDX attestation offline in WASM before the browser
 * HPKE-seals any `StaticCredentialBundle` or Key Locker control action (`put_bundle` / `set_opt_out` / `purge`).
 *
 * Enforces:
 * - `expectedRole: 'key-locker'` and `expectedManifestRole: 'key-locker'` (bound to `briand.role=key-locker`).
 * - Independent 2-of-N release manifest cosigning + pinned trust roots + custom-uefi Secure Boot.
 * - Mandatory 48-hour Sigstore Rekor cooling-off window (`requireRekorCoolingOff: true`).
 * - Completely isolated from the worker's global `verificationStore` so attesting Key Locker never
 *   disturbs the active workspace badge.
 */
export async function verifyKeyLockerAttestation(params: {
  evidence: AttestationEvidenceBundle;
  challengeB: string;
  pkB: string;
  sessionId: string;
  pinnedManifestKeys?: readonly PinnedManifestPublicKey[];
  pinnedRekorLogs?: readonly PinnedRekorLogKey[];
  pinnedRekorLoggingKeys?: readonly PinnedRekorLoggingKey[];
  browserTimeSeconds?: number;
  maxClockSkewSeconds?: number;
  expectedChannel?: ReleaseManifestPayload['channel'];
  expectedTrustRootsSha256?: string;
  requireCcel?: boolean;
}): Promise<AttestationVerificationResult> {
  let backend: TdxVerifierBackend;
  try {
    backend = await loadTdxVerifierBackend();
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'WASM verifier could not be loaded.';
    return {
      ok: false,
      code: 'VERIFIER_UNAVAILABLE',
      reason,
      userMessage: 'Key Locker verification failed — offline verifier unavailable.',
    };
  }

  const expectedChannel = params.expectedChannel ?? getExpectedReleaseChannel();
  const browserTimeSeconds = params.browserTimeSeconds ?? Math.floor(Date.now() / 1000);
  const result = await verifyAttestationEvidence(
    params.evidence,
    {
      challengeB: params.challengeB,
      pkB: params.pkB,
      sessionId: params.sessionId,
      localRole: 'browser',
      expectedRole: 'key-locker',
      expectedManifestRole: 'key-locker',
      pinnedManifestKeys: params.pinnedManifestKeys ?? getPinnedManifestKeys(),
      minSignatures: expectedChannel === 'private-experimental' ? PRODUCTION_MIN_MANIFEST_SIGNATURES : undefined,
      pinnedRekorLogs: params.pinnedRekorLogs ?? getPinnedRekorLogs(),
      pinnedRekorLoggingKeys: params.pinnedRekorLoggingKeys ?? getPinnedRekorLoggingKeys(),
      requireRekorCoolingOff: true,
      browserTimeSeconds,
      maxClockSkewSeconds: params.maxClockSkewSeconds ?? CLOCK_SKEW_DEFAULT_SECONDS,
      expectedChannel,
      expectedTrustRootsSha256: params.expectedTrustRootsSha256 ?? getExpectedTrustRootsSha256(),
      requireCcel: params.requireCcel ?? true,
    },
    backend,
  );

  if (!result.ok) {
    return result;
  }
  return {
    ...result,
    clockSkewSeconds: params.evidence.guestTimeSeconds - browserTimeSeconds,
  };
}

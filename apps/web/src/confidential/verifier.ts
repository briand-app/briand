import { useSyncExternalStore } from 'react';
import {
  getBuildFingerprint,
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
        // Dynamic import keeps standard briand.app bundles lazy-split while letting
        // Vite emit the offline Rust/WASM verifier chunk + .wasm asset into dist-private/.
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

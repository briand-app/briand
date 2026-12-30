import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PINNED_MANIFEST_KEYS,
  PRODUCTION_MIN_MANIFEST_SIGNATURES,
  verifySignedReleaseManifest,
  type AttestationEvidenceBundle,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type ReleaseManifestRole,
  type SignedReleaseManifest,
  type TdxQuoteCollateralBundle,
} from './confidential-attestation.js';
import { computeReportDataCommitment, encodeBase64Url } from './confidential-channel.js';
import { defaultEnclaveErrorFactory, type EnclaveErrorFactory } from './enclave-referee-client.js';
import {
  DEFAULT_PINNED_REKOR_LOGGING_KEYS,
  DEFAULT_PINNED_REKOR_LOGS,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
} from './rekor-proof.js';

export const DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH = '/run/briand-instance.json';
export const DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH = '/etc/briand/release-manifest.signed.json';
export const DEFAULT_MANIFEST_REFRESH_INTERVAL_MS = 6 * 60 * 60_000;

const MIN_TDX_QUOTE_BYTES = 636;
const EMPTY_COLLATERAL_BUNDLE: TdxQuoteCollateralBundle = {
  pckCrlIssuerChain: '',
  rootCaCrl: '',
  pckCrl: '',
  tcbInfoIssuerChain: '',
  tcbInfo: '{}',
  tcbInfoSignature: '',
  qeIdentityIssuerChain: '',
  qeIdentity: '{}',
  qeIdentitySignature: '',
};

export function readKernelDmVerityRootHash(cmdlinePath = '/proc/cmdline'): string | undefined {
  if (!existsSync(cmdlinePath)) return undefined;
  try {
    return /(?:^|\s)roothash=([a-fA-F0-9]{64})(?:\s|$)/.exec(readFileSync(cmdlinePath, 'utf8'))?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

export function loadTdxVerifierWasmBytes(overridePath?: string): Uint8Array {
  const custom = overridePath || process.env.BRIAND_TDX_VERIFIER_WASM_PATH?.trim();
  const wasmPath =
    custom ||
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tdx-verifier', 'pkg', 'briand_tdx_verifier_bg.wasm');
  return new Uint8Array(readFileSync(wasmPath));
}

export interface RawEnclaveInstanceMetadata {
  raw: Record<string, unknown>;
  instanceId: string;
  sessionId: string;
  zone: string;
  projectNumber?: string;
  internalIp?: string;
  forwardedIp?: string;
  haMode?: 'standalone' | 'ha';
  peerIp?: string;
  refereeUrl?: string;
}

export function readEnclaveInstanceMetadata(
  path = DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH,
  options?: { defaultInternalIp?: string; deriveSessionIdFromBwPrefix?: boolean },
): RawEnclaveInstanceMetadata {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const trim = (v: unknown): string => String(v ?? '').trim();
  const instanceId = trim(raw.instanceId ?? raw.instanceName);
  const rawSession = trim(raw.sessionId);
  const sessionId =
    rawSession ||
    (options?.deriveSessionIdFromBwPrefix && instanceId.startsWith('bw-') ? instanceId.slice(3) : instanceId);
  const zone = trim(raw.zone);
  const projectNumber = trim(raw.projectNumber) || undefined;
  const internalIp = trim(raw.internalIp ?? options?.defaultInternalIp) || undefined;
  const forwardedIp = trim(raw.forwardedIp) || undefined;
  const rawHaMode = trim(raw.haMode);
  const haMode = rawHaMode === 'ha' || rawHaMode === 'standalone' ? rawHaMode : undefined;
  const peerIp = trim(raw.peerIp) || undefined;
  const refereeUrl = trim(raw.refereeUrl) || undefined;
  return {
    raw,
    instanceId,
    sessionId,
    zone,
    ...(projectNumber ? { projectNumber } : {}),
    ...(internalIp ? { internalIp } : {}),
    ...(forwardedIp && forwardedIp !== internalIp ? { forwardedIp } : {}),
    ...(haMode ? { haMode } : {}),
    ...(peerIp && peerIp !== internalIp ? { peerIp } : {}),
    ...(refereeUrl ? { refereeUrl } : {}),
  };
}

export interface LoadVerifiedReleaseManifestOptions {
  manifestUrl: string;
  localPath?: string;
  expectedRole: ReleaseManifestRole;
  expectedChannel?: ReleaseManifestPayload['channel'];
  expectedTrustRootsSha256?: string;
  expectedDmVerityRootHash?: string;
  minSignatures?: number;
  pinnedPublicKeys?: readonly PinnedManifestPublicKey[];
  pinnedRekorLogs?: readonly PinnedRekorLogKey[];
  pinnedRekorLoggingKeys?: readonly PinnedRekorLoggingKey[];
  requireRekorCoolingOff?: boolean;
  nowSeconds?: number;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
  maxAttempts?: number;
  label?: string;
  createError?: EnclaveErrorFactory;
}

/**
 * Fetches and verifies a signed release manifest from `manifestUrl` with bounded exponential backoff,
 * falling back to `localPath` on disk only after full signature/Rekor/root-hash verification.
 */
export async function loadVerifiedReleaseManifest(
  options: LoadVerifiedReleaseManifestOptions,
): Promise<SignedReleaseManifest> {
  const err = options.createError ?? defaultEnclaveErrorFactory;
  const label = options.label ?? options.expectedRole;
  const localPath = options.localPath ?? DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH;
  const fetchImpl = options.fetchImpl ?? fetch;
  const pinnedKeys = options.pinnedPublicKeys ?? DEFAULT_PINNED_MANIFEST_KEYS;
  const pinnedRekorLogs = options.pinnedRekorLogs ?? DEFAULT_PINNED_REKOR_LOGS;
  const pinnedRekorLoggingKeys = options.pinnedRekorLoggingKeys ?? DEFAULT_PINNED_REKOR_LOGGING_KEYS;
  const expectedChannel = options.expectedChannel ?? 'private-experimental';
  const expectedRootHash = options.expectedDmVerityRootHash?.trim().toLowerCase();
  const matchesGuestRootHash = (candidate: SignedReleaseManifest): boolean =>
    !expectedRootHash || candidate.payload.measurements.expectedDmVerityRootHash.toLowerCase() === expectedRootHash;
  const verifyOpts = {
    nowSeconds: options.nowSeconds,
    expectedChannel,
    expectedRole: options.expectedRole,
    minSignatures:
      options.minSignatures ?? (expectedChannel === 'private-experimental' ? PRODUCTION_MIN_MANIFEST_SIGNATURES : 1),
    pinnedRekorLogs,
    pinnedRekorLoggingKeys,
    requireRekorCoolingOff: options.requireRekorCoolingOff === true,
    expectedTrustRootsSha256: options.expectedTrustRootsSha256,
  };
  const baseDelayMs = Math.max(0, options.retryDelayMs ?? 500);
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let invalidSignature = false;
    try {
      const res = await fetchImpl(options.manifestUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const candidate = (await res.json()) as SignedReleaseManifest;
        const verified = await verifySignedReleaseManifest(candidate, pinnedKeys, verifyOpts);
        if (verified.ok && matchesGuestRootHash(candidate)) return candidate;
        invalidSignature = true;
      } else {
        await res.body?.cancel();
      }
    } catch {
      /* transient error — retry below */
    }
    if (invalidSignature) break;
    if (attempt < maxAttempts - 1 && baseDelayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, baseDelayMs * 2 ** attempt));
    }
  }

  if (existsSync(localPath)) {
    const localCandidate = JSON.parse(readFileSync(localPath, 'utf8')) as SignedReleaseManifest;
    const verified = await verifySignedReleaseManifest(localCandidate, pinnedKeys, verifyOpts);
    if (verified.ok && matchesGuestRootHash(localCandidate)) return localCandidate;
    throw err(
      `Local ${label} release manifest failed verification or root-hash check.`,
      verified.ok ? 'ROOT_HASH_MISMATCH' : verified.code,
      403,
    );
  }

  throw err(`Unable to load verified ${label} release manifest.`, 'RELEASE_MANIFEST_UNAVAILABLE', 503);
}

/**
 * Periodically refreshes the verified signed release manifest on long-lived 24/7 enclave VMs
 * while strictly refusing root-hash changes and enforcing 48h Rekor cooling-off while unexpired.
 */
export function startManifestRefreshLoop(options: {
  loadManifest: (input: {
    expectedDmVerityRootHash: string;
    requireRekorCoolingOff: boolean;
  }) => Promise<SignedReleaseManifest>;
  getCurrentManifest: () => SignedReleaseManifest;
  onUpdate: (next: SignedReleaseManifest) => void;
  guestRootHash?: string;
  intervalMs?: number;
}): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    const current = options.getCurrentManifest();
    const nowSec = Math.floor(Date.now() / 1000);
    void options
      .loadManifest({
        expectedDmVerityRootHash: options.guestRootHash ?? current.payload.measurements.expectedDmVerityRootHash,
        requireRekorCoolingOff: nowSec < current.payload.expiresAtSeconds,
      })
      .then(refreshed => {
        if (refreshed.payload.expiresAtSeconds >= options.getCurrentManifest().payload.expiresAtSeconds) {
          options.onUpdate(refreshed);
        }
      })
      .catch(() => {
        /* retain verified current manifest on transient refresh failure */
      });
  }, options.intervalMs ?? DEFAULT_MANIFEST_REFRESH_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

export function closeHttpServerWithTimeout(
  server: { close: (cb: () => void) => void; closeIdleConnections?: () => void },
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    server.closeIdleConnections?.();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Trims trailing all-zero `configfs-tsm` buffer padding (e.g. GCP C3 pads `outblob` to 8000 B)
 * on Intel TDX Quote v4 and v5 buffers. Fails closed if any non-zero byte follows the signed quote.
 */
export function trimTdxQuoteZeroPadding(
  raw: Uint8Array,
  createError: EnclaveErrorFactory = defaultEnclaveErrorFactory,
): Uint8Array {
  if (raw.byteLength < MIN_TDX_QUOTE_BYTES) return raw;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint16(0, true);
  const teeType = view.getUint32(4, true);
  if (teeType !== 0x81) return raw;

  let sigLenOffset: number;
  if (version === 4) {
    sigLenOffset = 48 + 584;
  } else if (version === 5) {
    const bodySize = view.getUint32(50, true);
    sigLenOffset = 48 + 6 + bodySize;
  } else {
    return raw;
  }
  if (sigLenOffset + 4 > raw.byteLength) {
    throw createError('TDX quote header/body truncated.', 'INVALID_QUOTE_PADDING', 400);
  }
  const sigLen = view.getUint32(sigLenOffset, true);
  const end = sigLenOffset + 4 + sigLen;
  if (end > raw.byteLength) {
    throw createError('TDX quote signature length exceeds buffer.', 'INVALID_QUOTE_PADDING', 400);
  }
  if (end === raw.byteLength) return raw;
  for (let i = end; i < raw.byteLength; i += 1) {
    if (raw[i] !== 0) {
      throw createError('Non-zero trailing bytes detected past TDX quote signature.', 'INVALID_QUOTE_PADDING', 400);
    }
  }
  return raw.subarray(0, end);
}

export interface EnclaveTdxQuoteResult {
  quote: Uint8Array;
  ccel?: Uint8Array;
  ccelTable?: Uint8Array;
  collateral: TdxQuoteCollateralBundle;
  source: 'configfs-tsm';
  isHardwareBacked: boolean;
}

export interface EnclaveTdxQuoteProvider {
  readonly isHardwareBacked: boolean;
  getQuote(reportData64: Uint8Array): Promise<EnclaveTdxQuoteResult>;
}

export interface HardwareTsmQuoteProviderOptions {
  socketPath?: string;
  requireSocketExists?: boolean;
  ccelPath?: string;
  ccelTablePath?: string;
  loadCollateral?: (quote: Uint8Array) => Promise<TdxQuoteCollateralBundle>;
  timeoutMs?: number;
  maxQuoteBytes?: number;
  createError?: EnclaveErrorFactory;
}

/**
 * Hardware-backed Unix-socket `configfs-tsm` TDX quote provider shared by worker, Key Locker, and MCP Ingress.
 * Sends exact 64-byte `reportData` and half-closes, reads bounded raw quote bytes (<= 64 KiB, 10s timeout),
 * trims trailing zero padding, attaches optional staged CCEL files, and loads Intel PCS collateral.
 */
export function createHardwareTsmQuoteProvider(options: HardwareTsmQuoteProviderOptions = {}): EnclaveTdxQuoteProvider {
  const err = options.createError ?? defaultEnclaveErrorFactory;
  const socketPath =
    options.socketPath ??
    (process.env.BRIAND_TSM_QUOTE_SOCKET || process.env.BRIAND_TSM_SOCKET_PATH || '/run/briand-tdx-quote.sock');
  if (!socketPath || typeof socketPath !== 'string') {
    throw err('Hardware TSM quote provider requires socketPath.', 'TSM_QUOTE_FAILED', 503);
  }
  if (options.requireSocketExists && !existsSync(socketPath)) {
    throw err(`Hardware TSM quote socket "${socketPath}" unavailable.`, 'TSM_UNAVAILABLE', 503);
  }
  const ccelPath =
    options.ccelPath !== undefined
      ? options.ccelPath
      : existsSync('/run/briand-ccel.data')
        ? '/run/briand-ccel.data'
        : undefined;
  const ccelTablePath =
    options.ccelTablePath !== undefined
      ? options.ccelTablePath
      : existsSync('/run/briand-ccel.table')
        ? '/run/briand-ccel.table'
        : undefined;
  const timeoutMs = Math.max(50, options.timeoutMs ?? 10_000);
  const maxQuoteBytes = Math.max(MIN_TDX_QUOTE_BYTES, options.maxQuoteBytes ?? 65_536);

  return {
    isHardwareBacked: true,
    async getQuote(reportData64: Uint8Array): Promise<EnclaveTdxQuoteResult> {
      if (!(reportData64 instanceof Uint8Array) || reportData64.byteLength !== 64) {
        throw err('TDX reportData must be exactly 64 bytes.', 'INVALID_REPORT_DATA', 400);
      }
      const rawQuote = await new Promise<Uint8Array>((resolveQuote, rejectQuote) => {
        let settled = false;
        const chunks: Buffer[] = [];
        let total = 0;

        const socket = createConnection(socketPath);
        const timer = setTimeout(() => {
          fail(err('TDX quote socket timed out.', 'TSM_QUOTE_FAILED', 503));
        }, timeoutMs);

        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          rejectQuote(error);
        };

        socket.on('error', () => {
          fail(err('TDX quote helper socket failed.', 'TSM_QUOTE_FAILED', 503));
        });
        socket.on('connect', () => {
          socket.end(Buffer.from(reportData64.buffer, reportData64.byteOffset, reportData64.byteLength));
        });
        socket.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          total += buf.byteLength;
          if (total > maxQuoteBytes) {
            fail(err('TDX quote helper response exceeded size cap.', 'TSM_QUOTE_FAILED', 503));
            return;
          }
          chunks.push(buf);
        });
        socket.on('end', () => {
          if (settled) return;
          if (total < MIN_TDX_QUOTE_BYTES) {
            fail(err('TDX quote helper returned empty or short quote.', 'TSM_QUOTE_FAILED', 503));
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolveQuote(new Uint8Array(Buffer.concat(chunks, total)));
        });
        socket.on('close', hadError => {
          if (settled || hadError) return;
          if (total < MIN_TDX_QUOTE_BYTES) {
            fail(err('TDX quote helper closed before returning quote.', 'TSM_QUOTE_FAILED', 503));
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolveQuote(new Uint8Array(Buffer.concat(chunks, total)));
        });
      });

      const quote = trimTdxQuoteZeroPadding(rawQuote, err);
      if (quote.byteLength < MIN_TDX_QUOTE_BYTES) {
        throw err('Trimmed TDX quote is too short.', 'TSM_QUOTE_FAILED', 503);
      }
      const ccel = ccelPath && existsSync(ccelPath) ? new Uint8Array(readFileSync(ccelPath)) : undefined;
      const ccelTable =
        ccelTablePath && existsSync(ccelTablePath) ? new Uint8Array(readFileSync(ccelTablePath)) : undefined;
      const collateral = options.loadCollateral ? await options.loadCollateral(quote) : EMPTY_COLLATERAL_BUNDLE;
      return {
        quote,
        ...(ccel ? { ccel } : {}),
        ...(ccelTable ? { ccelTable } : {}),
        collateral,
        source: 'configfs-tsm',
        isHardwareBacked: true,
      };
    },
  };
}

/** Builds a reusable self-attestation evidence generator bound to this enclave's role, X25519 key, and current manifest. */
export function createSelfAttestationBundleGenerator(input: {
  role: ReleaseManifestRole;
  pkW: string;
  gcpPzid: NonNullable<AttestationEvidenceBundle['gcpPzid']>;
  quoteProvider: Pick<EnclaveTdxQuoteProvider, 'getQuote'>;
  getManifest: () => SignedReleaseManifest;
}): (req: { challengeB: string; pkB: string; sessionId: string }) => Promise<AttestationEvidenceBundle> {
  return async ({ challengeB, pkB, sessionId }) => {
    const reportData = await computeReportDataCommitment({
      challengeB,
      pkW: input.pkW,
      pkB,
      sessionId,
      role: input.role,
    });
    const quoteRes = await input.quoteProvider.getQuote(reportData);
    return {
      schemaVersion: 1,
      quote: encodeBase64Url(quoteRes.quote),
      ...(quoteRes.ccel ? { ccel: encodeBase64Url(quoteRes.ccel) } : {}),
      ...(quoteRes.ccelTable ? { ccelTable: encodeBase64Url(quoteRes.ccelTable) } : {}),
      collateral: quoteRes.collateral,
      guestTimeSeconds: Math.floor(Date.now() / 1000),
      gcpPzid: input.gcpPzid,
      pkW: input.pkW,
      sessionId,
      role: input.role,
      manifest: input.getManifest(),
      source: 'configfs-tsm',
    };
  };
}

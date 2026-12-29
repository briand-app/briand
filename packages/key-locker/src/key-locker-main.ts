import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PINNED_MANIFEST_KEYS,
  PRODUCTION_MIN_MANIFEST_SIGNATURES,
  computeGcpMrOwner,
  verifySignedReleaseManifest,
  type AttestationEvidenceBundle,
  type SignedReleaseManifest,
} from '../../shared/src/confidential-attestation.js';
import {
  computeReportDataCommitment,
  encodeBase64Url,
  generateX25519RawKeyPair,
} from '../../shared/src/confidential-channel.js';
import { DEFAULT_PINNED_REKOR_LOGGING_KEYS, DEFAULT_PINNED_REKOR_LOGS } from '../../shared/src/rekor-proof.js';
import { createWasmTdxVerifierBackend } from '../../tdx-verifier/src/index.js';
import {
  UnixSocketTsmQuoteProvider,
  enforceGuestHardeningChecks,
  type TdxQuoteProvider,
} from '../../server/src/confidential-attestation-provider.js';
import { fetchIntelPcsCollateralForQuote } from '../../server/src/confidential-pcs-collateral.js';
import { createServerDidResolver, resolveOwnerDwnEndpoints } from '../../server/src/dwn-endpoints.js';
import { PublicDwnRpcClient } from '../../server/src/dwn-rpc-client.js';
import { KeyLockerPeerSync } from './peer-sync.js';
import { HttpKeyLockerRefereeClient } from './referee-client.js';
import { createDwnRevocationChecker } from './revocation.js';
import {
  assertPrivateBindHost,
  createKeyLockerPeerServer,
  createKeyLockerRequestHandler,
  listenKeyLockerServer,
} from './server.js';
import { KeyLockerService } from './service.js';
import { KeyLockerError, type AttestationEvidence, type KeyLockerRole } from './types.js';
import { createInteractiveWorkerAttestationVerifier, createKeyLockerAttestationVerifier } from './verifier.js';

const DEFAULT_INSTANCE_METADATA_PATH = '/run/briand-instance.json';
const DEFAULT_KEY_LOCKER_MANIFEST_URL =
  'https://private.briand.app/.well-known/briand-key-locker-release-manifest.json';
const DEFAULT_LOCAL_MANIFEST_PATH = '/etc/briand/release-manifest.signed.json';
const DEFAULT_CONTROL_PORT = 8443;
const DEFAULT_PEER_PORT = 8444;
const MANIFEST_REFRESH_INTERVAL_MS = 6 * 60 * 60_000;
const DWN_REVOCATION_TIMEOUT_MS = 5_000;

export type KeyLockerHaMode = 'standalone' | 'ha';

export interface KeyLockerInstanceMetadata {
  sessionId: string;
  instanceId: string;
  zone: string;
  projectNumber?: string;
  internalIp: string;
  forwardedIp?: string;
  haMode?: KeyLockerHaMode;
  peerIp?: string;
  refereeUrl?: string;
}

export function loadKeyLockerInstanceMetadata(path = DEFAULT_INSTANCE_METADATA_PATH): KeyLockerInstanceMetadata {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as {
    sessionId?: string;
    instanceId?: string;
    instanceName?: string;
    zone?: string;
    projectNumber?: string;
    internalIp?: string;
    forwardedIp?: string;
    haMode?: string;
    peerIp?: string;
    refereeUrl?: string;
  };
  const trim = (v: unknown): string => String(v ?? '').trim();
  const instanceId = trim(raw.instanceId ?? raw.instanceName);
  const sessionId = trim(raw.sessionId) || instanceId;
  const zone = trim(raw.zone);
  const internalIp = trim(raw.internalIp ?? process.env.BRIAND_KEY_LOCKER_BIND_HOST);
  const forwardedIp = trim(raw.forwardedIp) || undefined;
  const rawHaMode = trim(raw.haMode);
  const haMode: KeyLockerHaMode | undefined = rawHaMode === 'ha' || rawHaMode === 'standalone' ? rawHaMode : undefined;
  const peerIp = trim(raw.peerIp) || undefined;
  const refereeUrl = trim(raw.refereeUrl) || undefined;
  const projectNumber = trim(raw.projectNumber) || undefined;
  if (!sessionId || !instanceId || !zone || !internalIp) {
    throw new KeyLockerError(
      'Key Locker instance metadata missing required instanceId, zone, or internalIp.',
      'INVALID_INSTANCE_METADATA',
      500,
    );
  }
  assertPrivateBindHost(internalIp);
  if (forwardedIp) assertPrivateBindHost(forwardedIp);
  if (peerIp) assertPrivateBindHost(peerIp);
  return {
    sessionId,
    instanceId,
    zone,
    internalIp,
    ...(projectNumber ? { projectNumber } : {}),
    ...(forwardedIp && forwardedIp !== internalIp ? { forwardedIp } : {}),
    ...(haMode ? { haMode } : {}),
    ...(peerIp && peerIp !== internalIp ? { peerIp } : {}),
    ...(refereeUrl ? { refereeUrl } : {}),
  };
}

function readKernelDmVerityRootHash(): string | undefined {
  if (!existsSync('/proc/cmdline')) return undefined;
  try {
    const cmdline = readFileSync('/proc/cmdline', 'utf8');
    const match = /(?:^|\s)roothash=([a-fA-F0-9]{64})(?:\s|$)/.exec(cmdline);
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Validates explicit deployment mode and determines startup role fail-closed (never inferring
 * standalone mode when metadata is missing or unrecognized):
 * - `'standalone'`: forbids `peerUrl` and `refereeUrl`; starts `'active'`.
 * - `'ha'`: requires BOTH `peerUrl` and `refereeUrl`; starts `'backup'` and acquires via Referee.
 * - missing/unknown: throws `INVALID_HA_CONFIG`.
 */
export function resolveStartupHaMode(input: {
  haMode?: KeyLockerHaMode | string;
  peerUrl?: string;
  refereeUrl?: string;
}): { mode: KeyLockerHaMode; initialRole: KeyLockerRole } {
  const hasPeer = Boolean(input.peerUrl);
  const hasReferee = Boolean(input.refereeUrl);
  if (input.haMode === 'ha') {
    if (!hasPeer || !hasReferee) {
      throw new KeyLockerError(
        'Key Locker HA mode requires both briand-key-locker-peer-ip and briand-key-locker-referee-url.',
        'INVALID_HA_CONFIG',
        500,
      );
    }
    return { mode: 'ha', initialRole: 'backup' };
  }
  if (input.haMode === 'standalone') {
    if (hasPeer || hasReferee) {
      throw new KeyLockerError(
        'Key Locker standalone mode forbids peer/referee HA configuration.',
        'INVALID_HA_CONFIG',
        500,
      );
    }
    return { mode: 'standalone', initialRole: 'active' };
  }
  throw new KeyLockerError(
    'Key Locker requires explicit briand-key-locker-ha-mode ("standalone" or "ha").',
    'INVALID_HA_CONFIG',
    500,
  );
}

function loadWasmBytes(): Uint8Array {
  const here = dirname(fileURLToPath(import.meta.url));
  const wasmPath = join(here, '..', '..', 'tdx-verifier', 'pkg', 'briand_tdx_verifier_bg.wasm');
  return new Uint8Array(readFileSync(wasmPath));
}

export async function loadKeyLockerReleaseManifest(options: {
  manifestUrl?: string;
  localPath?: string;
  expectedTrustRootsSha256: string;
  expectedDmVerityRootHash?: string;
  /** Enforces the 48h Sigstore Rekor cooling-off window before adopting a refreshed manifest on a live VM. */
  requireRekorCoolingOff?: boolean;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}): Promise<SignedReleaseManifest> {
  const url = options.manifestUrl ?? DEFAULT_KEY_LOCKER_MANIFEST_URL;
  const localPath = options.localPath ?? DEFAULT_LOCAL_MANIFEST_PATH;
  const fetchImpl = options.fetchImpl ?? fetch;
  const expectedRootHash = options.expectedDmVerityRootHash?.trim().toLowerCase();
  const matchesGuestRootHash = (candidate: SignedReleaseManifest): boolean => {
    if (!expectedRootHash) return true;
    return candidate.payload.measurements.expectedDmVerityRootHash.toLowerCase() === expectedRootHash;
  };
  const verifyOpts = {
    expectedChannel: 'private-experimental' as const,
    expectedRole: 'key-locker' as const,
    minSignatures: PRODUCTION_MIN_MANIFEST_SIGNATURES,
    pinnedRekorLogs: DEFAULT_PINNED_REKOR_LOGS,
    pinnedRekorLoggingKeys: DEFAULT_PINNED_REKOR_LOGGING_KEYS,
    requireRekorCoolingOff: options.requireRekorCoolingOff === true,
    expectedTrustRootsSha256: options.expectedTrustRootsSha256,
  };
  const baseDelayMs = Math.max(0, options.retryDelayMs ?? 500);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let invalidSignature = false;
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const candidate = (await res.json()) as SignedReleaseManifest;
        const verified = await verifySignedReleaseManifest(candidate, DEFAULT_PINNED_MANIFEST_KEYS, verifyOpts);
        if (verified.ok && matchesGuestRootHash(candidate)) return candidate;
        invalidSignature = true;
      } else {
        await res.body?.cancel();
      }
    } catch {
      /* transient error — retry below */
    }
    if (invalidSignature) break;
    if (attempt < 4 && baseDelayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, baseDelayMs * 2 ** attempt));
    }
  }
  if (existsSync(localPath)) {
    const localCandidate = JSON.parse(readFileSync(localPath, 'utf8')) as SignedReleaseManifest;
    const verified = await verifySignedReleaseManifest(localCandidate, DEFAULT_PINNED_MANIFEST_KEYS, verifyOpts);
    if (verified.ok && matchesGuestRootHash(localCandidate)) return localCandidate;
    throw new KeyLockerError(
      'Local Key Locker release manifest failed verification or root-hash check.',
      verified.ok ? 'ROOT_HASH_MISMATCH' : verified.code,
      403,
    );
  }
  throw new KeyLockerError('Unable to load verified Key Locker release manifest.', 'RELEASE_MANIFEST_UNAVAILABLE', 503);
}

async function main(): Promise<void> {
  await enforceGuestHardeningChecks({
    workDir: '/var/lib/briand',
  });
  const meta = loadKeyLockerInstanceMetadata(
    process.env.BRIAND_INSTANCE_METADATA_PATH || DEFAULT_INSTANCE_METADATA_PATH,
  );
  const expectedTrustRootsSha256 = process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256?.trim().toLowerCase() ?? '';
  if (!/^[a-f0-9]{64}$/.test(expectedTrustRootsSha256)) {
    throw new KeyLockerError(
      'BRIAND_EXPECTED_TRUST_ROOTS_SHA256 must be configured as 64 lowercase hex characters.',
      'INVALID_TRUST_ROOTS_CONFIG',
      500,
    );
  }

  const guestRootHash = readKernelDmVerityRootHash();
  const manifestUrl = process.env.BRIAND_KEY_LOCKER_MANIFEST_URL || DEFAULT_KEY_LOCKER_MANIFEST_URL;
  const localManifestPath = process.env.BRIAND_LOCAL_MANIFEST_PATH || DEFAULT_LOCAL_MANIFEST_PATH;
  let currentManifest = await loadKeyLockerReleaseManifest({
    manifestUrl,
    localPath: localManifestPath,
    expectedTrustRootsSha256,
    expectedDmVerityRootHash: guestRootHash,
  });

  // Periodically refresh the signed manifest on long-lived 24/7 Key Locker VMs so renewed expiry timestamps
  // take effect automatically while strictly refusing any manifest whose dm-verity root hash differs
  // (and requiring 48h Rekor cooling-off whenever currentManifest is still unexpired so peer handoffs never break).
  const manifestRefreshTimer = setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    void loadKeyLockerReleaseManifest({
      manifestUrl,
      localPath: localManifestPath,
      expectedTrustRootsSha256,
      expectedDmVerityRootHash: guestRootHash ?? currentManifest.payload.measurements.expectedDmVerityRootHash,
      requireRekorCoolingOff: nowSec < currentManifest.payload.expiresAtSeconds,
      retryDelayMs: 0,
    })
      .then(refreshed => {
        if (refreshed.payload.expiresAtSeconds >= currentManifest.payload.expiresAtSeconds) {
          currentManifest = refreshed;
        }
      })
      .catch(() => {
        /* keep verified currentManifest on transient refresh failure */
      });
  }, MANIFEST_REFRESH_INTERVAL_MS);
  manifestRefreshTimer.unref?.();

  const tsmSocketPath =
    process.env.BRIAND_TSM_QUOTE_SOCKET || process.env.BRIAND_TSM_SOCKET_PATH || '/run/briand-tdx-quote.sock';
  if (!existsSync(tsmSocketPath)) {
    throw new KeyLockerError(
      `Hardware TSM quote socket "${tsmSocketPath}" is unavailable; refusing to start Key Locker without hardware TDX.`,
      'TSM_UNAVAILABLE',
      503,
    );
  }
  const ccelDataPath = existsSync('/run/briand-ccel.data') ? '/run/briand-ccel.data' : undefined;
  const ccelTablePath = existsSync('/run/briand-ccel.table') ? '/run/briand-ccel.table' : undefined;
  const quoteProvider: TdxQuoteProvider = new UnixSocketTsmQuoteProvider({
    socketPath: tsmSocketPath,
    ...(ccelDataPath ? { ccelPath: ccelDataPath } : {}),
    ...(ccelTablePath ? { ccelTablePath } : {}),
    loadCollateral: async quote => (await fetchIntelPcsCollateralForQuote(quote)).collateral,
  });

  const localKeyPair = await generateX25519RawKeyPair();
  const pkKL = localKeyPair.publicKeyBase64Url;
  const gcpPzid = {
    ...(meta.projectNumber ? { projectNumber: meta.projectNumber } : {}),
    zone: meta.zone,
    instanceId: meta.instanceId,
  };
  const mrOwner = meta.projectNumber
    ? await computeGcpMrOwner({
        projectNumber: meta.projectNumber,
        zone: meta.zone,
        instanceId: meta.instanceId,
      })
    : '';

  const generateSelfBundle = async (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }): Promise<AttestationEvidenceBundle> => {
    const reportData = await computeReportDataCommitment({
      challengeB: input.challengeB,
      pkW: pkKL,
      pkB: input.pkB,
      sessionId: input.sessionId,
      role: 'key-locker',
    });
    const quoteRes = await quoteProvider.getQuote(reportData);
    return {
      schemaVersion: 1,
      quote: encodeBase64Url(quoteRes.quote),
      ...(quoteRes.ccel ? { ccel: encodeBase64Url(quoteRes.ccel) } : {}),
      ...(quoteRes.ccelTable ? { ccelTable: encodeBase64Url(quoteRes.ccelTable) } : {}),
      collateral: quoteRes.collateral,
      guestTimeSeconds: Math.floor(Date.now() / 1000),
      gcpPzid,
      pkW: pkKL,
      sessionId: input.sessionId,
      role: 'key-locker',
      manifest: currentManifest,
      source: 'configfs-tsm',
    };
  };

  const generateSelfPeerEvidence = async (input: { challengeB: string; pkB: string }): Promise<AttestationEvidence> => {
    const bundle = await generateSelfBundle({
      challengeB: input.challengeB,
      pkB: input.pkB,
      sessionId: meta.sessionId,
    });
    return {
      quote: bundle.quote,
      mrOwner,
      mrTd: currentManifest.payload.measurements.mrTd,
      pkW: pkKL,
      sessionId: meta.sessionId,
      role: 'key-locker',
      challengeB: input.challengeB,
      guestTimeSeconds: bundle.guestTimeSeconds,
      imageBuildTimeSeconds: currentManifest.payload.imageBuildTimeSeconds,
      bundle,
    };
  };

  const verifierBackend = createWasmTdxVerifierBackend(loadWasmBytes());
  const verifierBaseConfig = {
    localPkB: pkKL,
    pinnedManifestKeys: DEFAULT_PINNED_MANIFEST_KEYS,
    pinnedRekorLogs: DEFAULT_PINNED_REKOR_LOGS,
    pinnedRekorLoggingKeys: DEFAULT_PINNED_REKOR_LOGGING_KEYS,
    expectedTrustRootsSha256,
    verifierBackend,
  };
  const strictVerifier = createKeyLockerAttestationVerifier(verifierBaseConfig);
  const interactiveWorkerVerifier = createInteractiveWorkerAttestationVerifier(verifierBaseConfig);

  const didResolver = createServerDidResolver();
  const dwnRpc = new PublicDwnRpcClient({ allowLoopback: false });
  const revocationChecker = createDwnRevocationChecker({
    transport: {
      async sendDwnRequest(req) {
        const reply = await dwnRpc.sendDwnRequest({
          dwnUrl: req.dwnUrl,
          targetDid: req.targetDid,
          message: req.message as never,
          signal: AbortSignal.timeout(DWN_REVOCATION_TIMEOUT_MS),
        });
        const stream = (reply as { entry?: { data?: { cancel?: () => Promise<unknown> } } })?.entry?.data;
        if (stream && typeof stream.cancel === 'function') {
          await stream.cancel().catch(() => {});
        }
        return reply;
      },
    },
    async resolveEndpoints(ownerDid, hintEndpoints) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          resolveOwnerDwnEndpoints(ownerDid, didResolver, {
            fallback: hintEndpoints?.length ? hintEndpoints : undefined,
            allowLoopback: false,
          }),
          new Promise<string[]>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('DID endpoint resolution timed out.')),
              DWN_REVOCATION_TIMEOUT_MS,
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  });

  const controlPort = Number(process.env.BRIAND_KEY_LOCKER_PORT || DEFAULT_CONTROL_PORT);
  const peerPort = Number(process.env.BRIAND_KEY_LOCKER_PEER_PORT || DEFAULT_PEER_PORT);
  const peerUrl =
    process.env.BRIAND_KEY_LOCKER_PEER_URL?.trim() || (meta.peerIp ? `http://${meta.peerIp}:${peerPort}` : undefined);
  const refereeUrl = process.env.BRIAND_KEY_LOCKER_REFEREE_URL?.trim() || meta.refereeUrl;
  const envHaModeRaw = process.env.BRIAND_KEY_LOCKER_HA_MODE?.trim();
  const { mode, initialRole } = resolveStartupHaMode({
    haMode: envHaModeRaw || meta.haMode,
    peerUrl,
    refereeUrl,
  });
  let peerSync: KeyLockerPeerSync | undefined;

  const service = new KeyLockerService({
    zone: meta.zone,
    role: initialRole,
    verifier: strictVerifier,
    revocationChecker,
    onCommit: mode === 'ha' ? nextRevision => peerSync?.commitMutation(nextRevision) : undefined,
    onAfterCommit:
      mode === 'ha' ? stateRevision => peerSync?.syncBackupToRevision(stateRevision).then(() => {}) : undefined,
  });

  if (mode === 'ha') {
    const bootNodeId = `kl_${randomBytes(12).toString('hex')}`;
    const referee = new HttpKeyLockerRefereeClient({
      baseUrl: refereeUrl!,
      nodeId: bootNodeId,
      zone: meta.zone,
      instanceId: meta.instanceId,
      pkKL,
      generateSelfBundle,
    });
    peerSync = new KeyLockerPeerSync({
      peerUrl: peerUrl!,
      referee,
      service,
      localPrivateKey: localKeyPair.privateKey,
      localPublicKeyBase64Url: pkKL,
      peerVerifier: strictVerifier,
      generateSelfPeerEvidence,
      log: msg => console.log(msg),
    });
  }

  const controlHosts = [meta.internalIp, ...(meta.forwardedIp ? [meta.forwardedIp] : [])];
  // Share one request handler (and thus one worker-token & browser-attestation state map) across
  // both internalIp (GCP health checks) and forwardedIp (GCP Internal Passthrough NLB VIP).
  const sharedControlHandler = createKeyLockerRequestHandler(service, {
    tdxAuth: {
      keyLockerSessionId: meta.sessionId,
      keyLockerPrivateKey: localKeyPair.privateKey,
      keyLockerPublicKeyBase64Url: pkKL,
      generateSelfEvidence: generateSelfBundle,
      verifyWorkerAuth: interactiveWorkerVerifier,
    },
  });
  const controlServers = controlHosts.map(() => createServer(sharedControlHandler));
  for (let i = 0; i < controlHosts.length; i += 1) {
    const bound = await listenKeyLockerServer(controlServers[i]!, { host: controlHosts[i]!, port: controlPort });
    console.log(`[briand-key-locker] control plane listening on ${bound.host}:${bound.port}`);
  }

  const peerServer = createKeyLockerPeerServer(service, {
    keyLockerPrivateKey: localKeyPair.privateKey,
    keyLockerPublicKeyBase64Url: pkKL,
    generateSelfPeerEvidence,
    onPeerNotify: peerSync ? opts => peerSync!.handlePeerNotify(opts) : undefined,
  });
  const boundPeer = await listenKeyLockerServer(peerServer, { host: meta.internalIp, port: peerPort });
  console.log(
    `[briand-key-locker] peer plane listening on ${boundPeer.host}:${boundPeer.port} (zone=${meta.zone}, role=${service.getRole()})`,
  );

  if (peerSync) {
    await peerSync.tick().catch(() => {});
    peerSync.start();
  }

  const closeWithTimeout = (
    server: { close: (cb: () => void) => void; closeIdleConnections?: () => void },
    timeoutMs: number,
  ): Promise<void> =>
    new Promise<void>(resolve => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      server.closeIdleConnections?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[briand-key-locker] received ${signal}; draining and zeroizing RAM state`);
    clearInterval(manifestRefreshTimer);
    // Mark draining immediately (stopping HA loop + rejecting control writes) so a backup cannot promote during server close.
    peerSync ? peerSync.beginDrain() : service.beginDrain();
    // Stop accepting new control-plane mutations BEFORE pushing final RAM snapshot & releasing Referee lease.
    await Promise.all(controlServers.map(s => closeWithTimeout(s, 3_000)));
    if (peerSync) {
      const drain = await peerSync.drainAndReleaseLease(15_000).catch(() => ({ synced: false, released: false }));
      if (!drain.synced) {
        console.warn(
          '[briand-key-locker] planned drain could not sync backup before shutdown; Referee minSafeRevision fenced',
        );
      }
    }
    await Promise.all([closeWithTimeout(peerServer, 2_000), dwnRpc.close().catch(() => {})]);
    service.zeroize();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

const isEntrypoint =
  process.argv[1] && fileURLToPath(import.meta.url).replace(/\\/g, '/') === process.argv[1].replace(/\\/g, '/');

if (isEntrypoint) {
  void main().catch(err => {
    console.error('[briand-key-locker] fatal startup error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

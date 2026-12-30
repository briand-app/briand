import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PINNED_MANIFEST_KEYS,
  computeGcpMrOwner,
  type SignedReleaseManifest,
} from '../../shared/src/confidential-attestation.js';
import { generateX25519RawKeyPair } from '../../shared/src/confidential-channel.js';
import {
  DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH,
  DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH,
  closeHttpServerWithTimeout,
  createHardwareTsmQuoteProvider,
  createSelfAttestationBundleGenerator,
  loadTdxVerifierWasmBytes,
  loadVerifiedReleaseManifest,
  readEnclaveInstanceMetadata,
  readKernelDmVerityRootHash,
  startManifestRefreshLoop,
} from '../../shared/src/enclave-bootstrap.js';
import { DEFAULT_PINNED_REKOR_LOGGING_KEYS, DEFAULT_PINNED_REKOR_LOGS } from '../../shared/src/rekor-proof.js';
import { createWasmTdxVerifierBackend } from '../../tdx-verifier/src/index.js';
import { enforceGuestHardeningChecks } from '../../server/src/confidential-attestation-provider.js';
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

const DEFAULT_INSTANCE_METADATA_PATH = DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH;
const DEFAULT_KEY_LOCKER_MANIFEST_URL =
  'https://private.briand.app/.well-known/briand-key-locker-release-manifest.json';
const DEFAULT_LOCAL_MANIFEST_PATH = DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH;
const DEFAULT_CONTROL_PORT = 8443;
const DEFAULT_PEER_PORT = 8444;
const DWN_REVOCATION_TIMEOUT_MS = 5_000;
const createKlError = (msg: string, code: string, status: number) => new KeyLockerError(msg, code, status);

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
  const meta = readEnclaveInstanceMetadata(path, {
    defaultInternalIp: process.env.BRIAND_KEY_LOCKER_BIND_HOST,
  });
  if (!meta.sessionId || !meta.instanceId || !meta.zone || !meta.internalIp) {
    throw new KeyLockerError(
      'Key Locker instance metadata missing required instanceId, zone, or internalIp.',
      'INVALID_INSTANCE_METADATA',
      500,
    );
  }
  assertPrivateBindHost(meta.internalIp);
  if (meta.forwardedIp) assertPrivateBindHost(meta.forwardedIp);
  if (meta.peerIp) assertPrivateBindHost(meta.peerIp);
  return {
    sessionId: meta.sessionId,
    instanceId: meta.instanceId,
    zone: meta.zone,
    internalIp: meta.internalIp,
    ...(meta.projectNumber ? { projectNumber: meta.projectNumber } : {}),
    ...(meta.forwardedIp ? { forwardedIp: meta.forwardedIp } : {}),
    ...(meta.haMode ? { haMode: meta.haMode } : {}),
    ...(meta.peerIp ? { peerIp: meta.peerIp } : {}),
    ...(meta.refereeUrl ? { refereeUrl: meta.refereeUrl } : {}),
  };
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
  return loadVerifiedReleaseManifest({
    manifestUrl: options.manifestUrl ?? DEFAULT_KEY_LOCKER_MANIFEST_URL,
    localPath: options.localPath ?? DEFAULT_LOCAL_MANIFEST_PATH,
    expectedRole: 'key-locker',
    expectedTrustRootsSha256: options.expectedTrustRootsSha256,
    expectedDmVerityRootHash: options.expectedDmVerityRootHash,
    requireRekorCoolingOff: options.requireRekorCoolingOff,
    fetchImpl: options.fetchImpl,
    retryDelayMs: options.retryDelayMs,
    label: 'Key Locker',
    createError: createKlError,
  });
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

  const manifestRefreshTimer = startManifestRefreshLoop({
    guestRootHash,
    getCurrentManifest: () => currentManifest,
    onUpdate: refreshed => {
      currentManifest = refreshed;
    },
    loadManifest: ({ expectedDmVerityRootHash, requireRekorCoolingOff }) =>
      loadKeyLockerReleaseManifest({
        manifestUrl,
        localPath: localManifestPath,
        expectedTrustRootsSha256,
        expectedDmVerityRootHash,
        requireRekorCoolingOff,
        retryDelayMs: 0,
      }),
  });

  const quoteProvider = createHardwareTsmQuoteProvider({
    requireSocketExists: true,
    loadCollateral: async quote => (await fetchIntelPcsCollateralForQuote(quote)).collateral,
    createError: createKlError,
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

  const generateSelfBundle = createSelfAttestationBundleGenerator({
    role: 'key-locker',
    pkW: pkKL,
    gcpPzid,
    quoteProvider,
    getManifest: () => currentManifest,
  });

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

  const verifierBackend = createWasmTdxVerifierBackend(loadTdxVerifierWasmBytes());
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

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[briand-key-locker] received ${signal}; draining and zeroizing RAM state`);
    clearInterval(manifestRefreshTimer);
    // Mark draining immediately (stopping HA loop + rejecting control writes) so a backup cannot promote during server close.
    peerSync ? peerSync.beginDrain() : service.beginDrain();
    // Stop accepting new control-plane mutations BEFORE pushing final RAM snapshot & releasing Referee lease.
    await Promise.all(controlServers.map(s => closeHttpServerWithTimeout(s, 3_000)));
    if (peerSync) {
      const drain = await peerSync.drainAndReleaseLease(15_000).catch(() => ({ synced: false, released: false }));
      if (!drain.synced) {
        console.warn(
          '[briand-key-locker] planned drain could not sync backup before shutdown; Referee minSafeRevision fenced',
        );
      }
    }
    await Promise.all([closeHttpServerWithTimeout(peerServer, 2_000), dwnRpc.close().catch(() => {})]);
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

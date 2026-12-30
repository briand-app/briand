import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PINNED_MANIFEST_KEYS, type SignedReleaseManifest } from '../../shared/src/confidential-attestation.js';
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
import { isValidMcpHostname } from '../../shared/src/oauth-mcp.js';
import { DEFAULT_PINNED_REKOR_LOGGING_KEYS, DEFAULT_PINNED_REKOR_LOGS } from '../../shared/src/rekor-proof.js';
import { enforceGuestHardeningChecks } from '../../server/src/confidential-attestation-provider.js';
import { fetchIntelPcsCollateralForQuote } from '../../server/src/confidential-pcs-collateral.js';
import { createWasmTdxVerifierBackend } from '../../tdx-verifier/src/index.js';
import { AcmeCertScheduler, DEFAULT_ACME_DIRECTORY_URL, provisionAcmeDns01Certificate } from './acme-dns01.js';
import { McpIngressOAuthStore } from './oauth-store.js';
import { McpIngressPeerSync } from './peer-sync.js';
import { HttpMcpIngressRefereeClient } from './referee-client.js';
import {
  createMcpIngressHealthHandler,
  createMcpIngressHealthServer,
  createMcpIngressHttpsServer,
  createMcpIngressPeerServer,
  createMcpIngressPublicHandler,
  listenServer,
} from './server.js';
import {
  McpIngressError,
  assertPrivateBindHost,
  assertValidBindHost,
  createMcpIngressError,
  type McpIngressHaMode,
  type McpIngressInstanceMetadata,
  type McpIngressRole,
} from './types.js';
import { createMcpIngressAttestationVerifier } from './verifier.js';
import { WorkerTunnelClient } from './worker-tunnel.js';

const DEFAULT_MANIFEST_URL = 'https://private.briand.app/.well-known/briand-mcp-ingress-release-manifest.json';
const DEFAULT_HTTPS_PORT = 443;
const DEFAULT_HEALTH_PORT = 8445;
const DEFAULT_PEER_PORT = 9444;

export function loadMcpIngressInstanceMetadata(
  path = DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH,
): McpIngressInstanceMetadata {
  const meta = readEnclaveInstanceMetadata(path, {
    defaultInternalIp: process.env.BRIAND_MCP_INGRESS_BIND_HOST,
  });
  const trim = (v: unknown) => String(v ?? '').trim();
  const mcpDomain = trim(meta.raw.mcpDomain || process.env.BRIAND_MCP_DOMAIN || 'private-mcp.briand.app').toLowerCase();
  const acmeDirectory = trim(meta.raw.acmeDirectory || process.env.BRIAND_MCP_ACME_DIRECTORY) || undefined;
  if (!meta.sessionId || !meta.instanceId || !meta.zone || !meta.internalIp) {
    throw new McpIngressError(
      'MCP Ingress instance metadata missing instanceId, zone, or internalIp.',
      'INVALID_INSTANCE_METADATA',
      500,
    );
  }
  if (!isValidMcpHostname(mcpDomain)) {
    throw new McpIngressError(`Invalid MCP Ingress mcpDomain "${mcpDomain}".`, 'INVALID_INSTANCE_METADATA', 500);
  }
  assertPrivateBindHost(meta.internalIp);
  if (meta.forwardedIp) assertValidBindHost(meta.forwardedIp);
  if (meta.peerIp) assertPrivateBindHost(meta.peerIp);
  return {
    sessionId: meta.sessionId,
    instanceId: meta.instanceId,
    zone: meta.zone,
    role: 'mcp-ingress',
    internalIp: meta.internalIp,
    mcpDomain,
    ...(meta.projectNumber ? { projectNumber: meta.projectNumber } : {}),
    ...(meta.forwardedIp ? { forwardedIp: meta.forwardedIp } : {}),
    ...(meta.haMode ? { haMode: meta.haMode } : {}),
    ...(meta.peerIp ? { peerIp: meta.peerIp } : {}),
    ...(meta.refereeUrl ? { refereeUrl: meta.refereeUrl } : {}),
    ...(acmeDirectory ? { acmeDirectory } : {}),
  };
}

/**
 * Fail-closed deployment mode resolver:
 * Both `'ha'` and `'standalone'` acquire & continuously renew an exclusive Referee leader lease
 * (required by `private-api` `PUT/DELETE /v1/mcp-ingress/acme-dns01`), so both start `'backup'`
 * until the Referee lease is granted on the initial `tick()`.
 */
export function resolveStartupHaMode(input: {
  haMode?: McpIngressHaMode | string;
  peerUrl?: string;
  refereeUrl?: string;
}): { mode: McpIngressHaMode; initialRole: McpIngressRole } {
  if (input.haMode === 'ha') {
    if (!input.peerUrl || !input.refereeUrl) {
      throw new McpIngressError('MCP Ingress HA mode requires both peerUrl and refereeUrl.', 'INVALID_HA_CONFIG', 500);
    }
    return { mode: 'ha', initialRole: 'backup' };
  }
  if (input.haMode === 'standalone') {
    if (!input.refereeUrl) {
      throw new McpIngressError(
        'MCP Ingress standalone mode requires refereeUrl for private-api TDX auth.',
        'INVALID_HA_CONFIG',
        500,
      );
    }
    if (input.peerUrl) {
      throw new McpIngressError('MCP Ingress standalone mode forbids peer HA configuration.', 'INVALID_HA_CONFIG', 500);
    }
    return { mode: 'standalone', initialRole: 'backup' };
  }
  throw new McpIngressError('MCP Ingress requires explicit haMode ("standalone" or "ha").', 'INVALID_HA_CONFIG', 500);
}

export function loadMcpIngressReleaseManifest(options: {
  manifestUrl?: string;
  localPath?: string;
  expectedTrustRootsSha256: string;
  expectedDmVerityRootHash?: string;
  requireRekorCoolingOff?: boolean;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}): Promise<SignedReleaseManifest> {
  return loadVerifiedReleaseManifest({
    manifestUrl: options.manifestUrl ?? DEFAULT_MANIFEST_URL,
    localPath: options.localPath ?? DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH,
    expectedRole: 'mcp-ingress',
    expectedTrustRootsSha256: options.expectedTrustRootsSha256,
    expectedDmVerityRootHash: options.expectedDmVerityRootHash,
    requireRekorCoolingOff: options.requireRekorCoolingOff,
    fetchImpl: options.fetchImpl,
    retryDelayMs: options.retryDelayMs,
    label: 'MCP Ingress',
    createError: createMcpIngressError,
  });
}

async function main(): Promise<void> {
  await enforceGuestHardeningChecks({ workDir: '/var/lib/briand' });
  const meta = loadMcpIngressInstanceMetadata(
    process.env.BRIAND_INSTANCE_METADATA_PATH || DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH,
  );
  const expectedTrustRootsSha256 = process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256?.trim().toLowerCase() ?? '';
  if (!/^[a-f0-9]{64}$/.test(expectedTrustRootsSha256)) {
    throw new McpIngressError(
      'BRIAND_EXPECTED_TRUST_ROOTS_SHA256 must be 64 lowercase hex chars.',
      'INVALID_CONFIG',
      500,
    );
  }

  const guestRootHash = readKernelDmVerityRootHash();
  const manifestUrl = process.env.BRIAND_MCP_INGRESS_MANIFEST_URL || DEFAULT_MANIFEST_URL;
  const localManifestPath = process.env.BRIAND_LOCAL_MANIFEST_PATH || DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH;
  let currentManifest = await loadMcpIngressReleaseManifest({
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
      loadMcpIngressReleaseManifest({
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
    createError: createMcpIngressError,
  });

  const localKp = await generateX25519RawKeyPair();
  const pkIngress = localKp.publicKeyBase64Url;
  const bootNodeId = `mi_${randomBytes(12).toString('hex')}`;
  const gcpPzid = {
    ...(meta.projectNumber ? { projectNumber: meta.projectNumber } : {}),
    zone: meta.zone,
    instanceId: meta.instanceId,
  };

  const generateSelfBundle = createSelfAttestationBundleGenerator({
    role: 'mcp-ingress',
    pkW: pkIngress,
    gcpPzid,
    quoteProvider,
    getManifest: () => currentManifest,
  });

  const verifier = createMcpIngressAttestationVerifier({
    localPkB: pkIngress,
    pinnedManifestKeys: DEFAULT_PINNED_MANIFEST_KEYS,
    pinnedRekorLogs: DEFAULT_PINNED_REKOR_LOGS,
    pinnedRekorLoggingKeys: DEFAULT_PINNED_REKOR_LOGGING_KEYS,
    expectedTrustRootsSha256,
    verifierBackend: createWasmTdxVerifierBackend(loadTdxVerifierWasmBytes()),
  });

  const httpsPort = Number(process.env.BRIAND_MCP_INGRESS_HTTPS_PORT || DEFAULT_HTTPS_PORT);
  const healthPort = Number(process.env.BRIAND_MCP_INGRESS_HEALTH_PORT || DEFAULT_HEALTH_PORT);
  const peerPort = Number(process.env.BRIAND_MCP_INGRESS_PEER_PORT || DEFAULT_PEER_PORT);
  const peerUrl =
    process.env.BRIAND_MCP_INGRESS_PEER_URL?.trim() || (meta.peerIp ? `http://${meta.peerIp}:${peerPort}` : undefined);
  const refereeUrl = process.env.BRIAND_MCP_INGRESS_REFEREE_URL?.trim() || meta.refereeUrl;
  const { mode, initialRole } = resolveStartupHaMode({
    haMode: process.env.BRIAND_MCP_INGRESS_HA_MODE?.trim() || meta.haMode,
    peerUrl,
    refereeUrl,
  });

  const referee = new HttpMcpIngressRefereeClient({
    baseUrl: refereeUrl!,
    nodeId: bootNodeId,
    zone: meta.zone,
    instanceId: meta.instanceId,
    pkIngress,
    generateSelfBundle,
  });

  let peerSync!: McpIngressPeerSync;
  const store = new McpIngressOAuthStore({
    zone: meta.zone,
    mcpDomain: meta.mcpDomain,
    role: initialRole,
    privateWebOrigin: process.env.BRIAND_PRIVATE_WEB_ORIGIN || 'https://private.briand.app',
    verifier,
    onCommit: mode === 'ha' ? nextRev => peerSync.commitMutation(nextRev) : undefined,
    onAfterCommit: mode === 'ha' ? rev => peerSync.syncBackupToRevision(rev).then(() => {}) : undefined,
  });

  peerSync = new McpIngressPeerSync({
    ...(mode === 'ha' ? { peerUrl: peerUrl! } : {}),
    referee,
    store,
    localPrivateKey: localKp.privateKey,
    localPublicKeyBase64Url: pkIngress,
    peerVerifier: verifier,
    generateSelfBundle,
    sessionId: meta.sessionId,
    log: msg => console.log(msg),
  });

  const workerTunnel = new WorkerTunnelClient({
    ingressNodeId: bootNodeId,
    localPrivateKey: localKp.privateKey,
    localPublicKeyBase64Url: pkIngress,
    referee,
    verifier,
    generateSelfBundle,
  });

  const publicHosts = [meta.internalIp, ...(meta.forwardedIp ? [meta.forwardedIp] : [])];
  const publicOpts = { store, workerTunnel, nodeId: bootNodeId, pkIngress, generateSelfBundle };
  const sharedPublicHandler = createMcpIngressPublicHandler(publicOpts);
  const httpsServers = publicHosts.map(() => createMcpIngressHttpsServer(publicOpts, sharedPublicHandler));
  for (let i = 0; i < publicHosts.length; i += 1) {
    const bound = await listenServer(httpsServers[i]!, { host: publicHosts[i]!, port: httpsPort });
    console.log(`[briand-mcp-ingress] HTTPS listening on ${bound.host}:${bound.port} (domain=${meta.mcpDomain})`);
  }

  const sharedHealthHandler = createMcpIngressHealthHandler(store);
  const healthServers = publicHosts.map(() => createMcpIngressHealthServer(store, sharedHealthHandler));
  for (let i = 0; i < publicHosts.length; i += 1) {
    const bound = await listenServer(healthServers[i]!, { host: publicHosts[i]!, port: healthPort });
    console.log(`[briand-mcp-ingress] health probe listening on ${bound.host}:${bound.port}`);
  }

  const peerServer = createMcpIngressPeerServer({
    store,
    verifier,
    localPrivateKey: localKp.privateKey,
    localPublicKeyBase64Url: pkIngress,
    sessionId: meta.sessionId,
    generateSelfBundle,
    onPeerNotify: opts => peerSync.handlePeerNotify(opts),
  });
  const boundPeer = await listenServer(peerServer, { host: meta.internalIp, port: peerPort, privateOnly: true });
  console.log(`[briand-mcp-ingress] peer plane listening on ${boundPeer.host}:${boundPeer.port} (mode=${mode})`);

  await peerSync.tick().catch(() => {});
  peerSync.start();

  const acmeScheduler = new AcmeCertScheduler({
    isActiveLeader: () => store.isAcceptingRequests(),
    needsRenewal: () => store.tlsStore.needsRenewal(),
    provision: (account, signal) =>
      provisionAcmeDns01Certificate({
        domain: meta.mcpDomain,
        referee,
        account,
        directoryUrl: meta.acmeDirectory || DEFAULT_ACME_DIRECTORY_URL,
        signal,
      }),
    commitCert: cert => store.commitTlsCertificate(cert),
    log: msg => console.log(msg),
  });
  acmeScheduler.start(mode === 'standalone' ? 0 : 5_000);

  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[briand-mcp-ingress] received ${sig}; draining and zeroizing RAM state`);
    acmeScheduler.stop();
    clearInterval(manifestRefreshTimer);
    peerSync.beginDrain();
    await Promise.all([
      ...httpsServers.map(s => closeHttpServerWithTimeout(s, 3_000)),
      ...healthServers.map(s => closeHttpServerWithTimeout(s, 1_500)),
    ]);
    await peerSync.drainAndReleaseLease(15_000).catch(() => {});
    await closeHttpServerWithTimeout(peerServer, 2_000);
    workerTunnel.zeroize();
    store.zeroize();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

const isEntrypoint =
  process.argv[1] && fileURLToPath(import.meta.url).replace(/\\/g, '/') === process.argv[1].replace(/\\/g, '/');

if (isEntrypoint) {
  void main().catch(err => {
    console.error('[briand-mcp-ingress] fatal startup error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

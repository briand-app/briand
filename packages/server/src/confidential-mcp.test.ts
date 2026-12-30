import assert from 'node:assert/strict';
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { BRIAND_PRIVATE_PROTOCOL_URI, deriveUserKeyId } from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { computeGcpMrOwner, type AttestationEvidenceBundle } from '@briand/shared/confidential-attestation';
import { encodeBase64Url, generateX25519RawKeyPair } from '@briand/shared/confidential-channel';
import {
  deriveMcpTunnelSessionKey,
  importMcpTunnelAesKey,
  MCP_TUNNEL_MAX_SKEW_MS,
  openMcpTunnelFrame,
  sealMcpTunnelFrame,
  type McpTunnelChallengeResponse,
  type McpTunnelEnvelope,
  type McpTunnelHandshakeResponse,
  type McpTunnelRequestPayload,
  type McpTunnelResponsePayload,
} from '@briand/shared/confidential-mcp';
import { buildKeyLockerPermissionScopes } from '@briand/shared/key-locker-scope';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { buildMcpServerCard } from '@briand/shared/oauth-mcp';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { REKOR_COOLING_OFF_SECONDS } from '@briand/shared/rekor-proof';
import { createEnclaveCryptoFixture, TEST_DUMMY_COLLATERAL } from '@briand/shared/test-helpers/enclave-crypto-fixture';
import express from 'express';
import { KeyLockerClient } from '../../key-locker/src/client.js';
import { createKeyLockerHttpServer, listenKeyLockerServer } from '../../key-locker/src/server.js';
import { KeyLockerService } from '../../key-locker/src/service.js';
import { McpIngressOAuthStore } from '../../mcp-ingress/src/oauth-store.js';
import { createMcpIngressPublicHandler, listenServer } from '../../mcp-ingress/src/server.js';
import { createMcpIngressAttestationVerifier } from '../../mcp-ingress/src/verifier.js';
import { WorkerTunnelClient } from '../../mcp-ingress/src/worker-tunnel.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { randomSessionChallenge, type TdxQuoteProvider } from './confidential-attestation-provider.js';
import { createConfidentialChannel, sealWorkerCredentials } from './confidential-channel.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  type RelayToWorkerMessage,
  type WorkerToRelayMessage,
} from './confidential-contracts.js';
import { ConfidentialDwnStateSync, parseConnectorEntries } from './confidential-dwn-state.js';
import {
  ConfidentialConnectorStore,
  ConfidentialMcpDataStore,
  ConfidentialMcpRamStaging,
  ConfidentialMcpTunnelListener,
  createConfidentialConnectorsRouter,
  createWorkerIngressAttestationVerifier,
  deriveConfidentialAccountId,
  deriveConfidentialWorkspaceId,
  normalizeConfidentialMemoryScopes,
  type ConnectorInvalidationReason,
} from './confidential-mcp/index.js';
import type { WebSocketLike } from './confidential-relay-client.js';
import { createLoopbackErrorHandler, normalizeLoopbackRpcPath } from './confidential-worker-main.js';
import { ConfidentialWorkerRuntime, type ConfidentialDwnBackend } from './confidential-worker-runtime.js';
import type { InferenceProvider } from './inference.js';
import { MemoryMcpError } from './mcp/server/types.js';
import { querySessionsPageFromEnbox } from './mcp/stores/enbox-assistant-queries.js';
import type { SafetyChecker } from './safety-classifier.js';

const NOW_MS = 1_767_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);

const closeHttpServer = (srv: HttpServer): Promise<void> =>
  new Promise(resolve => {
    srv.closeIdleConnections?.();
    srv.close(() => resolve());
  });

async function waitUntil(pred: () => boolean, attempts = 250, stepMs = 15): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error('Timed out waiting for condition.');
}

async function makeTestQuoteProvider(
  fx: Awaited<ReturnType<typeof createEnclaveCryptoFixture>>,
  instanceId: string,
): Promise<TdxQuoteProvider> {
  const mrOwner = await computeGcpMrOwner({
    projectNumber: fx.gcpProject,
    zone: fx.gcpZone,
    instanceId,
  });
  return {
    isHardwareBacked: true,
    async getQuote(reportData64: Uint8Array) {
      return {
        quote: new Uint8Array(Buffer.concat([Buffer.from(reportData64), Buffer.from(mrOwner, 'hex')])),
        ccel: new Uint8Array(Buffer.from('ccel-event-log')),
        collateral: TEST_DUMMY_COLLATERAL,
        source: 'configfs-tsm' as const,
        isHardwareBacked: true,
      };
    },
  };
}

function makeFakeWsHarness() {
  const sent: WorkerToRelayMessage[] = [];
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const socket: WebSocketLike = {
    readyState: 0,
    send(data: string) {
      sent.push(JSON.parse(data) as WorkerToRelayMessage);
    },
    close() {
      (this as { readyState: number }).readyState = 3;
      for (const cb of listeners.close ?? []) cb({});
    },
    addEventListener(type, listener) {
      listeners[type] ??= [];
      listeners[type].push(listener);
    },
  };
  class FakeWebSocket {
    constructor() {
      return socket as unknown as FakeWebSocket;
    }
  }
  const open = () => {
    (socket as { readyState: number }).readyState = 1;
    for (const cb of listeners.open ?? []) cb({});
  };
  const deliver = (msg: RelayToWorkerMessage) => {
    for (const cb of listeners.message ?? []) cb({ data: JSON.stringify(msg) });
  };
  const waitForSent = async <T extends WorkerToRelayMessage['type']>(
    type: T,
    minCount = 1,
  ): Promise<Extract<WorkerToRelayMessage, { type: T }>> => {
    for (let i = 0; i < 200; i += 1) {
      const matches = sent.filter(m => m.type === type);
      if (matches.length >= minCount) return matches[matches.length - 1] as Extract<WorkerToRelayMessage, { type: T }>;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for "${type}"`);
  };
  return { FakeWebSocket, sent, open, deliver, waitForSent };
}

function makeNarrowWakeGrants(prefix: string) {
  return buildKeyLockerPermissionScopes([BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI]).map((scope, idx) => ({
    recordId: `${prefix}-${idx}`,
    encodedData: Buffer.from(
      JSON.stringify({
        dateExpires: new Date(NOW_MS + 3_600_000).toISOString(),
        scope,
      }),
      'utf8',
    ).toString('base64url'),
  }));
}

function makeMockInference(): InferenceProvider {
  const model = 'tinfoil/test-model';
  return {
    model,
    models: { chat: model, catalog: model, appPlanning: model, appCode: model, webSearch: model },
    async run() {
      return {
        content: 'ok',
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        model,
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
      };
    },
    async generate() {
      return {
        content: 'ok',
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        finishReason: 'stop',
        model,
      };
    },
  };
}

const ALLOW_SAFETY: SafetyChecker = {
  check: async () => ({
    allowed: true,
    categories: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    model: 'tinfoil/test-safety',
    version: '1',
    durationMs: 1,
  }),
};

/** Shared in-memory DWN backend simulating `briand-private/v1` + `PROFILE_PROTOCOL_URI` across worker restarts. */
function createSharedInMemoryDwn(extraModules: readonly string[] = []) {
  const records = new Map<string, BackgroundDataRecord & { tags?: Record<string, string> }>();
  let seq = 0;
  const iso = () => new Date(NOW_MS + seq * 1000).toISOString();
  const baseModules = [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI, ...extraModules];

  const seed = (input: {
    id?: string;
    module: string;
    path: string;
    data: Record<string, unknown>;
    tags?: Record<string, string>;
  }) => {
    seq += 1;
    const id = input.id ?? `rec_${seq}`;
    const dataCid = `cid_${createHash('sha256').update(JSON.stringify(input.data)).digest('hex').slice(0, 16)}`;
    const nowIso = iso();
    records.set(id, {
      id,
      module: input.module,
      path: input.path,
      data: structuredClone(input.data),
      dataCid,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(input.tags ? { tags: { ...input.tags } } : {}),
    });
    return id;
  };

  const createBackend = (): ConfidentialDwnBackend => ({
    async initializeSession() {},
    async verifyDeviceDelegate() {
      return { valid: true, modules: [...baseModules] };
    },
    async probeRecordVersion(_module, _path, recordId) {
      const rec = records.get(recordId);
      return rec ? { status: 'exists', cid: rec.dataCid } : { status: 'missing' };
    },
    async execute(op: BackgroundDataOperation): Promise<BackgroundDataResult> {
      if (op.operation === 'status') {
        return { ready: true, modules: [...baseModules] };
      }
      if (op.operation === 'check-access') {
        return { ready: true };
      }
      if (op.operation === 'query') {
        const matched = [...records.values()]
          .filter(r => {
            if (r.module !== op.module || r.path !== op.path) return false;
            if (op.recordId && r.id !== op.recordId) return false;
            if (op.tags) {
              for (const [k, v] of Object.entries(op.tags)) {
                if (r.tags?.[k] !== v) return false;
              }
            }
            return true;
          })
          .map(({ tags: _t, ...rest }) => structuredClone(rest));
        return { records: matched };
      }
      if (op.operation === 'read-record') {
        const rec = records.get(op.recordId);
        if (!rec || rec.module !== op.module || (op.path && op.path !== '*' && rec.path !== op.path)) {
          return {};
        }
        const { tags: _t, ...rest } = rec;
        return { record: structuredClone(rest) };
      }
      if (op.operation === 'commit') {
        seq += 1;
        const recordId = op.recordId ?? `rec_${seq}`;
        const existing = records.get(recordId);
        if (op.recordId && op.expectedDataCid && existing && existing.dataCid !== op.expectedDataCid) {
          throw Object.assign(new Error('Conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
        }
        const dataCid = `cid_${createHash('sha256').update(JSON.stringify(op.data)).digest('hex').slice(0, 16)}`;
        const nowIso = iso();
        records.set(recordId, {
          id: recordId,
          module: op.module,
          path: op.path,
          data: structuredClone(op.data),
          dataCid,
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
          ...(op.tags ? { tags: { ...op.tags } } : existing?.tags ? { tags: existing.tags } : {}),
        });
        return { committed: true, recordId, dataCid };
      }
      return { records: [] };
    },
    async zeroize() {},
  });

  return { records, seed, createBackend };
}

/** Creates a synced pair of `ConfidentialConnectorStore` + `ConfidentialDwnStateSync` using copy-first commits. */
async function createSyncedConnectorStore(input: {
  ownerDid: string;
  dwnBackend: Pick<ConfidentialDwnBackend, 'execute'>;
  kUser?: Uint8Array;
  nowMs?: number;
  commitTimeoutMs?: number;
  onInvalidated?: (entry: ConnectorRegistrationEntry, meta: { reason: ConnectorInvalidationReason }) => void;
}) {
  const now = () => input.nowMs ?? NOW_MS;
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: randomBytes(32), now });
  let stateSync!: ConfidentialDwnStateSync;
  const store = new ConfidentialConnectorStore({
    ownerDid: input.ownerDid,
    now,
    onCommitDraft: computeNext => stateSync.commitConnectorsDraft(computeNext, input.commitTimeoutMs ?? 5_000),
    onInvalidated: input.onInvalidated,
  });
  stateSync = new ConfidentialDwnStateSync({
    ownerDid: input.ownerDid,
    dwnBackend: input.dwnBackend,
    ledger,
    connectors: { list: () => store.list(), replaceAll: entries => store.replaceAll(entries) },
    ...(input.kUser ? { getKUser: () => input.kUser } : {}),
    nowMs: now,
    hydrateRetryDelaysMs: [],
  });
  await stateSync.hydrate();
  return {
    store,
    stateSync,
    dispose: () => {
      stateSync.dispose();
      ledger.close();
    },
  };
}

describe('Confidential Worker MCP (:9443 tunnel, DWN connectors, Key Locker mcp wake, & stateless OAuth 2.1 E2E)', () => {
  it('completes full dcr1_->ct1_->TDX approve->mc1_->at+jwt/mr1_->Key Locker mcp wake->:9443 reqId+tsMs RPC->adversarial checks->revoke', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-conf-mcp-e2e-'));
    const fx = await createEnclaveCryptoFixture({ nowSec: NOW_SEC });
    const ownerDid = 'did:dht:alice-conf-mcp-01';
    const workspaceId = deriveConfidentialWorkspaceId(ownerDid);
    const accountId = deriveConfidentialAccountId(ownerDid);
    const kUser = new Uint8Array(32).fill(0x42);
    const keyId = await deriveUserKeyId(kUser);
    const ingressKp = await generateX25519RawKeyPair();
    const ingressNodeId = 'mi_0123456789abcdef01234567';
    const worker1InstanceId = '3001';
    const worker2InstanceId = '3002';
    const worker1Manifest = (
      await fx.buildEvidence({
        role: 'worker',
        sessionId: 'sess-wkr-int-1',
        instanceId: worker1InstanceId,
        pkW: ingressKp.publicKeyBase64Url,
        pkB: ingressKp.publicKeyBase64Url,
        challengeB: randomSessionChallenge(),
        rekorAgeSeconds: 60,
      })
    ).manifest;
    const worker2Manifest = (
      await fx.buildEvidence({
        role: 'worker',
        sessionId: 'sess-wkr-mcp-2',
        instanceId: worker2InstanceId,
        pkW: ingressKp.publicKeyBase64Url,
        pkB: ingressKp.publicKeyBase64Url,
        challengeB: randomSessionChallenge(),
        rekorAgeSeconds: 60,
      })
    ).manifest;

    const dwn = createSharedInMemoryDwn();
    dwn.seed({
      id: 'mem_coffee_01',
      module: BRIAND_PRIVATE_PROTOCOL_URI,
      path: 'memory',
      data: {
        content: 'Alice prefers single-origin pour-over Ethiopian coffee in the morning.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
        createdAt: new Date(NOW_MS - 3_600_000).toISOString(),
        updatedAt: new Date(NOW_MS - 3_600_000).toISOString(),
      },
    });
    dwn.seed({
      id: 'prof_alice_01',
      module: PROFILE_PROTOCOL_URI,
      path: 'profile',
      data: { displayName: 'Alice Private' },
    });

    // 1. Start real KeyLockerService on loopback with 'mcp' wake permitted.
    const klKp = await generateX25519RawKeyPair();
    const klService = new KeyLockerService({
      zone: fx.gcpZone,
      role: 'active',
      nowMs: () => NOW_MS,
      verifier: {
        verify: async ({ evidence, expectedRole }) => ({
          ok: true,
          quoteHash: createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex'),
          verifiedRole: expectedRole,
          verifiedPkB: klKp.publicKeyBase64Url,
          verifiedKeyIds: ['cosign-1', 'cosign-2'],
          rekorIntegratedTimeSeconds: NOW_SEC - REKOR_COOLING_OFF_SECONDS - 10,
        }),
      },
      revocationChecker: {
        check: async () => ({ revoked: false }),
      },
    });
    await klService.putBundle(
      {
        ownerDid,
        keyId,
        kUser: encodeBase64Url(kUser),
        delegatedDwnSession: {
          delegatePortableDid: { uri: 'did:jwk:kl-mcp-wake-delegate' },
          delegateGrants: makeNarrowWakeGrants('mcp-wake'),
          scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI],
        },
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI],
        grantGeneration: 1,
        issuedAt: NOW_MS - 1_000,
        expiresAt: NOW_MS + 3_600_000,
        permittedWakeReasons: ['routine', 'memory.dream', 'push', 'mcp'],
      },
      { interactiveDelegateDid: 'did:jwk:interactive-browser-delegate' },
    );
    const klSessionId = 'kl-e2e-mcp';
    const klServer = createKeyLockerHttpServer(klService, {
      tdxAuth: {
        keyLockerSessionId: klSessionId,
        keyLockerPrivateKey: klKp.privateKey,
        keyLockerPublicKeyBase64Url: klKp.publicKeyBase64Url,
        verifyWorkerAuth: {
          verify: async ({ evidence, expectedRole }) => ({
            ok: true,
            quoteHash: createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex'),
            verifiedRole: expectedRole,
            verifiedPkB: klKp.publicKeyBase64Url,
          }),
        },
        generateSelfEvidence: async () => ({
          schemaVersion: 1,
          quote: encodeBase64Url(Buffer.from('kl-quote')),
          collateral: TEST_DUMMY_COLLATERAL,
          guestTimeSeconds: NOW_SEC,
          pkW: klKp.publicKeyBase64Url,
          sessionId: klSessionId,
          role: 'key-locker',
          manifest: worker1Manifest,
        }),
      },
    });
    const klAddr = await listenKeyLockerServer(klServer, { host: '127.0.0.1', port: 0 });
    const klBaseUrl = `http://${klAddr.host}:${klAddr.port}`;

    // 2. Start real stateless AEAD-sealed McpIngressOAuthStore + Public HTTP Server + WorkerTunnelClient.
    const ingressVerifier = createMcpIngressAttestationVerifier({
      localPkB: ingressKp.publicKeyBase64Url,
      pinnedManifestKeys: fx.pinnedManifestKeys,
      pinnedRekorLogs: fx.pinnedRekorLogs,
      pinnedRekorLoggingKeys: fx.pinnedRekorLoggingKeys,
      expectedTrustRootsSha256: fx.trustRootsSha256,
      verifierBackend: fx.strictBackend,
    });
    const ingressStore = new McpIngressOAuthStore({
      zone: fx.gcpZone,
      mcpDomain: 'private-mcp.briand.app',
      role: 'active',
      verifier: ingressVerifier,
      nowMs: () => NOW_MS,
    });
    let activeWorkerTarget: {
      sessionId: string;
      internalIp: string;
      port: number;
      instanceId: string;
      zone: string;
    } | null = null;
    const workerTunnel = new WorkerTunnelClient({
      ingressNodeId,
      localPrivateKey: ingressKp.privateKey,
      localPublicKeyBase64Url: ingressKp.publicKeyBase64Url,
      allowLoopback: true,
      workerPort: 9443,
      nowMs: () => NOW_MS,
      backoffScheduleMs: [10],
      maxWakeWaitMs: 500,
      verifier: ingressVerifier,
      generateSelfBundle: ({ challengeB, pkB, sessionId }) =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId,
          instanceId: '1001',
          pkW: ingressKp.publicKeyBase64Url,
          pkB,
          challengeB,
          rekorAgeSeconds: REKOR_COOLING_OFF_SECONDS + 300,
        }),
      fetchImpl: (url, init) => {
        const u = new URL(String(url));
        if (activeWorkerTarget) u.port = String(activeWorkerTarget.port);
        return fetch(u.toString(), init);
      },
      referee: {
        resolveWorker: async ({ workspaceId: reqWs, accountId: reqAcc }) => {
          if (!activeWorkerTarget || reqWs !== workspaceId || reqAcc !== accountId) {
            return { ok: false, httpStatus: 503, code: 'WORKSPACE_OFFLINE', error: 'Worker offline.' };
          }
          return {
            ok: true,
            status: 'active',
            sessionId: activeWorkerTarget.sessionId,
            internalIp: activeWorkerTarget.internalIp,
            instanceId: activeWorkerTarget.instanceId,
            zone: activeWorkerTarget.zone,
            leaseExpiresAtMs: NOW_MS + 60_000,
          };
        },
      },
    });
    const ingressHttp = createHttpServer(
      createMcpIngressPublicHandler({
        store: ingressStore,
        workerTunnel,
        nodeId: ingressNodeId,
        pkIngress: ingressKp.publicKeyBase64Url,
        generateSelfBundle: ({ challengeB, pkB, sessionId }) =>
          fx.buildEvidence({
            role: 'mcp-ingress',
            sessionId,
            instanceId: '1001',
            pkW: ingressKp.publicKeyBase64Url,
            pkB,
            challengeB,
          }),
        nowMs: () => NOW_MS,
      }),
    );
    const ingressAddr = await listenServer(ingressHttp, { host: '127.0.0.1', port: 0, privateOnly: true });
    const ingressBase = `http://127.0.0.1:${ingressAddr.port}`;

    let worker1: ConfidentialWorkerRuntime | undefined;
    let worker2: ConfidentialWorkerRuntime | undefined;
    let connectorsHttp1: HttpServer | undefined;
    let connectorsHttp2: HttpServer | undefined;

    try {
      // 3. Spin up Interactive Worker #1 & mount `/api/connectors` loopback router.
      const ws1 = makeFakeWsHarness();
      worker1 = new ConfidentialWorkerRuntime({
        sessionId: 'sess-wkr-int-1',
        instanceId: worker1InstanceId,
        zone: fx.gcpZone,
        relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-wkr-int-1/worker',
        workDir: join(workDir, 'wkr1'),
        manifest: worker1Manifest,
        quoteProvider: await makeTestQuoteProvider(fx, worker1InstanceId),
        gcpPzid: { projectNumber: fx.gcpProject, zone: fx.gcpZone, instanceId: worker1InstanceId },
        inferenceProvider: makeMockInference(),
        safety: ALLOW_SAFETY,
        dwnBackend: dwn.createBackend(),
        webSocketCtor: ws1.FakeWebSocket as any,
        nowMs: () => NOW_MS,
        hardening: { requireTmpfs: false, requireMetadataBlocked: false, env: {} },
      });
      await worker1.start();
      ws1.open();
      const browserKp = await generateX25519RawKeyPair();
      const challengeB = randomSessionChallenge();
      ws1.deliver({
        type: 'browser_hello',
        v: 1,
        sessionId: 'sess-wkr-int-1',
        deviceId: 'dev-1',
        challengeB,
        pkB: browserKp.publicKeyBase64Url,
        clientTimeMs: NOW_MS,
      });
      const att1 = await ws1.waitForSent('worker_attestation');
      const binding1: ConfidentialChannelBinding = {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: 'sess-wkr-int-1',
        quoteHash: att1.quoteHash,
        challengeB,
        pkB: browserKp.publicKeyBase64Url,
        pkW: att1.pkW,
        role: 'browser',
        peerRole: 'worker',
      };
      const ch1 = await createConfidentialChannel({
        binding: binding1,
        localPrivateKey: browserKp.privateKey,
        isInitiator: true,
      });
      const sealEnv = await sealWorkerCredentials(binding1, att1.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:interactive-browser-delegate' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      ws1.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-wkr-int-1',
        deviceId: 'dev-1',
        frame: await ch1.sealFrame('session.seal', { requestId: 'seal-1', envelope: sealEnv }),
      });
      await waitUntil(() => Boolean(worker1?.getOwnerDid()));

      const app1 = express();
      app1.use(
        '/api/connectors',
        express.json({ limit: '2mb' }),
        createConfidentialConnectorsRouter({
          mcpOrigin: 'https://private-mcp.briand.app',
          nowMs: () => NOW_MS,
          getOwnerDid: () => worker1?.getOwnerDid(),
          getConnectorStore: () => worker1?.getConnectorStore(),
          getWorkspace: () => worker1?.getWorkspace(),
          buildWorkerEvidence: (ch, pk) => worker1!.buildWorkerEvidence(ch, pk),
        }),
      );
      app1.use(createLoopbackErrorHandler());
      connectorsHttp1 = createHttpServer(app1);
      await new Promise<void>(r => connectorsHttp1!.listen(0, '127.0.0.1', () => r()));
      const cPort1 = (connectorsHttp1.address() as { port: number }).port;
      const cBase1 = `http://127.0.0.1:${cPort1}`;

      // 4. Stateless DCR (`dcr1_`) -> GET /oauth/authorize (`ct1_`) -> GET /oauth/authorize/:txId
      const dcrRes = await fetch(`${ingressBase}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Claude Code E2E', redirect_uris: ['http://127.0.0.1:4567/cb'] }),
      });
      assert.equal(dcrRes.status, 201);
      const dcrClient = (await dcrRes.json()) as { client_id: string };
      assert.ok(dcrClient.client_id.startsWith('dcr1_'), 'stateless DCR client_id must use dcr1_ prefix');

      const pkceVerifier = 'v'.repeat(50);
      const pkceChallenge = createHash('sha256').update(pkceVerifier, 'ascii').digest('base64url');
      const authzRes = await fetch(
        `${ingressBase}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcrClient.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4567/cb')}&code_challenge=${pkceChallenge}&code_challenge_method=S256&resource=${encodeURIComponent('https://private-mcp.briand.app/mcp')}&scope=${encodeURIComponent('memory:read memory:propose module:read offline_access')}&state=st_e2e`,
        { redirect: 'manual' },
      );
      assert.equal(authzRes.status, 302);
      const consentLoc = new URL(authzRes.headers.get('location')!);
      const txId = consentLoc.searchParams.get('oauth_tx')!;
      const consentToken = new URLSearchParams(consentLoc.hash.slice(1)).get('consent')!;
      assert.ok(consentToken.startsWith('ct1_'), 'stateless consent token must use ct1_ prefix');

      const txInfoRes = await fetch(`${ingressBase}/oauth/authorize/${encodeURIComponent(txId)}`, {
        headers: { Origin: 'https://private.briand.app', Authorization: `Bearer ${consentToken}` },
      });
      assert.equal(txInfoRes.status, 200);
      const txInfo = (await txInfoRes.json()) as {
        transactionId: string;
        clientId: string;
        clientName: string;
        redirectUri: string;
        requestedScopes: string[];
        approvalChallenge: string;
        mcpIngressPk: string;
      };

      // 5. Worker #1 approves via POST /api/connectors/oauth/approve -> TDX evidence -> McpIngress approve -> tokens!
      const workerApproveRes = await fetch(`${cBase1}/api/connectors/oauth/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          transactionId: txInfo.transactionId,
          clientId: txInfo.clientId,
          clientName: txInfo.clientName,
          requestedScopes: txInfo.requestedScopes,
          grantedScopes: txInfo.requestedScopes,
          allowedMemoryScopes: ['general'],
          moduleAccess: {},
          approvalChallenge: txInfo.approvalChallenge,
          mcpIngressPk: txInfo.mcpIngressPk,
        }),
      });
      assert.equal(workerApproveRes.status, 200);
      const workerApproval = (await workerApproveRes.json()) as {
        approval: { entryId: string; workspaceId: string; accountId: string; grantGeneration: number };
        evidence: AttestationEvidenceBundle;
        connector: { entryId: string; clientId: string; grantGeneration: number };
      };
      assert.equal(workerApproval.approval.workspaceId, workspaceId);
      assert.equal(workerApproval.approval.accountId, accountId);

      // Verify briand-state:connectors:v1 was persisted to DWN encrypted with K_user!
      const catalogRec = [...dwn.records.values()].find(
        r =>
          r.module === BRIAND_PRIVATE_PROTOCOL_URI &&
          r.path === 'catalog' &&
          r.tags?.key === 'briand-state:connectors:v1',
      );
      assert.ok(catalogRec, 'connectors state must persist in briand-private/v1 catalog');
      const rawVal = catalogRec.data.value as Record<string, unknown>;
      assert.equal(rawVal.enc, 'aes-256-gcm', 'connectors state must be encrypted with K_user');
      assert.ok(!JSON.stringify(catalogRec.data).includes(dcrClient.client_id), 'no plaintext clientId in DWN');
      // Verify domain separation: decrypting directly with raw kUser MUST fail.
      assert.throws(() => {
        const iv = Buffer.from(String(rawVal.iv), 'base64url');
        const combined = Buffer.from(String(rawVal.ciphertext), 'base64url');
        const decipher = createDecipheriv('aes-256-gcm', kUser, iv);
        decipher.setAAD(Buffer.from(`briand-state:connectors:v1\0${ownerDid}`, 'utf8'));
        decipher.setAuthTag(combined.subarray(combined.byteLength - 16));
        Buffer.concat([decipher.update(combined.subarray(0, combined.byteLength - 16)), decipher.final()]);
      });

      const listRes = await fetch(`${cBase1}/api/connectors`);
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { connectors: Array<{ entryId: string }>; setup: { mcpUrl: string } };
      assert.equal(listJson.connectors.length, 1);
      assert.equal(listJson.setup.mcpUrl, 'https://private-mcp.briand.app/mcp');

      const tasksUri = 'https://enbox.id/modules/tasks/v1';
      assert.equal(
        (
          await fetch(
            `${cBase1}/api/connectors/${encodeURIComponent(workerApproval.connector.entryId)}/modules/grant`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ moduleAccess: { [tasksUri]: 'read' } }),
            },
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(
            `${cBase1}/api/connectors/${encodeURIComponent(workerApproval.connector.entryId)}/modules/revoke`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ protocols: [tasksUri] }),
            },
          )
        ).status,
        200,
      );

      // Submit hardware-bound approval -> mc1_ auth code -> EdDSA at+jwt + mr1_ refresh token!
      const ingressApproveRes = await fetch(`${ingressBase}/oauth/authorize/${encodeURIComponent(txId)}/approve`, {
        method: 'POST',
        headers: {
          Origin: 'https://private.briand.app',
          Authorization: `Bearer ${consentToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ approval: workerApproval.approval, evidence: workerApproval.evidence }),
      });
      assert.equal(ingressApproveRes.status, 200);
      const { redirectUrl } = (await ingressApproveRes.json()) as { redirectUrl: string };
      const authCode = new URL(redirectUrl).searchParams.get('code')!;
      assert.ok(authCode.startsWith('mc1_'), 'stateless auth code must use mc1_ prefix');

      const tokenRes = await fetch(`${ingressBase}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          client_id: dcrClient.client_id,
          redirect_uri: 'http://127.0.0.1:4567/cb',
          code_verifier: pkceVerifier,
          resource: 'https://private-mcp.briand.app/mcp',
        }),
      });
      assert.equal(tokenRes.status, 200);
      const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
      assert.ok(tokens.refresh_token.startsWith('mr1_'), 'stateless refresh token must use mr1_ prefix');
      const header = JSON.parse(Buffer.from(tokens.access_token.split('.')[0]!, 'base64url').toString('utf8')) as {
        typ: string;
      };
      assert.equal(header.typ, 'at+jwt');
      const claims = JSON.parse(Buffer.from(tokens.access_token.split('.')[1]!, 'base64url').toString('utf8')) as {
        sub: string;
      };
      assert.ok(claims.sub.startsWith('sub_'));
      assert.notEqual(claims.sub, ownerDid, 'pairwise sub must never expose ownerDid');
      assert.notEqual(claims.sub, workspaceId, 'pairwise sub must not equal workspaceId');

      await worker1.initiateShutdown('tabs_closed_drained');
      await closeHttpServer(connectorsHttp1);
      connectorsHttp1 = undefined;

      // 6. Spin up FRESH Worker #2 waking unattended via real KeyLockerService with wakeReason: 'mcp'!
      const ws2 = makeFakeWsHarness();
      const relayKp = await generateX25519RawKeyPair();
      let listener2Port = 0;

      const stubQueueClient = {
        putCheckpoint: async () => ({ ok: true }),
        confirmCheckpoint: async () => ({ ok: true }),
        putResult: async () => ({ ok: true }),
        putError: async () => ({ ok: true }),
        postEvent: async () => ({ ok: true }),
        putWakeSchedule: async () => ({ ok: true }),
      };
      worker2 = new ConfidentialWorkerRuntime({
        sessionId: 'sess-wkr-mcp-2',
        instanceId: worker2InstanceId,
        zone: fx.gcpZone,
        relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-wkr-mcp-2/worker',
        workDir: join(workDir, 'wkr2'),
        manifest: worker2Manifest,
        quoteProvider: await makeTestQuoteProvider(fx, worker2InstanceId),
        gcpPzid: { projectNumber: fx.gcpProject, zone: fx.gcpZone, instanceId: worker2InstanceId },
        inferenceProvider: makeMockInference(),
        safety: ALLOW_SAFETY,
        dwnBackend: dwn.createBackend(),
        queueClient: stubQueueClient,
        createKeyLockerClient: baseUrl => new KeyLockerClient({ baseUrl, allowLoopback: true, nowMs: () => NOW_MS }),
        webSocketCtor: ws2.FakeWebSocket as any,
        nowMs: () => NOW_MS,
        mcpWakeDrainMs: 120_000,
        hardening: { requireTmpfs: false, requireMetadataBlocked: false, env: {} },
        onCredentialsActivated: async () => {
          const mcpListener2 = new ConfidentialMcpTunnelListener({
            host: '127.0.0.1',
            port: 0,
            sessionId: 'sess-wkr-mcp-2',
            siteOrigin: 'https://private.briand.app',
            mcpOrigin: 'https://private-mcp.briand.app',
            production: true,
            getOwnerDid: () => worker2?.getOwnerDid(),
            getWorkerPublicKey: () => worker2?.getWorkerPublicKey(),
            getWorkerPrivateKey: () => worker2?.getWorkerPrivateKey(),
            buildWorkerEvidence: (ch, pk) => worker2!.buildWorkerEvidence(ch, pk),
            getConnectorStore: () => worker2?.getConnectorStore(),
            ensureConnectorsReady: () => worker2!.ensureConnectorsReady(),
            isUnattendedWake: () => worker2?.isUnattendedWakeActive() ?? false,
            getDwnBackend: () => worker2?.getDwnBackend(),
            getWorkspace: () => worker2?.getWorkspace(),
            safety: ALLOW_SAFETY,
            verifyIngressAttestation: createWorkerIngressAttestationVerifier({
              pinnedManifestKeys: fx.pinnedManifestKeys,
              pinnedRekorLogs: fx.pinnedRekorLogs,
              pinnedRekorLoggingKeys: fx.pinnedRekorLoggingKeys,
              expectedTrustRootsSha256: fx.trustRootsSha256,
              verifierBackend: fx.strictBackend,
            }),
            onMcpRequestStart: () => worker2?.onMcpRequestStart(),
            onMcpAuthenticatedActivity: () => worker2?.onMcpAuthenticatedActivity(),
            onMcpRequestEnd: () => worker2?.onMcpRequestEnd(),
            nowMs: () => NOW_MS,
          });
          worker2!.setMcpTunnelListener(mcpListener2);
          listener2Port = (await mcpListener2.start()).port;
        },
      });
      await worker2.start();
      ws2.open();
      ws2.deliver({
        type: 'wake_start',
        v: 1,
        sessionId: 'sess-wkr-mcp-2',
        workspaceId,
        wakeReason: 'mcp',
        wakeChallenge: randomSessionChallenge(),
        relayPkB: relayKp.publicKeyBase64Url,
      });
      await ws2.waitForSent('worker_wake_attestation');
      ws2.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-wkr-mcp-2',
        workerProxyToken: 'wpt_mcp_wake_0123456789abcdef',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 10_000_000,
        leaseExpiresAtMs: NOW_MS + 60_000,
        keyLockerUrl: klBaseUrl,
      });
      await waitUntil(() => Boolean(worker2?.getOwnerDid() && listener2Port > 0));
      assert.equal(worker2.getConnectorStore()?.list().length, 1);
      assert.equal(
        worker2.getConnectorStore()?.getByEntryId(workerApproval.connector.entryId)?.clientId,
        dcrClient.client_id,
      );

      activeWorkerTarget = {
        sessionId: 'sess-wkr-mcp-2',
        internalIp: '127.0.0.1',
        port: listener2Port,
        instanceId: worker2InstanceId,
        zone: fx.gcpZone,
      };

      const callMcp = (rpcBody: Record<string, unknown>, bearer = tokens.access_token) =>
        fetch(`${ingressBase}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
            'MCP-Protocol-Version': '2025-03-26',
          },
          body: JSON.stringify(rpcBody),
        });

      // 7. External MCP client calls initialize, tools/list, memory_recall, protocol_list, memory_propose!
      const initRes = await callMcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'Claude Code', version: '1.0' },
        },
      });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as {
        result: { protocolVersion: string; serverInfo: { name: string }; instructions: string };
      };
      assert.equal(initJson.result.protocolVersion, '2025-03-26');
      assert.equal(initJson.result.serverInfo.name, 'briand');
      assert.ok(initJson.result.instructions.includes('Alice Private'));

      const toolsRes = await callMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      assert.equal(toolsRes.status, 200);
      const toolNames = new Set(
        ((await toolsRes.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name),
      );
      assert.ok(toolNames.has('memory_recall'));
      assert.ok(toolNames.has('protocol_list'));
      assert.ok(toolNames.has('memory_propose'));

      const recallRes = await callMcp({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'memory_recall', arguments: { query: 'coffee' } },
      });
      assert.equal(recallRes.status, 200);
      const recallJson = (await recallRes.json()) as {
        result: { structuredContent: { memories: Array<{ content: string }> } };
      };
      assert.ok(recallJson.result.structuredContent.memories.some(m => m.content.includes('Ethiopian coffee')));

      const protoRes = await callMcp({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'protocol_list', arguments: { query: 'tasks' } },
      });
      assert.equal(protoRes.status, 200);
      assert.ok(
        ((await protoRes.json()) as { result: { structuredContent: { directoryModules: unknown[] } } }).result
          .structuredContent.directoryModules.length > 0,
      );

      const proposeRes = await callMcp({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'memory_propose',
          arguments: {
            content: 'Alice enjoys hiking the Marin Headlands on weekends.',
            kind: 'preference',
            category: 'preference',
            idempotencyKey: 'prop-e2e-hiking-1',
            evidence: [{ excerpt: 'User said they love hiking the Marin Headlands on weekends.' }],
          },
        },
      });
      assert.equal(proposeRes.status, 200);
      const proposeJson = (await proposeRes.json()) as {
        result: { isError?: boolean; structuredContent: { jobId?: string } };
      };
      assert.notEqual(proposeJson.result.isError, true);
      assert.ok(proposeJson.result.structuredContent.jobId);
      await waitUntil(() =>
        [...dwn.records.values()].some(
          r =>
            r.module === BRIAND_PRIVATE_PROTOCOL_URI &&
            r.path === 'memory' &&
            String(r.data.content).includes('Marin Headlands'),
        ),
      );

      // 8. Adversarial check A: mcp-ingress quote failing 48h Rekor cooling-off MUST be rejected!
      const badChalRes = await fetch(`http://127.0.0.1:${listener2Port}/internal/mcp/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ingressNodeId }),
      });
      assert.equal(badChalRes.status, 200);
      const badChal = (await badChalRes.json()) as McpTunnelChallengeResponse;
      const freshIngressEvidence = await fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: ingressNodeId,
        instanceId: '1001',
        pkW: ingressKp.publicKeyBase64Url,
        pkB: badChal.workerPkW,
        challengeB: badChal.challengeW,
        rekorAgeSeconds: 60,
      });
      const badHsRes = await fetch(`http://127.0.0.1:${listener2Port}/internal/mcp/handshake`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          challengeW: badChal.challengeW,
          ingressNodeId,
          ingressChallenge: randomBytes(32).toString('base64url'),
          ingressEvidence: freshIngressEvidence,
          pkIngress: ingressKp.publicKeyBase64Url,
        }),
      });
      assert.equal(badHsRes.status, 403);
      assert.equal(((await badHsRes.json()) as { code: string }).code, 'COOLING_OFF_PERIOD_NOT_ELAPSED');

      // 9. Adversarial check B: Replayed tunnel reqId MUST be rejected (403 TUNNEL_REPLAY_REJECTED)!
      const replayChal = (await (
        await fetch(`http://127.0.0.1:${listener2Port}/internal/mcp/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ingressNodeId }),
        })
      ).json()) as McpTunnelChallengeResponse;
      const replayIngChal = randomBytes(32).toString('base64url');
      const goodIngEv = await fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: ingressNodeId,
        instanceId: '1001',
        pkW: ingressKp.publicKeyBase64Url,
        pkB: replayChal.workerPkW,
        challengeB: replayChal.challengeW,
        rekorAgeSeconds: REKOR_COOLING_OFF_SECONDS + 300,
      });
      const goodHsRes = await fetch(`http://127.0.0.1:${listener2Port}/internal/mcp/handshake`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          challengeW: replayChal.challengeW,
          ingressNodeId,
          ingressChallenge: replayIngChal,
          ingressEvidence: goodIngEv,
          pkIngress: ingressKp.publicKeyBase64Url,
        }),
      });
      assert.equal(goodHsRes.status, 200);
      const goodHs = (await goodHsRes.json()) as McpTunnelHandshakeResponse;
      const manualKey = await deriveMcpTunnelSessionKey({
        localPrivateKey: ingressKp.privateKey,
        peerPublicKey: replayChal.workerPkW,
        ingressChallenge: replayIngChal,
        challengeW: replayChal.challengeW,
        tunnelId: goodHs.tunnelId,
        workerSessionId: 'sess-wkr-mcp-2',
        ingressNodeId,
      });
      const frame0 = await sealMcpTunnelFrame(manualKey, {
        tunnelId: goodHs.tunnelId,
        reqId: 'req_replay_e2e_01',
        tsMs: NOW_MS,
        direction: 'req',
        payload: {
          requestId: 'req_0',
          entryId: workerApproval.connector.entryId,
          grantGeneration: workerApproval.connector.grantGeneration,
          clientId: dcrClient.client_id,
          scope: 'memory:read',
          sub: claims.sub,
          method: 'POST',
          body: { jsonrpc: '2.0', id: 99, method: 'ping', params: {} },
        } satisfies McpTunnelRequestPayload,
      });
      assert.equal(
        (
          await fetch(`http://127.0.0.1:${listener2Port}/internal/mcp/rpc`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(frame0),
          })
        ).status,
        200,
      );
      const replaySend = await fetch(`http://127.0.0.1:${listener2Port}/internal/mcp/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(frame0),
      });
      assert.equal(replaySend.status, 403);
      assert.equal(((await replaySend.json()) as { code: string }).code, 'TUNNEL_REPLAY_REJECTED');

      // 10. Adversarial check C: Revoking connector returns 401 invalid_token AND auto-revokes refresh family!
      const app2 = express();
      app2.use(
        '/api/connectors',
        express.json({ limit: '2mb' }),
        createConfidentialConnectorsRouter({
          mcpOrigin: 'https://private-mcp.briand.app',
          nowMs: () => NOW_MS,
          getOwnerDid: () => worker2?.getOwnerDid(),
          getConnectorStore: () => worker2?.getConnectorStore(),
          getWorkspace: () => worker2?.getWorkspace(),
          buildWorkerEvidence: (ch, pk) => worker2!.buildWorkerEvidence(ch, pk),
        }),
      );
      app2.use(createLoopbackErrorHandler());
      connectorsHttp2 = createHttpServer(app2);
      await new Promise<void>(r => connectorsHttp2!.listen(0, '127.0.0.1', () => r()));
      const cPort2 = (connectorsHttp2.address() as { port: number }).port;

      assert.equal(
        (
          await fetch(
            `http://127.0.0.1:${cPort2}/api/connectors/${encodeURIComponent(workerApproval.connector.entryId)}/revoke`,
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
          )
        ).status,
        200,
      );

      const postRevokeMcp = await callMcp({ jsonrpc: '2.0', id: 6, method: 'ping', params: {} });
      assert.equal(postRevokeMcp.status, 401);
      assert.equal(((await postRevokeMcp.json()) as { error: string }).error, 'invalid_token');

      const refreshAfterRevoke = await fetch(`${ingressBase}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: dcrClient.client_id,
          resource: 'https://private-mcp.briand.app/mcp',
        }),
      });
      assert.equal(refreshAfterRevoke.status, 400);
      assert.equal(((await refreshAfterRevoke.json()) as { error: string }).error, 'invalid_grant');
    } finally {
      activeWorkerTarget = null;
      workerTunnel.zeroize();
      if (connectorsHttp1) await closeHttpServer(connectorsHttp1);
      if (connectorsHttp2) await closeHttpServer(connectorsHttp2);
      if (worker1) await worker1.initiateShutdown('explicit_stop').catch(() => {});
      if (worker2) await worker2.initiateShutdown('explicit_stop').catch(() => {});
      await closeHttpServer(ingressHttp);
      await closeHttpServer(klServer);
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('supports protocolUri override in enbox assistant queries, websiteUrl in buildMcpServerCard, and /connectors loopback normalization', async () => {
    const queriedFilters: Array<Record<string, unknown>> = [];
    const fakeEnbox = {
      connectedDid: 'did:dht:alice-unit',
      dwn: {
        records: {
          query: async (input: { filter: Record<string, unknown> }) => {
            queriedFilters.push(input.filter);
            return { status: { code: 200 }, records: [] };
          },
          read: async (input: { filter: Record<string, unknown> }) => {
            queriedFilters.push(input.filter);
            return { status: { code: 404 } };
          },
        },
      },
    } as any;

    await querySessionsPageFromEnbox(fakeEnbox, { protocolUri: BRIAND_PRIVATE_PROTOCOL_URI });
    await querySessionsPageFromEnbox(fakeEnbox, { conversationId: 'conv-1', protocolUri: BRIAND_PRIVATE_PROTOCOL_URI });

    assert.equal(queriedFilters[0]?.module, BRIAND_PRIVATE_PROTOCOL_URI);
    assert.equal(queriedFilters[1]?.module, BRIAND_PRIVATE_PROTOCOL_URI);

    const privateCard = buildMcpServerCard('https://private-mcp.briand.app', {
      websiteUrl: 'https://private.briand.app',
    });
    assert.equal(privateCard.websiteUrl, 'https://private.briand.app');
    assert.equal(privateCard.remotes[0]?.url, 'https://private-mcp.briand.app/mcp');

    assert.equal(normalizeLoopbackRpcPath('/connectors'), '/api/connectors');
    assert.equal(normalizeLoopbackRpcPath('/connectors/oauth/approve'), '/api/connectors/oauth/approve');
  });

  it('enforces :9443 reqId+tsMs replay protection (parallel order, sequential/concurrent dupes, skew), unhydrated 503, transient 401, fail-closed encryption, and bounded close', async () => {
    const ownerDid = 'did:dht:alice-tunnel-regressions';
    const workerKp = await generateX25519RawKeyPair();
    const ingressKp = await generateX25519RawKeyPair();
    const ingressNodeId = 'mi_0123456789abcdef01234567';
    const store = new ConfidentialConnectorStore({ ownerDid, now: () => NOW_MS });

    // Scope & allowedMemoryScopes validation must reject before mutating store.
    await assert.rejects(
      () =>
        store.upsertOAuthConnector({
          clientId: 'dcr1_audit_client',
          clientName: 'Audit Client',
          requestedScopes: ['memory:read'],
          grantedScopes: ['memory:read'],
          allowedMemoryScopes: [],
        }),
      (err: any) => err?.status === 400,
    );
    assert.equal(store.list().length, 0);

    const created = await store.upsertOAuthConnector({
      clientId: 'dcr1_audit_client',
      clientName: 'Audit Client',
      requestedScopes: ['memory:read', 'module:read'],
      grantedScopes: ['memory:read'],
      allowedMemoryScopes: ['general'],
    });
    assert.equal(created.grantGeneration, 1);

    await assert.rejects(
      () =>
        store.upsertOAuthConnector({
          clientId: 'dcr1_audit_client',
          clientName: 'Audit Client',
          requestedScopes: ['memory:read'],
          grantedScopes: ['memory:read', 'apps:manage'],
          allowedMemoryScopes: ['general'],
        }),
      (err: any) => err?.status === 400,
    );
    assert.equal(store.getByEntryId(created.entryId)?.grantGeneration, 1);

    // Fail-closed encryption refuses plaintext briand-state:connectors:v1 when getKUser is configured.
    const plaintextDwn = createSharedInMemoryDwn();
    plaintextDwn.records.set('rec-plain-conn', {
      id: 'rec-plain-conn',
      module: BRIAND_PRIVATE_PROTOCOL_URI,
      path: 'catalog',
      dataCid: 'cid-plain-conn',
      createdAt: new Date(NOW_MS).toISOString(),
      updatedAt: new Date(NOW_MS).toISOString(),
      tags: { key: 'briand-state:connectors:v1' },
      data: { key: 'briand-state:connectors:v1', value: { schemaVersion: 1, connectors: [] } },
    });
    const blockedPair = await createSyncedConnectorStore({
      ownerDid,
      dwnBackend: plaintextDwn.createBackend(),
      kUser: randomBytes(32),
    });
    assert.equal(blockedPair.stateSync.isDomainBlocked('connectors'), true);
    await assert.rejects(
      () => blockedPair.stateSync.commitConnectorsDraft(cur => [...cur], 500),
      (err: any) => err?.status === 503,
    );
    blockedPair.dispose();

    // Stand up ConfidentialMcpTunnelListener for :9443 reqId + tsMs regressions.
    let connectorsReady = true;
    let dwnMode: 'ok' | 'transient401' | 'hang' = 'ok';
    const dwnBackend = {
      execute: async (op: BackgroundDataOperation) => {
        if (dwnMode === 'transient401') {
          throw new MemoryMcpError('Transient delegated session eviction.', 401, 'SESSION_EVICTED');
        }
        if (dwnMode === 'hang') await new Promise<void>(() => {});
        return { operation: op.operation, records: [] };
      },
      zeroize: async () => {},
    } as unknown as ConfidentialDwnBackend;
    const listener = new ConfidentialMcpTunnelListener({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'sess-audit-tun',
      getOwnerDid: () => ownerDid,
      getWorkerPublicKey: () => workerKp.publicKeyBase64Url,
      getWorkerPrivateKey: () => workerKp.privateKey,
      buildWorkerEvidence: async () => ({ evidence: { role: 'worker' } as AttestationEvidenceBundle }),
      getConnectorStore: () => store,
      ensureConnectorsReady: async () => connectorsReady,
      getDwnBackend: () => dwnBackend,
      getWorkspace: () => ({}) as any,
      verifyIngressAttestation: async () => ({ ok: true }),
      nowMs: () => NOW_MS,
    });
    const bound = await listener.start();
    const base = `http://127.0.0.1:${bound.port}`;
    try {
      const chal = (await (
        await fetch(`${base}/internal/mcp/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ingressNodeId }),
        })
      ).json()) as McpTunnelChallengeResponse;
      const ingChal = randomBytes(32).toString('base64url');
      const hs = (await (
        await fetch(`${base}/internal/mcp/handshake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            challengeW: chal.challengeW,
            ingressNodeId,
            ingressChallenge: ingChal,
            ingressEvidence: { role: 'mcp-ingress' },
            pkIngress: ingressKp.publicKeyBase64Url,
          }),
        })
      ).json()) as McpTunnelHandshakeResponse;
      const aesKey = await importMcpTunnelAesKey(
        await deriveMcpTunnelSessionKey({
          localPrivateKey: ingressKp.privateKey,
          peerPublicKey: chal.workerPkW,
          ingressChallenge: ingChal,
          challengeW: chal.challengeW,
          tunnelId: hs.tunnelId,
          workerSessionId: 'sess-audit-tun',
          ingressNodeId,
        }),
      );

      const makeReq = (reqId: string, body: unknown, tsMs = NOW_MS) =>
        sealMcpTunnelFrame(aesKey, {
          tunnelId: hs.tunnelId,
          reqId,
          tsMs,
          direction: 'req',
          payload: {
            requestId: reqId,
            entryId: created.entryId,
            grantGeneration: created.grantGeneration,
            clientId: created.clientId,
            scope: 'memory:read',
            sub: 'sub_audit',
            method: 'POST',
            body,
          } satisfies McpTunnelRequestPayload,
        });

      const postEnv = (env: McpTunnelEnvelope) =>
        fetch(`${base}/internal/mcp/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(env),
        });

      // Malformed JSON returns 400 INVALID_JSON.
      const badJsonRes = await fetch(`${base}/internal/mcp/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-valid-json',
      });
      assert.equal(badJsonRes.status, 400);
      assert.equal(((await badJsonRes.json()) as { code: string }).code, 'INVALID_JSON');

      // Parallel RPCs with distinct reqIds succeed in any order.
      const envA = await makeReq('req_parallel_A', { jsonrpc: '2.0', id: 10, method: 'ping', params: {} });
      const envB = await makeReq('req_parallel_B', { jsonrpc: '2.0', id: 11, method: 'ping', params: {} });
      const envC = await makeReq('req_parallel_C', { jsonrpc: '2.0', id: 12, method: 'ping', params: {} });
      const [resC, resA, resB] = await Promise.all([postEnv(envC), postEnv(envA), postEnv(envB)]);
      assert.deepEqual([resA.status, resB.status, resC.status], [200, 200, 200]);

      // Sequential duplicate reqId rejected 403 TUNNEL_REPLAY_REJECTED.
      const dupSeq = await postEnv(envA);
      assert.equal(dupSeq.status, 403);
      assert.equal(((await dupSeq.json()) as { code: string }).code, 'TUNNEL_REPLAY_REJECTED');

      // Concurrent duplicate reqId race: exactly one succeeds (200), one fails (403 TUNNEL_REPLAY_REJECTED).
      const envRace = await makeReq('req_race_dup_01', { jsonrpc: '2.0', id: 13, method: 'ping', params: {} });
      const [race1, race2] = await Promise.all([postEnv(envRace), postEnv(envRace)]);
      assert.deepEqual(
        [race1.status, race2.status].sort((a, b) => a - b),
        [200, 403],
      );

      // Stale (>60s past) and future (>60s ahead) tsMs rejected 403 TUNNEL_REPLAY_REJECTED.
      const staleEnv = await makeReq(
        'req_stale_ts_01',
        { jsonrpc: '2.0', id: 14, method: 'ping', params: {} },
        NOW_MS - MCP_TUNNEL_MAX_SKEW_MS - 1_000,
      );
      const staleRes = await postEnv(staleEnv);
      assert.equal(staleRes.status, 403);
      assert.equal(((await staleRes.json()) as { code: string }).code, 'TUNNEL_REPLAY_REJECTED');

      const futureEnv = await makeReq(
        'req_future_ts_01',
        { jsonrpc: '2.0', id: 15, method: 'ping', params: {} },
        NOW_MS + MCP_TUNNEL_MAX_SKEW_MS + 1_000,
      );
      const futureRes = await postEnv(futureEnv);
      assert.equal(futureRes.status, 403);
      assert.equal(((await futureRes.json()) as { code: string }).code, 'TUNNEL_REPLAY_REJECTED');

      // Unhydrated connectors domain returns 503 WORKER_WAKING WITHOUT connectorRevoked.
      connectorsReady = false;
      const unhydratedRes = await postEnv(
        await makeReq('req_unhydrated_01', { jsonrpc: '2.0', id: 16, method: 'ping', params: {} }),
      );
      assert.equal(unhydratedRes.status, 503);
      const unhydratedBody = (await unhydratedRes.json()) as { code: string; connectorRevoked?: boolean };
      assert.equal(unhydratedBody.code, 'WORKER_WAKING');
      assert.equal(unhydratedBody.connectorRevoked, undefined);
      connectorsReady = true;

      // Transient 401 from DWN while connector is active returns sealed 503 WITHOUT connectorRevoked.
      dwnMode = 'transient401';
      const transientReqId = 'req_transient_401';
      const transientRes = await postEnv(
        await makeReq(transientReqId, {
          jsonrpc: '2.0',
          id: 17,
          method: 'tools/call',
          params: { name: 'memory_recall', arguments: { query: 'test' } },
        }),
      );
      assert.equal(transientRes.status, 200);
      const transientOpened = await openMcpTunnelFrame<McpTunnelResponsePayload>(
        aesKey,
        (await transientRes.json()) as McpTunnelEnvelope,
        { tunnelId: hs.tunnelId, reqId: transientReqId, tsMs: NOW_MS, direction: 'res' },
      );
      assert.equal(transientOpened.status, 503);
      assert.equal(transientOpened.connectorRevoked, undefined);

      // Saturated seenReqIds fails closed with 404 TUNNEL_NOT_FOUND and deletes the tunnel (forces clean re-handshake).
      const tunnelState = (
        listener as unknown as {
          tunnels: Map<string, { seenReqIds: Map<string, { expiresAtMs: number }> }>;
        }
      ).tunnels.get(hs.tunnelId);
      assert.ok(tunnelState);
      const futureExp = NOW_MS + 60_000;
      for (let i = tunnelState.seenReqIds.size; i < 10_000; i += 1) {
        tunnelState.seenReqIds.set(`req_fill_${i}`, { expiresAtMs: futureExp });
      }
      const saturatedRes = await postEnv(
        await makeReq('req_saturated_01', { jsonrpc: '2.0', id: 19, method: 'ping', params: {} }),
      );
      assert.equal(saturatedRes.status, 404);
      assert.equal(((await saturatedRes.json()) as { code: string }).code, 'TUNNEL_NOT_FOUND');
      assert.equal(
        (listener as unknown as { tunnels: Map<string, unknown> }).tunnels.has(hs.tunnelId),
        false,
        'saturated tunnel must be deleted so ingress cleanly re-handshakes',
      );

      // Re-handshake cleanly after rotation, then verify bounded close({ drainTimeoutMs: 50 }) aborts hung RPC.
      const chal2 = (await (
        await fetch(`${base}/internal/mcp/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ingressNodeId }),
        })
      ).json()) as McpTunnelChallengeResponse;
      const ingChal2 = randomBytes(32).toString('base64url');
      const hs2 = (await (
        await fetch(`${base}/internal/mcp/handshake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            challengeW: chal2.challengeW,
            ingressNodeId,
            ingressChallenge: ingChal2,
            ingressEvidence: { role: 'mcp-ingress' },
            pkIngress: ingressKp.publicKeyBase64Url,
          }),
        })
      ).json()) as McpTunnelHandshakeResponse;
      const aesKey2 = await importMcpTunnelAesKey(
        await deriveMcpTunnelSessionKey({
          localPrivateKey: ingressKp.privateKey,
          peerPublicKey: chal2.workerPkW,
          ingressChallenge: ingChal2,
          challengeW: chal2.challengeW,
          tunnelId: hs2.tunnelId,
          workerSessionId: 'sess-audit-tun',
          ingressNodeId,
        }),
      );
      dwnMode = 'hang';
      const hungPromise = postEnv(
        await sealMcpTunnelFrame(aesKey2, {
          tunnelId: hs2.tunnelId,
          reqId: 'req_hung_close_01',
          tsMs: NOW_MS,
          direction: 'req',
          payload: {
            requestId: 'req_hung_close_01',
            entryId: created.entryId,
            grantGeneration: created.grantGeneration,
            clientId: created.clientId,
            scope: 'memory:read',
            sub: 'sub_audit',
            method: 'POST',
            body: {
              jsonrpc: '2.0',
              id: 18,
              method: 'tools/call',
              params: { name: 'memory_recall', arguments: { query: 'hung' } },
            },
          } satisfies McpTunnelRequestPayload,
        }),
      ).catch(() => null);
      await new Promise(r => setTimeout(r, 20));
      const closeStart = Date.now();
      await listener.close({ drainTimeoutMs: 50 });
      assert.ok(Date.now() - closeStart < 1_000, 'bounded close must complete quickly');
      await hungPromise;
    } finally {
      await listener.close({ drainTimeoutMs: 0 }).catch(() => {});
    }
  });

  it('copy-first commit-then-swap: DWN failure & timeout leave RAM untouched, 409 remote revocation never resurrects, and /oauth/approve returns 409 on generation shift', async () => {
    const ownerDid = 'did:dht:alice-copy-first';
    const kUser = randomBytes(32);

    // 1. DWN write failure leaves live RAM untouched (zero optimistic mutation, zero rollback needed).
    {
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      let failCommit = false;
      const revokedEvents: string[] = [];
      const pair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        onInvalidated: (entry, { reason }) => {
          if (reason === 'revoked' || reason === 'lineage_replaced') revokedEvents.push(entry.entryId);
        },
        dwnBackend: {
          execute: async (op, assertActive, hooks) => {
            if (failCommit && op.operation === 'commit') throw new Error('Simulated DWN outage');
            return baseBackend.execute(op, assertActive, hooks);
          },
        },
      });
      const initial = await pair.store.upsertOAuthConnector({
        clientId: 'dcr1_fail_leave_untouched',
        clientName: 'Fail Client',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['general'],
      });
      assert.equal(initial.grantGeneration, 1);

      failCommit = true;
      await assert.rejects(
        () => pair.store.revokeConnector(initial.entryId),
        (err: any) => err?.status === 503,
      );
      const afterFail = pair.store.getByEntryId(initial.entryId);
      assert.equal(afterFail?.revokedAt, undefined, 'DWN failure must leave live RAM completely untouched');
      assert.equal(afterFail?.grantGeneration, 1);
      assert.equal(revokedEvents.length, 0);
      pair.dispose();
    }

    // 2. 409 conflict adopting a remote revocation followed by retry failure NEVER resurrects the revoked connector in RAM.
    {
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      let failRetryCommit = false;
      let commitCalls = 0;
      const localPair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        dwnBackend: {
          execute: async (op, assertActive, hooks) => {
            if (op.operation === 'commit') {
              commitCalls += 1;
              if (failRetryCommit && commitCalls >= 2) {
                throw new Error('Simulated DWN outage on retry after 409 merge');
              }
            }
            return baseBackend.execute(op, assertActive, hooks);
          },
        },
      });

      const initial = await localPair.store.upsertOAuthConnector({
        clientId: 'dcr1_rev_race',
        clientName: 'Race Client',
        grantedScopes: ['memory:read', 'module:read'],
        allowedMemoryScopes: ['general'],
      });
      assert.equal(initial.grantGeneration, 1);

      // Remote worker revokes `initial` at gen 2 in DWN.
      const remotePair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        nowMs: NOW_MS + 5_000,
        dwnBackend: baseBackend,
      });
      const remotelyRevoked = await remotePair.store.revokeConnector(initial.entryId);
      assert.ok(remotelyRevoked?.revokedAt);
      remotePair.dispose();

      // Sub-case A: Local worker adds a NEW connector D -> hits 409 -> adopts remote revocation of C into RAM
      // -> retries writing [C(revoked), D(new)] -> retry FAILS 503!
      // C MUST stay revoked in RAM (never resurrected) AND un-committed D MUST NOT exist in RAM!
      commitCalls = 0;
      failRetryCommit = true;
      await assert.rejects(
        () =>
          localPair.store.upsertOAuthConnector({
            clientId: 'dcr1_new_during_409',
            clientName: 'New Client',
            grantedScopes: ['memory:read'],
            allowedMemoryScopes: ['general'],
          }),
        (err: any) => err?.status === 503,
      );
      const afterRetryFailure = localPair.store.getByEntryId(initial.entryId);
      assert.ok(afterRetryFailure?.revokedAt, 'remotely revoked connector MUST NOT be resurrected after retry failure');
      assert.equal(afterRetryFailure?.grantGeneration, 2);
      assert.equal(
        localPair.store.getByClientId('dcr1_new_during_409'),
        undefined,
        'failed new connector draft must never be swapped into live RAM',
      );
      localPair.dispose();
    }

    // 3. Timeout leaves live RAM untouched (no optimistic mutation, no rollback split-brain).
    {
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      let hangCommit = false;
      const pair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        commitTimeoutMs: 60,
        dwnBackend: {
          execute: async (op, assertActive, hooks) => {
            if (hangCommit && op.operation === 'commit') {
              await new Promise<void>(() => {});
            }
            return baseBackend.execute(op, assertActive, hooks);
          },
        },
      });
      const active = await pair.store.upsertOAuthConnector({
        clientId: 'dcr1_timeout_client',
        clientName: 'Timeout Client',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['general'],
      });
      hangCommit = true;
      await assert.rejects(
        () => pair.store.revokeConnector(active.entryId),
        (err: any) => err?.status === 503,
      );
      const inRam = pair.store.getByEntryId(active.entryId);
      assert.equal(inRam?.revokedAt, undefined, 'timed-out draft write must leave live RAM untouched');
      assert.equal(inRam?.grantGeneration, 1);
      pair.dispose();
    }

    // 4. 409 merge shifting grantGeneration causes /oauth/approve to return 409 without signing evidence.
    {
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      const localPair = await createSyncedConnectorStore({ ownerDid, kUser, dwnBackend: baseBackend });
      const first = await localPair.store.upsertOAuthConnector({
        clientId: 'dcr1_approve_conflict',
        clientName: 'Conflict Client',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['general'],
      });
      assert.equal(first.grantGeneration, 1);

      const remotePair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        nowMs: NOW_MS + 2_000,
        dwnBackend: baseBackend,
      });
      await remotePair.store.upsertOAuthConnector({
        clientId: 'dcr1_approve_conflict',
        clientName: 'Conflict Client',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['general'],
      });
      const remoteGen3 = await remotePair.store.upsertOAuthConnector({
        clientId: 'dcr1_approve_conflict',
        clientName: 'Conflict Client',
        grantedScopes: ['memory:read', 'memory:propose'],
        allowedMemoryScopes: ['general'],
      });
      assert.equal(remoteGen3.grantGeneration, 3);
      remotePair.dispose();

      let signedCount = 0;
      const app = express();
      app.use(
        '/api/connectors',
        express.json({ limit: '2mb' }),
        createConfidentialConnectorsRouter({
          mcpOrigin: 'https://private-mcp.briand.app',
          nowMs: () => NOW_MS,
          getOwnerDid: () => ownerDid,
          getConnectorStore: () => localPair.store,
          getWorkspace: () => undefined,
          buildWorkerEvidence: async () => {
            signedCount += 1;
            return { evidence: { role: 'worker' } as AttestationEvidenceBundle };
          },
        }),
      );
      app.use(createLoopbackErrorHandler());
      const srv = createHttpServer(app);
      await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
      const port = (srv.address() as { port: number }).port;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/connectors/oauth/approve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            transactionId: 'tx_conflict_gen',
            clientId: 'dcr1_approve_conflict',
            clientName: 'Conflict Client',
            requestedScopes: ['memory:read'],
            grantedScopes: ['memory:read'],
            allowedMemoryScopes: ['general'],
            moduleAccess: {},
            approvalChallenge: randomBytes(32).toString('base64url'),
            mcpIngressPk: randomBytes(32).toString('base64url'),
          }),
        });
        assert.equal(res.status, 409, 'shifted grantGeneration from 409 merge must return 409 Conflict');
        assert.equal(signedCount, 0, 'must never sign evidence for stale/shifted grantGeneration');
        assert.equal(localPair.store.getByEntryId(first.entryId)?.grantGeneration, 3);
      } finally {
        await closeHttpServer(srv);
        localPair.dispose();
      }
    }

    // 5. [P1-3a] Remote has active clientA@gen3, local calls revokeConnector -> 409 re-applies revoke onto gen3 -> gen4 revoked!
    {
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      const localPair = await createSyncedConnectorStore({ ownerDid, kUser, dwnBackend: baseBackend });
      const initial = await localPair.store.upsertOAuthConnector({
        clientId: 'dcr1_revoke_beats_active_gen3',
        clientName: 'Revoke Race Client',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['general'],
      });
      assert.equal(initial.grantGeneration, 1);

      const remotePair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        nowMs: NOW_MS + 5_000,
        dwnBackend: baseBackend,
      });
      await remotePair.store.upsertOAuthConnector({
        clientId: 'dcr1_revoke_beats_active_gen3',
        clientName: 'Revoke Race Client',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['general'],
      });
      const remoteGen3 = await remotePair.store.upsertOAuthConnector({
        clientId: 'dcr1_revoke_beats_active_gen3',
        clientName: 'Revoke Race Client',
        grantedScopes: ['memory:read', 'memory:propose'],
        allowedMemoryScopes: ['general'],
      });
      assert.equal(remoteGen3.grantGeneration, 3);
      assert.equal(remoteGen3.revokedAt, undefined);
      remotePair.dispose();

      // Local worker still holds gen1; revokeConnector hits 409, re-runs computeNext(remoteEntries),
      // and commits gen4 with revokedAt set (never silently returning active gen3!).
      const revoked = await localPair.store.revokeConnector(initial.entryId);
      assert.ok(revoked?.revokedAt, 'revokeConnector must commit revokedAt onto remote gen3');
      assert.equal(revoked?.grantGeneration, 4);

      const verifyPair = await createSyncedConnectorStore({ ownerDid, kUser, dwnBackend: baseBackend });
      const persisted = verifyPair.store.getByEntryId(initial.entryId);
      assert.ok(persisted?.revokedAt);
      assert.equal(persisted?.grantGeneration, 4);
      verifyPair.dispose();
      localPair.dispose();
    }

    // 6. [P1-3b] Remote granted modC at newer updatedAt, local calls revokeModules(['modA']) -> 409 keeps modC AND removes modA!
    {
      const modA = 'https://enbox.id/modules/tasks/v1';
      const modB = 'https://enbox.id/modules/notes/v1';
      const modC = 'https://enbox.id/modules/recipes/v1';
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      const localPair = await createSyncedConnectorStore({ ownerDid, kUser, dwnBackend: baseBackend });
      const initial = await localPair.store.upsertOAuthConnector({
        clientId: 'dcr1_module_revoke_race',
        clientName: 'Module Race Client',
        grantedScopes: ['module:read', 'module:prepare'],
        moduleAccess: { [modA]: 'read', [modB]: 'write' },
      });

      const remotePair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        nowMs: NOW_MS + 10_000,
        dwnBackend: baseBackend,
      });
      await remotePair.store.grantModules(initial.entryId, { [modC]: 'read' });
      remotePair.dispose();

      // Local worker still has [modA, modB] at older updatedAt; revokeModules([modA]) hits 409,
      // re-applies removal of modA onto remote [modA, modB, modC] -> commits [modB, modC]!
      const updated = await localPair.store.revokeModules(initial.entryId, [modA]);
      assert.deepEqual(updated.moduleAccess, { [modB]: 'write', [modC]: 'read' });
      assert.ok(!updated.allowedProtocols.includes(modA));
      assert.ok(updated.allowedProtocols.includes(modB));
      assert.ok(updated.allowedProtocols.includes(modC));
      localPair.dispose();
    }

    // 7. [P1-4] Async approveConnectorModules serializes through commitConnectorsDraft (persists & reconciles 409).
    {
      const modA = 'https://enbox.id/modules/tasks/v1';
      const modC = 'https://enbox.id/modules/recipes/v1';
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      const localPair = await createSyncedConnectorStore({ ownerDid, kUser, dwnBackend: baseBackend });
      const initial = await localPair.store.upsertOAuthConnector({
        clientId: 'dcr1_approve_mod_serial',
        clientName: 'Async Approve Client',
        grantedScopes: ['module:read', 'module:prepare'],
      });

      // Remote grants modC while local approves modA via ConnectorAccess.approveConnectorModules.
      const remotePair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        nowMs: NOW_MS + 10_000,
        dwnBackend: baseBackend,
      });
      await remotePair.store.grantModules(initial.entryId, { [modC]: 'read' });
      remotePair.dispose();

      await localPair.store.approveConnectorModules(
        ownerDid,
        initial.spiffeId,
        initial.grantGeneration,
        [modA],
        'write',
      );
      const verifyPair = await createSyncedConnectorStore({ ownerDid, kUser, dwnBackend: baseBackend });
      assert.deepEqual(verifyPair.store.getByEntryId(initial.entryId)?.moduleAccess, {
        [modC]: 'read',
        [modA]: 'write',
      });
      verifyPair.dispose();
      localPair.dispose();
    }

    // 8. [P1-5a] Two concurrent POST /api/connectors/oauth/approve calls for the same clientId:
    //    first commits gen=1, second rejects 409 inside computeNext BEFORE any DWN write (never revokes gen=1!).
    {
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      let commitCount = 0;
      let releaseFirstCommit!: () => void;
      let firstCommitStarted!: () => void;
      const firstCommitStartedPromise = new Promise<void>(r => {
        firstCommitStarted = r;
      });
      const firstCommitGate = new Promise<void>(r => {
        releaseFirstCommit = r;
      });
      const pair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        dwnBackend: {
          execute: async (op, assertActive, hooks) => {
            if (op.operation === 'commit') {
              commitCount += 1;
              if (commitCount === 1) {
                firstCommitStarted();
                await firstCommitGate;
              }
            }
            return baseBackend.execute(op, assertActive, hooks);
          },
        },
      });
      let signedCount = 0;
      const app = express();
      app.use(
        '/api/connectors',
        express.json({ limit: '2mb' }),
        createConfidentialConnectorsRouter({
          mcpOrigin: 'https://private-mcp.briand.app',
          nowMs: () => NOW_MS,
          getOwnerDid: () => ownerDid,
          getConnectorStore: () => pair.store,
          getWorkspace: () => undefined,
          buildWorkerEvidence: async () => {
            signedCount += 1;
            return { evidence: { role: 'worker' } as AttestationEvidenceBundle };
          },
        }),
      );
      app.use(createLoopbackErrorHandler());
      const srv = createHttpServer(app);
      await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
      const port = (srv.address() as { port: number }).port;
      try {
        const makeApproveReq = (txId: string) =>
          fetch(`http://127.0.0.1:${port}/api/connectors/oauth/approve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              transactionId: txId,
              clientId: 'dcr1_concurrent_approve',
              clientName: 'Concurrent Client',
              requestedScopes: ['memory:read'],
              grantedScopes: ['memory:read'],
              allowedMemoryScopes: ['general'],
              moduleAccess: {},
              approvalChallenge: randomBytes(32).toString('base64url'),
              mcpIngressPk: randomBytes(32).toString('base64url'),
            }),
          });
        const req1 = makeApproveReq('tx_conc_1');
        await firstCommitStartedPromise;
        // Fire req2 while req1 is still committing gen=1 (both observed prev=undefined -> expectedGrantGeneration=1).
        const req2 = makeApproveReq('tx_conc_2');
        await new Promise(r => setTimeout(r, 25));
        releaseFirstCommit();
        const [res1, res2] = await Promise.all([req1, req2]);
        assert.equal(res1.status, 200);
        assert.equal(res2.status, 409, 'second concurrent approve must fail 409 inside computeNext without writing');
        assert.equal(commitCount, 1, 'second concurrent approve must NOT issue a second DWN commit');
        assert.equal(signedCount, 1, 'only the winning approval may sign TDX evidence');
        const active = pair.store.getByClientId('dcr1_concurrent_approve');
        assert.equal(active?.grantGeneration, 1);
        assert.equal(active?.revokedAt, undefined);
      } finally {
        await closeHttpServer(srv);
        pair.dispose();
      }
    }

    // 9. [P1-5b] Timeout during attempt 0 does NOT launch attempt 1/2 retries after caller already got 503,
    //    while a late-succeeding 200 write still adopts into RAM cleanly.
    {
      const dwn = createSharedInMemoryDwn();
      const baseBackend = dwn.createBackend();
      let commitAttempts = 0;
      let queryAfterTimeout = 0;
      let phase: 'normal' | 'delay409' | 'delayOk' = 'normal';
      let releaseDelayed!: () => void;
      const pair = await createSyncedConnectorStore({
        ownerDid,
        kUser,
        commitTimeoutMs: 60,
        dwnBackend: {
          execute: async (op, assertActive, hooks) => {
            if (phase !== 'normal' && op.operation === 'query') {
              queryAfterTimeout += 1;
            }
            if (phase !== 'normal' && op.operation === 'commit') {
              commitAttempts += 1;
              await new Promise<void>(r => {
                releaseDelayed = r;
              });
              if (phase === 'delay409') {
                throw Object.assign(new Error('Conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
              }
            }
            return baseBackend.execute(op, assertActive, hooks);
          },
        },
      });
      const baseEntry = await pair.store.upsertOAuthConnector({
        clientId: 'dcr1_timeout_no_retry',
        clientName: 'Timeout Retry Guard',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['general'],
      });

      // Sub-case A: attempt 0 times out at 60ms, then rejects with 409 -> MUST NOT fetch remote or launch attempt 1/2!
      phase = 'delay409';
      await assert.rejects(
        () => pair.store.revokeConnector(baseEntry.entryId),
        (err: any) => err?.status === 503,
      );
      releaseDelayed();
      await new Promise(r => setTimeout(r, 40));
      assert.equal(commitAttempts, 1, 'must NOT launch retry attempt 1/2 after timeout');
      assert.equal(queryAfterTimeout, 0, 'must NOT start conflict reconciliation query after timeout');
      assert.equal(pair.store.getByEntryId(baseEntry.entryId)?.revokedAt, undefined);

      // Sub-case B: attempt 0 times out at 60ms, then SUCCEEDS in DWN -> RAM adopts committed state cleanly!
      phase = 'delayOk';
      commitAttempts = 0;
      await assert.rejects(
        () => pair.store.revokeConnector(baseEntry.entryId),
        (err: any) => err?.status === 503,
      );
      releaseDelayed();
      await waitUntil(() => Boolean(pair.store.getByEntryId(baseEntry.entryId)?.revokedAt));
      assert.equal(commitAttempts, 1);
      assert.equal(pair.store.getByEntryId(baseEntry.entryId)?.grantGeneration, 2);
      pair.dispose();
    }
  });

  it('preserves session scope for conversation:sync without session:read, avoids cancelling jobs on same-lineage upgrade, and enforces P2 hardenings', async () => {
    const ownerDid = 'did:dht:alice-p1-p2-checks';

    assert.deepEqual(normalizeConfidentialMemoryScopes(undefined, ['conversation:sync']), ['session']);
    assert.deepEqual(normalizeConfidentialMemoryScopes([], ['conversation:sync']), ['session']);

    const invalidations: Array<{ entryId: string; reason: ConnectorInvalidationReason }> = [];
    const store = new ConfidentialConnectorStore({
      ownerDid,
      now: () => NOW_MS,
      onInvalidated: (entry, { reason }) => invalidations.push({ entryId: entry.entryId, reason }),
    });

    const syncOnly = await store.upsertOAuthConnector({
      clientId: 'dcr1_sync_only',
      clientName: 'Chat Syncer',
      requestedScopes: ['conversation:sync', 'offline_access'],
      grantedScopes: ['conversation:sync', 'offline_access'],
      allowedMemoryScopes: [],
    });
    const memConn = await store.upsertOAuthConnector({
      clientId: 'dcr1_mem_500',
      clientName: 'Mem Client',
      grantedScopes: ['memory:read'],
      allowedMemoryScopes: ['general'],
    });
    assert.ok(syncOnly.allowedMemoryScopes.includes('session'));
    assert.ok(syncOnly.allowedProtocols.includes(BRIAND_PRIVATE_PROTOCOL_URI));
    assert.ok(!syncOnly.allowedProtocols.includes(BRIAND_PROTOCOL_URI));

    await assert.rejects(
      () => store.grantModules(syncOnly.entryId, { 'https://enbox.id/modules/tasks/v1': 'write' }),
      (err: any) => err?.status === 400,
    );

    const workerKp = await generateX25519RawKeyPair();
    const ingressKp = await generateX25519RawKeyPair();
    const ingressNodeId = 'mi_abcdef0123456789abcdef01';
    const dwn = createSharedInMemoryDwn();
    const ledger = new BackgroundJobLedger({ path: ':memory:', secret: randomBytes(32), now: () => NOW_MS });
    let authActivityCount = 0;
    const submittedSyncJobs: string[] = [];
    const fakeWorkspace = {
      coordinator: { jobs: ledger, jobRunner: { tick() {} } },
      data: async (_owner: string, op: BackgroundDataOperation) =>
        op.operation === 'check-access' ? { ready: false } : { records: [] },
      submit: (_owner: string, kind: string, input: Record<string, unknown>, reqId: string, origin: unknown) => {
        const job = ledger.enqueue({
          ownerDid,
          kind: kind as any,
          title: 'Sync conversation',
          idempotencyKey: reqId || `sync-${submittedSyncJobs.length + 1}`,
          input,
          origin: origin as any,
        });
        submittedSyncJobs.push(job.id);
        return job;
      },
    } as any;

    let failMemoryQuery = false;
    const testDwnBackend: ConfidentialDwnBackend = {
      ...dwn.createBackend(),
      execute: async (op, assertActive, hooks) => {
        if (failMemoryQuery && op.operation === 'query' && op.path === 'memory') {
          throw new Error('SECRET_INTERNAL_DB_PATH_/run/briand-worker/secret.sqlite');
        }
        return dwn.createBackend().execute(op, assertActive, hooks);
      },
    };

    const listener = new ConfidentialMcpTunnelListener({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'sess-p1-p2',
      getOwnerDid: () => ownerDid,
      getWorkerPublicKey: () => workerKp.publicKeyBase64Url,
      getWorkerPrivateKey: () => workerKp.privateKey,
      buildWorkerEvidence: async () => ({ evidence: { role: 'worker' } as AttestationEvidenceBundle }),
      getConnectorStore: () => store,
      getDwnBackend: () => testDwnBackend,
      getWorkspace: () => fakeWorkspace,
      safety: ALLOW_SAFETY,
      verifyIngressAttestation: async () => ({ ok: true }),
      onMcpAuthenticatedActivity: () => {
        authActivityCount += 1;
      },
      nowMs: () => NOW_MS,
    });
    const bound = await listener.start();
    const base = `http://127.0.0.1:${bound.port}`;
    try {
      // Unauthenticated challenge & bad handshake must NOT mark authenticated MCP activity.
      const chalRes = await fetch(`${base}/internal/mcp/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ingressNodeId }),
      });
      assert.equal(chalRes.status, 200);
      assert.equal(authActivityCount, 0);
      const chal = (await chalRes.json()) as McpTunnelChallengeResponse;

      assert.equal(
        (
          await fetch(`${base}/internal/mcp/handshake`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ challengeW: 'not-a-valid-32-byte-challenge', ingressNodeId }),
          })
        ).status,
        400,
      );
      assert.equal(authActivityCount, 0);

      const ingChal = randomBytes(32).toString('base64url');
      const hs = (await (
        await fetch(`${base}/internal/mcp/handshake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            challengeW: chal.challengeW,
            ingressNodeId,
            ingressChallenge: ingChal,
            ingressEvidence: { role: 'mcp-ingress' },
            pkIngress: ingressKp.publicKeyBase64Url,
          }),
        })
      ).json()) as McpTunnelHandshakeResponse;
      assert.equal(authActivityCount, 1);
      const aesKey = await importMcpTunnelAesKey(
        await deriveMcpTunnelSessionKey({
          localPrivateKey: ingressKp.privateKey,
          peerPublicKey: chal.workerPkW,
          ingressChallenge: ingChal,
          challengeW: chal.challengeW,
          tunnelId: hs.tunnelId,
          workerSessionId: 'sess-p1-p2',
          ingressNodeId,
        }),
      );

      // conversation_sync succeeds with ONLY conversation:sync scope (no session:read)!
      const syncReqId = 'req_conv_sync_01';
      const syncEnv = await sealMcpTunnelFrame(aesKey, {
        tunnelId: hs.tunnelId,
        reqId: syncReqId,
        tsMs: NOW_MS,
        direction: 'req',
        payload: {
          requestId: syncReqId,
          entryId: syncOnly.entryId,
          grantGeneration: syncOnly.grantGeneration,
          clientId: syncOnly.clientId,
          scope: 'conversation:sync',
          sub: 'sub_sync',
          method: 'POST',
          body: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'conversation_sync',
              arguments: {
                title: 'Sync without session:read',
                messages: [{ role: 'user', content: 'Hello Briand sync test.' }],
              },
            },
          },
        } satisfies McpTunnelRequestPayload,
      });
      const syncRes = await fetch(`${base}/internal/mcp/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(syncEnv),
      });
      assert.equal(syncRes.status, 200);
      assert.equal(authActivityCount, 2);
      const syncOpened = await openMcpTunnelFrame<McpTunnelResponsePayload>(
        aesKey,
        (await syncRes.json()) as McpTunnelEnvelope,
        { tunnelId: hs.tunnelId, reqId: syncReqId, tsMs: NOW_MS, direction: 'res' },
      );
      assert.equal(syncOpened.status, 200);
      assert.equal((syncOpened.body as any)?.result?.isError, undefined);
      assert.equal(submittedSyncJobs.length, 1);

      // Non-MemoryMcpError 500 error_description MUST be sanitized (zero internal path leak).
      failMemoryQuery = true;
      const errReqId = 'req_err_500_01';
      const errEnv = await sealMcpTunnelFrame(aesKey, {
        tunnelId: hs.tunnelId,
        reqId: errReqId,
        tsMs: NOW_MS,
        direction: 'req',
        payload: {
          requestId: errReqId,
          entryId: memConn.entryId,
          grantGeneration: memConn.grantGeneration,
          clientId: memConn.clientId,
          scope: 'memory:read',
          sub: 'sub_err',
          method: 'POST',
          body: {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'memory_recall', arguments: { query: 'test' } },
          },
        } satisfies McpTunnelRequestPayload,
      });
      const errRes = await fetch(`${base}/internal/mcp/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(errEnv),
      });
      const errOpened = await openMcpTunnelFrame<McpTunnelResponsePayload>(
        aesKey,
        (await errRes.json()) as McpTunnelEnvelope,
        { tunnelId: hs.tunnelId, reqId: errReqId, tsMs: NOW_MS, direction: 'res' },
      );
      assert.equal(errOpened.status, 500);
      assert.ok(!JSON.stringify(errOpened.body).includes('SECRET_INTERNAL_DB_PATH'));
      assert.equal((errOpened.body as any)?.error_description, 'Internal worker MCP error.');
      failMemoryQuery = false;
    } finally {
      await listener.close({ drainTimeoutMs: 50 });
    }

    // Same-lineage upgrade fires 'grant_updated' ONLY; lineage replacement & revocation fire their respective reasons.
    invalidations.length = 0;
    const upgradedSameLineage: ConnectorRegistrationEntry = {
      ...syncOnly,
      grantGeneration: syncOnly.grantGeneration + 1,
      lineageGeneration: syncOnly.lineageGeneration ?? syncOnly.grantGeneration,
      grantedScopes: ['conversation:sync', 'memory:read'],
      updatedAt: new Date(NOW_MS + 10_000).toISOString(),
    };
    store.replaceAll([upgradedSameLineage, memConn]);
    assert.deepEqual(invalidations, [{ entryId: syncOnly.entryId, reason: 'grant_updated' }]);

    invalidations.length = 0;
    const replacedLineage: ConnectorRegistrationEntry = {
      ...upgradedSameLineage,
      grantGeneration: upgradedSameLineage.grantGeneration + 1,
      lineageGeneration: upgradedSameLineage.grantGeneration + 1,
      updatedAt: new Date(NOW_MS + 20_000).toISOString(),
    };
    store.replaceAll([replacedLineage, memConn]);
    assert.deepEqual(invalidations, [{ entryId: syncOnly.entryId, reason: 'lineage_replaced' }]);

    invalidations.length = 0;
    store.replaceAll([{ ...replacedLineage, revokedAt: new Date(NOW_MS + 30_000).toISOString() }, memConn]);
    assert.deepEqual(invalidations, [{ entryId: syncOnly.entryId, reason: 'revoked' }]);

    // POST /api/connectors/oauth/approve enforces assertConnectorModuleGrantReady!
    const approveApp = express();
    approveApp.use(
      '/api/connectors',
      express.json({ limit: '2mb' }),
      createConfidentialConnectorsRouter({
        mcpOrigin: 'https://private-mcp.briand.app',
        nowMs: () => NOW_MS,
        getOwnerDid: () => ownerDid,
        getConnectorStore: () => store,
        getWorkspace: () => fakeWorkspace,
        buildWorkerEvidence: async () => ({ evidence: { role: 'worker' } as AttestationEvidenceBundle }),
      }),
    );
    approveApp.use(createLoopbackErrorHandler());
    const approveSrv = createHttpServer(approveApp);
    await new Promise<void>(r => approveSrv.listen(0, '127.0.0.1', () => r()));
    const approvePort = (approveSrv.address() as { port: number }).port;
    try {
      const notReadyRes = await fetch(`http://127.0.0.1:${approvePort}/api/connectors/oauth/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          transactionId: 'tx_mod_not_ready',
          clientId: 'dcr1_mod_not_ready',
          clientName: 'Tasks Client',
          requestedScopes: ['module:read'],
          grantedScopes: ['module:read'],
          allowedMemoryScopes: [],
          moduleAccess: { 'https://enbox.id/modules/tasks/v1': 'read' },
          approvalChallenge: randomBytes(32).toString('base64url'),
          mcpIngressPk: randomBytes(32).toString('base64url'),
        }),
      });
      assert.equal(notReadyRes.status, 403);
      assert.equal(store.getByClientId('dcr1_mod_not_ready'), undefined);
    } finally {
      await closeHttpServer(approveSrv);
    }

    // ConfidentialMcpDataStore breaks on repeating cursor, sends dateSort, and reads profile+links.
    let loopCalls = 0;
    const seenSorts: Array<string | undefined> = [];
    const dataStore = new ConfidentialMcpDataStore({
      ownerDid,
      getConnectorEntry: () => ({
        ...syncOnly,
        revokedAt: undefined,
        allowedMemoryScopes: ['fact', 'preference'],
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI],
      }),
      staging: new ConfidentialMcpRamStaging({ now: () => NOW_MS }),
      dwnBackend: {
        execute: async (op: BackgroundDataOperation): Promise<BackgroundDataResult> => {
          if (op.operation === 'query' && op.module === BRIAND_PRIVATE_PROTOCOL_URI && op.path === 'memory') {
            loopCalls += 1;
            seenSorts.push(op.dateSort);
            return {
              records: [
                {
                  id: `m_${loopCalls}`,
                  module: BRIAND_PRIVATE_PROTOCOL_URI,
                  path: 'memory',
                  data: { content: `Fact ${loopCalls}`, kind: 'fact', status: 'confirmed' },
                  dataCid: `cid_${loopCalls}`,
                  createdAt: new Date(NOW_MS).toISOString(),
                  updatedAt: new Date(NOW_MS).toISOString(),
                },
              ],
              cursor: { messageCid: 'repeating-cursor-cid' },
            };
          }
          if (op.operation === 'query' && op.module === PROFILE_PROTOCOL_URI && op.path === 'profile') {
            return {
              records: [
                {
                  id: 'prof_1',
                  module: PROFILE_PROTOCOL_URI,
                  path: 'profile',
                  contextId: 'ctx_prof_1',
                  data: { displayName: 'Alice Shim', bio: 'Private bio' },
                  dataCid: 'cid_prof',
                  createdAt: new Date(NOW_MS).toISOString(),
                  updatedAt: new Date(NOW_MS).toISOString(),
                },
              ],
            };
          }
          if (op.operation === 'query' && op.module === PROFILE_PROTOCOL_URI && op.path === 'profile/link') {
            assert.equal(op.parentContextId, 'ctx_prof_1');
            return {
              records: [
                {
                  id: 'link_1',
                  module: PROFILE_PROTOCOL_URI,
                  path: 'profile/link',
                  contextId: 'ctx_prof_1/link_1',
                  data: { title: 'Homepage', url: 'https://alice.example' },
                  dataCid: 'cid_link',
                  createdAt: new Date(NOW_MS).toISOString(),
                  updatedAt: new Date(NOW_MS).toISOString(),
                },
              ],
            };
          }
          return { records: [] };
        },
      },
    });
    const memPage = await dataStore.listMemoriesWithCoverage();
    assert.equal(loopCalls, 2);
    assert.equal(memPage.complete, false);
    assert.equal(seenSorts[0], 'createdDescending');
    const profile = await dataStore.readProfile();
    assert.equal(profile?.displayName, 'Alice Shim');
    assert.equal(profile?.links?.[0]?.url, 'https://alice.example/');

    // parseConnectorEntries rejects invalid array fields & 220 KiB pruning drops oldest revoked entries first.
    const parsed = parseConnectorEntries(
      [
        { ...syncOnly, grantedScopes: [123 as any] },
        { ...syncOnly, allowedMemoryScopes: ['ok', null as any] },
        { ...syncOnly, allowedProtocols: 'not-an-array' as any },
        syncOnly,
      ],
      ownerDid,
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.entryId, syncOnly.entryId);

    const bigDwn = createSharedInMemoryDwn();
    const bigConnectors: ConnectorRegistrationEntry[] = [
      { ...syncOnly, entryId: 'conn-active-keep', revokedAt: undefined, displayName: 'Active Keeper' },
    ];
    for (let i = 0; i < 400; i += 1) {
      bigConnectors.push({
        ...syncOnly,
        entryId: `conn-rev-${String(i).padStart(4, '0')}`,
        clientId: `client-${i}-${'x'.repeat(300)}`,
        displayName: `Revoked ${i}`,
        revokedAt: new Date(NOW_MS + i * 1_000).toISOString(),
        updatedAt: new Date(NOW_MS + i * 1_000).toISOString(),
      });
    }
    const bigSync = new ConfidentialDwnStateSync({
      ownerDid,
      dwnBackend: bigDwn.createBackend(),
      ledger,
      connectors: { list: () => bigConnectors, replaceAll: () => {} },
      nowMs: () => NOW_MS,
      hydrateRetryDelaysMs: [],
    });
    await bigSync.hydrate();
    await bigSync.commitConnectorsDraft(() => bigConnectors, 5_000);
    const savedCatalog = [...bigDwn.records.values()].find(r => r.tags?.key === 'briand-state:connectors:v1');
    assert.ok(savedCatalog);
    const savedVal = savedCatalog.data.value as { connectors: ConnectorRegistrationEntry[] };
    assert.ok(Buffer.byteLength(JSON.stringify(savedVal), 'utf8') <= 220 * 1024);
    assert.ok(savedVal.connectors.some(c => c.entryId === 'conn-active-keep'));
    assert.ok(!savedVal.connectors.some(c => c.entryId === 'conn-rev-0000'));
    assert.ok(savedVal.connectors.some(c => c.entryId === 'conn-rev-0399'));
    bigSync.dispose();
    ledger.close();
  });

  it('retries connector commits on Enbox outbox nested dwnReply.code=409 while failing fast on unrelated 503s', async () => {
    const ownerDid = 'did:dht:alice-outbox-409';
    const dwn = createSharedInMemoryDwn();
    let commitMode: 'nested-409' | 'plain-503' = 'nested-409';
    let commitCalls = 0;

    const baseBackend = dwn.createBackend();
    const outboxShapedBackend: Pick<ConfidentialDwnBackend, 'execute'> = {
      execute: async (op, assertActive, opts) => {
        if (op.operation === 'commit') {
          commitCalls += 1;
          if (commitMode === 'plain-503') {
            throw Object.assign(new Error('DWN unreachable'), { code: 'DWN_UNAVAILABLE', status: 503 });
          }
          try {
            return await baseBackend.execute(op, assertActive, opts);
          } catch (err) {
            if ((err as { status?: number }).status === 409) {
              // Exact shape thrown by `background-dwn/outbox.ts` when DWN returns 409 after send.
              throw Object.assign(new Error('DWN unavailable'), {
                code: 'DWN_UNAVAILABLE',
                status: 503,
                dwnReply: { code: 409, detail: 'Conflict' },
              });
            }
            throw err;
          }
        }
        return baseBackend.execute(op, assertActive, opts);
      },
    };

    const writerA = await createSyncedConnectorStore({ ownerDid, dwnBackend: outboxShapedBackend });
    try {
      // Seed connector A, then hydrate writerB so both writers start with A.
      await writerA.store.upsertOAuthConnector({
        clientId: 'dcr1_conn_a',
        clientName: 'Tool A',
        grantedScopes: ['memory:read'],
        allowedMemoryScopes: ['fact'],
      });
      const writerB = await createSyncedConnectorStore({ ownerDid, dwnBackend: outboxShapedBackend });
      try {
        assert.equal(writerB.store.list().length, 1);

        // Writer A commits C first, advancing the DWN dataCid behind writerB's back.
        await writerA.store.upsertOAuthConnector({
          clientId: 'dcr1_conn_c',
          clientName: 'Tool C',
          grantedScopes: ['memory:read'],
          allowedMemoryScopes: ['fact'],
        });

        // Writer B commits B -> hits nested dwnReply.code=409 on attempt 1 -> retries and merges A, B, C!
        const callsBeforeB = commitCalls;
        await writerB.store.upsertOAuthConnector({
          clientId: 'dcr1_conn_b',
          clientName: 'Tool B',
          grantedScopes: ['memory:read'],
          allowedMemoryScopes: ['fact'],
        });
        assert.equal(commitCalls - callsBeforeB, 2, 'nested 409 must trigger exactly one retry');
        const idsLocal = writerB.store
          .list()
          .map(c => c.clientId)
          .sort();
        assert.deepEqual(idsLocal, ['dcr1_conn_a', 'dcr1_conn_b', 'dcr1_conn_c']);

        // Fresh reader confirms A, B, and C are all durably persisted.
        const reader = await createSyncedConnectorStore({ ownerDid, dwnBackend: baseBackend });
        try {
          assert.deepEqual(
            reader.store
              .list()
              .map(c => c.clientId)
              .sort(),
            ['dcr1_conn_a', 'dcr1_conn_b', 'dcr1_conn_c'],
          );
        } finally {
          reader.dispose();
        }

        // Unrelated 503 (no dwnReply.code === 409) fails immediately without retrying and keeps local RAM intact.
        commitMode = 'plain-503';
        const callsBefore503 = commitCalls;
        await assert.rejects(
          () =>
            writerB.store.upsertOAuthConnector({
              clientId: 'dcr1_conn_fail',
              clientName: 'Should Fail',
              grantedScopes: ['memory:read'],
              allowedMemoryScopes: ['fact'],
            }),
          (err: unknown) => (err as { status?: number }).status === 503,
        );
        assert.equal(commitCalls - callsBefore503, 1, 'unrelated 503 must not retry as a conflict');
        assert.equal(writerB.store.list().length, 3);
      } finally {
        writerB.dispose();
      }
    } finally {
      writerA.dispose();
    }
  });

  it('defers ensureConnectorsReady() until after tunnel authentication succeeds', async () => {
    const ownerDid = 'did:dht:alice-post-auth-hydrate';
    const dwn = createSharedInMemoryDwn();
    const { store, dispose } = await createSyncedConnectorStore({ ownerDid, dwnBackend: dwn.createBackend() });
    const entry = await store.upsertOAuthConnector({
      clientId: 'dcr1_post_auth',
      clientName: 'Post Auth Client',
      grantedScopes: ['memory:read'],
      allowedMemoryScopes: ['fact'],
    });
    const workerKp = await generateX25519RawKeyPair();
    const ingressKp = await generateX25519RawKeyPair();
    const ingressNodeId = 'mi_0123456789abcdef01234567';
    let ensureCalls = 0;
    let connectorsReady = false;

    const listener = new ConfidentialMcpTunnelListener({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'sess-post-auth-hydrate',
      getOwnerDid: () => ownerDid,
      getWorkerPublicKey: () => workerKp.publicKeyBase64Url,
      getWorkerPrivateKey: () => workerKp.privateKey,
      buildWorkerEvidence: async () => ({ evidence: { role: 'worker' } as AttestationEvidenceBundle }),
      getConnectorStore: () => store,
      ensureConnectorsReady: async () => {
        ensureCalls += 1;
        return connectorsReady;
      },
      getDwnBackend: () => dwn.createBackend(),
      getWorkspace: () => ({}) as any,
      safety: ALLOW_SAFETY,
      verifyIngressAttestation: async () => ({ ok: true }),
      nowMs: () => NOW_MS,
    });
    const bound = await listener.start();
    const base = `http://127.0.0.1:${bound.port}`;
    try {
      // 1. Unknown/expired tunnelId gets 404 TUNNEL_NOT_FOUND without calling ensureConnectorsReady().
      const unknownRes = await fetch(`${base}/internal/mcp/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          tunnelId: 'tun_unknown_expired',
          reqId: 'req_unknown_0001',
          tsMs: NOW_MS,
          iv: encodeBase64Url(randomBytes(12)),
          ciphertext: encodeBase64Url(randomBytes(32)),
        }),
      });
      assert.equal(unknownRes.status, 404);
      assert.equal(((await unknownRes.json()) as { code: string }).code, 'TUNNEL_NOT_FOUND');
      assert.equal(ensureCalls, 0, 'unknown tunnelId must never trigger DWN hydration');

      // 2. Establish a real authenticated tunnel.
      const chal = (await (
        await fetch(`${base}/internal/mcp/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ingressNodeId }),
        })
      ).json()) as McpTunnelChallengeResponse;
      const ingressChallenge = randomBytes(32).toString('base64url');
      const hs = (await (
        await fetch(`${base}/internal/mcp/handshake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            challengeW: chal.challengeW,
            ingressNodeId,
            ingressChallenge,
            ingressEvidence: { role: 'mcp-ingress' },
            pkIngress: ingressKp.publicKeyBase64Url,
          }),
        })
      ).json()) as McpTunnelHandshakeResponse;
      const aesKey = await importMcpTunnelAesKey(
        await deriveMcpTunnelSessionKey({
          localPrivateKey: ingressKp.privateKey,
          peerPublicKey: workerKp.publicKeyBase64Url,
          ingressChallenge,
          challengeW: chal.challengeW,
          tunnelId: hs.tunnelId,
          workerSessionId: 'sess-post-auth-hydrate',
          ingressNodeId,
        }),
      );

      // 3. Invalid ciphertext on a real tunnel fails with 403 TUNNEL_AUTH_FAILED without calling ensureConnectorsReady().
      const badFrameRes = await fetch(`${base}/internal/mcp/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          tunnelId: hs.tunnelId,
          reqId: 'req_bad_auth_0001',
          tsMs: NOW_MS,
          iv: encodeBase64Url(randomBytes(12)),
          ciphertext: encodeBase64Url(randomBytes(32)),
        }),
      });
      assert.equal(badFrameRes.status, 403);
      assert.equal(((await badFrameRes.json()) as { code: string }).code, 'TUNNEL_AUTH_FAILED');
      assert.equal(ensureCalls, 0, 'unauthenticated frame must never trigger DWN hydration');

      // 4. Valid authenticated frame calls ensureConnectorsReady() -> 503 while unhydrated, 200 once ready!
      const sendPing = async (reqId: string) => {
        const frame = await sealMcpTunnelFrame(aesKey, {
          tunnelId: hs.tunnelId,
          reqId,
          tsMs: NOW_MS,
          direction: 'req',
          payload: {
            requestId: reqId,
            method: 'POST',
            entryId: entry.entryId,
            clientId: entry.clientId,
            grantGeneration: entry.grantGeneration,
            scope: 'memory:read',
            sub: 'sub_post_auth',
            body: { jsonrpc: '2.0', id: 1, method: 'ping', params: {} },
          } satisfies McpTunnelRequestPayload,
        });
        return fetch(`${base}/internal/mcp/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(frame),
        });
      };

      const unhydratedRes = await sendPing('req_auth_unhydrated_1');
      assert.equal(unhydratedRes.status, 503);
      assert.equal(((await unhydratedRes.json()) as { code: string }).code, 'WORKER_WAKING');
      assert.equal(ensureCalls, 1);

      connectorsReady = true;
      const readyRes = await sendPing('req_auth_ready_2');
      assert.equal(readyRes.status, 200);
      assert.equal(ensureCalls, 2);
      const env = (await readyRes.json()) as McpTunnelEnvelope;
      const reply = await openMcpTunnelFrame<McpTunnelResponsePayload>(aesKey, env, {
        tunnelId: hs.tunnelId,
        reqId: 'req_auth_ready_2',
        tsMs: NOW_MS,
        direction: 'res',
      });
      assert.equal(reply.status, 200);
    } finally {
      await listener.close();
      dispose();
    }
  });

  it('fails fast on unattended MCP writes (conversation_sync, app_build, auto-policy direct writes) while allowing memory_propose and staged record_prepare', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-conf-mcp-unattended-'));
    const fx = await createEnclaveCryptoFixture({ nowSec: NOW_SEC });
    const ownerDid = 'did:dht:alice-unattended-writes';
    const workspaceId = deriveConfidentialWorkspaceId(ownerDid);
    const kUser = new Uint8Array(32).fill(0x55);
    const keyId = await deriveUserKeyId(kUser);
    const eventsUri = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;
    const dwn = createSharedInMemoryDwn([eventsUri]);

    // Seed connector with all scopes + Events write access via real encrypted DWN state.
    const seedStore = await createSyncedConnectorStore({ ownerDid, dwnBackend: dwn.createBackend(), kUser });
    const entry = await seedStore.store.upsertOAuthConnector({
      clientId: 'dcr1_unattended_client',
      clientName: 'Unattended Client',
      grantedScopes: [
        'memory:read',
        'memory:propose',
        'session:read',
        'conversation:sync',
        'module:read',
        'module:prepare',
        'apps:manage',
      ],
      allowedMemoryScopes: ['*'],
      moduleAccess: { [eventsUri]: 'write' },
    });
    seedStore.dispose();

    const klKp = await generateX25519RawKeyPair();
    const relayKp = await generateX25519RawKeyPair();
    const ingressKp = await generateX25519RawKeyPair();
    const workerInstanceId = '9001001';
    const workerManifest = (
      await fx.buildEvidence({
        role: 'worker',
        sessionId: 'sess-wkr-unattended-writes',
        instanceId: workerInstanceId,
        pkW: ingressKp.publicKeyBase64Url,
        pkB: ingressKp.publicKeyBase64Url,
        challengeB: randomSessionChallenge(),
        rekorAgeSeconds: 60,
      })
    ).manifest;

    const klService = new KeyLockerService({
      zone: fx.gcpZone,
      role: 'active',
      nowMs: () => NOW_MS,
      verifier: {
        verify: async ({ evidence, expectedRole }) => ({
          ok: true,
          quoteHash: createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex'),
          verifiedRole: expectedRole,
          verifiedPkB: klKp.publicKeyBase64Url,
          verifiedKeyIds: ['cosign-1', 'cosign-2'],
          rekorIntegratedTimeSeconds: NOW_SEC - REKOR_COOLING_OFF_SECONDS - 10,
        }),
      },
      revocationChecker: {
        check: async () => ({ revoked: false }),
      },
    });
    await klService.putBundle(
      {
        ownerDid,
        keyId,
        kUser: encodeBase64Url(kUser),
        delegatedDwnSession: {
          delegatePortableDid: { uri: 'did:jwk:kl-unattended-delegate' },
          delegateGrants: buildKeyLockerPermissionScopes([
            BRIAND_PRIVATE_PROTOCOL_URI,
            PROFILE_PROTOCOL_URI,
            eventsUri,
          ]).map((scope, idx) => ({
            recordId: `kl-unattended-grant-${idx}`,
            encodedData: Buffer.from(
              JSON.stringify({ dateExpires: new Date(NOW_MS + 30 * 86_400_000).toISOString(), scope }),
              'utf8',
            ).toString('base64url'),
          })),
          scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI, eventsUri],
        },
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI, eventsUri],
        grantGeneration: 1,
        issuedAt: NOW_MS - 1_000,
        expiresAt: NOW_MS + 3_600_000,
        permittedWakeReasons: ['mcp'],
      },
      { interactiveDelegateDid: 'did:jwk:alice-interactive-unattended' },
    );
    const klSessionId = 'kl-unattended-writes';
    const klServer = createKeyLockerHttpServer(klService, {
      tdxAuth: {
        keyLockerSessionId: klSessionId,
        keyLockerPrivateKey: klKp.privateKey,
        keyLockerPublicKeyBase64Url: klKp.publicKeyBase64Url,
        verifyWorkerAuth: {
          verify: async ({ evidence, expectedRole }) => ({
            ok: true,
            quoteHash: createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex'),
            verifiedRole: expectedRole,
            verifiedPkB: klKp.publicKeyBase64Url,
          }),
        },
        generateSelfEvidence: async () => ({
          schemaVersion: 1,
          quote: encodeBase64Url(Buffer.from('kl-unattended-quote')),
          collateral: TEST_DUMMY_COLLATERAL,
          guestTimeSeconds: NOW_SEC,
          pkW: klKp.publicKeyBase64Url,
          sessionId: klSessionId,
          role: 'key-locker',
          manifest: workerManifest,
        }),
      },
    });
    const klAddr = await listenKeyLockerServer(klServer, { host: '127.0.0.1', port: 0 });
    const klBaseUrl = `http://${klAddr.host}:${klAddr.port}`;

    let worker: ConfidentialWorkerRuntime | undefined;
    let listener: ConfidentialMcpTunnelListener | undefined;
    let listenerPort = 0;

    try {
      const ws = makeFakeWsHarness();
      worker = new ConfidentialWorkerRuntime({
        sessionId: 'sess-wkr-unattended-writes',
        instanceId: workerInstanceId,
        zone: fx.gcpZone,
        relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-wkr-unattended-writes/worker',
        workDir: join(workDir, 'wkr'),
        manifest: workerManifest,
        quoteProvider: await makeTestQuoteProvider(fx, workerInstanceId),
        gcpPzid: { projectNumber: fx.gcpProject, zone: fx.gcpZone, instanceId: workerInstanceId },
        inferenceProvider: makeMockInference(),
        safety: ALLOW_SAFETY,
        dwnBackend: dwn.createBackend(),
        queueClient: {
          putCheckpoint: async () => ({ ok: true }),
          confirmCheckpoint: async () => ({ ok: true }),
          putResult: async () => ({ ok: true }),
          putError: async () => ({ ok: true }),
          postEvent: async () => ({ ok: true }),
          putWakeSchedule: async () => ({ ok: true }),
        },
        createKeyLockerClient: baseUrl => new KeyLockerClient({ baseUrl, allowLoopback: true, nowMs: () => NOW_MS }),
        webSocketCtor: ws.FakeWebSocket as any,
        nowMs: () => NOW_MS,
        mcpWakeDrainMs: 120_000,
        hardening: { requireTmpfs: false, requireMetadataBlocked: false, env: {} },
        onCredentialsActivated: async () => {
          listener = new ConfidentialMcpTunnelListener({
            host: '127.0.0.1',
            port: 0,
            sessionId: 'sess-wkr-unattended-writes',
            siteOrigin: 'https://private.briand.app',
            mcpOrigin: 'https://private-mcp.briand.app',
            production: true,
            getOwnerDid: () => worker?.getOwnerDid(),
            getWorkerPublicKey: () => worker?.getWorkerPublicKey(),
            getWorkerPrivateKey: () => worker?.getWorkerPrivateKey(),
            buildWorkerEvidence: (ch, pk) => worker!.buildWorkerEvidence(ch, pk),
            getConnectorStore: () => worker?.getConnectorStore(),
            ensureConnectorsReady: () => worker!.ensureConnectorsReady(),
            isUnattendedWake: () => worker?.isUnattendedWakeActive() ?? false,
            getDwnBackend: () => worker?.getDwnBackend(),
            getWorkspace: () => worker?.getWorkspace(),
            safety: ALLOW_SAFETY,
            verifyIngressAttestation: async () => ({ ok: true }),
            onMcpRequestStart: () => worker?.onMcpRequestStart(),
            onMcpAuthenticatedActivity: () => worker?.onMcpAuthenticatedActivity(),
            onMcpRequestEnd: () => worker?.onMcpRequestEnd(),
            nowMs: () => NOW_MS,
          });
          worker!.setMcpTunnelListener(listener);
          listenerPort = (await listener.start()).port;
        },
      });
      await worker.start();
      ws.open();
      ws.deliver({
        type: 'wake_start',
        v: 1,
        sessionId: 'sess-wkr-unattended-writes',
        workspaceId,
        wakeReason: 'mcp',
        wakeChallenge: randomSessionChallenge(),
        relayPkB: relayKp.publicKeyBase64Url,
      });
      await ws.waitForSent('worker_wake_attestation');
      ws.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-wkr-unattended-writes',
        workerProxyToken: 'wpt_unattended_writes_01234567',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 10_000_000,
        leaseExpiresAtMs: NOW_MS + 60_000,
        keyLockerUrl: klBaseUrl,
      });
      await waitUntil(() => Boolean(worker?.getOwnerDid() && listenerPort > 0));
      assert.equal(worker.isUnattendedWakeActive(), true);

      const base = `http://127.0.0.1:${listenerPort}`;
      const ingressNodeId = 'mi_0123456789abcdef98765432';
      const chal = (await (
        await fetch(`${base}/internal/mcp/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ingressNodeId }),
        })
      ).json()) as McpTunnelChallengeResponse;
      const ingressChallenge = randomBytes(32).toString('base64url');
      const hs = (await (
        await fetch(`${base}/internal/mcp/handshake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            challengeW: chal.challengeW,
            ingressNodeId,
            ingressChallenge,
            ingressEvidence: { role: 'mcp-ingress' },
            pkIngress: ingressKp.publicKeyBase64Url,
          }),
        })
      ).json()) as McpTunnelHandshakeResponse;
      const aesKey = await importMcpTunnelAesKey(
        await deriveMcpTunnelSessionKey({
          localPrivateKey: ingressKp.privateKey,
          peerPublicKey: worker.getWorkerPublicKey()!,
          ingressChallenge,
          challengeW: chal.challengeW,
          tunnelId: hs.tunnelId,
          workerSessionId: 'sess-wkr-unattended-writes',
          ingressNodeId,
        }),
      );

      let reqSeq = 0;
      const callTool = async (name: string, args: Record<string, unknown>) => {
        reqSeq += 1;
        const reqId = `req_unattended_${reqSeq}`;
        const frame = await sealMcpTunnelFrame(aesKey, {
          tunnelId: hs.tunnelId,
          reqId,
          tsMs: NOW_MS,
          direction: 'req',
          payload: {
            requestId: reqId,
            method: 'POST',
            entryId: entry.entryId,
            clientId: entry.clientId,
            grantGeneration: entry.grantGeneration,
            scope: entry.grantedScopes!.join(' '),
            sub: 'sub_unattended',
            body: { jsonrpc: '2.0', id: reqSeq, method: 'tools/call', params: { name, arguments: args } },
          } satisfies McpTunnelRequestPayload,
        });
        const res = await fetch(`${base}/internal/mcp/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(frame),
        });
        assert.equal(res.status, 200);
        const reply = await openMcpTunnelFrame<McpTunnelResponsePayload>(
          aesKey,
          (await res.json()) as McpTunnelEnvelope,
          {
            tunnelId: hs.tunnelId,
            reqId,
            tsMs: NOW_MS,
            direction: 'res',
          },
        );
        assert.equal(reply.status, 200);
        return (reply.body as { result: Record<string, unknown> }).result;
      };

      // 1. conversation_sync fails fast with clear private.briand.app guidance (no waiting_permission job!).
      const syncResult = await callTool('conversation_sync', {
        externalId: 'ext-unattended-1',
        title: 'Weekend planning',
        messages: [
          { role: 'user', content: 'Let us plan our Marin hike.' },
          { role: 'assistant', content: 'Sounds great!' },
        ],
      });
      assert.equal(syncResult.isError, true);
      assert.equal((syncResult.structuredContent as { error: string }).error, 'UNATTENDED_WAKE_READ_ONLY');
      assert.match((syncResult.structuredContent as { message: string }).message, /private\.briand\.app/);

      // 2. app_build fails fast with clear private.briand.app guidance (no waiting_permission job!).
      const buildResult = await callTool('app_build', {
        request: 'Build a simple event countdown dashboard.',
        modules: [eventsUri],
        idempotencyKey: 'app-unattended-1',
      });
      assert.equal(buildResult.isError, true);
      assert.equal((buildResult.structuredContent as { error: string }).error, 'UNATTENDED_WAKE_READ_ONLY');
      assert.match((buildResult.structuredContent as { message: string }).message, /private\.briand\.app/);
      assert.equal(
        worker.getWorkspace()!.coordinator.jobs.list(ownerDid, { limit: 20 }).length,
        0,
        'blocked conversation_sync / app_build must not enqueue waiting_permission jobs',
      );

      // 3. memory_propose (writes briand-private/v1/memory) STILL succeeds cleanly during unattended wake!
      const memResult = await callTool('memory_propose', {
        content: 'Alice prefers pour-over Ethiopian coffee in the morning.',
        kind: 'preference',
        category: 'preference',
        idempotencyKey: 'mem-unattended-1',
        evidence: [{ excerpt: 'User said they prefer pour-over Ethiopian coffee in the morning.' }],
      });
      assert.notEqual(memResult.isError, true);
      await waitUntil(() =>
        [...dwn.records.values()].some(
          r =>
            r.module === BRIAND_PRIVATE_PROTOCOL_URI &&
            r.path === 'memory' &&
            String(r.data.content).includes('pour-over Ethiopian coffee'),
        ),
      );

      // 4. Staged record_prepare (writes briand-private/v1/review) STILL succeeds cleanly during unattended wake!
      const stagedResult = await callTool('record_prepare', {
        idempotencyKey: 'rec-staged-unattended-1',
        sourceText: 'We discussed dinner with Alex on Jan 16 at 7pm London time.',
        items: [
          {
            protocol: eventsUri,
            path: 'event',
            data: { title: 'Dinner with Alex', startsAt: '2026-01-16T19:00:00Z', timeZone: 'Europe/London' },
          },
        ],
      });
      assert.notEqual(stagedResult.isError, true);
      const stagedJobId = (stagedResult.structuredContent as { jobId: string }).jobId;
      await waitUntil(
        () => worker!.getWorkspace()!.coordinator.jobs.get(ownerDid, stagedJobId).status === 'waiting_review',
      );
      assert.ok(
        [...dwn.records.values()].some(r => r.module === BRIAND_PRIVATE_PROTOCOL_URI && r.path === 'review'),
        'staged record_prepare must persist review record in DWN during unattended wake',
      );

      // 5. Direct / auto-policy record_prepare write hitting UNATTENDED_WRITE_FORBIDDEN fails cleanly (NOT waiting_permission!).
      const directResult = await callTool('record_prepare', {
        idempotencyKey: 'rec-direct-unattended-1',
        sourceText: 'Save this event: Dentist checkup on 2026-02-10 at 10:00 UTC.',
        items: [
          {
            protocol: eventsUri,
            path: 'event',
            data: { title: 'Dentist checkup', startsAt: '2026-02-10T10:00:00Z', timeZone: 'UTC' },
          },
        ],
      });
      assert.notEqual(directResult.isError, true);
      const directJobId = (directResult.structuredContent as { jobId: string }).jobId;
      await waitUntil(() => worker!.getWorkspace()!.coordinator.jobs.get(ownerDid, directJobId).status === 'failed');
      const directJob = worker.getWorkspace()!.coordinator.jobs.get(ownerDid, directJobId);
      assert.equal(directJob.status, 'failed');
      assert.equal(directJob.error?.code, 'UNATTENDED_WAKE_READ_ONLY');
      assert.equal(directJob.error?.retryable, false);
      assert.match(directJob.error?.message ?? '', /private\.briand\.app/);
      assert.ok(
        worker
          .getWorkspace()!
          .coordinator.jobs.list(ownerDid, { limit: 20 })
          .every(j => j.status !== 'waiting_permission'),
        'no unattended MCP write may hang in waiting_permission',
      );
    } finally {
      await listener?.close();
      if (worker) await worker.initiateShutdown('explicit_stop').catch(() => {});
      await closeHttpServer(klServer);
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

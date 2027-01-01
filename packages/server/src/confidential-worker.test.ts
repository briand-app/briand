import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildKeyLockerPermissionScopes } from '@briand/shared/key-locker-scope';
import { KeyLockerClient } from '../../key-locker/src/client.js';
import { createKeyLockerHttpServer, listenKeyLockerServer } from '../../key-locker/src/server.js';
import { KeyLockerService } from '../../key-locker/src/service.js';
import { KEY_LOCKER_COOLING_OFF_SECONDS, deriveConfidentialWorkspaceId } from '../../key-locker/src/types.js';
import {
  clearIntelPcsCollateralCache,
  fetchIntelPcsCollateralForQuote,
  parseTdxQuotePckInfo,
} from './confidential-pcs-collateral.js';
import {
  ConfigfsTsmQuoteProvider,
  SoftwareFixtureQuoteProvider,
  UnixSocketTsmQuoteProvider,
  checkClockSanity,
  enforceGuestHardeningChecks,
  randomSessionChallenge,
  trimTdxQuoteZeroPadding,
} from './confidential-attestation-provider.js';
import {
  assertCredentialFreeCheckpoint,
  computeReportDataCommitment,
  createConfidentialChannel,
  decodeBase64Url,
  decryptQueueEnvelope,
  deriveUserKeyId,
  encodeBase64Url,
  encryptQueueEnvelope,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  sha256Hex,
} from './confidential-channel.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  ConfidentialSecurityError,
  OPEN_TAB_IDLE_DEFAULT_MS,
  OPEN_TAB_IDLE_MAX_MS,
  OPEN_TAB_IDLE_MIN_MS,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  TABS_CLOSED_DRAIN_MS,
  type AuditEvent,
  type CheckpointOutboxState,
  type ConfidentialChannelBinding,
  type ConfidentialQueueClient,
  type ConfidentialSessionCredentials,
  type DeviceJoinProof,
  type RelayToWorkerMessage,
  type ShutdownReason,
  type SignedReleaseManifest,
  type WorkerToRelayMessage,
} from './confidential-contracts.js';
import express from 'express';
import type { Enbox } from '@enbox/api';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import {
  cosignReleaseManifest,
  serializeReleaseManifestPayload,
  signReleaseManifest,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
} from '@briand/shared/confidential-attestation';
import {
  computeC2spKeyHint,
  encodeSpkiDerToRekorPemBase64,
  serializeRekorSetPayload,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type RekorTransparencyProof,
} from '@briand/shared/rekor-proof';
import { createBackgroundRouter } from './background-routes.js';
import type { InferenceProvider } from './inference.js';
import { mountSpeechRoutes } from './app/speech-routes.js';
import { SpeechSynthesisError } from './speech-synthesis.js';
import { SpeechTranscriptionError } from './speech-transcription.js';
import { requiredFileAccess } from './capture/policy-helpers.js';
import { executeCodeLocally } from './code-sandbox.js';
import { EntitlementError, TurnError, type OwnerAuth } from './http-error.js';
import {
  LOOPBACK_SECRET_HEADER,
  LazyTinfoilSuite,
  applyRelayReadyToWorkerConfig,
  buildTinfoilTransportOptions,
  createBoundConfidentialDwnBackend,
  createLoopbackAuth,
  createLoopbackErrorHandler,
  createLoopbackSecretMiddleware,
  loadSignedReleaseManifest,
  normalizeLoopbackRpcPath,
  readLoopbackBinaryRpcResponse,
} from './confidential-worker-main.js';
import { ConfidentialBraveWebSearch, MAX_SEARCHES } from './confidential-web-search.js';
import { InferenceToolError } from './inference.js';
import { ConfidentialWorkerCoordinator } from './confidential-worker-coordinator.js';
import { BackgroundWorkspace } from './workspace/index.js';
import { normalizeProxyUrl, resolveApprovedProxyPath } from './inference/tinfoil-config.js';
import {
  assertOpaqueRelayUrl,
  buildWorkerRelaySubprotocols,
  ConfidentialRelayClient,
  type WebSocketLike,
} from './confidential-relay-client.js';
import {
  ConfidentialWorkerRuntime,
  MAX_EVENT_SUMMARY_BYTES,
  RPC_CHUNK_PLAINTEXT_BYTES,
  computeDeviceJoinKUserProof,
  createRamBackgroundDwnBackend,
  type ConfidentialDwnBackend,
  type DwnRevocationCheckResult,
  type DwnStateProbeResult,
} from './confidential-worker-runtime.js';

const BUILD_TIME = 1_766_700_000;
const NOW_SEC = BUILD_TIME + 3_600;
const NOW_MS = NOW_SEC * 1000;

/** Matches `@briand/shared/confidential-attestation` (#11) verbatim. */
const TEST_MANIFEST: SignedReleaseManifest = {
  payload: {
    schemaVersion: 1,
    releaseId: 'rel-test-001',
    channel: 'private-dev',
    imageBuildTimeSeconds: BUILD_TIME,
    expiresAtSeconds: BUILD_TIME + 86_400 * 30,
    measurements: {
      mrTd: '11'.repeat(48),
      expectedCmdline: 'console=null panic=1',
      expectedDmVerityRootHash: 'ff'.repeat(32),
      allowedMrOwners: ['22'.repeat(48)],
      allowedGcpZones: ['us-central1-a'],
    },
    tdAttributesPolicy: {
      requireDebugOff: true,
      requirePerfmonOff: true,
      requireSeptVeDisable: true,
      rejectMigratable: true,
    },
    trustRootsSha256: 'ee'.repeat(32),
    secureBootMode: 'off',
    buildFingerprint: 'deadbeef0001',
  },
  keyId: 'test-manifest-key',
  signature: 'AAAA',
};

const STRICT_WORKER_KEYS: Record<WorkerToRelayMessage['type'], string[]> = {
  worker_hello: ['type', 'v', 'sessionId', 'instanceId', 'zone', 'imageBuildSha', 'pkW', 'guestTimeMs'],
  worker_attestation: ['type', 'v', 'sessionId', 'deviceId', 'pkW', 'quoteHash', 'evidence'],
  worker_wake_attestation: ['type', 'v', 'sessionId', 'pkW', 'quoteHash', 'evidence'],
  ciphertext_frame: ['type', 'v', 'sessionId', 'deviceId', 'frame'],
  worker_status: ['type', 'v', 'sessionId', 'state', 'activeJobs', 'connectedDevices'],
  worker_drain_complete: ['type', 'v', 'sessionId'],
  ping: ['type', 'v', 'ts'],
  pong: ['type', 'v', 'ts'],
};

function assertExactWorkerEnvelope(msg: WorkerToRelayMessage): void {
  assert.equal(msg.v, 1);
  const allowed = new Set(STRICT_WORKER_KEYS[msg.type]);
  for (const key of Object.keys(msg)) {
    assert.ok(allowed.has(key), `unexpected key "${key}" in ${msg.type}`);
  }
}

function makeFakeWsHarness() {
  const sent: WorkerToRelayMessage[] = [];
  const upgradeHeaders: Array<Record<string, string> | undefined> = [];
  const upgradeProtocols: Array<string[] | undefined> = [];
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const socket: WebSocketLike = {
    readyState: 0,
    send(data: string) {
      const parsed = JSON.parse(data) as WorkerToRelayMessage;
      assertExactWorkerEnvelope(parsed);
      sent.push(parsed);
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
    constructor(_url: string, opts?: string | string[] | { headers?: Record<string, string> }) {
      upgradeProtocols.push(Array.isArray(opts) ? opts : undefined);
      upgradeHeaders.push(opts && typeof opts === 'object' && !Array.isArray(opts) ? opts.headers : undefined);
      return socket as unknown as FakeWebSocket;
    }
  }
  const open = () => {
    (socket as { readyState: number }).readyState = 1;
    for (const cb of listeners.open ?? []) cb({});
  };
  const deliver = (msg: RelayToWorkerMessage | Record<string, unknown>) => {
    for (const cb of listeners.message ?? []) cb({ data: JSON.stringify(msg) });
  };
  const waitForSent = async <T extends WorkerToRelayMessage['type']>(
    type: T,
    minCount = 1,
  ): Promise<Extract<WorkerToRelayMessage, { type: T }>> => {
    for (let i = 0; i < 300; i++) {
      const matches = sent.filter(m => m.type === type);
      if (matches.length >= minCount) return matches[matches.length - 1] as Extract<WorkerToRelayMessage, { type: T }>;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for sent message "${type}" (saw: ${sent.map(m => m.type).join(',')})`);
  };
  return { FakeWebSocket, sent, upgradeHeaders, upgradeProtocols, open, deliver, waitForSent };
}

function makeMockInference(reply = 'Private reply OK'): InferenceProvider {
  const model = 'tinfoil/test-model';
  return {
    model,
    models: { chat: model, catalog: model, appPlanning: model, appCode: model, webSearch: model },
    async run() {
      return {
        content: reply,
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        model,
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
      };
    },
    async generate() {
      return {
        content: reply,
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        finishReason: 'stop',
        model,
      };
    },
  };
}

function makeMockDwn(overrides: Partial<ConfidentialDwnBackend> = {}): ConfidentialDwnBackend {
  return {
    async initializeSession() {},
    async verifyDeviceDelegate(): Promise<DwnRevocationCheckResult> {
      return { valid: true };
    },
    async execute(op) {
      if (op.operation === 'status') return { ready: true, modules: ['https://briand.app/modules/briand-private/v1'] };
      return { records: [] };
    },
    async probeRecordVersion(): Promise<DwnStateProbeResult> {
      return { status: 'missing' };
    },
    async zeroize() {},
    ...overrides,
  };
}

async function performBrowserHandshake(
  harness: ReturnType<typeof makeFakeWsHarness>,
  sessionId: string,
  deviceId: string,
  isInitial: boolean,
  clientTimeMs = NOW_MS,
) {
  const browserKeys = await generateX25519RawKeyPair();
  const challengeB = randomSessionChallenge();
  const prevCount = harness.sent.filter(m => m.type === 'worker_attestation').length;
  harness.deliver({
    type: isInitial ? 'browser_hello' : 'browser_join',
    v: 1,
    sessionId,
    deviceId,
    challengeB,
    pkB: browserKeys.publicKeyBase64Url,
    clientTimeMs,
  });
  const attMsg = await harness.waitForSent('worker_attestation', prevCount + 1);
  assert.equal(attMsg.deviceId, deviceId);
  const quoteBytes = decodeBase64Url(attMsg.evidence.quote);
  const quoteHash = sha256Hex(quoteBytes);
  assert.equal(attMsg.quoteHash, quoteHash);
  const expectedReportData = await computeReportDataCommitment({
    challengeB,
    pkW: attMsg.pkW,
    pkB: browserKeys.publicKeyBase64Url,
    sessionId,
    role: 'worker',
  });
  assert.deepEqual(quoteBytes.subarray(48 + 520, 48 + 520 + 64), expectedReportData);

  const binding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId,
    quoteHash,
    challengeB,
    pkB: browserKeys.publicKeyBase64Url,
    pkW: attMsg.pkW,
    role: 'browser',
    peerRole: 'worker',
  };
  const channel = await createConfidentialChannel({
    binding,
    localPrivateKey: browserKeys.privateKey,
    isInitiator: true,
  });
  return { browserKeys, challengeB, binding, channel, attMsg };
}

describe('Confidential channel, queue envelopes & attestation provider', () => {
  it('enforces monotonic sequence numbers, direction tags, and rejects replayed/swapped frames', async () => {
    const b = await generateX25519RawKeyPair();
    const w = await generateX25519RawKeyPair();
    const baseBinding = {
      version: 1 as const,
      sessionId: 'sess-chan-0001',
      quoteHash: 'ab'.repeat(32),
      challengeB: randomSessionChallenge(),
      pkB: b.publicKeyBase64Url,
      pkW: w.publicKeyBase64Url,
    };
    const browserChan = await createConfidentialChannel({
      binding: { ...baseBinding, role: 'browser', peerRole: 'worker' },
      localPrivateKey: b.privateKey,
      isInitiator: true,
    });
    const workerChan = await createConfidentialChannel({
      binding: { ...baseBinding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: w.privateKey,
      isInitiator: false,
    });

    const f0 = await browserChan.sealFrame('hello', { marker: 'SECRET_CANARY_1' });
    const f1 = await browserChan.sealFrame('next', { marker: 'SECRET_CANARY_2' });
    assert.equal(f0.direction, 'i2r');
    assert.equal(f0.seq, 0);
    assert.equal(f1.seq, 1);

    await assert.rejects(() => workerChan.openFrame(f1));
    assert.deepEqual(await workerChan.openFrame(f0), { type: 'hello', seq: 0, payload: { marker: 'SECRET_CANARY_1' } });
    await assert.rejects(() => workerChan.openFrame(f0));
    await assert.rejects(() => workerChan.openFrame({ ...f1, direction: 'r2i' }));
    assert.deepEqual(await workerChan.openFrame(f1), { type: 'next', seq: 1, payload: { marker: 'SECRET_CANARY_2' } });
    workerChan.zeroize();
    await assert.rejects(() => workerChan.sealFrame('x', {}));
  });

  it('binds K_user queue envelopes with opaque workspace AAD and rejects swapped fields or stale keyId', async () => {
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const params = {
      workspace: 'ws_opaque_0123456789abcdef',
      jobId: 'job-123',
      keyId,
      field: 'checkpoint_ct' as const,
      direction: 'worker_to_queue' as const,
      version: QUEUE_ENVELOPE_VERSION,
    };
    const env = await encryptQueueEnvelope(kUser, params, { operationId: 'op-1', recordId: 'rec-1' });
    assert.deepEqual(await decryptQueueEnvelope(kUser, env, params), { operationId: 'op-1', recordId: 'rec-1' });
    await assert.rejects(() => decryptQueueEnvelope(kUser, env, { ...params, field: 'result' }));
    const otherKey = crypto.getRandomValues(new Uint8Array(32));
    const otherKeyId = await deriveUserKeyId(otherKey);
    await assert.rejects(
      () => decryptQueueEnvelope(otherKey, env, { ...params, keyId: otherKeyId }),
      err => err instanceof QueueKeyMismatchError && err.code === 'KEY_ID_MISMATCH',
    );
    assert.throws(() => assertCredentialFreeCheckpoint({ ok: true, delegatePortableDid: { uri: 'did:jwk:x' } }), {
      code: 'CHECKPOINT_CONTAINS_CREDENTIALS',
    });
    assert.throws(() => assertCredentialFreeCheckpoint({ ok: true, nested: { kUser: 'abc' } }), {
      code: 'CHECKPOINT_CONTAINS_CREDENTIALS',
    });
    assertCredentialFreeCheckpoint({ operationId: 'op-1', recordId: 'rec-1', expectedDataCid: null });
  });

  it('enforces clock sanity bounds, blocks SoftwareFixtureQuoteProvider in prod, and reads configfs-tsm', async () => {
    assert.equal(
      checkClockSanity({
        guestTimeSeconds: NOW_SEC,
        browserTimeSeconds: NOW_SEC + 120,
        imageBuildTimeSeconds: BUILD_TIME,
      }).ok,
      true,
    );
    const beforeBuild = checkClockSanity({
      guestTimeSeconds: BUILD_TIME - 1,
      browserTimeSeconds: BUILD_TIME - 1,
      imageBuildTimeSeconds: BUILD_TIME,
    });
    assert.equal(beforeBuild.ok, false);
    if (!beforeBuild.ok) assert.equal(beforeBuild.code, 'BROWSER_CLOCK_BEFORE_IMAGE_BUILD');

    const skewed = checkClockSanity({
      guestTimeSeconds: NOW_SEC - 700,
      browserTimeSeconds: NOW_SEC,
      imageBuildTimeSeconds: BUILD_TIME,
      maxSkewSeconds: 600,
    });
    assert.equal(skewed.ok, false);
    if (!skewed.ok) {
      assert.equal(skewed.code, 'CLOCK_SKEW_EXCEEDED');
      assert.match(skewed.userMessage, /check your device time/i);
    }

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.throws(() => new SoftwareFixtureQuoteProvider({ allowTestFixture: true }), {
        code: 'FIXTURE_PROVIDER_FORBIDDEN',
      });
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }

    const tsmDir = await mkdtemp(join(tmpdir(), 'briand-tsm-'));
    try {
      const provider = new ConfigfsTsmQuoteProvider({
        tsmReportDir: tsmDir,
        ccelDataPath: join(tsmDir, 'missing-ccel'),
        ccelTablePath: join(tsmDir, 'missing-ccel-tbl'),
        loadCollateral: async () => ({
          pckCrlIssuerChain: '',
          rootCaCrl: '',
          pckCrl: '',
          tcbInfoIssuerChain: '',
          tcbInfo: '{}',
          tcbInfoSignature: '',
          qeIdentityIssuerChain: '',
          qeIdentity: '{}',
          qeIdentitySignature: '',
        }),
      });
      const missingProvider = new ConfigfsTsmQuoteProvider({
        tsmReportDir: join(tsmDir, 'does-not-exist'),
        loadCollateral: async () => {
          throw new Error('should not load collateral');
        },
      });
      await assert.rejects(() => missingProvider.getQuote(new Uint8Array(64)), { code: 'TSM_UNAVAILABLE' });
      await assert.rejects(() => provider.getQuote(new Uint8Array(32)), { code: 'INVALID_REPORT_DATA' });

      const fakeReport = join(tsmDir, 'report-0');
      const fakeCcel = join(tsmDir, 'ccel-data');
      await mkdir(fakeReport, { recursive: true });
      await writeFile(join(fakeReport, 'generation'), '7\n');
      await writeFile(join(fakeReport, 'outblob'), Buffer.from('HARDWARE_TDX_QUOTE_BYTES'));
      await writeFile(fakeCcel, Buffer.from('CCEL_BYTES'));
      const happyProvider = new ConfigfsTsmQuoteProvider({
        tsmReportDir: tsmDir,
        ccelDataPath: fakeCcel,
        ccelTablePath: join(tsmDir, 'missing-ccel-tbl'),
        createReportDir: () => fakeReport,
        loadCollateral: async () => ({
          pckCrlIssuerChain: '',
          rootCaCrl: '',
          pckCrl: '',
          tcbInfoIssuerChain: '',
          tcbInfo: '{}',
          tcbInfoSignature: '',
          qeIdentityIssuerChain: '',
          qeIdentity: '{}',
          qeIdentitySignature: '',
        }),
      });
      const hwRes = await happyProvider.getQuote(new Uint8Array(64).fill(0x42));
      assert.equal(hwRes.isHardwareBacked, true);
      assert.equal(hwRes.source, 'configfs-tsm');
      assert.equal(Buffer.from(hwRes.quote).toString('utf8'), 'HARDWARE_TDX_QUOTE_BYTES');
      assert.equal(Buffer.from(hwRes.ccel!).toString('utf8'), 'CCEL_BYTES');

      // Zero-padded 8000 B GCP C3 TDX v4 quote trims cleanly; non-zero trailing garbage fails closed.
      const padded = Buffer.alloc(8000);
      padded.writeUInt16LE(4, 0);
      padded.writeUInt16LE(2, 2);
      padded.writeUInt32LE(0x81, 4);
      padded.writeUInt32LE(4299, 48 + 584);
      assert.equal(trimTdxQuoteZeroPadding(padded).byteLength, 4935);
      await writeFile(join(fakeReport, 'outblob'), padded);
      const trimmedRes = await happyProvider.getQuote(new Uint8Array(64).fill(0x42));
      assert.equal(trimmedRes.quote.byteLength, 4935);
      padded[5000] = 0x01;
      assert.throws(() => trimTdxQuoteZeroPadding(padded), { code: 'INVALID_QUOTE_PADDING' });
    } finally {
      await rm(tsmDir, { recursive: true, force: true });
    }
  });

  it('rejects non-tmpfs workDir, unblocked metadata server, forbidden env keys, and non-opaque relay URLs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-hard-'));
    try {
      await assert.rejects(
        () =>
          enforceGuestHardeningChecks({
            workDir: dir,
            env: { OPENROUTER_API_KEY: 'sk-leak' },
            readMounts: () => `tmpfs ${dir} tmpfs rw 0 0\n`,
            probeMetadata: async () => false,
          }),
        { code: 'FORBIDDEN_GUEST_ENV' },
      );
      await assert.rejects(
        () =>
          enforceGuestHardeningChecks({
            workDir: dir,
            env: {},
            readMounts: () => `/dev/sda1 / ext4 rw 0 0\n`,
            probeMetadata: async () => false,
          }),
        { code: 'NON_TMPFS_WORKDIR' },
      );
      await assert.rejects(
        () =>
          enforceGuestHardeningChecks({
            workDir: dir,
            env: {},
            readMounts: () => `tmpfs ${dir} tmpfs rw 0 0\n`,
            probeMetadata: async () => true,
          }),
        { code: 'METADATA_NOT_BLOCKED' },
      );
      await enforceGuestHardeningChecks({
        workDir: dir,
        env: {},
        readMounts: () => `tmpfs ${dir} tmpfs rw 0 0\n`,
        probeMetadata: async () => false,
      });

      assert.throws(() => assertOpaqueRelayUrl('wss://private-api.briand.app/v1/sessions/s1?ownerDid=did:dht:x'), {
        code: 'SENSITIVE_RELAY_URL',
      });
      assert.throws(() => assertOpaqueRelayUrl('ws://private-api.briand.app/v1/sessions/s1'), {
        code: 'INSECURE_RELAY_URL',
      });
      assertOpaqueRelayUrl('wss://private-api.briand.app/v1/sessions/sess-opaque-123/worker');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ConfidentialWorkerRuntime (v:1 relay wire contract, revocation, crash reconciliation & watchdogs)', () => {
  it('completes relay_ready, handshake, channel confirm, credentials seal, live revocation checks, and clean logs', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-cw-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const audits: AuditEvent[] = [];
    const ownerDid = 'did:dht:alice000001';
    const workspaceId = 'ws_alice_opaque_0001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const sensitiveMarker = 'CANARY_PRIVATE_NOTE_ZXQ991';
    let secondDeviceAllowed = true;
    let dwnReachable = true;

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-worker-0001',
      instanceId: 'bw-0123456789abcdef',
      zone: 'us-central1-a',
      imageBuildSha: 'abcdef123456',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-worker-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate(proof: DeviceJoinProof) {
          if (!dwnReachable) throw new Error('DWN timeout');
          if (!secondDeviceAllowed || proof.delegateDid === 'did:jwk:revoked') {
            return { valid: false, reason: 'revoked' };
          }
          return { valid: true };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: {
        env: {},
        readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`,
        probeMetadata: async () => false,
      },
      onAudit: e => audits.push(e),
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      const hello = await harness.waitForSent('worker_hello');
      assert.equal(hello.instanceId, 'bw-0123456789abcdef');
      assert.equal(hello.zone, 'us-central1-a');

      // Receive `relay_ready` with RAM-only `workerProxyToken`.
      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-worker-0001',
        workerProxyToken: 'bpt_test_token_1234',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 60_000,
      });
      await harness.waitForSent('worker_status');
      assert.equal(runtime.getWorkerProxyToken(), 'bpt_test_token_1234');

      // Unknown extra field on relay message MUST be dropped.
      harness.deliver({
        type: 'ping',
        v: 1,
        ts: NOW_MS,
        ownerDid: 'did:dht:attacker',
        tinfoilEndpoint: 'https://evil.example',
      });
      assert.ok(audits.some(a => a.event === 'relay_rejected_message'));

      // Valid ping gets exact v:1 pong.
      harness.deliver({ type: 'ping', v: 1, ts: NOW_MS });
      const pong = await harness.waitForSent('pong');
      assert.equal(pong.ts, NOW_MS);

      // Device 1 handshake + channel confirm + seal credentials.
      const dev1 = await performBrowserHandshake(harness, 'sess-worker-0001', 'dev-tab-0001', true);
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-worker-0001',
        deviceId: 'dev-tab-0001',
        frame: await dev1.channel.sealFrame('confirm', { tag: await dev1.channel.confirmTag() }),
      });
      const confirmResp = await harness.waitForSent('ciphertext_frame', 1);
      const confirmOpened = await dev1.channel.openFrame<{ tag: string }>(confirmResp.frame);
      assert.equal(confirmOpened.type, 'confirm_ok');
      assert.equal(await dev1.channel.verifyConfirmTag(confirmOpened.payload.tag), true);

      const creds: ConfidentialSessionCredentials = {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:tab1' }, delegateMarker: sensitiveMarker },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      };
      const sealed = await sealWorkerCredentials(dev1.binding, dev1.binding.pkW, creds);
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-worker-0001',
        deviceId: 'dev-tab-0001',
        frame: await dev1.channel.sealFrame('seal_credentials', sealed),
      });
      const readyMsg = await harness.waitForSent('ciphertext_frame', 2);
      const readyOpened = await dev1.channel.openFrame<{ ok: boolean; keyId: string; workspaceId: string }>(
        readyMsg.frame,
      );
      assert.equal(readyOpened.type, 'credentials_ready');
      assert.equal(readyOpened.payload.keyId, keyId);
      assert.equal(readyOpened.payload.workspaceId, workspaceId);
      assert.equal(runtime.getOwnerDid(), ownerDid);
      assert.equal(runtime.getWorkspaceId(), workspaceId);

      // Second device (valid delegate) joins cleanly.
      const dev2 = await performBrowserHandshake(harness, 'sess-worker-0001', 'dev-tab-0002', false);
      const prevFrames = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-worker-0001',
        deviceId: 'dev-tab-0002',
        frame: await dev2.channel.sealFrame('device_join', {
          deviceId: 'dev-tab-0002',
          ownerDid,
          delegateDid: 'did:jwk:valid-device-2',
          delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:valid-device-2' }, ok: true },
          allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
          peerTimeSeconds: NOW_SEC,
          keyId,
          kUserProof: await computeDeviceJoinKUserProof(kUser, {
            sessionId: 'sess-worker-0001',
            deviceId: 'dev-tab-0002',
            challengeB: dev2.binding.challengeB,
            pkB: dev2.binding.pkB,
            pkW: dev2.binding.pkW,
            delegateDid: 'did:jwk:valid-device-2',
          }),
        }),
      });
      const joinResp = await harness.waitForSent('ciphertext_frame', prevFrames + 1);
      assert.equal((await dev2.channel.openFrame(joinResp.frame)).type, 'join_accepted');

      // Revoked second device MUST fail closed!
      secondDeviceAllowed = false;
      const dev3 = await performBrowserHandshake(harness, 'sess-worker-0001', 'dev-tab-0003', false);
      const prevFrames3 = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-worker-0001',
        deviceId: 'dev-tab-0003',
        frame: await dev3.channel.sealFrame('device_join', {
          deviceId: 'dev-tab-0003',
          ownerDid,
          delegateDid: 'did:jwk:revoked',
          delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:revoked' } },
          allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
          peerTimeSeconds: NOW_SEC,
          keyId,
          kUserProof: await computeDeviceJoinKUserProof(kUser, {
            sessionId: 'sess-worker-0001',
            deviceId: 'dev-tab-0003',
            challengeB: dev3.binding.challengeB,
            pkB: dev3.binding.pkB,
            pkW: dev3.binding.pkW,
            delegateDid: 'did:jwk:revoked',
          }),
        }),
      });
      const revokedResp = await harness.waitForSent('ciphertext_frame', prevFrames3 + 1);
      const revokedOpened = await dev3.channel.openFrame<{ code: string }>(revokedResp.frame);
      assert.equal(revokedOpened.type, 'join_rejected');
      assert.equal(revokedOpened.payload.code, 'DEVICE_REVOKED');

      // Unreachable DWN on join MUST fail closed!
      secondDeviceAllowed = true;
      dwnReachable = false;
      const dev4 = await performBrowserHandshake(harness, 'sess-worker-0001', 'dev-tab-0004', false);
      const prevFrames4 = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-worker-0001',
        deviceId: 'dev-tab-0004',
        frame: await dev4.channel.sealFrame('device_join', {
          deviceId: 'dev-tab-0004',
          ownerDid,
          delegateDid: 'did:jwk:valid-device-4',
          delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:valid-device-4' } },
          allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
          peerTimeSeconds: NOW_SEC,
          keyId,
          kUserProof: await computeDeviceJoinKUserProof(kUser, {
            sessionId: 'sess-worker-0001',
            deviceId: 'dev-tab-0004',
            challengeB: dev4.binding.challengeB,
            pkB: dev4.binding.pkB,
            pkW: dev4.binding.pkW,
            delegateDid: 'did:jwk:valid-device-4',
          }),
        }),
      });
      const unreachResp = await harness.waitForSent('ciphertext_frame', prevFrames4 + 1);
      const unreachOpened = await dev4.channel.openFrame<{ code: string }>(unreachResp.frame);
      assert.equal(unreachOpened.type, 'join_rejected');
      assert.equal(unreachOpened.payload.code, 'DWN_UNAVAILABLE');

      assert.equal(JSON.stringify(audits).includes(sensitiveMarker), false);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      assert.equal(runtime.getWorkerProxyToken(), undefined);
      await harness.waitForSent('worker_drain_complete');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('reconciles checkpoint_ct via AccountQueueDO confirm after a mid-write TERMINATE crash', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-rec-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:alice000002';
    const workspaceId = 'ws_alice_opaque_0002';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const staleKey = crypto.getRandomValues(new Uint8Array(32));
    const confirmed: string[] = [];

    const queueClient: ConfidentialQueueClient = {
      async putCheckpoint() {
        return { ok: true };
      },
      async confirmCheckpoint({ jobId }) {
        confirmed.push(jobId);
        return { ok: true };
      },
      async putResult() {
        return { ok: true };
      },
      async putError() {
        return { ok: true };
      },
      async postEvent() {
        return { ok: true };
      },
    };

    const probeResults = new Map<string, DwnStateProbeResult>([
      ['rec-committed', { status: 'exists', cid: 'cid-new' }],
      ['rec-retry', { status: 'exists', cid: 'cid-old' }],
      ['rec-conflict', { status: 'exists', cid: 'cid-other' }],
      ['rec-denied', { status: 'permission_denied' }],
      ['rec-down', { status: 'unreachable' }],
    ]);

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-reconcile-01',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-reconcile-01/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      queueClient,
      dwnBackend: makeMockDwn({
        async probeRecordVersion(_m, _p, recordId) {
          return probeResults.get(recordId) ?? { status: 'missing' };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-reconcile-01', 'dev-tab-0001', true);

      const mkCp = async (recordId: string, expected: string | null, target: string, key = kUser) => {
        const kid = await deriveUserKeyId(key);
        const state: CheckpointOutboxState = {
          operationId: `op-${recordId}`,
          jobId: `job-${recordId}`,
          kind: 'write',
          module: 'https://briand.app/modules/briand-private/v1',
          path: 'memory',
          recordId,
          expectedDataCid: expected,
          targetDataCid: target,
          digest: '00'.repeat(32),
          createdAt: new Date(NOW_MS).toISOString(),
        };
        return encryptQueueEnvelope(
          key,
          {
            workspace: workspaceId,
            jobId: state.jobId,
            keyId: kid,
            field: 'checkpoint_ct',
            direction: 'worker_to_queue',
          },
          state,
        );
      };

      const pendingCheckpoints = [
        await mkCp('rec-committed', 'cid-old', 'cid-new'),
        await mkCp('rec-retry', 'cid-old', 'cid-new'),
        await mkCp('rec-conflict', 'cid-old', 'cid-new'),
        await mkCp('rec-denied', 'cid-old', 'cid-new'),
        await mkCp('rec-down', 'cid-old', 'cid-new'),
        await mkCp('rec-stale-key', 'cid-old', 'cid-new', staleKey),
      ];

      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:reconcile' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
        pendingCheckpoints,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-reconcile-01',
        deviceId: 'dev-tab-0001',
        frame: await dev.channel.sealFrame('seal_credentials', sealed),
      });

      await new Promise(r => setTimeout(r, 60));
      assert.deepEqual(confirmed, ['job-rec-committed']);
      const outcomes = runtime.getReconcileHistory();
      assert.equal(outcomes.length, 6);
      assert.equal(outcomes[0].state, 'committed_cleared');
      assert.equal(outcomes[1].state, 'safe_to_retry');
      assert.equal(outcomes[2].state, 'paused_conflict');
      assert.equal(outcomes[3].state, 'paused_permission');
      assert.equal(outcomes[4].state, 'paused_unreachable');
      assert.equal(outcomes[5].state, 'paused_key_mismatch');
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('triggers self-poweroff on guest clock before image build, device disconnect drain, and Key Locker lease-expiry fencing', async () => {
    const d1 = await mkdtemp(join(tmpdir(), 'briand-clk-'));
    let reason1: ShutdownReason | undefined;
    const h1 = makeFakeWsHarness();
    const r1 = new ConfidentialWorkerRuntime({
      sessionId: 'sess-clock-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-clock-0001/worker',
      workDir: d1,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      webSocketCtor: h1.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => (BUILD_TIME - 60) * 1000,
      hardening: { env: {}, readMounts: () => `tmpfs ${d1} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async r => {
        reason1 = r;
      },
    });
    await r1.start();
    h1.open();
    await h1.waitForSent('worker_hello');
    const b1 = await generateX25519RawKeyPair();
    h1.deliver({
      type: 'browser_hello',
      v: 1,
      sessionId: 'sess-clock-0001',
      deviceId: 'dev-1',
      challengeB: randomSessionChallenge(),
      pkB: b1.publicKeyBase64Url,
      clientTimeMs: NOW_SEC * 1000,
    });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(reason1, 'fatal_security_error');
    await rm(d1, { recursive: true, force: true });

    const d2 = await mkdtemp(join(tmpdir(), 'briand-lease-'));
    let reason2: ShutdownReason | undefined;
    let poweroffAt = 0;
    const leaseExpiresAt = Date.now() + 260;
    const h2 = makeFakeWsHarness();
    const r2 = new ConfidentialWorkerRuntime({
      sessionId: 'sess-lease-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-lease-0001/worker',
      workDir: d2,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      leaseClient: {
        async renewLease() {
          throw new Error('partitioned');
        },
        async releaseLease() {},
      },
      leaseSafetyMarginMs: 100,
      leaseRenewIntervalMs: 120,
      webSocketCtor: h2.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => Date.now(),
      hardening: { env: {}, readMounts: () => `tmpfs ${d2} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async r => {
        reason2 = r;
        poweroffAt = Date.now();
      },
    });
    await r2.start();
    h2.open();
    await h2.waitForSent('worker_hello');
    const dev = await performBrowserHandshake(h2, 'sess-lease-0001', 'dev-1', true, Date.now());
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
      ownerDid: 'did:dht:alice-lease',
      workspaceId: 'ws_alice_lease_0001',
      grantGeneration: 1,
      allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
      delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:lease' } },
      kUser: encodeBase64Url(kUser),
      keyId: await deriveUserKeyId(kUser),
      peerTimeSeconds: Math.floor(Date.now() / 1000),
      wake: { reason: 'routine', leaseId: 'lease-1', leaseExpiresAtMs: leaseExpiresAt },
    });
    h2.deliver({
      type: 'ciphertext_frame',
      v: 1,
      sessionId: 'sess-lease-0001',
      deviceId: 'dev-1',
      frame: await dev.channel.sealFrame('seal_credentials', sealed),
    });
    await new Promise(r => setTimeout(r, 350));
    assert.ok(reason2 === 'lease_expiring' || reason2 === 'lease_renew_failed', `got ${reason2}`);
    assert.ok(poweroffAt <= leaseExpiresAt + 20, 'worker must poweroff before lease expiry');
    await rm(d2, { recursive: true, force: true });

    const d3 = await mkdtemp(join(tmpdir(), 'briand-drain-'));
    let reason3: ShutdownReason | undefined;
    const h3 = makeFakeWsHarness();
    const r3 = new ConfidentialWorkerRuntime({
      sessionId: 'sess-drain-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-drain-0001/worker',
      workDir: d3,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      tabsClosedDrainMs: 80,
      webSocketCtor: h3.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${d3} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async r => {
        reason3 = r;
      },
    });
    await r3.start();
    h3.open();
    await h3.waitForSent('worker_hello');
    h3.deliver({
      type: 'device_disconnected',
      v: 1,
      sessionId: 'sess-drain-0001',
      deviceId: 'dev-1',
      remainingDevices: 0,
    });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(reason3, 'tabs_closed_drained');
    await rm(d3, { recursive: true, force: true });
  });

  it('speaks exact browser ConfidentialTransport frames (confirm, session.seal, rpc.request, event) and sends x-briand-instance-id', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-e2e-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:browser0001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const seenRpc: Array<{ method: string; path: string; body?: unknown }> = [];

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-browser-0001',
      instanceId: 'bw-browser0001',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-browser-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      getAuthorizedModules: () => ['https://briand.app/modules/briand-private/v1'],
      onEncryptedRpc: async req => {
        seenRpc.push({ method: req.method, path: req.path, body: req.body });
        return {
          requestId: req.requestId,
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: { ok: true, echo: req.body },
        };
      },
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      assert.deepEqual(harness.upgradeProtocols[0], [
        'briand-worker-v1',
        'briand-instance.bw-browser0001',
        'briand-cap.external-media-v1',
      ]);
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-browser-0001', 'dv_browser_0001', true);

      // 1. Browser `confirm` frame uses `{ confirmTag }`.
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-browser-0001',
        deviceId: 'dv_browser_0001',
        frame: await dev.channel.sealFrame('confirm', { confirmTag: await dev.channel.confirmTag() }),
      });
      const cResp = await harness.waitForSent('ciphertext_frame', 1);
      const cOpened = await dev.channel.openFrame<{ confirmTag: string }>(cResp.frame);
      assert.equal(cOpened.type, 'confirm');
      assert.equal(await dev.channel.verifyConfirmTag(cOpened.payload.confirmTag), true);

      // 2. Browser `session.seal` frame wraps `{ envelope, requestId }` with `userKey: { keyId, kUser }`.
      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 2,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:browser1' }, ok: true },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
        keyLockerOptOut: true,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-browser-0001',
        deviceId: 'dv_browser_0001',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'req-seal-1', envelope: sealed }),
      });
      const sResp = await harness.waitForSent('ciphertext_frame', 2);
      const sOpened = await dev.channel.openFrame<{
        requestId: string;
        ready: boolean;
        modules: string[];
        keyId: string;
        keyLockerOptOut: boolean;
      }>(sResp.frame);
      assert.equal(sOpened.type, 'session.ready');
      assert.equal(sOpened.payload.requestId, 'req-seal-1');
      assert.equal(sOpened.payload.ready, true);
      assert.equal(sOpened.payload.keyId, keyId);
      assert.equal(sOpened.payload.keyLockerOptOut, true);
      assert.deepEqual(sOpened.payload.modules, ['https://briand.app/modules/briand-private/v1']);

      // 3. Browser `rpc.request` -> encrypted `rpc.response`.
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-browser-0001',
        deviceId: 'dv_browser_0001',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-rpc-1',
          method: 'POST',
          path: '/api/background/jobs',
          headers: { 'content-type': 'application/json' },
          body: { hello: 'private' },
          bodyEncoding: 'json',
        }),
      });
      const rResp = await harness.waitForSent('ciphertext_frame', 3);
      const rOpened = await dev.channel.openFrame<{
        requestId: string;
        status: number;
        body: { ok: boolean; echo: unknown };
      }>(rResp.frame);
      assert.equal(rOpened.type, 'rpc.response');
      assert.equal(rOpened.payload.requestId, 'req-rpc-1');
      assert.equal(rOpened.payload.status, 200);
      assert.deepEqual(rOpened.payload.body, { ok: true, echo: { hello: 'private' } });
      assert.equal(seenRpc.length, 1);

      // 4. Encrypted change-feed `event` frame reaches verified browser device.
      await runtime.emitEncryptedEvent('jobs', { updated: 1 });
      const eResp = await harness.waitForSent('ciphertext_frame', 4);
      const eOpened = await dev.channel.openFrame<{ topic: string; detail: { updated: number } }>(eResp.frame);
      assert.equal(eOpened.type, 'event');
      assert.equal(eOpened.payload.topic, 'jobs');
      assert.deepEqual(eOpened.payload.detail, { updated: 1 });
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('parses real GCP C3 TDX quote PCK chain, caches Intel PCS v4 collateral, and refuses redirects/errors', async () => {
    const fixturePath = join(import.meta.dirname, '../../tdx-verifier/tests/fixtures/gcp/sb-on-default/quote.bin');
    assert.ok(existsSync(fixturePath), 'real GCP quote fixture missing');
    const quoteBytes = readFileSync(fixturePath);
    const info = parseTdxQuotePckInfo(quoteBytes);
    assert.equal(info.fmspc, '00806F050000');
    assert.equal(info.ca, 'platform');
    assert.match(info.pckCertChainPem, /BEGIN CERTIFICATE/);

    clearIntelPcsCollateralCache();
    let fetchCount = 0;
    const mockFetch: typeof fetch = async input => {
      fetchCount += 1;
      const url = String(input);
      if (url.includes('/tdx/certification/v4/tcb')) {
        return new Response(JSON.stringify({ tcbInfo: { version: 3 }, signature: 'ab'.repeat(64) }), {
          status: 200,
          headers: { 'tcb-info-issuer-chain': encodeURIComponent('CHAIN-TCB') },
        });
      }
      if (url.includes('/tdx/certification/v4/qe/identity')) {
        return new Response(JSON.stringify({ enclaveIdentity: { version: 2 }, signature: 'cd'.repeat(64) }), {
          status: 200,
          headers: { 'sgx-enclave-identity-issuer-chain': encodeURIComponent('CHAIN-QE') },
        });
      }
      if (url.includes('/sgx/certification/v4/pckcrl')) {
        return new Response(Buffer.from([0x30, 0x03, 0x01, 0x01, 0x00]), {
          status: 200,
          headers: { 'sgx-pck-crl-issuer-chain': encodeURIComponent('CHAIN-PCK') },
        });
      }
      return new Response(Buffer.from([0x30, 0x03, 0x01, 0x01, 0xff]), { status: 200 });
    };

    const first = await fetchIntelPcsCollateralForQuote(quoteBytes, { fetch: mockFetch, nowMs: () => 1_000 });
    assert.equal(first.cached, false);
    assert.equal(first.fmspc, '00806F050000');
    assert.equal(fetchCount, 4);
    assert.equal(first.collateral.tcbInfo, '{"version":3}');

    // Second call within 30 min hits RAM cache.
    const second = await fetchIntelPcsCollateralForQuote(quoteBytes, { fetch: mockFetch, nowMs: () => 2_000 });
    assert.equal(second.cached, true);
    assert.equal(fetchCount, 4);

    // 3xx redirect / non-2xx fails closed.
    clearIntelPcsCollateralCache();
    await assert.rejects(
      () =>
        fetchIntelPcsCollateralForQuote(quoteBytes, {
          fetch: async () => new Response('', { status: 302, headers: { location: 'https://evil.example' } }),
        }),
      { code: 'PCS_FETCH_FAILED' },
    );
  });

  it('keeps reconnecting and emits non-sensitive numeric close code / error audits on WS 1006', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-reconn-'));
    await mkdir(workDir, { recursive: true });
    const audits: AuditEvent[] = [];
    let connectCount = 0;
    const sockets: Array<{
      listeners: Record<string, Array<(e: unknown) => void>>;
      close: () => void;
    }> = [];
    class ReconnectingFakeWebSocket {
      readyState = 0;
      private readonly listeners: Record<string, Array<(e: unknown) => void>> = {};
      constructor(_url: string, _opts?: string | string[] | { headers?: Record<string, string> }) {
        connectCount += 1;
        sockets.push({ listeners: this.listeners, close: () => this.close() });
      }
      send() {}
      close() {
        this.readyState = 3;
        for (const cb of this.listeners.close ?? []) cb({ code: 1000 });
      }
      addEventListener(type: string, listener: (e: unknown) => void) {
        this.listeners[type] ??= [];
        this.listeners[type].push(listener);
      }
    }
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-reconn-0001',
      instanceId: '1458373770652869780',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-reconn-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      keepAlive: true,
      maxRelayDisconnectMs: 5_000,
      webSocketCtor: ReconnectingFakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      onAudit: e => audits.push(e),
      poweroff: async () => {},
    });
    try {
      await runtime.start();
      assert.equal(connectCount, 1);
      for (const cb of sockets[0].listeners.error ?? []) cb({ message: 'SECRET_URL_LEAK' });
      for (const cb of sockets[0].listeners.close ?? []) cb({ code: 1006, reason: 'SECRET_REASON_LEAK' });
      assert.equal(runtime.isShuttingDown(), false);
      assert.ok(audits.some(a => a.event === 'relay_error'));
      assert.ok(audits.some(a => a.event === 'relay_disconnected' && a.count === 1006));
      assert.equal(JSON.stringify(audits).includes('SECRET_'), false);
      // Confirm reconnect timer fires automatically.
      await new Promise(r => setTimeout(r, 400));
      assert.ok(connectCount >= 2, `expected reconnect attempt, got ${connectCount}`);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('supports WS subprotocols + 1 MiB frames and resolves Tinfoil proxy URL without double /v1/v1/', async () => {
    const rejected: string[] = [];
    const received: RelayToWorkerMessage[] = [];
    let listeners: Record<string, Array<(e: unknown) => void>> = {};
    let gotProtocols: string[] | undefined;
    class StubWs {
      readyState = 1;
      constructor(_url: string, opts?: string | string[] | { headers?: Record<string, string> }) {
        gotProtocols = Array.isArray(opts) ? opts : undefined;
      }
      send() {}
      close() {}
      addEventListener(type: string, cb: (e: unknown) => void) {
        listeners[type] ??= [];
        listeners[type].push(cb);
      }
    }
    const client = new ConfidentialRelayClient({
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-1mib-0001/worker',
      sessionId: 'sess-1mib-0001',
      protocols: ['briand-worker-v1', 'briand-instance.1458373770652869780'],
      webSocketCtor: StubWs as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      onMessage: msg => {
        received.push(msg);
      },
      onRejectedMessage: reason => rejected.push(reason),
    });
    client.connect();
    assert.deepEqual(gotProtocols, ['briand-worker-v1', 'briand-instance.1458373770652869780']);

    // >256 KB valid frame (~400 KB) must be accepted.
    const bigPad = 'A'.repeat(400_000);
    for (const cb of listeners.message ?? []) {
      cb({ data: JSON.stringify({ type: 'error', v: 1, code: bigPad }) });
    }
    assert.equal(received.length, 1);
    assert.equal(rejected.length, 0);

    // >1 MiB frame must be rejected.
    const tooBig = 'B'.repeat(1024 * 1024 + 64);
    for (const cb of listeners.message ?? []) {
      cb({ data: JSON.stringify({ type: 'error', v: 1, code: tooBig }) });
    }
    assert.deepEqual(rejected, ['invalid_frame_type_or_size']);
    client.close();
    listeners = {};

    // `buildTinfoilTransportOptions` must strip trailing slashes and `/v1`, keeping sessionId for X-Briand-Session-Id.
    const opts1 = buildTinfoilTransportOptions({
      proxyBaseUrl: 'https://private-api.briand.app/',
      workerProxyToken: 'bpt_tok_1234',
      sessionId: 'sess-1mib-0001',
    });
    assert.equal(opts1.proxyURL, 'https://private-api.briand.app');
    assert.equal(opts1.sessionId, 'sess-1mib-0001');
    const opts2 = buildTinfoilTransportOptions({
      proxyBaseUrl: 'https://private-api.briand.app/v1/',
      workerProxyToken: 'bpt_tok_1234',
      sessionId: 'sess-1mib-0001',
    });
    assert.equal(opts2.proxyURL, 'https://private-api.briand.app');
    const normalized = normalizeProxyUrl(opts1.proxyURL);
    assert.equal(normalized.basePath, '');
    const approvedPath = resolveApprovedProxyPath(
      new URL('/v1/chat/completions', normalized.origin),
      normalized.basePath,
    );
    assert.equal(`${normalized.origin}${approvedPath}`, 'https://private-api.briand.app/v1/chat/completions');
  });

  it('fetches quotes via UnixSocketTsmQuoteProvider and audits sanitized handshake failure codes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-usock-'));
    const sockPath = join(dir, 'quote.sock');
    const ccelPath = join(dir, 'ccel.data');
    const ccelTablePath = join(dir, 'ccel.table');
    await writeFile(ccelPath, Buffer.from('FAKE_CCEL_DATA'));
    await writeFile(ccelTablePath, Buffer.from('FAKE_CCEL_TABLE'));

    const paddedV4 = Buffer.alloc(8000);
    paddedV4.writeUInt16LE(4, 0);
    paddedV4.writeUInt16LE(2, 2);
    paddedV4.writeUInt32LE(0x81, 4);
    paddedV4.writeUInt32LE(4299, 48 + 584);

    let mode: 'ok' | 'short' | 'oversize' | 'timeout' = 'ok';
    let seenReportData: Buffer | undefined;
    const openSockets = new Set<import('node:net').Socket>();
    const server: NetServer = createNetServer(sock => {
      openSockets.add(sock);
      sock.once('close', () => openSockets.delete(sock));
      const bufs: Buffer[] = [];
      sock.on('data', c => bufs.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      sock.on('end', () => {
        seenReportData = Buffer.concat(bufs);
        if (mode === 'ok') sock.end(paddedV4);
        else if (mode === 'short') sock.end(Buffer.alloc(100));
        else if (mode === 'oversize') sock.end(Buffer.alloc(70_000));
        // timeout mode intentionally keeps socket open with no reply.
      });
    });
    await new Promise<void>(resolve => server.listen(sockPath, resolve));

    try {
      let seenTrimmedLen = 0;
      const provider = new UnixSocketTsmQuoteProvider({
        socketPath: sockPath,
        ccelPath,
        ccelTablePath,
        timeoutMs: 150,
        maxQuoteBytes: 65_536,
        loadCollateral: async q => {
          seenTrimmedLen = q.byteLength;
          return {
            pckCrlIssuerChain: '',
            rootCaCrl: '',
            pckCrl: '',
            tcbInfoIssuerChain: '',
            tcbInfo: '{"version":3}',
            tcbInfoSignature: '',
            qeIdentityIssuerChain: '',
            qeIdentity: '{}',
            qeIdentitySignature: '',
          };
        },
      });
      const reportData = new Uint8Array(64).fill(0x5a);
      const ok = await provider.getQuote(reportData);
      assert.equal(ok.isHardwareBacked, true);
      assert.equal(ok.quote.byteLength, 4935);
      assert.equal(seenTrimmedLen, 4935);
      assert.deepEqual(seenReportData, Buffer.from(reportData));
      assert.equal(Buffer.from(ok.ccel!).toString('utf8'), 'FAKE_CCEL_DATA');
      assert.equal(Buffer.from(ok.ccelTable!).toString('utf8'), 'FAKE_CCEL_TABLE');
      assert.equal(ok.collateral.tcbInfo, '{"version":3}');

      await assert.rejects(() => provider.getQuote(new Uint8Array(32)), { code: 'INVALID_REPORT_DATA' });

      mode = 'short';
      await assert.rejects(() => provider.getQuote(reportData), { code: 'TSM_QUOTE_FAILED' });

      mode = 'oversize';
      await assert.rejects(() => provider.getQuote(reportData), { code: 'TSM_QUOTE_FAILED' });

      mode = 'timeout';
      await assert.rejects(() => provider.getQuote(reportData), { code: 'TSM_QUOTE_FAILED' });

      const missing = new UnixSocketTsmQuoteProvider({ socketPath: join(dir, 'missing.sock'), timeoutMs: 150 });
      await assert.rejects(() => missing.getQuote(reportData), { code: 'TSM_QUOTE_FAILED' });

      // Runtime emits sanitized `handshake_failed` audit code instead of silently swallowing errors.
      const audits: AuditEvent[] = [];
      const h = makeFakeWsHarness();
      const rt = new ConfidentialWorkerRuntime({
        sessionId: 'sess-hs-fail-01',
        relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-hs-fail-01/worker',
        workDir: join(dir, 'wd'),
        manifest: TEST_MANIFEST,
        quoteProvider: missing,
        inferenceProvider: makeMockInference(),
        dwnBackend: makeMockDwn(),
        webSocketCtor: h.FakeWebSocket as unknown as new (
          url: string,
          opts?: string | string[] | { headers?: Record<string, string> },
        ) => WebSocketLike,
        nowMs: () => NOW_MS,
        hardening: {
          env: {},
          readMounts: () => `tmpfs ${join(dir, 'wd')} tmpfs rw 0 0\n`,
          probeMetadata: async () => false,
        },
        onAudit: e => audits.push(e),
        poweroff: async () => {},
      });
      await rt.start();
      h.open();
      await h.waitForSent('worker_hello');
      const bk = await generateX25519RawKeyPair();
      h.deliver({
        type: 'browser_hello',
        v: 1,
        sessionId: 'sess-hs-fail-01',
        deviceId: 'dv-fail-1',
        challengeB: randomSessionChallenge(),
        pkB: bk.publicKeyBase64Url,
        clientTimeMs: NOW_MS,
      });
      await new Promise(r => setTimeout(r, 40));
      assert.ok(audits.some(a => a.event === 'handshake_failed' && a.code === 'TSM_QUOTE_FAILED'));
      assert.equal(JSON.stringify(audits).includes(dir), false);
      await rt.initiateShutdown('explicit_stop');
    } finally {
      for (const sock of openSockets) sock.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('serves GET and POST /api/background/jobs through createLoopbackAuth + createBackgroundRouter', async () => {
    const ownerDid = 'did:dht:loopback0001';
    const coordinator = new ConfidentialWorkerCoordinator({
      ownerDid,
      pollMs: 500,
      executeDwn: async op => {
        if (op.operation === 'status') {
          return { ready: true, modules: ['https://briand.app/modules/briand-private/v1'] };
        }
        return { records: [] };
      },
    });
    const workspace = new BackgroundWorkspace(coordinator, {
      inference: {
        model: 'tinfoil/test-model',
        guarded: true,
        async run() {
          return {
            content: 'ok',
            reasoningDetails: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'tinfoil/test-model',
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
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'tinfoil/test-model',
            finishReason: 'stop',
          };
        },
      },
    });

    const app = express();
    app.use(express.json());
    const auth = createLoopbackAuth(() => ownerDid);
    app.use('/api/background', createBackgroundRouter({ auth: auth as OwnerAuth, workspace }));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => srv.once('listening', resolve));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const getEmpty = await fetch(`${base}/api/background/jobs`);
      assert.equal(getEmpty.status, 200);
      const emptyJson = (await getEmpty.json()) as { jobs: unknown[]; inferenceReady: boolean };
      assert.deepEqual(emptyJson.jobs, []);
      assert.equal(emptyJson.inferenceReady, true);

      const unauth = createLoopbackAuth(() => undefined);
      assert.equal(unauth.account({} as express.Request), undefined);
      assert.equal(unauth.principal({} as express.Request), undefined);
      await assert.rejects(() => unauth.requireManagement({} as express.Request));

      const postRes = await fetch(`${base}/api/background/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'assistant.turn',
          requestId: 'req-loopback-001',
          input: {
            text: 'Say hi',
            conversationKey: 'conv_loopback_0001',
          },
        }),
      });
      assert.equal(postRes.status, 202);
      const posted = (await postRes.json()) as { job: { id: string; origin?: { channel: string; actorId: string } } };
      assert.equal(posted.job.origin?.channel, 'site');
      assert.equal(posted.job.origin?.actorId, ownerDid);

      const getAfter = await fetch(`${base}/api/background/jobs`);
      assert.equal(getAfter.status, 200);
      const afterJson = (await getAfter.json()) as { jobs: Array<{ id: string }> };
      assert.equal(afterJson.jobs.length, 1);
      assert.equal(afterJson.jobs[0]?.id, posted.job.id);
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
      await coordinator.close();
    }
  });

  it('remaps standard briand/v1 operations to briand-private/v1 inside createRamBackgroundDwnBackend', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-priv-map-'));
    const ownerDid = 'did:dht:privmap0001';
    const seenFilters: Array<{ op: string; module: string; modulePath?: string }> = [];
    const fakeRecord = {
      id: 'rec-priv-1',
      contextId: 'rec-priv-1',
      dataCid: 'bafypriv1',
      modulePath: 'conversation',
      dateCreated: '2026-12-26T00:00:00.000Z',
      dateModified: '2026-12-26T00:00:00.000Z',
      rawMessage: {
        descriptor: {
          method: 'Write',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          modulePath: 'conversation',
          dataFormat: 'application/json',
          encryption: { algorithm: 'A256GCM' },
        },
      },
      data: {
        async json() {
          return { title: 'Private chat', createdAt: '2026-12-26T00:00:00.000Z' };
        },
      },
    };
    const fakeEnbox = {
      connectedDid: ownerDid,
      delegateDid: 'did:jwk:delegate0001',
      dwn: {
        records: {
          async query(args: { filter: { module: string; modulePath?: string } }) {
            seenFilters.push({ op: 'query', module: args.filter.module, modulePath: args.filter.modulePath });
            return { status: { code: 200 }, records: [fakeRecord] };
          },
          async read(args: { filter: { module: string; modulePath?: string } }) {
            seenFilters.push({ op: 'read', module: args.filter.module, modulePath: args.filter.modulePath });
            return { status: { code: 200 }, record: fakeRecord };
          },
        },
      },
    } as unknown as Enbox;

    const backend = createRamBackgroundDwnBackend({
      ownerDid,
      workDir,
      acquire: async () => ({ enbox: fakeEnbox, allowedModules: [BRIAND_PRIVATE_PROTOCOL_URI] }),
      verifyDeviceDelegate: async () => ({ valid: true }),
      probeRecordVersion: async () => ({ status: 'unreachable' }),
    });

    try {
      const status = await backend.execute({ operation: 'status' }, () => {});
      assert.equal(status.ready, true);
      assert.deepEqual(status.modules, [BRIAND_PRIVATE_PROTOCOL_URI]);

      const queried = await backend.execute(
        { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation' },
        () => {},
      );
      assert.equal(queried.records?.length, 1);
      assert.equal(queried.records?.[0]?.module, BRIAND_PROTOCOL_URI);

      const readOne = await backend.execute(
        { operation: 'read-record', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: 'rec-priv-1' },
        () => {},
      );
      assert.equal(readOne.record?.module, BRIAND_PROTOCOL_URI);

      const exists = await backend.execute(
        { operation: 'exists', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: 'rec-priv-1' },
        () => {},
      );
      assert.equal(exists.exists, true);

      assert.equal(seenFilters.length, 3);
      assert.ok(seenFilters.every(f => f.module === BRIAND_PRIVATE_PROTOCOL_URI));
    } finally {
      await backend.zeroize();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('streams encrypted jobs events over WS on POST /api/background/jobs and normalizes loopback errors as JSON', async () => {
    assert.equal(normalizeLoopbackRpcPath('/background/jobs'), '/api/background/jobs');
    assert.equal(normalizeLoopbackRpcPath('background/jobs?limit=5'), '/api/background/jobs?limit=5');
    assert.equal(normalizeLoopbackRpcPath('/background'), '/api/background');
    assert.equal(normalizeLoopbackRpcPath('/inference/transcribe'), '/api/inference/transcribe');
    assert.equal(normalizeLoopbackRpcPath('/inference/transcribe?replace=1'), '/api/inference/transcribe?replace=1');
    assert.equal(normalizeLoopbackRpcPath('/inference/speak'), '/api/inference/speak');
    assert.equal(normalizeLoopbackRpcPath('/api/background/jobs'), '/api/background/jobs');
    assert.equal(normalizeLoopbackRpcPath('/v1/sessions'), '/v1/sessions');
    assert.equal(normalizeLoopbackRpcPath('/confidential/key-locker'), '/confidential/key-locker');

    const workDir = await mkdtemp(join(tmpdir(), 'briand-job-stream-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:streamowner0001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let loopbackSrv: ReturnType<ReturnType<typeof express>['listen']> | undefined;
    let loopbackBase = '';

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-stream-0001',
      instanceId: 'bw-stream0001',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-stream-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      getAuthorizedModules: () => [BRIAND_PRIVATE_PROTOCOL_URI],
      onEncryptedRpc: async req => {
        if (!loopbackSrv) {
          const workspace = runtime.getWorkspace()!;
          const app = express();
          app.use(express.json());
          app.use(
            '/api/background',
            createBackgroundRouter({
              auth: createLoopbackAuth(() => runtime.getOwnerDid()),
              workspace,
            }),
          );
          app.use((req2, _res, next) => {
            if (req2.path === '/api/fail-turn') {
              next(Object.assign(new TurnError(422, 'Invalid turn payload.'), { code: 'INVALID_TURN' }));
              return;
            }
            next();
          });
          app.use(createLoopbackErrorHandler());
          loopbackSrv = app.listen(0, '127.0.0.1');
          await new Promise<void>(resolve => loopbackSrv!.once('listening', resolve));
          const addr = loopbackSrv.address();
          assert.ok(addr && typeof addr !== 'string');
          loopbackBase = `http://127.0.0.1:${addr.port}`;
        }
        const res = await fetch(`${loopbackBase}${normalizeLoopbackRpcPath(req.path)}`, {
          method: req.method,
          headers: req.headers,
          ...(req.body !== undefined && req.method !== 'GET' ? { body: JSON.stringify(req.body) } : {}),
        });
        return {
          requestId: req.requestId,
          status: res.status,
          headers: { 'content-type': res.headers.get('content-type') ?? '' },
          body: await res.json(),
        };
      },
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-stream-0001', 'dv_stream_0001', true);

      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-stream-0001',
        deviceId: 'dv_stream_0001',
        frame: await dev.channel.sealFrame('confirm', { confirmTag: await dev.channel.confirmTag() }),
      });
      await dev.channel.openFrame(await harness.waitForSent('ciphertext_frame', 1).then(m => m.frame));

      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:stream1' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-stream-0001',
        deviceId: 'dv_stream_0001',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-stream-1', envelope: sealed }),
      });
      await dev.channel.openFrame(await harness.waitForSent('ciphertext_frame', 2).then(m => m.frame));

      // Submit via normalized `/background/jobs` path (missing `/api` prefix).
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-stream-0001',
        deviceId: 'dv_stream_0001',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'rpc-post-job',
          method: 'POST',
          path: '/background/jobs',
          headers: { 'content-type': 'application/json' },
          body: {
            kind: 'assistant.turn',
            requestId: 'req-stream-001',
            input: { text: 'Hello live stream', conversationKey: 'conv_stream_00001' },
          },
          bodyEncoding: 'json',
        }),
      });

      // Expect encrypted `event` (`topic: 'jobs'`, `detail.jobs`) and `rpc.response` (202) in strict monotonic seq order.
      type JobEventFrame = { type: 'event'; payload: { topic: string; detail?: { jobs?: Array<{ id: string }> } } };
      type JobRpcFrame = {
        type: 'rpc.response';
        payload: { requestId: string; status: number; body: { job: { id: string } } };
      };
      let eventMsg: JobEventFrame | undefined;
      let rpcMsg: JobRpcFrame | undefined;
      for (let i = 3; (!eventMsg || !rpcMsg) && i <= 10; i += 1) {
        await harness.waitForSent('ciphertext_frame', i);
        const msg = harness.sent.filter(m => m.type === 'ciphertext_frame')[i - 1] as Extract<
          WorkerToRelayMessage,
          { type: 'ciphertext_frame' }
        >;
        const opened = await dev.channel.openFrame(msg.frame);
        if (opened.type === 'event' && !eventMsg) {
          eventMsg = opened as JobEventFrame;
        } else if (opened.type === 'rpc.response' && !rpcMsg) {
          rpcMsg = opened as JobRpcFrame;
        }
      }
      assert.ok(rpcMsg, 'expected encrypted rpc.response');
      assert.equal(rpcMsg.payload.status, 202);
      assert.ok(eventMsg, 'expected encrypted event frame');
      assert.equal(eventMsg.payload.topic, 'jobs');
      assert.equal(eventMsg.payload.detail?.jobs?.[0]?.id, rpcMsg.payload.body.job.id);

      // Verify TurnError (422) renders JSON instead of Express HTML.
      const errRes = await fetch(`${loopbackBase}/api/fail-turn`);
      assert.equal(errRes.status, 422);
      assert.match(errRes.headers.get('content-type') ?? '', /application\/json/);
      assert.deepEqual(await errRes.json(), { error: 'Invalid turn payload.', code: 'INVALID_TURN' });
    } finally {
      if (loopbackSrv) await new Promise<void>(resolve => loopbackSrv!.close(() => resolve()));
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('retries Intel PCS v4 fetch once on transient HTTP 503 failure', async () => {
    const fixturePath = join(import.meta.dirname, '../../tdx-verifier/tests/fixtures/gcp/sb-on-default/quote.bin');
    assert.ok(existsSync(fixturePath), 'real GCP quote fixture missing');
    const quoteBytes = readFileSync(fixturePath);
    clearIntelPcsCollateralCache();

    let tcbAttempts = 0;
    const mockFetch: typeof fetch = async input => {
      const url = String(input);
      if (url.includes('/tdx/certification/v4/tcb')) {
        tcbAttempts += 1;
        if (tcbAttempts === 1) return new Response('transient error', { status: 503 });
        return new Response(JSON.stringify({ tcbInfo: { version: 3 }, signature: 'ab'.repeat(64) }), {
          status: 200,
          headers: { 'tcb-info-issuer-chain': encodeURIComponent('CHAIN-TCB') },
        });
      }
      if (url.includes('/tdx/certification/v4/qe/identity')) {
        return new Response(JSON.stringify({ enclaveIdentity: { version: 2 }, signature: 'cd'.repeat(64) }), {
          status: 200,
          headers: { 'sgx-enclave-identity-issuer-chain': encodeURIComponent('CHAIN-QE') },
        });
      }
      if (url.includes('/sgx/certification/v4/pckcrl')) {
        return new Response(Buffer.from([0x30, 0x03, 0x01, 0x01, 0x00]), {
          status: 200,
          headers: { 'sgx-pck-crl-issuer-chain': encodeURIComponent('CHAIN-PCK') },
        });
      }
      return new Response(Buffer.from([0x30, 0x03, 0x01, 0x01, 0xff]), { status: 200 });
    };

    const result = await fetchIntelPcsCollateralForQuote(quoteBytes, {
      fetch: mockFetch,
      retryDelayMs: 0,
      nowMs: () => 5_000,
    });
    assert.equal(tcbAttempts, 2);
    assert.equal(result.cached, false);
    assert.equal(result.collateral.tcbInfo, '{"version":3}');
  });

  it('ConfidentialBraveWebSearch calls Brave directly (never private-api), scrubs sensitive queries, dedupes, caps searches, and fails closed', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; redirect?: RequestRedirect }> = [];
    let apiKey: string | undefined = 'BSA_secret_brave_key_999';
    let mode: 'ok' | '503' | '401' | 'redirect' | '500' = 'ok';
    const searcher = new ConfidentialBraveWebSearch({
      getApiKey: () => apiKey,
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          method: init?.method ?? 'GET',
          headers,
          redirect: init?.redirect,
        });
        if (mode === '503') return new Response('not configured', { status: 503 });
        if (mode === '401') return new Response('unauthorized', { status: 401 });
        if (mode === 'redirect') {
          return new Response(null, { status: 302, headers: { location: 'https://evil.example/search' } });
        }
        if (mode === '500') return new Response('boom', { status: 500 });
        const idx = calls.length;
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: '  Example Weather  ',
                  url: `https://example.com/weather-${idx}`,
                  description: 'Sunny and mild today.',
                  extra_snippets: ['High 22C.', 'Wind 10 km/h.'],
                  page_age: '2 hours ago',
                },
                {
                  title: 'Unsafe Localhost',
                  url: 'http://localhost:8080/secret',
                  description: 'should be filtered by sanitizeWebSources',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const tool = searcher.createTool();
    assert.equal(tool.definition.function.name, 'web_search');
    assert.equal(tool.definition.function.parameters.additionalProperties, false);
    const ctx = { signal: new AbortController().signal, callId: 'call-search-1' };
    const callCount = () => calls.length;

    // Happy path: direct GET to Brave Search (never private-api.briand.app).
    const first = await tool.execute({ query: 'San Francisco weather', limit: 3 }, ctx);
    assert.equal(callCount(), 1);
    const parsedUrl = new URL(calls[0]!.url);
    assert.equal(`${parsedUrl.origin}${parsedUrl.pathname}`, 'https://api.search.brave.com/res/v1/web/search');
    assert.equal(calls[0]!.url.includes('private-api.briand.app'), false);
    assert.equal(parsedUrl.searchParams.get('q'), 'San Francisco weather');
    assert.equal(parsedUrl.searchParams.get('count'), '3');
    assert.equal(parsedUrl.searchParams.get('safesearch'), 'moderate');
    assert.equal(parsedUrl.searchParams.get('extra_snippets'), 'true');
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(calls[0]?.redirect, 'manual');
    assert.equal(calls[0]?.headers.get('x-subscription-token'), 'BSA_secret_brave_key_999');
    assert.equal(calls[0]?.headers.get('accept'), 'application/json');
    const firstResult = first.result as {
      status: string;
      provider: string;
      sources: Array<{ id: string; url: string; title: string; excerpt: string }>;
    };
    assert.equal(firstResult.status, 'ok');
    assert.equal(firstResult.provider, 'brave-search');
    const sources = firstResult.sources;
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.title, 'Example Weather');
    assert.equal(sources[0]?.url, 'https://example.com/weather-1');
    assert.equal(sources[0]?.excerpt, 'Sunny and mild today.\nHigh 22C.\nWind 10 km/h.');
    assert.deepEqual(first.usage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });

    // Dedupe cache hit (NFKC + lowercase) does not spend another network call.
    const cached = await tool.execute({ query: '  san francisco weather  ', limit: 3 }, ctx);
    assert.equal(callCount(), 1);
    assert.deepEqual((cached.result as { sources: unknown }).sources, sources);

    // Deterministic DID/token scrubbing refuses before network call.
    for (const badQuery of [
      'lookup did:dht:abc123',
      'check did:jwk:eyJ123',
      'key sk-proj-abcdef',
      'token bpt_123456',
      'worker wkr_abcdef',
      'tinfoil tf_abcdef',
      'header Bearer xyz123',
    ]) {
      await assert.rejects(() => tool.execute({ query: badQuery }, ctx), InferenceToolError);
    }
    assert.equal(callCount(), 1);

    // Synthetic private-note query goes ONLY to api.search.brave.com, never private-api.briand.app.
    await tool.execute({ query: 'best task-list apps for sourdough notes' }, ctx);
    assert.equal(callCount(), 2);
    assert.ok(calls.every(c => c.url.startsWith('https://api.search.brave.com/res/v1/web/search')));
    assert.ok(calls.every(c => !c.url.includes('private-api.briand.app')));

    // Error handling: 503, 401, 302 redirect, 500, and missing API key never echo query or key.
    mode = '503';
    await assert.rejects(
      () => tool.execute({ query: 'canary503query' }, ctx),
      (err: unknown) =>
        err instanceof InferenceToolError &&
        err.message === 'Web search is not configured right now.' &&
        !err.message.includes('canary503query') &&
        !err.message.includes('BSA_'),
    );
    mode = '401';
    await assert.rejects(
      () => tool.execute({ query: 'canary401query' }, ctx),
      (err: unknown) =>
        err instanceof InferenceToolError &&
        err.message === 'Web search is not configured right now.' &&
        !err.message.includes('canary401query') &&
        !err.message.includes('BSA_'),
    );
    mode = 'redirect';
    await assert.rejects(
      () => tool.execute({ query: 'canary302query' }, ctx),
      (err: unknown) =>
        err instanceof InferenceToolError && !err.message.includes('canary302query') && !err.message.includes('BSA_'),
    );
    mode = '500';
    await assert.rejects(
      () => tool.execute({ query: 'canary500query' }, ctx),
      (err: unknown) =>
        err instanceof InferenceToolError && !err.message.includes('canary500query') && !err.message.includes('BSA_'),
    );
    apiKey = undefined;
    await assert.rejects(
      () => searcher.createTool().execute({ query: 'canarynokey' }, ctx),
      (err: unknown) => err instanceof InferenceToolError && !err.message.includes('canarynokey'),
    );

    // `MAX_SEARCHES` limit refuses the 11th distinct search without calling fetch.
    apiKey = 'BSA_secret_brave_key_999';
    mode = 'ok';
    const countBeforeCap = callCount();
    for (let i = countBeforeCap; i < MAX_SEARCHES; i += 1) {
      await tool.execute({ query: `unique query number ${i}` }, ctx);
    }
    assert.equal(callCount(), MAX_SEARCHES);
    await assert.rejects(() => tool.execute({ query: 'eleventh unique query' }, ctx), /limit/);
    assert.equal(callCount(), MAX_SEARCHES);
  });

  it('forwards searchTools and safety into BackgroundWorkspace inside ConfidentialWorkerRuntime', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-search-wire-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:searchwire0001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let searchFactoryCalls = 0;
    const safetyChecker = {
      async check() {
        return {
          allowed: true,
          categories: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          model: 'test-safety',
          version: 'test',
          durationMs: 1,
        };
      },
    };
    const searcher = new ConfidentialBraveWebSearch({
      getApiKey: () => 'BSA_wire_test',
      fetch: async () => new Response(JSON.stringify({ web: { results: [] } }), { status: 200 }),
    });
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-search-wire',
      instanceId: 'bw-searchwire',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-search-wire/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      safety: safetyChecker,
      searchTools: () => {
        searchFactoryCalls += 1;
        return [searcher.createTool()];
      },
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });
    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-search-wire', 'dv_wire_1', true);
      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:wire1' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-search-wire',
        deviceId: 'dv_wire_1',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-wire-1', envelope: sealed }),
      });
      await harness.waitForSent('ciphertext_frame', 1);
      const ws = runtime.getWorkspace() as unknown as {
        safety?: unknown;
        microapps?: unknown;
        capture?: unknown;
      };
      assert.ok(ws, 'workspace should be initialized');
      assert.equal(ws.safety, safetyChecker);
      assert.equal(searchFactoryCalls, 0);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('uses updated sleep timer defaults, sends worker-initiated pings until close, and retries manifest fetches', async () => {
    assert.equal(OPEN_TAB_IDLE_MIN_MS, 5 * 60_000);
    assert.equal(OPEN_TAB_IDLE_DEFAULT_MS, 15 * 60_000);
    assert.equal(OPEN_TAB_IDLE_MAX_MS, 30 * 60_000);
    assert.equal(TABS_CLOSED_DRAIN_MS, 3 * 60_000);

    // Worker-initiated heartbeat ping starts on WS open and stops cleanly on close().
    const harness = makeFakeWsHarness();
    const client = new ConfidentialRelayClient({
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-ping-0001/worker',
      sessionId: 'sess-ping-0001',
      pingIntervalMs: 30,
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      onMessage: () => {},
    });
    client.connect();
    harness.open();
    const ping = await harness.waitForSent('ping', 1);
    assert.equal(ping.v, 1);
    assert.equal(typeof ping.ts, 'number');
    client.close('test_done');
    const countAtClose = harness.sent.filter(m => m.type === 'ping').length;
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(harness.sent.filter(m => m.type === 'ping').length, countAtClose);

    // loadSignedReleaseManifest verifies Ed25519 signature against pinned keys and retries transient errors.
    const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const pubJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as {
      kty: 'OKP';
      crv: 'Ed25519';
      x: string;
    };
    const keyPair2 = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const pubJwk2 = (await crypto.subtle.exportKey('jwk', keyPair2.publicKey)) as {
      kty: 'OKP';
      crv: 'Ed25519';
      x: string;
    };
    const pinnedKeys: PinnedManifestPublicKey[] = [
      { keyId: 'test-manifest-key', publicKeyJwk: pubJwk },
      { keyId: 'test-manifest-key-2', publicKeyJwk: pubJwk2 },
    ];
    const devPayload: ReleaseManifestPayload = {
      ...TEST_MANIFEST.payload,
      role: 'worker',
      measurements: {
        ...TEST_MANIFEST.payload.measurements,
        expectedCmdline: `${TEST_MANIFEST.payload.measurements.expectedCmdline} briand.role=worker`,
      },
    };
    const signedManifest = await signReleaseManifest(devPayload, keyPair.privateKey, 'test-manifest-key');
    let attempts = 0;
    const loaded = await loadSignedReleaseManifest({
      manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
      localPath: '/nonexistent/briand-release-manifest.json',
      pinnedPublicKeys: pinnedKeys,
      nowSeconds: NOW_SEC,
      expectedChannel: 'private-dev',
      retryDelayMs: 0,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) throw new TypeError('temporary DNS blip');
        if (attempts === 2) return new Response('unavailable', { status: 503 });
        return new Response(JSON.stringify(signedManifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(attempts, 3);
    assert.equal(loaded.payload.releaseId, TEST_MANIFEST.payload.releaseId);

    // Forged remote manifest is rejected and falls back to verified local dm-verity file.
    const manifestDir = await mkdtemp(join(tmpdir(), 'briand-manifest-'));
    try {
      const localManifestPath = join(manifestDir, 'release-manifest.signed.json');
      await writeFile(localManifestPath, JSON.stringify(signedManifest), 'utf8');
      const forged = await loadSignedReleaseManifest({
        manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
        localPath: localManifestPath,
        pinnedPublicKeys: pinnedKeys,
        nowSeconds: NOW_SEC,
        expectedChannel: 'private-dev',
        retryDelayMs: 0,
        fetchImpl: async () =>
          new Response(JSON.stringify({ ...signedManifest, signature: 'AAAA' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      assert.equal(forged.signature, signedManifest.signature);

      await assert.rejects(
        () =>
          loadSignedReleaseManifest({
            manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
            localPath: '/nonexistent/briand-release-manifest.json',
            pinnedPublicKeys: pinnedKeys,
            nowSeconds: NOW_SEC,
            expectedChannel: 'private-dev',
            retryDelayMs: 0,
            fetchImpl: async () =>
              new Response(JSON.stringify({ ...signedManifest, signature: 'AAAA' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
          }),
        { code: 'RELEASE_MANIFEST_UNAVAILABLE' },
      );

      // Worker trust-root pin, 2-of-3 cosigning, role binding, Rekor proof (Option 1 immediate),
      // and custom-uefi Secure Boot enforcement on private-experimental manifests.
      const prevPinEnv = process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256;
      try {
        const rekorPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
          'sign',
          'verify',
        ])) as CryptoKeyPair;
        const rekorSpki = new Uint8Array(await crypto.subtle.exportKey('spki', rekorPair.publicKey));
        const rekorLogId = Buffer.from(await crypto.subtle.digest('SHA-256', rekorSpki as BufferSource)).toString(
          'hex',
        );
        const rekorOrigin = 'rekor.sigstore.dev - 4550998590437189948';
        const pinnedRekorLogs: PinnedRekorLogKey[] = [
          {
            logId: rekorLogId,
            origin: rekorOrigin,
            publicKeySpkiDerBase64: Buffer.from(rekorSpki).toString('base64'),
            algorithm: 'ES256',
          },
        ];
        const loggingPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
          'sign',
          'verify',
        ])) as CryptoKeyPair;
        const loggingSpki = new Uint8Array(await crypto.subtle.exportKey('spki', loggingPair.publicKey));
        const pinnedRekorLoggingKeys: PinnedRekorLoggingKey[] = [
          {
            keyId: 'worker-rekor-p256',
            publicKeySpkiDerBase64: Buffer.from(loggingSpki).toString('base64'),
            algorithm: 'ES256',
          },
        ];
        const p1363ToDer = (raw: Uint8Array): Uint8Array => {
          const encInt = (b: Uint8Array) => {
            let i = 0;
            while (i < b.length - 1 && b[i] === 0) i += 1;
            let sl = b.subarray(i);
            if ((sl[0]! & 0x80) !== 0) sl = Buffer.concat([Buffer.from([0x00]), sl]);
            return Buffer.concat([Buffer.from([0x02, sl.length]), sl]);
          };
          const body = Buffer.concat([encInt(raw.subarray(0, 32)), encInt(raw.subarray(32, 64))]);
          return Buffer.concat([Buffer.from([0x30, body.length]), body]);
        };
        const cosignProd = async (p: ReleaseManifestPayload) => {
          const msgBytes = serializeReleaseManifestPayload(p);
          const msgHash = Buffer.from(await crypto.subtle.digest('SHA-256', msgBytes as BufferSource)).toString('hex');
          const entrySig = p1363ToDer(
            new Uint8Array(
              await crypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' },
                loggingPair.privateKey,
                msgBytes as BufferSource,
              ),
            ),
          );
          const entryBytes = Buffer.from(
            JSON.stringify({
              apiVersion: '0.0.1',
              kind: 'hashedrekord',
              spec: {
                data: { hash: { algorithm: 'sha256', value: msgHash } },
                signature: {
                  content: Buffer.from(entrySig).toString('base64'),
                  publicKey: { content: encodeSpkiDerToRekorPemBase64(loggingSpki) },
                },
              },
            }),
            'utf8',
          );
          const entryBodyBase64 = entryBytes.toString('base64');
          const leafHash = new Uint8Array(
            await crypto.subtle.digest('SHA-256', Buffer.concat([Buffer.from([0x00]), entryBytes])),
          );
          const noteBody = `${rekorOrigin}\n1\n${Buffer.from(leafHash).toString('base64')}`;
          const noteSig = p1363ToDer(
            new Uint8Array(
              await crypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' },
                rekorPair.privateKey,
                Buffer.from(`${noteBody}\n`, 'utf8'),
              ),
            ),
          );
          const keyHint = await computeC2spKeyHint(rekorSpki);
          const checkpoint = `${noteBody}\n\n\u2014 rekor.sigstore.dev ${Buffer.concat([Buffer.from(keyHint), Buffer.from(noteSig)]).toString('base64')}\n`;
          const setPayload = serializeRekorSetPayload({
            entryBodyBase64,
            integratedTime: NOW_SEC - 30,
            logId: rekorLogId,
            logIndex: 4_616_970_053,
          });
          const setSig = p1363ToDer(
            new Uint8Array(
              await crypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' },
                rekorPair.privateKey,
                setPayload as BufferSource,
              ),
            ),
          );
          const proof: RekorTransparencyProof = {
            entryBodyBase64,
            logId: rekorLogId,
            logIndex: 4_616_970_053,
            inclusionLogIndex: 0,
            treeSize: 1,
            rootHash: Buffer.from(leafHash).toString('hex'),
            hashes: [],
            checkpoint,
            integratedTime: NOW_SEC - 30,
            signedEntryTimestamp: Buffer.from(setSig).toString('base64'),
          };
          return cosignReleaseManifest(
            p,
            [
              { keyId: 'test-manifest-key', privateKey: keyPair.privateKey },
              { keyId: 'test-manifest-key-2', privateKey: keyPair2.privateKey },
            ],
            { transparencyProof: proof },
          );
        };

        const prodPayload: ReleaseManifestPayload = {
          ...TEST_MANIFEST.payload,
          channel: 'private-experimental',
          role: 'worker',
          measurements: {
            ...TEST_MANIFEST.payload.measurements,
            rtMr0: 'a1'.repeat(48),
            rtMr1: 'a2'.repeat(48),
            rtMr2: 'a3'.repeat(48),
            expectedCmdline: `console=null panic=1 roothash=${TEST_MANIFEST.payload.measurements.expectedDmVerityRootHash} briand.role=worker`,
            allowedGcpProjects: ['1018323314383'],
            allowedGcpZones: ['us-central1-a'],
          },
          secureBootMode: 'custom-uefi',
        };
        const prodSigned = await cosignProd(prodPayload);
        const prodOffSigned = await cosignProd({ ...prodPayload, secureBootMode: 'off' });
        const prodLocalPath = join(manifestDir, 'prod-manifest.signed.json');
        await writeFile(prodLocalPath, JSON.stringify(prodSigned), 'utf8');

        // Matching pin + 2-of-2 + fresh Rekor proof succeeds on remote fetch immediately (Option 1).
        process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256 = prodPayload.trustRootsSha256.toUpperCase();
        const pinnedRemote = await loadSignedReleaseManifest({
          manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
          localPath: '/nonexistent/briand-release-manifest.json',
          pinnedPublicKeys: pinnedKeys,
          pinnedRekorLogs,
          pinnedRekorLoggingKeys,
          nowSeconds: NOW_SEC,
          expectedChannel: 'private-experimental',
          retryDelayMs: 0,
          fetchImpl: async () =>
            new Response(JSON.stringify(prodSigned), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        });
        assert.equal(pinnedRemote.signature, prodSigned.signature);

        // Single-signed production manifest fails closed with MANIFEST_QUORUM_NOT_MET.
        const singleProd = await signReleaseManifest(prodPayload, keyPair.privateKey, 'test-manifest-key');
        const singleLocalPath = join(manifestDir, 'single-prod-manifest.signed.json');
        await writeFile(singleLocalPath, JSON.stringify(singleProd), 'utf8');
        await assert.rejects(
          () =>
            loadSignedReleaseManifest({
              manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
              localPath: singleLocalPath,
              pinnedPublicKeys: pinnedKeys,
              pinnedRekorLogs,
              pinnedRekorLoggingKeys,
              nowSeconds: NOW_SEC,
              expectedChannel: 'private-experimental',
              retryDelayMs: 0,
              fetchImpl: async () => new Response('unavailable', { status: 503 }),
            }),
          { code: 'MANIFEST_QUORUM_NOT_MET' },
        );

        // Mismatched remote trustRootsSha256 falls back to matching local file.
        const wrongRootsRemote = await cosignProd({ ...prodPayload, trustRootsSha256: '12'.repeat(32) });
        const fallbackLocal = await loadSignedReleaseManifest({
          manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
          localPath: prodLocalPath,
          pinnedPublicKeys: pinnedKeys,
          pinnedRekorLogs,
          pinnedRekorLoggingKeys,
          nowSeconds: NOW_SEC,
          expectedChannel: 'private-experimental',
          retryDelayMs: 0,
          fetchImpl: async () =>
            new Response(JSON.stringify(wrongRootsRemote), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        });
        assert.equal(fallbackLocal.signature, prodSigned.signature);

        // Mismatched pin against local fallback rejects with TRUST_ROOTS_MISMATCH.
        process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256 = '99'.repeat(32);
        await assert.rejects(
          () =>
            loadSignedReleaseManifest({
              manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
              localPath: prodLocalPath,
              pinnedPublicKeys: pinnedKeys,
              pinnedRekorLogs,
              pinnedRekorLoggingKeys,
              nowSeconds: NOW_SEC,
              expectedChannel: 'private-experimental',
              retryDelayMs: 0,
              fetchImpl: async () => new Response('unavailable', { status: 503 }),
            }),
          { code: 'TRUST_ROOTS_MISMATCH' },
        );

        // private-experimental manifest with secureBootMode='off' rejects with INSECURE_BOOT_MODE.
        process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256 = prodPayload.trustRootsSha256;
        const prodOffLocalPath = join(manifestDir, 'prod-off-manifest.signed.json');
        await writeFile(prodOffLocalPath, JSON.stringify(prodOffSigned), 'utf8');
        await assert.rejects(
          () =>
            loadSignedReleaseManifest({
              manifestUrl: 'https://private.briand.app/.well-known/briand-release-manifest.json',
              localPath: prodOffLocalPath,
              pinnedPublicKeys: pinnedKeys,
              pinnedRekorLogs,
              pinnedRekorLoggingKeys,
              nowSeconds: NOW_SEC,
              expectedChannel: 'private-experimental',
              retryDelayMs: 0,
              fetchImpl: async () =>
                new Response(JSON.stringify(prodOffSigned), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
            }),
          { code: 'INSECURE_BOOT_MODE' },
        );
      } finally {
        if (prevPinEnv === undefined) delete process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256;
        else process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256 = prevPinEnv;
      }
    } finally {
      await rm(manifestDir, { recursive: true, force: true });
    }
  });

  it('accepts same-owner verified session.seal, rejects cross-owner with 409 ALREADY_BOUND, and echoes requestId + modules on device_join', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-rebind-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:rebindowner01';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let verifyCalls = 0;
    let verifyResult: DwnRevocationCheckResult = { valid: true };
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-rebind-0001',
      instanceId: 'bw-rebind0001',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-rebind-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate() {
          verifyCalls += 1;
          return verifyResult;
        },
      }),
      getAuthorizedModules: () => [BRIAND_PRIVATE_PROTOCOL_URI],
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');

      // Tab 1 binds worker.
      const dev1 = await performBrowserHandshake(harness, 'sess-rebind-0001', 'dv_tab_1', true);
      const sealed1 = await sealWorkerCredentials(dev1.binding, dev1.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:tab1' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rebind-0001',
        deviceId: 'dv_tab_1',
        frame: await dev1.channel.sealFrame('session.seal', { requestId: 'seal-1', envelope: sealed1 }),
      });
      await harness.waitForSent('ciphertext_frame', 1);
      const ready1 = await dev1.channel.openFrame<{ requestId: string; ready: boolean }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[0] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(ready1.type, 'session.ready');
      assert.equal(ready1.payload.ready, true);

      // Tab 2 same-owner verified `session.seal` succeeds with `session.ready`.
      const dev2 = await performBrowserHandshake(harness, 'sess-rebind-0001', 'dv_tab_2', false);
      const sealed2 = await sealWorkerCredentials(dev2.binding, dev2.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:tab2' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rebind-0001',
        deviceId: 'dv_tab_2',
        frame: await dev2.channel.sealFrame('session.seal', { requestId: 'seal-2', envelope: sealed2 }),
      });
      await harness.waitForSent('ciphertext_frame', 2);
      const ready2 = await dev2.channel.openFrame<{ requestId: string; ready: boolean; modules: string[] }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[1] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(ready2.type, 'session.ready');
      assert.equal(ready2.payload.requestId, 'seal-2');
      assert.deepEqual(ready2.payload.modules, [BRIAND_PRIVATE_PROTOCOL_URI]);
      assert.equal(verifyCalls, 2);

      // Tab 3 cross-owner `session.seal` strictly rejects with 409 ALREADY_BOUND.
      const dev3 = await performBrowserHandshake(harness, 'sess-rebind-0001', 'dv_tab_3', false);
      const otherKey = crypto.getRandomValues(new Uint8Array(32));
      const sealed3 = await sealWorkerCredentials(dev3.binding, dev3.binding.pkW, {
        ownerDid: 'did:dht:otherowner99',
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:other' } },
        userKey: {
          schemaVersion: 1,
          keyId: await deriveUserKeyId(otherKey),
          kUser: encodeBase64Url(otherKey),
          createdAt: new Date(NOW_MS).toISOString(),
        },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rebind-0001',
        deviceId: 'dv_tab_3',
        frame: await dev3.channel.sealFrame('session.seal', { requestId: 'seal-3', envelope: sealed3 }),
      });
      await harness.waitForSent('ciphertext_frame', 3);
      const rej3 = await dev3.channel.openFrame<{ status: number; body: { code: string } }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[2] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(rej3.type, 'rpc.response');
      assert.equal(rej3.payload.status, 409);
      assert.equal(rej3.payload.body.code, 'ALREADY_BOUND');

      // Tab 4 same-owner revoked delegate `session.seal` rejects with 403 (worker stays alive!).
      verifyResult = { valid: false, reason: 'revoked' };
      const dev4 = await performBrowserHandshake(harness, 'sess-rebind-0001', 'dv_tab_4', false);
      const sealed4 = await sealWorkerCredentials(dev4.binding, dev4.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:revoked' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rebind-0001',
        deviceId: 'dv_tab_4',
        frame: await dev4.channel.sealFrame('session.seal', { requestId: 'seal-4', envelope: sealed4 }),
      });
      await harness.waitForSent('ciphertext_frame', 4);
      const rej4 = await dev4.channel.openFrame<{ status: number; body: { code: string } }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[3] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(rej4.type, 'rpc.response');
      assert.equal(rej4.payload.status, 403);
      assert.equal(rej4.payload.body.code, 'DEVICE_REVOKED');
      assert.equal(runtime.isShuttingDown(), false);

      // Tab 5 `device_join` echoes `requestId` and returns `modules` (accepted + rejected).
      verifyResult = { valid: true };
      const dev5 = await performBrowserHandshake(harness, 'sess-rebind-0001', 'dv_tab_5', false);
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rebind-0001',
        deviceId: 'dv_tab_5',
        frame: await dev5.channel.sealFrame('device_join', {
          deviceId: 'dv_tab_5',
          ownerDid,
          delegateDid: 'did:jwk:tab5',
          delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:tab5' } },
          allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
          peerTimeSeconds: NOW_SEC,
          keyId,
          kUserProof: await computeDeviceJoinKUserProof(kUser, {
            sessionId: 'sess-rebind-0001',
            deviceId: 'dv_tab_5',
            challengeB: dev5.binding.challengeB,
            pkB: dev5.binding.pkB,
            pkW: dev5.binding.pkW,
            delegateDid: 'did:jwk:tab5',
          }),
          requestId: 'join-req-5',
        }),
      });
      await harness.waitForSent('ciphertext_frame', 5);
      const join5 = await dev5.channel.openFrame<{ ok: boolean; requestId: string; modules: string[] }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[4] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(join5.type, 'join_accepted');
      assert.equal(join5.payload.ok, true);
      assert.equal(join5.payload.requestId, 'join-req-5');
      assert.deepEqual(join5.payload.modules, [BRIAND_PRIVATE_PROTOCOL_URI]);

      const dev6 = await performBrowserHandshake(harness, 'sess-rebind-0001', 'dv_tab_6', false);
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rebind-0001',
        deviceId: 'dv_tab_6',
        frame: await dev6.channel.sealFrame('device_join', {
          deviceId: 'dv_tab_6',
          ownerDid: 'did:dht:wrongowner',
          delegateDid: 'did:jwk:tab6',
          delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:tab6' } },
          allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
          peerTimeSeconds: NOW_SEC,
          keyId,
          kUserProof: '',
          requestId: 'join-req-6',
        }),
      });
      await harness.waitForSent('ciphertext_frame', 6);
      const join6 = await dev6.channel.openFrame<{ code: string; requestId: string }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[5] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(join6.type, 'join_rejected');
      assert.equal(join6.payload.code, 'WRONG_OWNER');
      assert.equal(join6.payload.requestId, 'join-req-6');
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('enforces unified auth (bad kUserProof, delegate mismatch, missing private scope, first-bind revoke) and session.refresh_grants', async () => {
    const TASKS_URI = 'https://briand.app/modules/tasks/v1';
    const workDir = await mkdtemp(join(tmpdir(), 'briand-auth-unify-'));
    const ownerDid = 'did:dht:unifyowner01';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);

    // 1. Revoked delegate on FIRST bind MUST fail before emitting `session.ready`.
    const hFail = makeFakeWsHarness();
    let shutReason: ShutdownReason | undefined;
    const rFail = new ConfidentialWorkerRuntime({
      sessionId: 'sess-unify-fail1',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-unify-fail1/worker',
      workDir: `${workDir}-fail`,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate() {
          return { valid: false, reason: 'revoked' };
        },
      }),
      webSocketCtor: hFail.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: {
        env: {},
        readMounts: () => `tmpfs ${workDir}-fail tmpfs rw 0 0\n`,
        probeMetadata: async () => false,
      },
      poweroff: async r => {
        shutReason = r;
      },
    });
    await rFail.start();
    hFail.open();
    await hFail.waitForSent('worker_hello');
    const df = await performBrowserHandshake(hFail, 'sess-unify-fail1', 'dv_f1', true);
    const sealedFail = await sealWorkerCredentials(df.binding, df.binding.pkW, {
      ownerDid,
      grantGeneration: 1,
      allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
      delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:revoked1' } },
      userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
    });
    hFail.deliver({
      type: 'ciphertext_frame',
      v: 1,
      sessionId: 'sess-unify-fail1',
      deviceId: 'dv_f1',
      frame: await df.channel.sealFrame('session.seal', { requestId: 'seal-fail', envelope: sealedFail }),
    });
    await hFail.waitForSent('ciphertext_frame', 1);
    const failResp = await df.channel.openFrame<{ status: number; body: { code: string } }>(
      (
        hFail.sent.filter(m => m.type === 'ciphertext_frame')[0] as Extract<
          WorkerToRelayMessage,
          { type: 'ciphertext_frame' }
        >
      ).frame,
    );
    assert.equal(failResp.type, 'rpc.response');
    assert.equal(failResp.payload.status, 403);
    assert.equal(failResp.payload.body.code, 'DEVICE_REVOKED');
    assert.equal(rFail.getOwnerDid(), undefined);
    assert.equal(shutReason, 'fatal_security_error');
    await rm(`${workDir}-fail`, { recursive: true, force: true });

    // 2. Unified auth + inline-save `session.refresh_grants` on SAME worker.
    const harness = makeFakeWsHarness();
    let refreshedCount = 0;
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-unify-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-unify-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate(proof) {
          return { valid: true, modules: proof.allowedProtocols };
        },
        async refreshSession(creds) {
          refreshedCount += 1;
          return { modules: creds.allowedProtocols };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const d1 = await performBrowserHandshake(harness, 'sess-unify-0001', 'dv_u1', true);
      const s1 = await sealWorkerCredentials(d1.binding, d1.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:u1' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-unify-0001',
        deviceId: 'dv_u1',
        frame: await d1.channel.sealFrame('session.seal', { requestId: 'seal-u1', envelope: s1 }),
      });
      await harness.waitForSent('ciphertext_frame', 1);
      await d1.channel.openFrame(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[0] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );

      // Enqueue a job before refresh — prove SAME worker instance stays alive.
      const ws = runtime.getWorkspace()!;
      const jobBefore = ws.submit(
        ownerDid,
        'assistant.turn',
        { text: 'Pending review', conversationKey: 'conv_inline_00001' },
        'req-inline-1',
      );
      const sentBefore = harness.sent.filter(m => m.type === 'ciphertext_frame').length;

      // Refresh grants in place adding TASKS_URI.
      const sRefresh = await sealWorkerCredentials(d1.binding, d1.binding.pkW, {
        ownerDid,
        grantGeneration: 2,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, TASKS_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:u1-refresh' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-unify-0001',
        deviceId: 'dv_u1',
        frame: await d1.channel.sealFrame('session.refresh_grants', { requestId: 'ref-1', envelope: sRefresh }),
      });
      type ReadyRefreshFrame = { type: string; payload: { requestId: string; modules: string[] } };
      let readyRefresh: ReadyRefreshFrame | undefined;
      for (let idx = sentBefore + 1; !readyRefresh && idx <= sentBefore + 10; idx += 1) {
        await harness.waitForSent('ciphertext_frame', idx);
        const opened = await d1.channel.openFrame(
          (
            harness.sent.filter(m => m.type === 'ciphertext_frame')[idx - 1] as Extract<
              WorkerToRelayMessage,
              { type: 'ciphertext_frame' }
            >
          ).frame,
        );
        if (opened.type === 'session.ready') {
          readyRefresh = opened as ReadyRefreshFrame;
        }
      }
      assert.ok(readyRefresh);
      assert.equal(readyRefresh.payload.requestId, 'ref-1');
      assert.deepEqual(readyRefresh.payload.modules, [BRIAND_PRIVATE_PROTOCOL_URI, TASKS_URI]);
      assert.equal(refreshedCount, 1);
      assert.equal(runtime.getWorkspace(), ws);
      assert.equal(ws.coordinator.jobs.get(ownerDid, jobBefore.id).id, jobBefore.id);

      // Missing private scope rejected on reseal.
      const dNoPriv = await performBrowserHandshake(harness, 'sess-unify-0001', 'dv_nopriv', false);
      const countNoPriv = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      const sNoPriv = await sealWorkerCredentials(dNoPriv.binding, dNoPriv.binding.pkW, {
        ownerDid,
        grantGeneration: 3,
        allowedProtocols: [TASKS_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:nopriv' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-unify-0001',
        deviceId: 'dv_nopriv',
        frame: await dNoPriv.channel.sealFrame('session.seal', { requestId: 'seal-nopriv', envelope: sNoPriv }),
      });
      await harness.waitForSent('ciphertext_frame', countNoPriv + 1);
      const noPrivResp = await dNoPriv.channel.openFrame<{ status: number; body: { code: string } }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[countNoPriv] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(noPrivResp.payload.body.code, 'PRIVATE_VAULT_SCOPE_REQUIRED');

      // Delegate mismatch rejected on `device_join`.
      const dMis = await performBrowserHandshake(harness, 'sess-unify-0001', 'dv_mis', false);
      const countMis = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-unify-0001',
        deviceId: 'dv_mis',
        frame: await dMis.channel.sealFrame('device_join', {
          deviceId: 'dv_mis',
          ownerDid,
          delegateDid: 'did:jwk:claimed',
          delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:actual' } },
          allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
          peerTimeSeconds: NOW_SEC,
          keyId,
          kUserProof: await computeDeviceJoinKUserProof(kUser, {
            sessionId: 'sess-unify-0001',
            deviceId: 'dv_mis',
            challengeB: dMis.binding.challengeB,
            pkB: dMis.binding.pkB,
            pkW: dMis.binding.pkW,
            delegateDid: 'did:jwk:actual',
          }),
        }),
      });
      await harness.waitForSent('ciphertext_frame', countMis + 1);
      const misResp = await dMis.channel.openFrame<{ code: string }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[countMis] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(misResp.payload.code, 'DELEGATE_MISMATCH');

      // Wrong `kUserProof` rejected on `device_join`.
      const dBadProof = await performBrowserHandshake(harness, 'sess-unify-0001', 'dv_badproof', false);
      const countBadProof = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-unify-0001',
        deviceId: 'dv_badproof',
        frame: await dBadProof.channel.sealFrame('device_join', {
          deviceId: 'dv_badproof',
          ownerDid,
          delegateDid: 'did:jwk:bp',
          delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:bp' } },
          allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
          peerTimeSeconds: NOW_SEC,
          keyId,
          kUserProof: encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        }),
      });
      await harness.waitForSent('ciphertext_frame', countBadProof + 1);
      const badProofResp = await dBadProof.channel.openFrame<{ code: string }>(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[countBadProof] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );
      assert.equal(badProofResp.payload.code, 'INVALID_JOIN_PROOF');
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('fails closed when checkpoint persistence fails, populates real digest/targetDataCid, and cancels forgotten jobs', async () => {
    const ownerDid = 'did:dht:cpforget0001';
    const workDir = await mkdtemp(join(tmpdir(), 'briand-cpforget-'));
    const harness = makeFakeWsHarness();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let dwnMutations = 0;
    let putOk = false;
    const savedCheckpoints: CheckpointOutboxState[] = [];
    const forgottenCalls: Array<{ records: readonly string[]; jobs: readonly string[] }> = [];
    const queueClient: ConfidentialQueueClient = {
      async putCheckpoint() {
        return { ok: putOk };
      },
      async confirmCheckpoint() {
        return { ok: true };
      },
      async putResult() {
        return { ok: true };
      },
      async putError() {
        return { ok: true };
      },
      async postEvent() {
        return { ok: true };
      },
    };
    const audits: AuditEvent[] = [];

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-cpforget-01',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-cpforget-01/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      queueClient,
      dwnBackend: makeMockDwn({
        forget(recordIds, jobIds) {
          forgottenCalls.push({ records: recordIds, jobs: jobIds });
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      onAudit: e => audits.push(e),
      poweroff: async () => {},
    });

    const coord = new ConfidentialWorkerCoordinator({
      ownerDid,
      pollMs: 500,
      executeDwn: async () => {
        dwnMutations += 1;
        return { committed: true, recordId: 'rec-1', dataCid: 'bafy1' };
      },
      onBeforeDwnWrite: async cp => {
        savedCheckpoints.push(cp);
        await runtime.persistEncryptedCheckpoint(cp);
      },
      onForgetSources: (records, jobs) => {
        forgottenCalls.push({ records, jobs });
      },
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-cpforget-01', 'dv_cp1', true);
      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:cp1' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-cpforget-01',
        deviceId: 'dv_cp1',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-cp', envelope: sealed }),
      });
      await harness.waitForSent('ciphertext_frame', 1);

      // Failed checkpoint persistence MUST abort DWN write and NOT audit checkpoint_saved.
      await assert.rejects(
        () =>
          coord.executeBackgroundData(ownerDid, {
            operation: 'commit',
            module: BRIAND_PRIVATE_PROTOCOL_URI,
            path: 'memory',
            operationId: 'op-fail-1',
            data: { text: 'should not write' },
            sourceJobId: 'job-cp-1',
          }),
        /CHECKPOINT_PERSIST_FAILED|checkpoint/i,
      );
      assert.equal(dwnMutations, 0);
      assert.equal(
        audits.some(a => a.event === 'checkpoint_saved'),
        false,
      );

      // Succeeded checkpoint persistence computes real SHA-256 digest & DAG-PB targetDataCid.
      putOk = true;
      await coord.executeBackgroundData(ownerDid, {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'memory',
        operationId: 'op-ok-1',
        data: { text: 'confirmed write' },
        sourceJobId: 'job-cp-2',
      });
      assert.equal(dwnMutations, 1);
      const lastCp = savedCheckpoints[savedCheckpoints.length - 1]!;
      assert.match(lastCp.digest, /^[0-9a-f]{64}$/);
      assert.match(lastCp.targetDataCid, /^baf[a-z2-7]+$/);
      assert.equal(lastCp.jobId, 'job-cp-2');

      // Real purgeOwner cancels active job and invokes onForgetSources; waiting_review excluded from hasActiveJobs().
      const job = coord.jobs.enqueue({
        ownerDid,
        kind: 'assistant.turn',
        title: 'Forgettable',
        input: { conversationId: 'conv-forget-9', text: 'secret' },
        idempotencyKey: 'req-forget-9',
      });
      assert.equal(coord.hasActiveJobs(), true);
      const lease = coord.jobs.claim(30_000)!;
      coord.jobs.wait(lease, 'waiting_review', { code: 'NEED_REVIEW', message: 'Check' });
      assert.equal(coord.hasActiveJobs(), false);

      const purged = await coord.purgeOwner(ownerDid, { recordIds: [], conversationIds: ['conv-forget-9'] });
      assert.equal(purged.ok, true);
      assert.equal(purged.forgottenCount, 1);
      assert.deepEqual(purged.forgottenJobIds, [job.id]);
      assert.equal(coord.jobs.get(ownerDid, job.id).status, 'cancelled');
      assert.equal(forgottenCalls.length, 1);
      assert.throws(
        () =>
          coord.jobs.enqueue({
            ownerDid,
            kind: 'assistant.turn',
            title: 'Late retry',
            input: { conversationId: 'conv-forget-9', text: 'retry' },
            idempotencyKey: 'req-forget-retry',
          }),
        /forgotten/i,
      );
    } finally {
      await coord.close();
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('chunks large encrypted RPC requests/responses, bounds oversized job events, and drains after last tab closes', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-chunk-drain-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:chunkowner01';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let poweroffReason: ShutdownReason | undefined;

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-chunk-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-chunk-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      tabsClosedDrainMs: 60,
      onEncryptedRpc: async req => {
        const body = req.body as { payload: string };
        return {
          requestId: req.requestId,
          status: 200,
          body: { echoLen: body.payload.length, big: 'R'.repeat(600 * 1024) },
        };
      },
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async r => {
        poweroffReason = r;
      },
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-chunk-0001', 'dv_ch1', true);
      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:ch1' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-chunk-0001',
        deviceId: 'dv_ch1',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-ch', envelope: sealed }),
      });
      await harness.waitForSent('ciphertext_frame', 1);
      await dev.channel.openFrame(
        (
          harness.sent.filter(m => m.type === 'ciphertext_frame')[0] as Extract<
            WorkerToRelayMessage,
            { type: 'ciphertext_frame' }
          >
        ).frame,
      );

      // 250 KiB chunked request -> 600 KiB chunked response.
      const largeReqJson = JSON.stringify({
        requestId: 'rpc-big-1',
        method: 'POST',
        path: '/api/background/echo',
        body: { payload: 'Q'.repeat(250 * 1024) },
      });
      const reqMid = Math.ceil(largeReqJson.length / 2);
      const sentBefore = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-chunk-0001',
        deviceId: 'dv_ch1',
        frame: await dev.channel.sealFrame('rpc.request.chunk', {
          requestId: 'rpc-big-1',
          chunkIndex: 0,
          totalChunks: 2,
          data: largeReqJson.slice(0, reqMid),
        }),
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-chunk-0001',
        deviceId: 'dv_ch1',
        frame: await dev.channel.sealFrame('rpc.request.chunk', {
          requestId: 'rpc-big-1',
          chunkIndex: 1,
          totalChunks: 2,
          data: largeReqJson.slice(reqMid),
        }),
      });
      const respChunks: string[] = [];
      let totalRespChunks = 0;
      for (let i = sentBefore + 1; respChunks.length === 0 || respChunks.length < totalRespChunks; i += 1) {
        await harness.waitForSent('ciphertext_frame', i);
        const opened = await dev.channel.openFrame<{
          requestId: string;
          chunkIndex: number;
          totalChunks: number;
          data: string;
        }>(
          (
            harness.sent.filter(m => m.type === 'ciphertext_frame')[i - 1] as Extract<
              WorkerToRelayMessage,
              { type: 'ciphertext_frame' }
            >
          ).frame,
        );
        assert.equal(opened.type, 'rpc.response.chunk');
        assert.ok(Buffer.byteLength(opened.payload.data, 'utf8') <= RPC_CHUNK_PLAINTEXT_BYTES);
        totalRespChunks = opened.payload.totalChunks;
        respChunks[opened.payload.chunkIndex] = opened.payload.data;
      }
      assert.ok(totalRespChunks >= 3);
      const reassembled = JSON.parse(respChunks.join('')) as {
        status: number;
        body: { echoLen: number; big: string };
      };
      assert.equal(reassembled.status, 200);
      assert.equal(reassembled.body.echoLen, 250 * 1024);
      assert.equal(reassembled.body.big.length, 600 * 1024);

      // Oversized job (> 128 KiB result) emits bounded truncated summary event.
      const ws = runtime.getWorkspace()!;
      const bigJob = ws.coordinator.jobs.enqueue({
        ownerDid,
        kind: 'assistant.turn',
        title: 'Big job',
        input: { text: 'Big output test', conversationKey: 'conv_big_event_001' },
        idempotencyKey: 'req-big-evt',
      });
      const lease = ws.coordinator.jobs.claim(30_000)!;
      const bigSentBefore = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      ws.coordinator.jobs.wait(
        lease,
        'waiting_review',
        { code: 'REVIEW', message: 'Check' },
        { big: 'X'.repeat(MAX_EVENT_SUMMARY_BYTES + 20_000) },
      );
      type TruncatedEventFrame = {
        type: 'event';
        payload: { topic: string; jobId: string; status: string; stage: string; truncated: boolean };
      };
      let evtOpened: TruncatedEventFrame | undefined;
      for (let i = bigSentBefore + 1; !evtOpened && i <= bigSentBefore + 5; i += 1) {
        await harness.waitForSent('ciphertext_frame', i);
        const opened = await dev.channel.openFrame(
          (
            harness.sent.filter(m => m.type === 'ciphertext_frame')[i - 1] as Extract<
              WorkerToRelayMessage,
              { type: 'ciphertext_frame' }
            >
          ).frame,
        );
        if (opened.type === 'event' && (opened.payload as { truncated?: boolean }).truncated) {
          evtOpened = opened as TruncatedEventFrame;
        }
      }
      assert.ok(evtOpened, 'expected truncated jobs event');
      assert.equal(evtOpened.payload.topic, 'jobs');
      assert.equal(evtOpened.payload.jobId, bigJob.id);
      assert.equal(evtOpened.payload.truncated, true);

      // With only a `waiting_review` job, closing last tab drains and powers off with tabs_closed_drained!
      harness.deliver({
        type: 'device_disconnected',
        v: 1,
        sessionId: 'sess-chunk-0001',
        deviceId: 'dv_ch1',
        remainingDevices: 0,
      });
      await new Promise(resolve => setTimeout(resolve, 140));
      assert.equal(poweroffReason, 'tabs_closed_drained');
      assert.equal(runtime.isShuttingDown(), true);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('hardens reconnect token, peer clock rejection, device cap, single-bind guard, recv serialization, checkpointSeq/module, routes, file access, and strong sandbox gate', async () => {
    // 1. worker_session_token switches reconnect subprotocol to briand-reconnect.<token> and clears on close.
    const reconnectProtocols: Array<string[] | undefined> = [];
    const reconnectListeners: Array<Record<string, Array<(e: unknown) => void>>> = [];
    const reconnectSockets: WebSocketLike[] = [];
    class ReconnectFakeWs {
      constructor(_url: string, opts?: string | string[]) {
        reconnectProtocols.push(Array.isArray(opts) ? opts : undefined);
        const listeners: Record<string, Array<(e: unknown) => void>> = {};
        reconnectListeners.push(listeners);
        const sock: WebSocketLike = {
          readyState: 1,
          send() {},
          close() {
            (sock as { readyState: number }).readyState = 3;
            for (const cb of listeners.close ?? []) cb({ code: 1006 });
          },
          addEventListener(type, cb) {
            listeners[type] ??= [];
            listeners[type].push(cb);
          },
        };
        reconnectSockets.push(sock);
        return sock as unknown as ReconnectFakeWs;
      }
    }
    const relay = new ConfidentialRelayClient({
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-recon-0001/worker',
      sessionId: 'sess-recon-0001',
      protocols: ['briand-worker-v1', 'briand-instance.bw-recon0001'],
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      webSocketCtor: ReconnectFakeWs as unknown as new (url: string) => WebSocketLike,
      onMessage: () => {},
    });
    relay.connect();
    assert.deepEqual(reconnectProtocols[0], ['briand-worker-v1', 'briand-instance.bw-recon0001']);
    for (const cb of reconnectListeners[0]!.open ?? []) cb({});
    const token = 'tok_reconnect_secret_0123456789abcdef';
    for (const cb of reconnectListeners[0]!.message ?? []) {
      cb({
        data: JSON.stringify({
          type: 'worker_session_token',
          v: 1,
          sessionId: 'sess-recon-0001',
          workerReconnectToken: token,
        }),
      });
    }
    reconnectSockets[0]!.close();
    for (let i = 0; i < 200 && reconnectProtocols.length < 2; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.deepEqual(reconnectProtocols[1], [
      'briand-worker-v1',
      'briand-instance.bw-recon0001',
      `briand-reconnect.${token}`,
    ]);
    relay.close('done');
    assert.equal((relay as unknown as { workerReconnectToken?: string }).workerReconnectToken, undefined);

    // 2. Peer clock skew does NOT kill live VM; concurrent initial session.seal only activates once;
    //    recvChain serializes overlapping frames; checkpoint_ct preserves checkpointSeq and module;
    //    machine routes return 404 without fleetLedger.
    const workDir = await mkdtemp(join(tmpdir(), 'briand-harden-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:hardened0001';
    const workspaceId = 'ws_hardened_opaque_0001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let initCalls = 0;
    const confirmedSeqs: Array<{ jobId: string; seq: number }> = [];
    const audits: AuditEvent[] = [];
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-harden-0001',
      instanceId: 'bw-harden0001',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-harden-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      queueClient: {
        async putCheckpoint() {
          return { ok: true };
        },
        async confirmCheckpoint({ jobId, checkpointSeq }) {
          confirmedSeqs.push({ jobId, seq: checkpointSeq });
          return { ok: true };
        },
        async putResult() {
          return { ok: true };
        },
        async putError() {
          return { ok: true };
        },
        async postEvent() {
          return { ok: true };
        },
      },
      dwnBackend: makeMockDwn({
        async initializeSession() {
          initCalls += 1;
          await new Promise(r => setTimeout(r, 40));
        },
        async probeRecordVersion(_mod, _path, recordId) {
          if (recordId === 'rec-seq-7') return { status: 'exists', cid: 'cid-seq-7' };
          return { status: 'permission_denied' };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      onAudit: e => audits.push(e),
      poweroff: async () => {},
    });
    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');

      // Peer clock skew rejected without killing live VM.
      harness.deliver({
        type: 'browser_hello',
        v: 1,
        sessionId: 'sess-harden-0001',
        deviceId: 'dev-skew',
        challengeB: randomSessionChallenge(),
        pkB: (await generateX25519RawKeyPair()).publicKeyBase64Url,
        clientTimeMs: (BUILD_TIME - 10) * 1000,
      });
      for (
        let i = 0;
        i < 200 && !audits.some(e => e.event === 'clock_rejected' && e.code === 'BROWSER_CLOCK_BEFORE_IMAGE_BUILD');
        i += 1
      ) {
        await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(runtime.isShuttingDown(), false);
      assert.ok(audits.some(e => e.event === 'clock_rejected' && e.code === 'BROWSER_CLOCK_BEFORE_IMAGE_BUILD'));

      // Concurrent initial session.seal across two devices invokes initializeSession strictly once.
      const devA = await performBrowserHandshake(harness, 'sess-harden-0001', 'dev-a', true);
      const devB = await performBrowserHandshake(harness, 'sess-harden-0001', 'dev-b', true);
      const sealedA = await sealWorkerCredentials(devA.binding, devA.binding.pkW, {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:deva' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      const sealedB = await sealWorkerCredentials(devB.binding, devB.binding.pkW, {
        ownerDid: 'did:dht:otherowner02',
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:devb' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      const frameA = await devA.channel.sealFrame('session.seal', { requestId: 'seal-a', envelope: sealedA });
      const frameB = await devB.channel.sealFrame('session.seal', { requestId: 'seal-b', envelope: sealedB });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-harden-0001',
        deviceId: 'dev-a',
        frame: frameA,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-harden-0001',
        deviceId: 'dev-b',
        frame: frameB,
      });
      for (let i = 0; i < 200 && !runtime.getOwnerDid(); i += 1) await new Promise(r => setTimeout(r, 15));
      await new Promise(r => setTimeout(r, 80));
      assert.equal(initCalls, 1);

      const getDevAFrames = () =>
        harness.sent.filter(
          (m): m is Extract<WorkerToRelayMessage, { type: 'ciphertext_frame' }> =>
            m.type === 'ciphertext_frame' && m.deviceId === 'dev-a',
        );
      let devAOpenedCount = 0;
      const openNewDevAFrames = async <T = Record<string, unknown>>() => {
        const out: Array<{ type: string; payload: T }> = [];
        const frames = getDevAFrames();
        while (devAOpenedCount < frames.length) {
          out.push(await devA.channel.openFrame<T>(frames[devAOpenedCount]!.frame));
          devAOpenedCount += 1;
        }
        return out;
      };

      // Overlapping monotonic recv frames execute in strict arrival order; wait for both pong replies deterministically.
      const ping1 = await devA.channel.sealFrame('ping', {});
      const ping2 = await devA.channel.sealFrame('ping', {});
      const beforeRejects = audits.filter(e => e.code === 'REPLAY_DETECTED' || e.code === 'FRAME_REJECTED').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-harden-0001',
        deviceId: 'dev-a',
        frame: ping1,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-harden-0001',
        deviceId: 'dev-a',
        frame: ping2,
      });
      let pongsSeen = 0;
      for (let attempt = 0; attempt < 200 && pongsSeen < 2; attempt += 1) {
        for (const opened of await openNewDevAFrames()) {
          if (opened.type === 'pong') pongsSeen += 1;
        }
        if (pongsSeen < 2) await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(pongsSeen, 2, 'expected both pong replies for overlapping pings');
      assert.equal(
        audits.filter(e => e.code === 'REPLAY_DETECTED' || e.code === 'FRAME_REJECTED').length,
        beforeRejects,
      );

      // Reconcile checkpoint clears exact checkpointSeq=7 and includes module on paused_permission.
      const cpCommitted = await encryptQueueEnvelope(
        kUser,
        {
          workspace: workspaceId,
          jobId: 'job-seq-7',
          keyId,
          field: 'checkpoint_ct',
          direction: 'worker_to_queue',
        },
        {
          operationId: 'op-seq-7',
          jobId: 'job-seq-7',
          checkpointSeq: 7,
          kind: 'write',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'memory',
          recordId: 'rec-seq-7',
          expectedDataCid: null,
          targetDataCid: 'cid-seq-7',
          digest: '00'.repeat(32),
          createdAt: new Date(NOW_MS).toISOString(),
        } satisfies CheckpointOutboxState,
      );
      const cpDenied = await encryptQueueEnvelope(
        kUser,
        {
          workspace: workspaceId,
          jobId: 'job-denied-mod',
          keyId,
          field: 'checkpoint_ct',
          direction: 'worker_to_queue',
        },
        {
          operationId: 'op-denied-mod',
          jobId: 'job-denied-mod',
          checkpointSeq: 8,
          kind: 'write',
          module: 'https://briand.app/modules/notes/v1',
          path: 'note',
          recordId: 'rec-denied-mod',
          expectedDataCid: null,
          targetDataCid: 'cid-denied',
          digest: '11'.repeat(32),
          createdAt: new Date(NOW_MS).toISOString(),
        } satisfies CheckpointOutboxState,
      );
      const outcomes = await runtime.reconcileCheckpoints([cpCommitted, cpDenied]);
      assert.deepEqual(confirmedSeqs, [{ jobId: 'job-seq-7', seq: 7 }]);
      assert.equal(outcomes[0]?.state, 'committed_cleared');
      assert.equal(outcomes[1]?.state, 'paused_permission');
      if (outcomes[1]?.state === 'paused_permission') {
        assert.equal(outcomes[1].module, 'https://briand.app/modules/notes/v1');
      }
      // reconcileCheckpoints advances checkpointSeq past 8 so retry writes never regress.
      assert.equal((runtime as unknown as { checkpointSeq: number }).checkpointSeq, 8);

      // Chunked RPC rejects totalChunks > 256 before allocating an oversized sparse array.
      const badChunkFrame = await devA.channel.sealFrame('rpc.request.chunk', {
        requestId: 'req-too-many-chunks',
        chunkIndex: 0,
        totalChunks: 257,
        data: 'x',
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-harden-0001',
        deviceId: 'dev-a',
        frame: badChunkFrame,
      });
      let chunkRespOpened:
        | { type: string; payload: { requestId: string; status: number; body: { code: string } } }
        | undefined;
      for (let attempt = 0; attempt < 200 && !chunkRespOpened; attempt += 1) {
        const openedFrames = await openNewDevAFrames<{
          requestId: string;
          status: number;
          body: { code: string };
        }>();
        for (const opened of openedFrames) {
          if (opened.type === 'rpc.response' && opened.payload.requestId === 'req-too-many-chunks') {
            chunkRespOpened = opened;
          }
        }
        if (!chunkRespOpened) await new Promise(r => setTimeout(r, 15));
      }
      assert.ok(chunkRespOpened, 'expected rpc.response for req-too-many-chunks');
      assert.equal(chunkRespOpened.payload.status, 400);
      assert.equal(chunkRespOpened.payload.body.code, 'INVALID_RPC_CHUNK');

      // background-routes returns clean 404 for /machine/status and /machine/wake without fleetLedger.
      const app = express();
      app.use(express.json());
      app.use(
        '/api/background',
        createBackgroundRouter({
          auth: createLoopbackAuth(() => ownerDid),
          workspace: runtime.getWorkspace()!,
        }),
      );
      app.use(createLoopbackErrorHandler());
      const srv = app.listen(0, '127.0.0.1');
      await new Promise<void>(resolve => srv.once('listening', resolve));
      const port = (srv.address() as { port: number }).port;
      try {
        const statusRes = await fetch(`http://127.0.0.1:${port}/api/background/machine/status`);
        const wakeRes = await fetch(`http://127.0.0.1:${port}/api/background/machine/wake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        assert.equal(statusRes.status, 404);
        assert.equal(wakeRes.status, 404);
      } finally {
        srv.close();
      }

      // Device cap (16) evicts oldest unverified entry without growing past 16.
      const devMap = (runtime as unknown as { devices: Map<string, unknown> }).devices;
      for (let i = 0; i < 20; i += 1) {
        await performBrowserHandshake(harness, 'sess-harden-0001', `dev-cap-${i}`, false);
      }
      assert.ok(devMap.size <= 16, `expected devices.size <= 16, got ${devMap.size}`);

      // pendingRpcChunks purged on disconnect.
      const pendingMap = (
        runtime as unknown as {
          pendingRpcChunks: Map<string, { deviceId: string; timer: ReturnType<typeof setTimeout> }>;
        }
      ).pendingRpcChunks;
      const chunkTimer = setTimeout(() => {}, 60_000);
      pendingMap.set('dev-a\0req-stale', { deviceId: 'dev-a', timer: chunkTimer });
      harness.deliver({
        type: 'device_disconnected',
        v: 1,
        sessionId: 'sess-harden-0001',
        deviceId: 'dev-a',
        remainingDevices: 0,
      });
      await new Promise(r => setTimeout(r, 25));
      assert.equal(pendingMap.has('dev-a\0req-stale'), false);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }

    // 3. ConfidentialWorkerCoordinator prepared-checkpoint hook + multi-write cleanup + appArtifact 501.
    let warnedCode: string | undefined;
    const preparedSeen: CheckpointOutboxState[] = [];
    const clearedOps: Array<{ opId: string; jobId: string }> = [];
    const prepCoord = new ConfidentialWorkerCoordinator({
      ownerDid,
      supportsPreparedCheckpoint: true,
      onBeforeDwnWrite: async cp => {
        preparedSeen.push(cp);
      },
      onDwnWriteConfirmed: async (opId, jobId) => {
        clearedOps.push({ opId, jobId });
        if (opId === 'op-real-1') throw new Error('transient relay blip');
      },
      onCheckpointWarning: code => {
        warnedCode = code;
      },
      executeDwn: async (_op, _assertActive, hooks) => {
        await hooks?.onBeforeSend?.({
          operationId: 'op-real-1',
          kind: 'write',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'memory',
          recordId: 'real-rec-id-1',
          expectedDataCid: null,
          targetDataCid: 'real-jwe-cid-1',
          digest: 'ab'.repeat(32),
        });
        await hooks?.onBeforeSend?.({
          operationId: 'op-real-2',
          kind: 'write',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'memory',
          recordId: 'real-rec-id-2',
          expectedDataCid: null,
          targetDataCid: 'real-jwe-cid-2',
          digest: 'cd'.repeat(32),
        });
        return { committed: true, recordId: 'real-rec-id-2', dataCid: 'real-jwe-cid-2' };
      },
    });
    try {
      const res = await prepCoord.executeBackgroundData(ownerDid, {
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId: 'op-real-1',
        data: { content: 'hello' },
      });
      assert.equal(res.committed, true);
      assert.equal(preparedSeen.length, 2);
      assert.equal(preparedSeen[0]?.recordId, 'real-rec-id-1');
      assert.equal(preparedSeen[1]?.recordId, 'real-rec-id-2');
      assert.equal(clearedOps.length, 2);
      assert.deepEqual(
        clearedOps.map(c => c.opId),
        ['op-real-1', 'op-real-2'],
      );
      assert.equal(warnedCode, 'CHECKPOINT_CLEAR_FAILED');
      await assert.rejects(() => prepCoord.appArtifact(), {
        code: 'CONFIDENTIAL_MICROAPP_BUILD_UNAVAILABLE',
        status: 501,
      });
      await assert.rejects(() => prepCoord.deleteAppArtifact(), {
        code: 'CONFIDENTIAL_MICROAPP_BUILD_UNAVAILABLE',
        status: 501,
      });
    } finally {
      await prepCoord.close();
    }

    // 3b. Production createBoundConfidentialDwnBackend exposes supportsPreparedCheckpoint and forwards hooks.
    let forwardedHookPresent = false;
    let currentInner: ConfidentialDwnBackend | undefined;
    const boundBackend = createBoundConfidentialDwnBackend({
      getInner: () => currentInner,
      async initializeSession() {},
      async verifyDeviceDelegate() {
        return { valid: true };
      },
      async probeRecordVersion() {
        return { status: 'missing' };
      },
      async zeroize() {},
    });
    assert.equal(boundBackend.supportsPreparedCheckpoint, true);
    await assert.rejects(async () => boundBackend.execute({ operation: 'status' }, () => {}), {
      code: 'NOT_READY',
      status: 503,
    });
    currentInner = makeMockDwn({
      async execute(_op, _assertActive, hooks) {
        forwardedHookPresent = typeof hooks?.onBeforeSend === 'function';
        await hooks?.onBeforeSend?.({
          operationId: 'op-bound-1',
          kind: 'write',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'memory',
          recordId: 'bound-rec-1',
          expectedDataCid: null,
          targetDataCid: 'bound-cid-1',
          digest: 'ef'.repeat(32),
        });
        return { committed: true, recordId: 'bound-rec-1', dataCid: 'bound-cid-1' };
      },
    });
    let boundHookFired = false;
    await boundBackend.execute({ operation: 'status' }, () => {}, {
      onBeforeSend: async () => {
        boundHookFired = true;
      },
    });
    assert.equal(forwardedHookPresent, true);
    assert.equal(boundHookFired, true);

    // 4. requiredFileAccess accepts briand-private/v1 and requests it when confidential.
    assert.deepEqual(
      requiredFileAccess(undefined, [BRIAND_PRIVATE_PROTOCOL_URI], { keepOriginalFiles: true, confidential: true }),
      { [FILES_PROTOCOL_URI]: 'write' },
    );
    assert.deepEqual(requiredFileAccess(undefined, [], { keepOriginalFiles: true, confidential: true }), {
      [BRIAND_PRIVATE_PROTOCOL_URI]: 'read',
      [FILES_PROTOCOL_URI]: 'write',
    });

    // 5. BRIAND_REQUIRE_STRONG_SANDBOX=1 fails closed cleanly in code-sandbox.ts when strong isolator unavailable.
    const prevStrong = process.env.BRIAND_REQUIRE_STRONG_SANDBOX;
    process.env.BRIAND_REQUIRE_STRONG_SANDBOX = '1';
    try {
      await assert.rejects(
        () => executeCodeLocally({ code: 'return 1;' }),
        err =>
          err instanceof Error &&
          ((err as { code?: string }).code === 'USER_NAMESPACES_ENABLED' ||
            (err as { code?: string }).code === 'SANDBOX_ISOLATION_UNAVAILABLE'),
      );
    } finally {
      if (prevStrong === undefined) delete process.env.BRIAND_REQUIRE_STRONG_SANDBOX;
      else process.env.BRIAND_REQUIRE_STRONG_SANDBOX = prevStrong;
    }
  });

  it('preserves braveApiKey across reconnect relay_ready frames without key', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-brave-'));
    const harness = makeFakeWsHarness();
    const observedKeys: Array<string | undefined> = [];
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-brave-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-brave-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      onRelayReady: ready => {
        observedKeys.push(ready.braveApiKey);
      },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');

      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-brave-0001',
        workerProxyToken: 'bpt_first',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 60_000,
        braveApiKey: 'BSA_live_secret_test',
      });
      await harness.waitForSent('worker_status', 1);

      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-brave-0001',
        workerProxyToken: 'bpt_first',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 120_000,
      });
      await harness.waitForSent('worker_status', 2);

      assert.deepEqual(observedKeys, ['BSA_live_secret_test', 'BSA_live_secret_test']);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('keeps VM alive on transient initial seal errors and allows clean retry on the same VM', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-transient-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:alice_retry_01';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let delegateReachable = false;
    let failInitOnce = true;
    let shutdownReason: ShutdownReason | undefined;

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-retry-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-retry-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate(proof) {
          if (!delegateReachable) return { valid: false, reason: 'unreachable' };
          return { valid: true, modules: proof.allowedProtocols };
        },
        async initializeSession() {
          if (failInitOnce) {
            failInitOnce = false;
            throw new Error('temporary storage outage');
          }
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async r => {
        shutdownReason = r;
      },
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');

      const sendSeal = async (deviceId: string, requestId: string, frameIndex: number) => {
        const dev = await performBrowserHandshake(harness, 'sess-retry-0001', deviceId, true);
        const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
          ownerDid,
          grantGeneration: 1,
          allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
          delegatedDwnSession: { delegatePortableDid: { uri: `did:jwk:${deviceId}` } },
          userKey: {
            schemaVersion: 1,
            keyId,
            kUser: encodeBase64Url(kUser),
            createdAt: new Date(NOW_MS).toISOString(),
          },
        });
        harness.deliver({
          type: 'ciphertext_frame',
          v: 1,
          sessionId: 'sess-retry-0001',
          deviceId,
          frame: await dev.channel.sealFrame('session.seal', { requestId, envelope: sealed }),
        });
        const respFrame = await harness.waitForSent('ciphertext_frame', frameIndex);
        return dev.channel.openFrame<{ status?: number; ready?: boolean; body?: { code?: string } }>(respFrame.frame);
      };

      // 1. DWN unreachable returns 503 DWN_UNAVAILABLE without powering off VM.
      const r1 = await sendSeal('dv_try1', 'req-1', 1);
      assert.equal(r1.type, 'rpc.response');
      assert.equal(r1.payload.status, 503);
      assert.equal(r1.payload.body?.code, 'DWN_UNAVAILABLE');
      assert.equal(shutdownReason, undefined);
      assert.equal(runtime.getOwnerDid(), undefined);

      // 2. Transient initializeSession throw returns 503 TRANSIENT_SESSION_ERROR without binding or powering off.
      delegateReachable = true;
      const r2 = await sendSeal('dv_try2', 'req-2', 2);
      assert.equal(r2.type, 'rpc.response');
      assert.equal(r2.payload.status, 503);
      assert.equal(r2.payload.body?.code, 'TRANSIENT_SESSION_ERROR');
      assert.equal(shutdownReason, undefined);
      assert.equal(runtime.getOwnerDid(), undefined);

      // 3. Third attempt on the SAME VM succeeds cleanly.
      const r3 = await sendSeal('dv_try3', 'req-3', 3);
      assert.equal(r3.type, 'session.ready');
      assert.equal(r3.payload.ready, true);
      assert.equal(runtime.getOwnerDid(), ownerDid);
      assert.equal(shutdownReason, undefined);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('reconciles pendingCheckpoints during reseal on reconnect', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-reseal-cp-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:alice_reseal_01';
    const workspaceId = 'ws_alice_reseal_0001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const confirmed: string[] = [];

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-reseal-cp1',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-reseal-cp1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      queueClient: {
        async submitJob() {},
        async fetchJob() {
          return undefined;
        },
        async listPendingJobs() {
          return [];
        },
        async listPendingCheckpoints() {
          return [];
        },
        async putCheckpoint() {
          return { ok: true };
        },
        async confirmCheckpoint({ jobId }: { jobId: string }) {
          confirmed.push(jobId);
          return { ok: true };
        },
        async putResult() {
          return { ok: true };
        },
        async putError() {
          return { ok: true };
        },
        async postEvent() {
          return { ok: true };
        },
      } as unknown as ConfidentialQueueClient,
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate(proof) {
          return { valid: true, modules: proof.allowedProtocols };
        },
        async probeRecordVersion() {
          return { status: 'exists', cid: 'cid-new' };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');

      const dev1 = await performBrowserHandshake(harness, 'sess-reseal-cp1', 'dv_init1', true);
      const seal1 = await sealWorkerCredentials(dev1.binding, dev1.binding.pkW, {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:dv_init1' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-reseal-cp1',
        deviceId: 'dv_init1',
        frame: await dev1.channel.sealFrame('seal_credentials', seal1),
      });
      await harness.waitForSent('ciphertext_frame', 1);

      // Second connection (isReseal === true) carries pendingCheckpoints.
      const cpState = {
        schemaVersion: 1 as const,
        operationId: 'op-reseal-1',
        jobId: 'job-reseal-1',
        kind: 'write' as const,
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'memory',
        recordId: 'rec-reseal-1',
        expectedDataCid: 'cid-old',
        targetDataCid: 'cid-new',
        digest: '00'.repeat(32),
        createdAt: new Date(NOW_MS).toISOString(),
      };
      const cpEnvelope = await encryptQueueEnvelope(
        kUser,
        {
          workspace: workspaceId,
          jobId: cpState.jobId,
          keyId,
          field: 'checkpoint_ct',
          direction: 'worker_to_queue',
        },
        cpState,
      );

      const dev2 = await performBrowserHandshake(harness, 'sess-reseal-cp1', 'dv_reconn2', false);
      const seal2 = await sealWorkerCredentials(dev2.binding, dev2.binding.pkW, {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:dv_reconn2' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
        pendingCheckpoints: [cpEnvelope],
      });
      const prevCount = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-reseal-cp1',
        deviceId: 'dv_reconn2',
        frame: await dev2.channel.sealFrame('seal_credentials', seal2),
      });
      await harness.waitForSent('ciphertext_frame', prevCount + 2);
      const dev2Frames = harness.sent.filter(
        (m): m is Extract<WorkerToRelayMessage, { type: 'ciphertext_frame' }> =>
          m.type === 'ciphertext_frame' && m.deviceId === 'dv_reconn2',
      );
      const readyOpened = await dev2.channel.openFrame<{ ok?: boolean }>(dev2Frames[0]!.frame);
      assert.equal(readyOpened.type, 'credentials_ready');
      const cpOpened = await dev2.channel.openFrame<{ outcomes: Array<{ state: string }> }>(dev2Frames[1]!.frame);
      assert.equal(cpOpened.type, 'checkpoint_reconciled');
      assert.equal(cpOpened.payload.outcomes[0]?.state, 'committed_cleared');
      assert.deepEqual(confirmed, ['job-reseal-1']);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('serializes overlapping mutating DWN writes per jobId and discards unsent checkpoints', async () => {
    const ownerDid = 'did:dht:serial-cp-1';
    let inFlight = 0;
    let maxInFlight = 0;
    const events: string[] = [];
    const coordinator = new ConfidentialWorkerCoordinator({
      ownerDid,
      supportsPreparedCheckpoint: true,
      executeDwn: async (op, assertActive, hooks) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const opId = 'operationId' in op && op.operationId ? op.operationId : 'op-x';
          events.push(`start:${opId}`);
          await hooks?.onBeforeSend?.({
            operationId: opId,
            kind: 'write',
            module: BRIAND_PRIVATE_PROTOCOL_URI,
            path: 'memory',
            recordId: `rec-${opId}`,
            expectedDataCid: null,
            targetDataCid: `cid-${opId}`,
            digest: '00'.repeat(32),
            sourceJobId: op.sourceJobId,
          });
          await new Promise(r => setTimeout(r, 20));
          assertActive();
          events.push(`done:${opId}`);
          return { committed: true, recordId: `rec-${opId}`, dataCid: `cid-${opId}` };
        } finally {
          inFlight -= 1;
        }
      },
      onBeforeDwnWrite: async cp => {
        events.push(`cp:${cp.operationId}`);
      },
      onDwnWriteConfirmed: async opId => {
        events.push(`confirm:${opId}`);
      },
    });
    try {
      await Promise.all([
        coordinator.executeBackgroundData(ownerDid, {
          operation: 'commit',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'memory',
          operationId: 'op-ser-1',
          sourceJobId: 'job-serial-1',
          data: { a: 1 },
        }),
        coordinator.executeBackgroundData(ownerDid, {
          operation: 'commit',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'memory',
          operationId: 'op-ser-2',
          sourceJobId: 'job-serial-1',
          data: { a: 2 },
        }),
      ]);
      assert.equal(maxInFlight, 1);
      assert.deepEqual(events, [
        'start:op-ser-1',
        'cp:op-ser-1',
        'done:op-ser-1',
        'confirm:op-ser-1',
        'start:op-ser-2',
        'cp:op-ser-2',
        'done:op-ser-2',
        'confirm:op-ser-2',
      ]);
    } finally {
      await coordinator.close();
    }
  });

  it('advances checkpointSeq on 409 CHECKPOINT_SEQ_REGRESSED and fails closed when confirmCheckpoint fails', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-cp-seq-'));
    const ownerDid = 'did:dht:cp-seq-1';
    const workspaceId = `ws_${(await sha256Hex(new TextEncoder().encode(`briand-private-workspace-v1:${ownerDid}`))).slice(0, 32)}`;
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const seenSeqs: number[] = [];
    let confirmOk = false;
    const queueClient: ConfidentialQueueClient = {
      putCheckpoint: async ({ checkpointSeq }) => {
        seenSeqs.push(checkpointSeq);
        if (seenSeqs.length === 1) {
          return { ok: false, status: 409, code: 'CHECKPOINT_SEQ_REGRESSED', currentCheckpointSeq: 7 };
        }
        return { ok: true, status: 200 };
      },
      confirmCheckpoint: async () => (confirmOk ? { ok: true, status: 200 } : { ok: false, status: 500 }),
      putResult: async () => ({ ok: true }),
      putError: async () => ({ ok: true }),
      postEvent: async () => ({ ok: true }),
    };
    const harness = makeFakeWsHarness();
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-cp-seq-1',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-cp-seq-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      queueClient,
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate(proof) {
          return { valid: true, modules: proof.allowedProtocols };
        },
        async probeRecordVersion() {
          return { status: 'exists', cid: 'cid-done' };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });
    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-cp-seq-1', 'dv_cpseq1', true);
      const seal = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:dv_cpseq1' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-cp-seq-1',
        deviceId: 'dv_cpseq1',
        frame: await dev.channel.sealFrame('seal_credentials', seal),
      });
      await harness.waitForSent('ciphertext_frame', 1);

      const cp: CheckpointOutboxState = {
        operationId: 'op-seq-1',
        jobId: 'job-seq-1',
        kind: 'write',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'memory',
        recordId: 'rec-seq-1',
        expectedDataCid: null,
        targetDataCid: 'cid-done',
        digest: '11'.repeat(32),
        createdAt: new Date(NOW_MS).toISOString(),
      };
      await runtime.persistEncryptedCheckpoint(cp);
      assert.deepEqual(seenSeqs, [1, 8]);

      // Failed confirm must throw and NOT clear pending checkpoint.
      await assert.rejects(
        () => runtime.clearCheckpoint('op-seq-1', 'job-seq-1', 8),
        /Could not confirm encrypted write checkpoint/,
      );
      const env = await encryptQueueEnvelope(
        kUser,
        {
          workspace: workspaceId,
          jobId: 'job-seq-1',
          keyId,
          field: 'checkpoint_ct',
          direction: 'worker_to_queue',
        },
        { ...cp, checkpointSeq: 8 },
      );
      const failReconcile = await runtime.reconcileCheckpoints([env]);
      assert.equal(failReconcile[0]?.state, 'paused_unreachable');
      confirmOk = true;
      const okReconcile = await runtime.reconcileCheckpoints([env]);
      assert.equal(okReconcile[0]?.state, 'committed_cleared');
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('createLoopbackErrorHandler preserves EntitlementError 402/403 structured code and metadata', async () => {
    const app = express();
    app.get('/limit', (_req, _res, next) => {
      next(
        new EntitlementError('You’ve reached your weekly Private AI allowance.', 402, 'WEEKLY_LIMIT_REACHED', {
          bucket: 'private_ai',
          resetsAt: '2027-01-08T00:00:00.000Z',
          isFinalWeek: true,
        }),
      );
    });
    app.use(createLoopbackErrorHandler());
    const srv = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => srv.once('listening', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/limit`);
      assert.equal(res.status, 402);
      const body = (await res.json()) as {
        code?: string;
        bucket?: string;
        resetsAt?: string;
        isFinalWeek?: boolean;
        error?: string;
      };
      assert.equal(body.code, 'WEEKLY_LIMIT_REACHED');
      assert.equal(body.bucket, 'private_ai');
      assert.equal(body.resetsAt, '2027-01-08T00:00:00.000Z');
      assert.equal(body.isFinalWeek, true);
      assert.doesNotMatch(body.error ?? '', /\$\d|credits/i);
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  it('suppresses terminal queue summary publication for forgotten job IDs', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-forget-pub-'));
    const ownerDid = 'did:dht:forget_pub_01';
    const workspaceId = `ws_${(await sha256Hex(new TextEncoder().encode(`briand-private-workspace-v1:${ownerDid}`))).slice(0, 32)}`;
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const published: string[] = [];
    const queueClient: ConfidentialQueueClient = {
      putCheckpoint: async () => ({ ok: true }),
      confirmCheckpoint: async () => ({ ok: true }),
      putResult: async ({ jobId }) => {
        published.push(`result:${jobId}`);
        return { ok: true };
      },
      putError: async ({ jobId }) => {
        published.push(`error:${jobId}`);
        return { ok: true };
      },
      postEvent: async () => ({ ok: true }),
    };
    const harness = makeFakeWsHarness();
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-forget-pub-1',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-forget-pub-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      queueClient,
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate(proof) {
          return { valid: true, modules: proof.allowedProtocols };
        },
        async probeRecordVersion() {
          return { status: 'missing' };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });
    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-forget-pub-1', 'dv_fgpub1', true);
      const seal = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:dv_fgpub1' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-forget-pub-1',
        deviceId: 'dv_fgpub1',
        frame: await dev.channel.sealFrame('seal_credentials', seal),
      });
      await harness.waitForSent('ciphertext_frame', 1);

      const coord = (runtime as unknown as { coordinator: ConfidentialWorkerCoordinator }).coordinator;
      const forgottenJob = coord.jobs.enqueue({
        ownerDid,
        kind: 'memory.dream',
        title: 'Forget me',
        idempotencyKey: 'req-fg-pub-1',
        input: { recordId: 'rec-fg-1', trigger: 'manual' },
      });
      const keptJob = coord.jobs.enqueue({
        ownerDid,
        kind: 'memory.dream',
        title: 'Keep me',
        idempotencyKey: 'req-kp-pub-1',
        input: { recordId: 'rec-kp-1', trigger: 'manual' },
      });
      await coord.purgeOwner(ownerDid, { recordIds: ['rec-fg-1'] });
      const lease = coord.jobs.claim(30_000)!;
      // Even if a worker finishes a previously-forgotten job ID right before observing cancellation,
      // `forgottenJobIds` suppresses terminal queue publication while unrelated jobs still publish.
      assert.equal(lease.job.id, keptJob.id);
      coord.jobs.complete(lease, { summary: 'kept' });
      const forgottenLedger = coord.jobs.get(ownerDid, forgottenJob.id);
      assert.equal(forgottenLedger.status, 'cancelled');
      // Force synthetic terminal state change on forgotten ID to verify the listener guard directly.
      coord.jobs.changes.emit(ownerDid, forgottenJob.id);
      await new Promise(r => setTimeout(r, 40));
      assert.deepEqual(published, [`result:${keptJob.id}`]);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('skips actively in-flight checkpoints during reconcileCheckpoints and still reconciles failed writes', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-inflight-cp-'));
    const ownerDid = 'did:dht:inflight_cp_01';
    const workspaceId = `ws_${(await sha256Hex(new TextEncoder().encode(`briand-private-workspace-v1:${ownerDid}`))).slice(0, 32)}`;
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const savedCheckpoints: Array<Parameters<ConfidentialQueueClient['putCheckpoint']>[0]> = [];
    const confirmed: string[] = [];
    let releaseFirstWrite!: () => void;
    let firstWriteStarted!: () => void;
    let releaseSecondWrite!: () => void;
    let secondWriteStarted!: () => void;
    let callCount = 0;

    const firstStartedPromise = new Promise<void>(resolve => {
      firstWriteStarted = resolve;
    });
    const firstReleasePromise = new Promise<void>(resolve => {
      releaseFirstWrite = resolve;
    });
    const secondStartedPromise = new Promise<void>(resolve => {
      secondWriteStarted = resolve;
    });
    const secondReleasePromise = new Promise<void>(resolve => {
      releaseSecondWrite = resolve;
    });

    const harness = makeFakeWsHarness();
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-inflight-cp-1',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-inflight-cp-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      queueClient: {
        putCheckpoint: async cp => {
          savedCheckpoints.push(cp);
          return { ok: true };
        },
        confirmCheckpoint: async ({ jobId }) => {
          confirmed.push(jobId);
          return { ok: true };
        },
        putResult: async () => ({ ok: true }),
        putError: async () => ({ ok: true }),
        postEvent: async () => ({ ok: true }),
      },
      dwnBackend: makeMockDwn({
        async verifyDeviceDelegate(proof) {
          return { valid: true, modules: proof.allowedProtocols };
        },
        async probeRecordVersion() {
          return { status: 'missing' };
        },
        async execute(op) {
          if (op.operation !== 'commit') return { records: [] };
          callCount += 1;
          if (callCount === 1) {
            firstWriteStarted();
            await firstReleasePromise;
            return { committed: true, recordId: 'rec-inflight-1', dataCid: 'cid-inflight-1' };
          }
          secondWriteStarted();
          await secondReleasePromise;
          throw new Error('simulated remote write drop');
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-inflight-cp-1', 'dv_inflight1', true);
      const seal = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        workspaceId,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:dv_inflight1' } },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-inflight-cp-1',
        deviceId: 'dv_inflight1',
        frame: await dev.channel.sealFrame('seal_credentials', seal),
      });
      await harness.waitForSent('ciphertext_frame', 1);

      const coord = (runtime as unknown as { coordinator: ConfidentialWorkerCoordinator }).coordinator;
      const firstPromise = coord.executeBackgroundData(ownerDid, {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'message',
        operationId: 'op-inflight-1',
        sourceJobId: 'job-inflight-01',
        data: { text: 'hello' },
      });
      await firstStartedPromise;
      assert.equal(savedCheckpoints.length, 1);
      assert.equal(coord.isOperationInFlight('op-inflight-1'), true);

      // Reconciling while the save is still running must skip it (no false safe_to_retry banner).
      const duringFirst = await runtime.reconcileCheckpoints([savedCheckpoints[0]!.envelope]);
      assert.deepEqual(duringFirst, []);

      // Once the first write succeeds, it clears cleanly and is no longer marked in-flight.
      releaseFirstWrite();
      const firstResult = await firstPromise;
      assert.equal(firstResult.committed, true);
      assert.equal(coord.isOperationInFlight('op-inflight-1'), false);
      assert.deepEqual(confirmed, ['job-inflight-01']);

      // A second write that fails in executeDwn must clear its in-flight mark so reconcile DOES report safe_to_retry.
      const secondPromise = coord.executeBackgroundData(ownerDid, {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'message',
        operationId: 'op-inflight-2',
        sourceJobId: 'job-inflight-02',
        data: { text: 'world' },
      });
      await secondStartedPromise;
      assert.equal(savedCheckpoints.length, 2);
      assert.deepEqual(await runtime.reconcileCheckpoints([savedCheckpoints[1]!.envelope]), []);

      releaseSecondWrite();
      await assert.rejects(secondPromise, /simulated remote write drop/);
      assert.equal(coord.isOperationInFlight('op-inflight-2'), false);

      const afterFailure = await runtime.reconcileCheckpoints([savedCheckpoints[1]!.envelope]);
      assert.equal(afterFailure.length, 1);
      assert.equal(afterFailure[0]!.state, 'safe_to_retry');
      assert.equal(afterFailure[0]!.operationId, 'op-inflight-2');
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('aborts in-flight rpc.request immediately on rpc.cancel without blocking recvChain', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-rpc-cancel-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:rpccancel001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    let slowStarted!: () => void;
    const slowStartedPromise = new Promise<void>(r => {
      slowStarted = r;
    });
    let slowAborted = false;
    const seenResponses: string[] = [];

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-rpc-cancel-1',
      instanceId: 'bw-rpccancel01',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-rpc-cancel-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      getAuthorizedModules: () => ['https://briand.app/modules/briand-private/v1'],
      onEncryptedRpc: async (req, signal) => {
        if (req.requestId === 'req-slow-voice') {
          slowStarted();
          await new Promise<void>(resolve => {
            if (signal?.aborted) {
              slowAborted = true;
              resolve();
              return;
            }
            signal?.addEventListener(
              'abort',
              () => {
                slowAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          throw new Error('aborted');
        }
        return { requestId: req.requestId, status: 200, body: { ok: true } };
      },
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-rpc-cancel-1', 'dv_cancel_1', true);

      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-cancel-1',
        deviceId: 'dv_cancel_1',
        frame: await dev.channel.sealFrame('confirm', { confirmTag: await dev.channel.confirmTag() }),
      });
      const cResp = await harness.waitForSent('ciphertext_frame', 1);
      await dev.channel.openFrame(cResp.frame);

      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:cancel1' }, ok: true },
        userKey: { keyId, kUser: encodeBase64Url(kUser) },
        peerTimeSeconds: Math.floor(NOW_MS / 1000),
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-cancel-1',
        deviceId: 'dv_cancel_1',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-1', envelope: sealed }),
      });
      const sResp = await harness.waitForSent('ciphertext_frame', 2);
      await dev.channel.openFrame(sResp.frame);

      // Start slow voice RPC.
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-cancel-1',
        deviceId: 'dv_cancel_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-slow-voice',
          method: 'POST',
          path: '/api/inference/speak',
          body: { text: 'hello' },
        }),
      });
      await slowStartedPromise;

      // Cancel slow voice RPC AND issue a quick ping-style RPC right behind it.
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-cancel-1',
        deviceId: 'dv_cancel_1',
        frame: await dev.channel.sealFrame('rpc.cancel', { requestId: 'req-slow-voice' }),
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-cancel-1',
        deviceId: 'dv_cancel_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-fast-check',
          method: 'GET',
          path: '/api/background/status',
        }),
      });

      const fastResp = await harness.waitForSent('ciphertext_frame', 3);
      const fastOpened = await dev.channel.openFrame<{ requestId: string; status: number }>(fastResp.frame);
      seenResponses.push(fastOpened.payload.requestId);
      assert.equal(slowAborted, true);
      assert.deepEqual(seenResponses, ['req-fast-check']);
      assert.equal(fastOpened.payload.status, 200);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('rejects oversized JSON/text RPC responses with 413 and ignores invalid rpc.request requestId values', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-rpc-bounds-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:rpcbounds001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const seenRequestIds: string[] = [];

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-rpc-bounds-1',
      instanceId: 'bw-rpcbounds01',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-rpc-bounds-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      getAuthorizedModules: () => ['https://briand.app/modules/briand-private/v1'],
      onEncryptedRpc: async req => {
        seenRequestIds.push(String(req.requestId));
        if (req.path === '/api/big-json') {
          return { requestId: req.requestId, status: 200, body: { blob: 'x'.repeat(8 * 1024 * 1024 + 1024) } };
        }
        if (req.path === '/api/big-text') {
          return { requestId: req.requestId, status: 200, body: 'y'.repeat(8 * 1024 * 1024 + 1024) };
        }
        return { requestId: req.requestId, status: 200, body: { ok: true } };
      },
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-rpc-bounds-1', 'dv_bounds_1', true);

      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-bounds-1',
        deviceId: 'dv_bounds_1',
        frame: await dev.channel.sealFrame('confirm', { confirmTag: await dev.channel.confirmTag() }),
      });
      await dev.channel.openFrame((await harness.waitForSent('ciphertext_frame', 1)).frame);

      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:bounds1' }, ok: true },
        userKey: { keyId, kUser: encodeBase64Url(kUser) },
        peerTimeSeconds: Math.floor(NOW_MS / 1000),
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-bounds-1',
        deviceId: 'dv_bounds_1',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-1', envelope: sealed }),
      });
      await dev.channel.openFrame((await harness.waitForSent('ciphertext_frame', 2)).frame);

      // Invalid requestIds must be dropped without reaching onEncryptedRpc.
      for (const badId of [123, '', 'a'.repeat(161)]) {
        harness.deliver({
          type: 'ciphertext_frame',
          v: 1,
          sessionId: 'sess-rpc-bounds-1',
          deviceId: 'dv_bounds_1',
          frame: await dev.channel.sealFrame('rpc.request', {
            requestId: badId,
            method: 'GET',
            path: '/api/should-drop',
          }),
        });
      }

      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-bounds-1',
        deviceId: 'dv_bounds_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-big-json',
          method: 'GET',
          path: '/api/big-json',
        }),
      });
      const jsonResp = await dev.channel.openFrame<{
        requestId: string;
        status: number;
        body: { code?: string };
      }>((await harness.waitForSent('ciphertext_frame', 3)).frame);
      assert.equal(jsonResp.payload.requestId, 'req-big-json');
      assert.equal(jsonResp.payload.status, 413);
      assert.equal(jsonResp.payload.body.code, 'RESPONSE_TOO_LARGE');

      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-bounds-1',
        deviceId: 'dv_bounds_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-big-text',
          method: 'GET',
          path: '/api/big-text',
        }),
      });
      const textResp = await dev.channel.openFrame<{
        requestId: string;
        status: number;
        body: { code?: string };
      }>((await harness.waitForSent('ciphertext_frame', 4)).frame);
      assert.equal(textResp.payload.requestId, 'req-big-text');
      assert.equal(textResp.payload.status, 413);
      assert.equal(textResp.payload.body.code, 'RESPONSE_TOO_LARGE');
      assert.deepEqual(seenRequestIds, ['req-big-json', 'req-big-text']);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('maps speech errors in createLoopbackErrorHandler and enforces loopback secret middleware', async () => {
    const secret = 'test-loopback-secret-0123456789abcdef';
    const app = express();
    app.use(createLoopbackSecretMiddleware(secret));
    app.get('/stt-invalid', (_req, _res, next) => next(new SpeechTranscriptionError('invalid-input')));
    app.get('/stt-cancelled', (_req, _res, next) => next(new SpeechTranscriptionError('cancelled')));
    app.get('/stt-unavailable', (_req, _res, next) => next(new SpeechTranscriptionError('unavailable')));
    app.get('/tts-voice', (_req, _res, next) => next(new SpeechSynthesisError('unsupported-voice')));
    app.get('/tts-cancelled', (_req, _res, next) => next(new SpeechSynthesisError('cancelled')));
    app.get('/tts-unavailable', (_req, _res, next) => next(new SpeechSynthesisError('unavailable')));
    app.get('/sec-err', (_req, _res, next) => next(new ConfidentialSecurityError('Not ready.', 'NOT_READY', 503)));
    app.get('/ok', (_req, res) => res.json({ ok: true }));
    app.use(createLoopbackErrorHandler());

    const srv = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => srv.once('listening', resolve));
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // Missing, wrong-length, and same-length wrong secrets are all rejected with 401.
      const badHeaderCases: Array<Record<string, string>> = [
        {},
        { [LOOPBACK_SECRET_HEADER]: 'short' },
        { [LOOPBACK_SECRET_HEADER]: 'x'.repeat(secret.length) },
      ];
      for (const badHeaders of badHeaderCases) {
        const denied = await fetch(`${base}/ok`, { headers: badHeaders });
        assert.equal(denied.status, 401);
        assert.equal(((await denied.json()) as { code?: string }).code, 'UNAUTHENTICATED');
      }

      const authHeaders = { [LOOPBACK_SECRET_HEADER]: secret };
      const ok = await fetch(`${base}/ok`, { headers: authHeaders });
      assert.equal(ok.status, 200);

      const cases: Array<[string, number, string]> = [
        ['/stt-invalid', 400, 'invalid-input'],
        ['/stt-cancelled', 408, 'cancelled'],
        ['/stt-unavailable', 503, 'unavailable'],
        ['/tts-voice', 400, 'unsupported-voice'],
        ['/tts-cancelled', 408, 'cancelled'],
        ['/tts-unavailable', 503, 'unavailable'],
        ['/sec-err', 503, 'NOT_READY'],
      ];
      for (const [path, expectedStatus, expectedCode] of cases) {
        const res = await fetch(`${base}${path}`, { headers: authHeaders });
        assert.equal(res.status, expectedStatus, `unexpected status for ${path}`);
        const body = (await res.json()) as { code?: string };
        assert.equal(body.code, expectedCode, `unexpected code for ${path}`);
      }
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  it('LazyTinfoilSuite fails closed before setRelayGrant with zero OpenRouter fallback', async () => {
    const prevKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-should-never-be-used-in-confidential';
    try {
      const suite = new LazyTinfoilSuite('sess-no-fallback');
      const isUnavailable = (err: unknown) =>
        err instanceof ConfidentialSecurityError &&
        err.code === 'CONFIDENTIAL_INFERENCE_UNAVAILABLE' &&
        err.status === 503;

      await assert.rejects(
        () =>
          suite
            .asSpeechTranscriber()
            .transcribe({ audio: 'AAAA', format: 'wav' }, { signal: new AbortController().signal }),
        isUnavailable,
      );
      await assert.rejects(
        () => suite.asSpeechSynthesizer().synthesize({ text: 'Hello' }, { signal: new AbortController().signal }),
        isUnavailable,
      );
      await assert.rejects(() => suite.asInferenceProvider().generate({ system: 'sys', prompt: 'hi' }), isUnavailable);
      await suite.close();
    } finally {
      if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevKey;
    }
  });

  it('aborts speech routes via abortRpc (trimmed) and abortAll, and maps mid-stream loopback destroy to 503/413', async () => {
    const ownerDid = 'did:dht:loopbackspeech01';
    const secret = 'loopback-speech-secret-1234567890';
    let sttAborted = false;
    let ttsAborted = false;
    let sttStarted!: () => void;
    let ttsStarted!: () => void;
    const sttStartedP = new Promise<void>(r => {
      sttStarted = r;
    });
    const ttsStartedP = new Promise<void>(r => {
      ttsStarted = r;
    });

    const app = express();
    app.use(createLoopbackSecretMiddleware(secret));
    const speechControl = mountSpeechRoutes(app, {
      auth: createLoopbackAuth(() => ownerDid),
      speechTranscriber: {
        transcribe: async (_input, { signal }) => {
          sttStarted();
          await new Promise<void>(resolve => {
            if (signal.aborted) {
              sttAborted = true;
              resolve();
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                sttAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          throw new SpeechTranscriptionError('cancelled');
        },
      },
      speechSynthesizer: {
        model: 'voxtral-tts',
        defaultVoice: 'neutral_female',
        voices: [{ id: 'neutral_female', label: 'Neutral Female' }],
        synthesize: async (input, { signal }) => {
          if (input.text === 'oversized-stream') {
            let sentFirst = false;
            return {
              model: 'voxtral-tts',
              voice: 'neutral_female',
              contentType: 'audio/wav',
              audio: new ReadableStream<Uint8Array>({
                async pull(controller) {
                  if (!sentFirst) {
                    sentFirst = true;
                    controller.enqueue(Buffer.alloc(256, 0x41));
                    return;
                  }
                  await new Promise(r => setTimeout(r, 15));
                  controller.error(new SpeechSynthesisError('unavailable'));
                },
              }),
            };
          }
          ttsStarted();
          await new Promise<void>(resolve => {
            if (signal.aborted) {
              ttsAborted = true;
              resolve();
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                ttsAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          throw new SpeechSynthesisError('cancelled');
        },
      },
    });
    app.get('/api/big-bin', (_req, res) => {
      res.status(200).setHeader('Content-Type', 'application/octet-stream');
      res.write(Buffer.alloc(1024, 0x42));
      res.end();
    });
    app.get('/api/drop-bin', (_req, res) => {
      res.status(200).setHeader('Content-Type', 'application/octet-stream');
      res.write(Buffer.alloc(64, 0x43));
      setTimeout(() => res.destroy(), 15);
    });
    app.use(createLoopbackErrorHandler());

    const srv = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => srv.once('listening', resolve));
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // 1. abortRpc trims rpcId and immediately releases the TTS admission slot.
      const ttsReq = fetch(`${base}/api/inference/speak`, {
        method: 'POST',
        headers: {
          [LOOPBACK_SECRET_HEADER]: secret,
          'content-type': 'application/json',
          'x-briand-loopback-rpc-id': '  req-tts-trim  ',
        },
        body: JSON.stringify({ text: 'hold open' }),
      });
      await ttsStartedP;
      assert.equal(speechControl.activeInFlightCount(), 1);
      speechControl.abortRpc?.(ownerDid, '  req-tts-trim  ');
      assert.equal(speechControl.activeInFlightCount(), 0);
      assert.equal(ttsAborted, true);
      const ttsRes = await ttsReq;
      assert.equal(ttsRes.status, 408);

      // 2. abortAll (invoked on poweroff) aborts active STT requests and releases slots.
      const sttReq = fetch(`${base}/api/inference/transcribe`, {
        method: 'POST',
        headers: {
          [LOOPBACK_SECRET_HEADER]: secret,
          'content-type': 'application/json',
          'x-briand-loopback-rpc-id': 'req-stt-poweroff',
        },
        body: JSON.stringify({ audio: 'UklGRg==', format: 'wav' }),
      });
      await sttStartedP;
      assert.equal(speechControl.activeInFlightCount(), 1);
      speechControl.abortAll();
      assert.equal(sttAborted, true);
      const sttRes = await sttReq;
      assert.equal(sttRes.status, 408);
      assert.equal(speechControl.activeInFlightCount(), 0);

      // 3. Oversized streamed TTS triggering res.destroy() after 200 maps to 503 unavailable (not 500).
      const speakDropRes = await fetch(`${base}/api/inference/speak`, {
        method: 'POST',
        headers: { [LOOPBACK_SECRET_HEADER]: secret, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'oversized-stream' }),
      });
      assert.equal(speakDropRes.status, 200);
      const speakMapped = await readLoopbackBinaryRpcResponse(
        { requestId: 'req-speak-drop', path: '/inference/speak' },
        speakDropRes,
        { 'content-type': 'audio/wav' },
      );
      assert.equal(speakMapped.status, 503);
      assert.deepEqual(speakMapped.body, {
        code: 'unavailable',
        error: 'Voice synthesis is temporarily unavailable. Please try again.',
      });

      // 4. Oversized binary response maps to 413 RESPONSE_TOO_LARGE; non-speech drop maps to 503 STREAM_INTERRUPTED.
      const bigBinRes = await fetch(`${base}/api/big-bin`, { headers: { [LOOPBACK_SECRET_HEADER]: secret } });
      const bigMapped = await readLoopbackBinaryRpcResponse(
        { requestId: 'req-big-bin', path: '/api/big-bin' },
        bigBinRes,
        { 'content-type': 'application/octet-stream' },
        { maxBytes: 512 },
      );
      assert.equal(bigMapped.status, 413);
      assert.equal((bigMapped.body as { code?: string }).code, 'RESPONSE_TOO_LARGE');

      const dropBinRes = await fetch(`${base}/api/drop-bin`, { headers: { [LOOPBACK_SECRET_HEADER]: secret } });
      const dropMapped = await readLoopbackBinaryRpcResponse(
        { requestId: 'req-drop-bin', path: '/api/drop-bin' },
        dropBinRes,
        { 'content-type': 'application/octet-stream' },
      );
      assert.equal(dropMapped.status, 503);
      assert.equal((dropMapped.body as { code?: string }).code, 'STREAM_INTERRUPTED');
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  it('stops chunked RPC response on cancel, enforces MAX_IN_FLIGHT_RPCS, and rejects bad/mismatched requestIds', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-rpc-hardening-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:rpcharden001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const seenPaths: string[] = [];
    const pendingResolvers = new Map<string, () => void>();
    let cancelledChunkId: string | undefined;
    let cancelFrameToDeliver: RelayToWorkerMessage | undefined;
    let onCancelDelivered: (() => void) | undefined;

    // Intercept outgoing ciphertext_frames to deliver a pre-sealed rpc.cancel immediately on chunk 0.
    const InterceptWs = class {
      constructor(url: string, opts?: string | string[] | { headers?: Record<string, string> }) {
        const inner = new harness.FakeWebSocket(url, opts) as unknown as WebSocketLike;
        const origSend = inner.send.bind(inner);
        inner.send = (data: string) => {
          origSend(data);
          if (cancelFrameToDeliver) {
            const parsed = JSON.parse(data) as WorkerToRelayMessage;
            if (parsed.type === 'ciphertext_frame' && cancelledChunkId) {
              const frame = cancelFrameToDeliver;
              cancelFrameToDeliver = undefined;
              harness.deliver(frame);
              onCancelDelivered?.();
            }
          }
        };
        return inner as unknown as InstanceType<typeof InterceptWs>;
      }
    };

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-rpc-hardening-1',
      instanceId: 'bw-rpcharden01',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-rpc-hardening-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      getAuthorizedModules: () => [BRIAND_PRIVATE_PROTOCOL_URI],
      onEncryptedRpc: async (req, signal) => {
        seenPaths.push(`${req.requestId}:${req.path}`);
        if (req.path === '/api/chunked-cancel') {
          return { requestId: req.requestId, status: 200, body: { blob: 'z'.repeat(12 * RPC_CHUNK_PLAINTEXT_BYTES) } };
        }
        if (req.path === '/api/hold') {
          await new Promise<void>(resolve => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            const done = () => {
              pendingResolvers.delete(req.requestId);
              resolve();
            };
            pendingResolvers.set(req.requestId, done);
            signal?.addEventListener('abort', done, { once: true });
          });
          return { requestId: req.requestId, status: 200, body: { released: req.requestId } };
        }
        return { requestId: req.requestId, status: 200, body: { ok: true } };
      },
      webSocketCtor: InterceptWs as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-rpc-hardening-1', 'dv_harden_1', true);

      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-hardening-1',
        deviceId: 'dv_harden_1',
        frame: await dev.channel.sealFrame('confirm', { confirmTag: await dev.channel.confirmTag() }),
      });
      await dev.channel.openFrame((await harness.waitForSent('ciphertext_frame', 1)).frame);

      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:harden1' }, ok: true },
        userKey: { keyId, kUser: encodeBase64Url(kUser) },
        peerTimeSeconds: Math.floor(NOW_MS / 1000),
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-hardening-1',
        deviceId: 'dv_harden_1',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-1', envelope: sealed }),
      });
      await dev.channel.openFrame((await harness.waitForSent('ciphertext_frame', 2)).frame);

      // 1. Mid-chunk cancellation stops remaining rpc.response.chunk frames from transmitting.
      const reqFrame = await dev.channel.sealFrame('rpc.request', {
        requestId: 'req-chunk-abort',
        method: 'GET',
        path: '/api/chunked-cancel',
      });
      const cancelFrame = await dev.channel.sealFrame('rpc.cancel', { requestId: 'req-chunk-abort' });
      const sentBeforeChunk = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
      const cancelDeliveredP = new Promise<void>(resolve => {
        onCancelDelivered = resolve;
      });
      cancelledChunkId = 'req-chunk-abort';
      cancelFrameToDeliver = {
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-hardening-1',
        deviceId: 'dv_harden_1',
        frame: cancelFrame,
      };
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-hardening-1',
        deviceId: 'dv_harden_1',
        frame: reqFrame,
      });
      // Wait for pre-sealed rpc.cancel (seq N+1) to be delivered before sending seq N+2.
      await cancelDeliveredP;
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-hardening-1',
        deviceId: 'dv_harden_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-after-chunk-cancel',
          method: 'GET',
          path: '/api/ping',
        }),
      });
      let sawAfterCancel = false;
      let chunkFramesForCancelled = 0;
      let openedCount = sentBeforeChunk;
      for (let attempt = 0; attempt < 260 && !sawAfterCancel; attempt += 1) {
        const allFrames = harness.sent.filter(
          (m): m is Extract<WorkerToRelayMessage, { type: 'ciphertext_frame' }> => m.type === 'ciphertext_frame',
        );
        while (openedCount < allFrames.length) {
          const opened = await dev.channel.openFrame<{ requestId?: string; totalChunks?: number }>(
            allFrames[openedCount]!.frame,
          );
          openedCount += 1;
          if (opened.type === 'rpc.response.chunk' && opened.payload.requestId === 'req-chunk-abort') {
            chunkFramesForCancelled += 1;
          } else if (opened.type === 'rpc.response' && opened.payload.requestId === 'req-after-chunk-cancel') {
            sawAfterCancel = true;
          }
        }
        if (!sawAfterCancel) await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(sawAfterCancel, true);
      assert.ok(
        chunkFramesForCancelled >= 1 && chunkFramesForCancelled < 12,
        `expected mid-chunk cancellation (< 12 chunks), got ${chunkFramesForCancelled}`,
      );

      // 2. Loose/malformed requestIds and chunk inner/outer requestId mismatch are rejected.
      for (const badId of [' req-padded ', 'req\r\nInject: 1', 'req\0null', 'req with space']) {
        harness.deliver({
          type: 'ciphertext_frame',
          v: 1,
          sessionId: 'sess-rpc-hardening-1',
          deviceId: 'dv_harden_1',
          frame: await dev.channel.sealFrame('rpc.request', {
            requestId: badId,
            method: 'GET',
            path: '/api/should-never-run',
          }),
        });
      }
      const mismatchedPayload = JSON.stringify({
        requestId: 'req-inner-mismatch',
        method: 'GET',
        path: '/api/should-never-run',
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-hardening-1',
        deviceId: 'dv_harden_1',
        frame: await dev.channel.sealFrame('rpc.request.chunk', {
          requestId: 'req-outer-mismatch',
          chunkIndex: 0,
          totalChunks: 1,
          data: mismatchedPayload,
        }),
      });
      const mismatchResp = await dev.channel.openFrame<{
        requestId: string;
        status: number;
        body: { code?: string };
      }>((await harness.waitForSent('ciphertext_frame', openedCount + 1)).frame);
      openedCount += 1;
      assert.equal(mismatchResp.payload.requestId, 'req-outer-mismatch');
      assert.equal(mismatchResp.payload.status, 400);
      assert.equal(mismatchResp.payload.body.code, 'INVALID_RPC_CHUNK');
      assert.equal(
        seenPaths.some(entry => entry.includes('/api/should-never-run')),
        false,
      );

      // 3. MAX_IN_FLIGHT_RPCS (32) rejects the 33rd concurrent RPC with 429 TOO_MANY_CONCURRENT_RPCS.
      for (let i = 0; i < 32; i += 1) {
        harness.deliver({
          type: 'ciphertext_frame',
          v: 1,
          sessionId: 'sess-rpc-hardening-1',
          deviceId: 'dv_harden_1',
          frame: await dev.channel.sealFrame('rpc.request', {
            requestId: `req-hold-${i}`,
            method: 'GET',
            path: '/api/hold',
          }),
        });
      }
      for (let attempt = 0; attempt < 260 && pendingResolvers.size < 32; attempt += 1) {
        await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(pendingResolvers.size, 32);

      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-rpc-hardening-1',
        deviceId: 'dv_harden_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-hold-overflow',
          method: 'GET',
          path: '/api/ping',
        }),
      });
      const overflowResp = await dev.channel.openFrame<{
        requestId: string;
        status: number;
        body: { code?: string };
      }>((await harness.waitForSent('ciphertext_frame', openedCount + 1)).frame);
      assert.equal(overflowResp.payload.requestId, 'req-hold-overflow');
      assert.equal(overflowResp.payload.status, 429);
      assert.equal(overflowResp.payload.body.code, 'TOO_MANY_CONCURRENT_RPCS');

      for (const release of [...pendingResolvers.values()]) release();
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('delivers confidential app screenshots over encrypted RPC via ?previewsOnly=1 when full >8 MiB artifact returns 413', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-shot-rpc-'));
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:shotrpcowner1';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const bigFiles = [{ path: 'app.js', mimeType: 'application/javascript', data: 'A'.repeat(9_200_000) }];
    const samplePreviews = [
      {
        id: 'desktop-overview',
        label: 'Overview',
        viewport: 'desktop' as const,
        width: 1280,
        height: 800,
        mimeType: 'image/jpeg' as const,
        dataBase64: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-desktop-jpeg')]).toString(
          'base64',
        ),
      },
      {
        id: 'mobile-overview',
        label: 'Overview',
        viewport: 'mobile' as const,
        width: 390,
        height: 844,
        mimeType: 'image/jpeg' as const,
        dataBase64: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-mobile-jpeg')]).toString(
          'base64',
        ),
      },
    ];
    const mockApp = express();
    mockApp.use(express.json());
    mockApp.get('/api/background/apps/:id/versions/:version/artifact', (req, res) => {
      const previewsOnly = req.query.previewsOnly === '1' || req.query.previewsOnly === 'true';
      res.json({
        appId: req.params.id,
        versionId: req.params.version,
        digest: 'sha256:abc',
        createdAt: new Date(NOW_MS).toISOString(),
        files: previewsOnly ? [] : bigFiles,
        previews: samplePreviews,
      });
    });
    const loopbackServer = mockApp.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => loopbackServer.once('listening', resolve));
    const addr = loopbackServer.address() as { port: number };
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-shot-rpc-1',
      instanceId: 'bw-shotrpc1',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-shot-rpc-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      getAuthorizedModules: () => [BRIAND_PRIVATE_PROTOCOL_URI],
      onEncryptedRpc: async req => {
        const res = await fetch(`http://127.0.0.1:${addr.port}${req.path}`, { method: req.method });
        const text = await res.text();
        return { requestId: req.requestId, status: res.status, body: JSON.parse(text) };
      },
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const dev = await performBrowserHandshake(harness, 'sess-shot-rpc-1', 'dv_shot_1', true);
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-shot-rpc-1',
        deviceId: 'dv_shot_1',
        frame: await dev.channel.sealFrame('confirm', { confirmTag: await dev.channel.confirmTag() }),
      });
      await dev.channel.openFrame((await harness.waitForSent('ciphertext_frame', 1)).frame);

      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:shot1' }, ok: true },
        userKey: { keyId, kUser: encodeBase64Url(kUser) },
        peerTimeSeconds: Math.floor(NOW_MS / 1000),
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-shot-rpc-1',
        deviceId: 'dv_shot_1',
        frame: await dev.channel.sealFrame('session.seal', { requestId: 'seal-shot', envelope: sealed }),
      });
      await dev.channel.openFrame((await harness.waitForSent('ciphertext_frame', 2)).frame);

      // 1. Full ~9.2 MiB artifact exceeds the 8 MiB encrypted RPC cap -> 413 RESPONSE_TOO_LARGE.
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-shot-rpc-1',
        deviceId: 'dv_shot_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-full-artifact',
          method: 'GET',
          path: '/api/background/apps/app-1/versions/v1/artifact',
        }),
      });
      const fullResp = await dev.channel.openFrame<{
        requestId: string;
        status: number;
        body: { code?: string };
      }>((await harness.waitForSent('ciphertext_frame', 3)).frame);
      assert.equal(fullResp.payload.status, 413);
      assert.equal(fullResp.payload.body.code, 'RESPONSE_TOO_LARGE');

      // 2. ?previewsOnly=1 strips files[] and returns 200 with desktop & mobile screenshots cleanly over encrypted RPC.
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-shot-rpc-1',
        deviceId: 'dv_shot_1',
        frame: await dev.channel.sealFrame('rpc.request', {
          requestId: 'req-previews-only',
          method: 'GET',
          path: '/api/background/apps/app-1/versions/v1/artifact?previewsOnly=1',
        }),
      });
      const prevResp = await dev.channel.openFrame<{
        requestId: string;
        status: number;
        body: { files: unknown[]; previews: Array<{ viewport: string }> };
      }>((await harness.waitForSent('ciphertext_frame', 4)).frame);
      assert.equal(prevResp.payload.status, 200);
      assert.deepEqual(prevResp.payload.body.files, []);
      assert.equal(prevResp.payload.body.previews.length, 2);
      assert.ok(prevResp.payload.body.previews.some(p => p.viewport === 'desktop'));
      assert.ok(prevResp.payload.body.previews.some(p => p.viewport === 'mobile'));
    } finally {
      loopbackServer.close();
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  const makeNarrowWakeGrants = (prefix = 'grant-wake') =>
    buildKeyLockerPermissionScopes([BRIAND_PRIVATE_PROTOCOL_URI]).map((scope, idx) => ({
      recordId: `${prefix}-${idx}`,
      encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
    }));

  const waitUntil = async (cond: () => boolean, maxAttempts = 100, stepMs = 15): Promise<void> => {
    for (let i = 0; i < maxAttempts && !cond(); i += 1) {
      await new Promise(resolve => setTimeout(resolve, stepMs));
    }
  };

  const makeStubQueueClient = (
    putWakeSchedule: ConfidentialQueueClient['putWakeSchedule'] = async () => ({ ok: true }),
  ): ConfidentialQueueClient => ({
    putCheckpoint: async () => ({ ok: true }),
    confirmCheckpoint: async () => ({ ok: true }),
    putResult: async () => ({ ok: true }),
    putError: async () => ({ ok: true }),
    postEvent: async () => ({ ok: true }),
    putWakeSchedule,
  });

  const startTestKeyLockerServer = async (opts?: {
    sessionId?: string;
    quoteSeed?: string;
    isCoolingOffRejected?: () => boolean;
  }) => {
    const klSessionId = opts?.sessionId ?? 'kl-wake-test';
    const klKeys = await generateX25519RawKeyPair();
    const klService = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      nowMs: () => NOW_MS,
      leaseDurationMs: 60_000,
      verifier: {
        async verify({ evidence, expectedRole, expectedChallengeB, referenceTimeSeconds }) {
          if (evidence.role !== expectedRole) return { ok: false, code: 'ROLE_MISMATCH' };
          if (expectedChallengeB && evidence.challengeB !== expectedChallengeB) {
            return { ok: false, code: 'CHALLENGE_INVALID' };
          }
          return {
            ok: true,
            quoteHash: createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex'),
            verifiedKeyIds: ['release-key-1', 'release-key-2'],
            rekorIntegratedTimeSeconds: opts?.isCoolingOffRejected?.()
              ? referenceTimeSeconds - 60
              : referenceTimeSeconds - KEY_LOCKER_COOLING_OFF_SECONDS - 60,
            verifiedRole: expectedRole,
            verifiedPkB: klKeys.publicKeyBase64Url,
          };
        },
      },
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
    });
    const klServer = createKeyLockerHttpServer(klService, {
      tdxAuth: {
        keyLockerSessionId: klSessionId,
        keyLockerPrivateKey: klKeys.privateKey,
        keyLockerPublicKeyBase64Url: klKeys.publicKeyBase64Url,
        verifyWorkerAuth: {
          async verify({ evidence, expectedRole }) {
            return {
              ok: true,
              quoteHash: createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex'),
              verifiedRole: expectedRole,
              verifiedPkB: klKeys.publicKeyBase64Url,
            };
          },
        },
        generateSelfEvidence: async () => ({
          schemaVersion: 1,
          quote: Buffer.from(opts?.quoteSeed ?? 'kl-self-quote').toString('base64url'),
          collateral: TEST_MANIFEST as never,
          guestTimeSeconds: NOW_SEC,
          pkW: klKeys.publicKeyBase64Url,
          sessionId: klSessionId,
          role: 'key-locker',
          manifest: TEST_MANIFEST,
        }),
      },
    });
    const klAddr = await listenKeyLockerServer(klServer);
    return {
      klService,
      klServer,
      klKeys,
      baseUrl: `http://${klAddr.host}:${klAddr.port}`,
      close: () => new Promise<void>(resolve => klServer.close(() => resolve())),
    };
  };

  type TestWakeRuntimeOpts = Omit<
    Partial<ConstructorParameters<typeof ConfidentialWorkerRuntime>[0]>,
    'sessionId' | 'workDir'
  > & {
    sessionId: string;
    workDir: string;
    openWs?: boolean;
    overrideUnattendedWakeDrainMs?: number;
    track?: ConfidentialWorkerRuntime[];
  };

  const createTestWakeRuntime = async (opts: TestWakeRuntimeOpts) => {
    const { openWs = true, overrideUnattendedWakeDrainMs, track, sessionId, workDir, ...overrides } = opts;
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const runtime = new ConfidentialWorkerRuntime({
      sessionId,
      relayUrl: `wss://private-api.briand.app/v1/sessions/${sessionId}/worker`,
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      createKeyLockerClient: baseUrl => new KeyLockerClient({ baseUrl, allowLoopback: true, nowMs: () => NOW_MS }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, requireTmpfs: false, requireMetadataBlocked: false },
      ...overrides,
    });
    if (overrideUnattendedWakeDrainMs !== undefined) {
      (runtime as unknown as { unattendedWakeDrainMs: number }).unattendedWakeDrainMs = overrideUnattendedWakeDrainMs;
    }
    track?.push(runtime);
    await runtime.start();
    if (openWs) {
      harness.open();
      await harness.waitForSent('worker_hello');
    }
    return { harness, runtime };
  };

  const deliverWakeStartAndRelayReady = async (
    harness: ReturnType<typeof makeFakeWsHarness>,
    opts: {
      sessionId: string;
      workspaceId: string;
      relayPkB: string;
      keyLockerUrl: string;
      workerProxyToken: string;
      wakeReason?: 'routine' | 'memory.dream' | 'push' | 'mcp';
      vapidSecret?: string;
    },
  ) => {
    harness.deliver({
      type: 'wake_start',
      v: 1,
      sessionId: opts.sessionId,
      workspaceId: opts.workspaceId,
      wakeReason: opts.wakeReason ?? 'routine',
      wakeChallenge: randomSessionChallenge(),
      relayPkB: opts.relayPkB,
    });
    const wakeAtt = await harness.waitForSent('worker_wake_attestation');
    harness.deliver({
      type: 'relay_ready',
      v: 1,
      sessionId: opts.sessionId,
      workerProxyToken: opts.workerProxyToken,
      proxyBaseUrl: 'https://private-api.briand.app',
      maxSpendMicroUsd: 10_000_000,
      leaseExpiresAtMs: NOW_MS + 60_000,
      keyLockerUrl: opts.keyLockerUrl,
      ...(opts.vapidSecret ? { vapidSecret: opts.vapidSecret } : {}),
    });
    return wakeAtt;
  };

  const startInteractiveWakeRuntime = async (
    opts: TestWakeRuntimeOpts & {
      ownerDid: string;
      kUser: Uint8Array;
      keyId: string;
      deviceId: string;
      delegateUri: string;
      requestId: string;
      relayReady?: { workerProxyToken: string; keyLockerUrl: string };
    },
  ) => {
    const { ownerDid, kUser, keyId, deviceId, delegateUri, requestId, relayReady, ...rtOpts } = opts;
    const { harness, runtime } = await createTestWakeRuntime(rtOpts);
    if (relayReady) {
      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: opts.sessionId,
        workerProxyToken: relayReady.workerProxyToken,
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 10_000_000,
        leaseExpiresAtMs: NOW_MS + 60_000,
        keyLockerUrl: relayReady.keyLockerUrl,
      });
    }
    const browser = await performBrowserHandshake(harness, opts.sessionId, deviceId, true);
    const sealEnv = await sealWorkerCredentials(browser.binding, browser.binding.pkW, {
      ownerDid,
      grantGeneration: 1,
      allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
      delegatedDwnSession: { delegatePortableDid: { uri: delegateUri } },
      kUser: encodeBase64Url(kUser),
      keyId,
      peerTimeSeconds: NOW_SEC,
    });
    harness.deliver({
      type: 'ciphertext_frame',
      v: 1,
      sessionId: opts.sessionId,
      deviceId,
      frame: await browser.channel.sealFrame('session.seal', { requestId, envelope: sealEnv }),
    });
    await harness.waitForSent('ciphertext_frame', 1);
    return { harness, runtime, browser };
  };

  const sealDirectWakeBundle = async (
    runtime: ConfidentialWorkerRuntime,
    opts: {
      sessionId: string;
      ownerDid: string;
      kUser: Uint8Array;
      keyId: string;
      klPkB: string;
      delegateUri: string;
      leaseId: string;
      quoteHashFill: string;
      narrowGrants: ReturnType<typeof makeNarrowWakeGrants>;
    },
  ) => {
    const pkW = (runtime as unknown as { workerKeys: { publicKeyBase64Url: string } }).workerKeys.publicKeyBase64Url;
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: opts.sessionId,
      quoteHash: opts.quoteHashFill.repeat(32),
      challengeB: randomSessionChallenge(),
      pkB: opts.klPkB,
      pkW,
      role: 'key-locker',
      peerRole: 'worker',
    };
    return sealWorkerCredentials(binding, pkW, {
      ownerDid: opts.ownerDid,
      grantGeneration: 1,
      allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
      delegatedDwnSession: {
        delegatePortableDid: { uri: opts.delegateUri },
        delegateGrants: opts.narrowGrants,
      },
      kUser: encodeBase64Url(opts.kUser),
      keyId: opts.keyId,
      peerTimeSeconds: NOW_SEC,
      wake: {
        reason: 'routine',
        leaseId: opts.leaseId,
        leaseExpiresAtMs: NOW_MS + 60_000,
        keyLockerEpoch: 1,
      },
    });
  };

  const sendDeviceJoin = async (
    harness: ReturnType<typeof makeFakeWsHarness>,
    opts: {
      sessionId: string;
      deviceId: string;
      requestId: string;
      ownerDid: string;
      delegateDid: string;
      kUser: Uint8Array;
      keyId: string;
    },
  ) => {
    const dev = await performBrowserHandshake(harness, opts.sessionId, opts.deviceId, false);
    const kUserProof = await computeDeviceJoinKUserProof(opts.kUser, {
      sessionId: opts.sessionId,
      deviceId: opts.deviceId,
      challengeB: dev.binding.challengeB,
      pkB: dev.binding.pkB,
      pkW: dev.binding.pkW,
      delegateDid: opts.delegateDid,
    });
    const prevFrames = harness.sent.filter(m => m.type === 'ciphertext_frame').length;
    harness.deliver({
      type: 'ciphertext_frame',
      v: 1,
      sessionId: opts.sessionId,
      deviceId: opts.deviceId,
      frame: await dev.channel.sealFrame('device_join', {
        requestId: opts.requestId,
        ownerDid: opts.ownerDid,
        delegateDid: opts.delegateDid,
        keyId: opts.keyId,
        kUserProof,
        peerTimeSeconds: NOW_SEC,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: opts.delegateDid } },
      }),
    });
    const replyFrame = await harness.waitForSent('ciphertext_frame', prevFrames + 1);
    const opened = await dev.channel.openFrame((replyFrame as { frame: any }).frame);
    return { dev, replyFrame, opened };
  };

  const upsertTestRoutineSchedule = (
    runtime: ConfidentialWorkerRuntime,
    opts: {
      id: string;
      ownerDid: string;
      title: string;
      nextRunAt: number;
      routineId: string;
      enabled?: boolean;
    },
  ) => {
    runtime.getWorkspace()!.coordinator.jobs.upsertSchedule({
      id: opts.id,
      ownerDid: opts.ownerDid,
      kind: 'routine.run',
      title: opts.title,
      intervalMs: 3_600_000,
      nextRunAt: opts.nextRunAt,
      enabled: opts.enabled ?? true,
      input: { routineId: opts.routineId },
    });
  };

  it('completes browserless wake_start -> worker_wake_attestation -> Key Locker unwrap -> lease-deadline file -> wake schedule sync -> clean drain', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-wake-e2e-'));
    const deadlineFile = join(workDir, 'lease-deadline');
    const ownerDid = 'did:dht:unattendedwake01';
    const workspaceId = deriveConfidentialWorkspaceId(ownerDid);
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const relayKeys = await generateX25519RawKeyPair();
    const kl = await startTestKeyLockerServer({ sessionId: 'kl-wake-test' });
    await kl.klService.putBundle({
      ownerDid,
      keyId,
      kUser: encodeBase64Url(kUser),
      delegatedDwnSession: {
        delegatePortableDid: { uri: 'did:jwk:kl-dedicated-wake' },
        delegateGrants: makeNarrowWakeGrants('grant-wake'),
        scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
      },
      allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
      grantGeneration: 1,
      issuedAt: NOW_MS - 1_000,
      expiresAt: NOW_MS + 3_600_000,
      permittedWakeReasons: ['routine', 'memory.dream'],
    });

    const wakeSchedulesPublished: Array<{ nextWakeAtMs: number | null; wakeReason?: string }> = [];
    const audits: AuditEvent[] = [];
    const runtimes: ConfidentialWorkerRuntime[] = [];

    try {
      const { harness, runtime } = await createTestWakeRuntime({
        sessionId: 'sess-wake-e2e-01',
        workDir,
        leaseDeadlineFilePath: deadlineFile,
        queueClient: makeStubQueueClient(async payload => {
          wakeSchedulesPublished.push(payload);
          return { ok: true };
        }),
        unattendedWakeDrainMs: 15_000,
        onAudit: ev => audits.push(ev),
        track: runtimes,
      });

      // 1. Relay sends wake_start with opaque workspaceId only (zero ownerDid!) -> worker attests -> relay_ready carries keyLockerUrl + vapidSecret
      const wakeAtt = await deliverWakeStartAndRelayReady(harness, {
        sessionId: 'sess-wake-e2e-01',
        workspaceId,
        relayPkB: relayKeys.publicKeyBase64Url,
        keyLockerUrl: kl.baseUrl,
        workerProxyToken: 'wpt_wake_test_token_0123456789abcdef',
        vapidSecret: 'test-vapid-secret-for-confidential-worker-0123456789',
      });
      assertExactWorkerEnvelope(wakeAtt);
      assert.equal(wakeAtt.sessionId, 'sess-wake-e2e-01');
      assert.ok(wakeAtt.quoteHash.length === 64);

      // 2. Wait until worker unwraps credentials from Key Locker and becomes active
      await waitUntil(() => Boolean(runtime.getOwnerDid()), 333);
      assert.equal(runtime.getOwnerDid(), ownerDid);
      assert.ok(runtime.getWebPush(), 'WebPushService should initialize from relay_ready.vapidSecret');
      assert.ok(existsSync(deadlineFile), 'OS lease-watchdog deadline file must be written on wake grant');
      const deadlineSec = Number(readFileSync(deadlineFile, 'utf8').trim());
      assert.equal(deadlineSec, Math.floor((NOW_MS + 60_000 - 2_000) / 1000));
      assert.ok(wakeSchedulesPublished.length >= 1, 'initial wake schedule sync should publish to relay');
      assert.ok(kl.klService.getActiveLease(ownerDid), 'Key Locker must hold active fencing lease');

      // 3. Clean shutdown releases Key Locker lease and unlinks deadline file
      await runtime.initiateShutdown('unattended_wake_drained');
      assert.equal(kl.klService.getActiveLease(ownerDid), undefined, 'lease must be released on clean drain');
      assert.equal(existsSync(deadlineFile), false, 'lease-deadline file must be removed on shutdown');
      assert.ok(audits.some(a => a.event === 'wake_started'));
      assert.ok(audits.some(a => a.event === 'credentials_unsealed'));
    } finally {
      for (const rt of runtimes) await rt.initiateShutdown('explicit_stop').catch(() => {});
      await kl.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('keeps OS lease-deadline armed and skips DWN/relay writes on lease_expiring, and releases Key Locker lease cleanly on interactive device_join takeover', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-wake-takeover-'));
    const deadlineFileA = join(workDir, 'lease-deadline-a');
    const deadlineFileB = join(workDir, 'lease-deadline-b');
    const ownerDid = 'did:dht:takeover01';
    const workspaceId = deriveConfidentialWorkspaceId(ownerDid);
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const relayKeys = await generateX25519RawKeyPair();
    const narrowGrants = makeNarrowWakeGrants('grant-takeover');
    const kl = await startTestKeyLockerServer({ sessionId: 'kl-takeover-test', quoteSeed: 'kl-quote-takeover' });
    await kl.klService.putBundle({
      ownerDid,
      keyId,
      kUser: encodeBase64Url(kUser),
      delegatedDwnSession: {
        delegatePortableDid: { uri: 'did:jwk:kl-takeover-wake' },
        delegateGrants: narrowGrants,
        scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
      },
      allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
      grantGeneration: 1,
      issuedAt: NOW_MS - 1_000,
      expiresAt: NOW_MS + 3_600_000,
      permittedWakeReasons: ['routine'],
    });
    const runtimes: ConfidentialWorkerRuntime[] = [];

    try {
      // Part 1: Interactive `device_join` takeover releases Key Locker lease & removes deadline file,
      // so a subsequent Key Locker purge does NOT terminate the interactive workspace.
      const { harness: harnessA, runtime: rtA } = await createTestWakeRuntime({
        sessionId: 'sess-takeover-a',
        workDir: join(workDir, 'a'),
        leaseDeadlineFilePath: deadlineFileA,
        dwnBackend: makeMockDwn({
          async refreshSession(creds) {
            return { modules: creds.allowedProtocols };
          },
        }),
        leaseRenewIntervalMs: 40,
        track: runtimes,
      });
      await deliverWakeStartAndRelayReady(harnessA, {
        sessionId: 'sess-takeover-a',
        workspaceId,
        relayPkB: relayKeys.publicKeyBase64Url,
        keyLockerUrl: kl.baseUrl,
        workerProxyToken: 'wpt_takeover_token_0123456789abcdef',
      });
      await waitUntil(() => Boolean(rtA.getOwnerDid() && existsSync(deadlineFileA)));
      assert.equal(rtA.getOwnerDid(), ownerDid);
      assert.ok(kl.klService.getActiveLease(ownerDid));
      assert.equal(existsSync(deadlineFileA), true);

      // Browser joins via `device_join` with its own interactive delegated session -> upgrades & releases wake lease!
      await sendDeviceJoin(harnessA, {
        sessionId: 'sess-takeover-a',
        deviceId: 'dv_takeover_1',
        requestId: 'join-1',
        ownerDid,
        delegateDid: 'did:jwk:interactive-takeover-tab',
        kUser,
        keyId,
      });
      assert.equal(kl.klService.getActiveLease(ownerDid), undefined, 'device_join takeover must release wake lease');
      assert.equal(existsSync(deadlineFileA), false, 'lease-deadline file must be removed once wake lease released');
      await kl.klService.purgeOwner(ownerDid, { shredNow: true });
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(rtA.isShuttingDown(), false, 'purging Key Locker after interactive takeover must not kill session');
      await rtA.initiateShutdown('explicit_stop');

      // Part 2: Fenced `lease_expiring` shutdown skips putWakeSchedule & releaseLease and leaves lease-deadline intact.
      await kl.klService.putBundle({
        ownerDid,
        keyId,
        kUser: encodeBase64Url(kUser),
        delegatedDwnSession: {
          delegatePortableDid: { uri: 'did:jwk:kl-fenced-wake' },
          delegateGrants: narrowGrants,
          scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        },
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        grantGeneration: 2,
        issuedAt: NOW_MS - 1_000,
        expiresAt: NOW_MS + 3_600_000,
        permittedWakeReasons: ['routine'],
      });
      let wakePuts = 0;
      const { harness: harnessB, runtime: rtB } = await createTestWakeRuntime({
        sessionId: 'sess-takeover-b',
        workDir: join(workDir, 'b'),
        leaseDeadlineFilePath: deadlineFileB,
        queueClient: makeStubQueueClient(async () => {
          wakePuts += 1;
          return { ok: true };
        }),
        track: runtimes,
      });
      await deliverWakeStartAndRelayReady(harnessB, {
        sessionId: 'sess-takeover-b',
        workspaceId,
        relayPkB: relayKeys.publicKeyBase64Url,
        keyLockerUrl: kl.baseUrl,
        workerProxyToken: 'wpt_fenced_token_0123456789abcdef',
      });
      await waitUntil(() => Boolean(rtB.getOwnerDid() && existsSync(deadlineFileB)));
      assert.equal(existsSync(deadlineFileB), true);
      const putsBeforeFenced = wakePuts;
      await rtB.initiateShutdown('lease_expiring');
      assert.equal(wakePuts, putsBeforeFenced, 'fenced lease_expiring shutdown must not publish wake schedule');
      assert.ok(kl.klService.getActiveLease(ownerDid), 'lease_expiring shutdown must not release fencing lease');
      assert.equal(existsSync(deadlineFileB), true, 'lease_expiring shutdown must leave OS lease-deadline armed');

      // Part 3: Stale in-flight renewLease resolving AFTER interactive takeover must neither kill
      // the interactive VM nor re-write /run/briand-worker/lease-deadline; and device_join refresh
      // errors return join_rejected cleanly instead of hanging.
      let resolveStaleRenew!: (res: { ok: boolean; leaseExpiresAtMs?: number; reason?: string }) => void;
      let renewStarted!: () => void;
      const renewStartedPromise = new Promise<void>(resolve => {
        renewStarted = resolve;
      });
      const deadlineFileC = join(workDir, 'lease-deadline-c');
      let failNextRefresh = true;
      const { harness: harnessC, runtime: rtC } = await createTestWakeRuntime({
        sessionId: 'sess-takeover-c',
        workDir: join(workDir, 'c'),
        leaseDeadlineFilePath: deadlineFileC,
        dwnBackend: makeMockDwn({
          async refreshSession(creds) {
            if (failNextRefresh) {
              failNextRefresh = false;
              throw new Error('transient refresh failure');
            }
            return { modules: creds.allowedProtocols };
          },
        }),
        leaseClient: {
          async renewLease() {
            renewStarted();
            return new Promise(resolve => {
              resolveStaleRenew = resolve;
            });
          },
          async releaseLease() {},
        },
        leaseRenewIntervalMs: 25,
        track: runtimes,
      });
      const klKeysC = await generateX25519RawKeyPair();
      const wakeBundleC = await sealDirectWakeBundle(rtC, {
        sessionId: 'sess-takeover-c',
        ownerDid,
        kUser,
        keyId,
        klPkB: klKeysC.publicKeyBase64Url,
        delegateUri: 'did:jwk:kl-stale-renew',
        leaseId: 'lease-stale-1',
        quoteHashFill: 'ab',
        narrowGrants,
      });
      await rtC.activateFromWakeGrant({ sealedBundle: wakeBundleC });
      await renewStartedPromise;
      assert.equal(existsSync(deadlineFileC), true);

      // First device_join fails refreshSession -> sends join_rejected instead of hanging.
      const failJoin = await sendDeviceJoin(harnessC, {
        sessionId: 'sess-takeover-c',
        deviceId: 'dv_fail_join',
        requestId: 'join-fail-1',
        ownerDid,
        delegateDid: 'did:jwk:interactive-c1',
        kUser,
        keyId,
      });
      assert.equal(failJoin.opened.type, 'join_rejected');

      // Second device_join succeeds while renewLease is STILL in flight -> disarms lease-deadline immediately.
      await sendDeviceJoin(harnessC, {
        sessionId: 'sess-takeover-c',
        deviceId: 'dv_ok_join',
        requestId: 'join-ok-1',
        ownerDid,
        delegateDid: 'did:jwk:interactive-c2',
        kUser,
        keyId,
      });
      assert.equal(existsSync(deadlineFileC), false);

      // Now resolve the stale in-flight renewLease -> must NOT re-write deadlineFileC or shut down rtC!
      resolveStaleRenew({ ok: true, leaseExpiresAtMs: NOW_MS + 120_000 });
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(rtC.isShuttingDown(), false);
      assert.equal(existsSync(deadlineFileC), false);
      await rtC.initiateShutdown('explicit_stop');
    } finally {
      for (const rt of runtimes) await rt.initiateShutdown('explicit_stop').catch(() => {});
      await kl.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('auto-drains unattended wakes with nothing to run or failed hydration, gates wake schedules on enrollment, and clears schedules only on terminal wake errors', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-wake-fixes-'));
    const ownerDid = 'did:dht:alice-wake-fixes-01';
    const workspaceId = `ws_${sha256Hex(new TextEncoder().encode(`briand-private-workspace-v1:${ownerDid}`)).slice(0, 32)}`;
    const kUser = new Uint8Array(32).fill(0x5b);
    const keyId = await deriveUserKeyId(kUser);
    const relayKeys = await generateX25519RawKeyPair();
    const narrowGrants = makeNarrowWakeGrants('grant-fixes');

    let coolingOffReject = false;
    const kl = await startTestKeyLockerServer({
      sessionId: 'kl-wake-fixes-test',
      quoteSeed: 'kl-fixes-quote',
      isCoolingOffRejected: () => coolingOffReject,
    });
    const recordWakeClient = (published: Array<{ nextWakeAtMs: number | null; wakeReason?: string }>) =>
      makeStubQueueClient(async payload => {
        published.push({
          nextWakeAtMs: payload.nextWakeAtMs,
          ...(payload.wakeReason ? { wakeReason: payload.wakeReason } : {}),
        });
        return { ok: true };
      });
    const runtimes: ConfidentialWorkerRuntime[] = [];

    try {
      // 1. Unattended wake with BUNDLE_NOT_FOUND clears relay wake schedule immediately and shuts down.
      const terminalPublished: Array<{ nextWakeAtMs: number | null; wakeReason?: string }> = [];
      let terminalPoweroff: ShutdownReason | undefined;
      const { harness: harnessTerm } = await createTestWakeRuntime({
        sessionId: 'sess-wake-term-01',
        workDir: join(workDir, 'term'),
        queueClient: recordWakeClient(terminalPublished),
        poweroff: async reason => {
          terminalPoweroff = reason;
        },
        track: runtimes,
      });
      await deliverWakeStartAndRelayReady(harnessTerm, {
        sessionId: 'sess-wake-term-01',
        workspaceId,
        relayPkB: relayKeys.publicKeyBase64Url,
        keyLockerUrl: kl.baseUrl,
        workerProxyToken: 'wpt_term_0123456789abcdef',
      });
      await waitUntil(() => Boolean(terminalPoweroff));
      assert.equal(terminalPoweroff, 'unattended_wake_drained');
      assert.deepEqual(terminalPublished, [{ nextWakeAtMs: null }]);

      // 2. Interactive unenrolled owner with enabled routine does NOT publish wake schedules;
      // enrolling publishes it, and purging clears it with { nextWakeAtMs: null }.
      const enrollPublished: Array<{ nextWakeAtMs: number | null; wakeReason?: string }> = [];
      const { runtime: rtInt } = await startInteractiveWakeRuntime({
        sessionId: 'sess-wake-int-01',
        workDir: join(workDir, 'int'),
        queueClient: recordWakeClient(enrollPublished),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_int_1',
        delegateUri: 'did:jwk:interactive-enroll-tab',
        requestId: 'seal-1',
        relayReady: { workerProxyToken: 'wpt_int_0123456789abcdef', keyLockerUrl: kl.baseUrl },
        track: runtimes,
      });
      // Add an enabled future routine while owner is NOT enrolled in Key Locker.
      const futureWakeMs = NOW_MS + 3_600_000;
      upsertTestRoutineSchedule(rtInt, {
        id: 'sched-wake-gate-1',
        ownerDid,
        title: 'Daily digest',
        nextRunAt: futureWakeMs,
        routineId: 'routine-1',
      });
      await new Promise(resolve => setTimeout(resolve, 120));
      assert.equal(enrollPublished.length, 0, 'unenrolled owner must not publish wake schedule');

      // Enrollment publishes the routine's nextWakeAtMs immediately.
      rtInt.setKeyLockerEnrolled(true);
      await waitUntil(() => enrollPublished.length > 0, 50);
      assert.deepEqual(enrollPublished, [{ nextWakeAtMs: futureWakeMs, wakeReason: 'routine' }]);

      // Purge / opt-out clears the relay schedule with { nextWakeAtMs: null }.
      rtInt.setKeyLockerEnrolled(false, { clearIfUnenrolled: true });
      await waitUntil(() => enrollPublished.length >= 2, 50);
      assert.deepEqual(enrollPublished[1], { nextWakeAtMs: null });
      await rtInt.initiateShutdown('explicit_stop');
      assert.equal(enrollPublished.length, 2, 'clean shutdown while unenrolled must not re-publish');

      // 3. Enroll owner, then verify COOLING_OFF_PERIOD_NOT_ELAPSED does NOT clear relay wake schedule.
      await kl.klService.putBundle({
        ownerDid,
        keyId,
        kUser: encodeBase64Url(kUser),
        delegatedDwnSession: {
          delegatePortableDid: { uri: 'did:jwk:kl-fixes-wake' },
          delegateGrants: narrowGrants,
          scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        },
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        grantGeneration: 1,
        issuedAt: NOW_MS - 1_000,
        expiresAt: NOW_MS + 3_600_000,
        permittedWakeReasons: ['routine', 'memory.dream'],
      });
      coolingOffReject = true;
      const coolPublished: Array<{ nextWakeAtMs: number | null; wakeReason?: string }> = [];
      let coolPoweroff: ShutdownReason | undefined;
      const { harness: harnessCool } = await createTestWakeRuntime({
        sessionId: 'sess-wake-cool-01',
        workDir: join(workDir, 'cool'),
        queueClient: recordWakeClient(coolPublished),
        poweroff: async reason => {
          coolPoweroff = reason;
        },
        track: runtimes,
      });
      await deliverWakeStartAndRelayReady(harnessCool, {
        sessionId: 'sess-wake-cool-01',
        workspaceId,
        relayPkB: relayKeys.publicKeyBase64Url,
        keyLockerUrl: kl.baseUrl,
        workerProxyToken: 'wpt_cool_0123456789abcdef',
      });
      await waitUntil(() => Boolean(coolPoweroff));
      assert.equal(coolPoweroff, 'unattended_wake_drained');
      assert.equal(coolPublished.length, 0, 'COOLING_OFF_PERIOD_NOT_ELAPSED must leave relay retry schedule intact');
      coolingOffReject = false;

      // 4. Unattended wake with NO due work automatically arms idleTimer after bindingInFlight clears
      // and calls poweroff('unattended_wake_drained') without any manual initiateShutdown call!
      let autoDrainReason: ShutdownReason | undefined;
      const { harness: harnessDrain } = await createTestWakeRuntime({
        sessionId: 'sess-wake-autodrain-01',
        workDir: join(workDir, 'autodrain'),
        queueClient: recordWakeClient([]),
        overrideUnattendedWakeDrainMs: 60,
        poweroff: async reason => {
          autoDrainReason = reason;
        },
        track: runtimes,
      });
      await deliverWakeStartAndRelayReady(harnessDrain, {
        sessionId: 'sess-wake-autodrain-01',
        workspaceId,
        relayPkB: relayKeys.publicKeyBase64Url,
        keyLockerUrl: kl.baseUrl,
        workerProxyToken: 'wpt_drain_0123456789abcdef',
      });
      await waitUntil(() => Boolean(autoDrainReason), 100, 20);
      assert.equal(autoDrainReason, 'unattended_wake_drained', 'empty wake must auto-drain on idleTimer');
      assert.equal(kl.klService.getActiveLease(ownerDid), undefined, 'auto-drain must release Key Locker lease');

      // 5. Unattended wake whose DWN state hydration fails STILL auto-drains AND skips putWakeSchedule
      // so Cloudflare's fallback retry remains armed.
      const hydrateFailPublished: Array<{ nextWakeAtMs: number | null; wakeReason?: string }> = [];
      let hydrateFailReason: ShutdownReason | undefined;
      const { harness: harnessHyd } = await createTestWakeRuntime({
        sessionId: 'sess-wake-hydfail-01',
        workDir: join(workDir, 'hydfail'),
        dwnBackend: makeMockDwn({
          async execute() {
            throw new Error('DWN_UNAVAILABLE');
          },
        }),
        stateSyncHydrateRetryDelaysMs: [5],
        queueClient: recordWakeClient(hydrateFailPublished),
        overrideUnattendedWakeDrainMs: 60,
        poweroff: async reason => {
          hydrateFailReason = reason;
        },
        track: runtimes,
      });
      await deliverWakeStartAndRelayReady(harnessHyd, {
        sessionId: 'sess-wake-hydfail-01',
        workspaceId,
        relayPkB: relayKeys.publicKeyBase64Url,
        keyLockerUrl: kl.baseUrl,
        workerProxyToken: 'wpt_hydfail_0123456789abcdef',
      });
      await waitUntil(() => Boolean(hydrateFailReason), 100, 20);
      assert.equal(hydrateFailReason, 'unattended_wake_drained', 'hydrate-failed wake must still auto-drain');
      assert.equal(hydrateFailPublished.length, 0, 'hydrate-failed wake must not clobber relay fallback schedule');

      // 6. Routine added while Key Locker is transiently down: shutdown retries the enrollment
      // check once Key Locker recovers and publishes the routine's wake schedule.
      let klDown = true;
      const outagePublished: Array<{ nextWakeAtMs: number | null; wakeReason?: string }> = [];
      const { runtime: rtOutage } = await startInteractiveWakeRuntime({
        sessionId: 'sess-wake-outage-01',
        workDir: join(workDir, 'outage'),
        queueClient: recordWakeClient(outagePublished),
        createKeyLockerClient: baseUrl =>
          new KeyLockerClient({
            baseUrl,
            allowLoopback: true,
            nowMs: () => NOW_MS,
            fetchImpl: async (url, init) => {
              if (klDown) throw new Error('ECONNREFUSED');
              return fetch(url, init);
            },
          }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_outage_1',
        delegateUri: 'did:jwk:interactive-outage-tab',
        requestId: 'seal-outage-1',
        relayReady: { workerProxyToken: 'wpt_outage_0123456789abcdef', keyLockerUrl: kl.baseUrl },
        track: runtimes,
      });
      const outageWakeMs = NOW_MS + 7_200_000;
      upsertTestRoutineSchedule(rtOutage, {
        id: 'sched-outage-1',
        ownerDid,
        title: 'Outage test routine',
        nextRunAt: outageWakeMs,
        routineId: 'routine-outage-1',
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(outagePublished.length, 0, 'unreachable Key Locker must skip publishing without clobbering');

      // Key Locker recovers before tab closes -> shutdown retries enrollment check & publishes schedule!
      klDown = false;
      await rtOutage.initiateShutdown('tabs_closed_drained');
      assert.deepEqual(outagePublished, [{ nextWakeAtMs: outageWakeMs, wakeReason: 'routine' }]);
    } finally {
      for (const rt of runtimes) await rt.initiateShutdown('explicit_stop').catch(() => {});
      await kl.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('fails closed on unwritable OS lease-deadline file, serializes wake schedule shutdown flush, and persists push delivery history', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-wake-hardening-'));
    const ownerDid = 'did:dht:alice-hardening-01';
    const kUser = new Uint8Array(32).fill(0x6c);
    const keyId = await deriveUserKeyId(kUser);
    const klKeys = await generateX25519RawKeyPair();
    const narrowGrants = makeNarrowWakeGrants('grant-hardening');
    const runtimes: ConfidentialWorkerRuntime[] = [];

    try {
      // 1. Unwritable initial leaseDeadlineFilePath fails closed BEFORE starting jobs.
      const { runtime: rtFail } = await createTestWakeRuntime({
        sessionId: 'sess-wd-fail-01',
        workDir: join(workDir, 'wd-fail'),
        leaseDeadlineFilePath: join(workDir, 'nonexistent-parent-dir', 'lease-deadline'),
        openWs: false,
        track: runtimes,
      });
      const failBundle = await sealDirectWakeBundle(rtFail, {
        sessionId: 'sess-wd-fail-01',
        ownerDid,
        kUser,
        keyId,
        klPkB: klKeys.publicKeyBase64Url,
        delegateUri: 'did:jwk:kl-wd-fail',
        leaseId: 'lease-wd-fail-1',
        quoteHashFill: 'cc',
        narrowGrants,
      });
      await assert.rejects(() => rtFail.activateFromWakeGrant({ sealedBundle: failBundle }), {
        code: 'LEASE_WATCHDOG_ARM_FAILED',
      });
      await rtFail.initiateShutdown('explicit_stop');

      // 2. Renewal write failure preserves the last confirmed deadline (does not advance JS timer past OS deadline).
      const renewDir = join(workDir, 'wd-renew');
      const renewDeadline = join(renewDir, 'lease-deadline');
      const renewAudits: AuditEvent[] = [];
      let renewCalls = 0;
      const { runtime: rtRenew } = await createTestWakeRuntime({
        sessionId: 'sess-wd-renew-01',
        workDir: renewDir,
        leaseDeadlineFilePath: renewDeadline,
        leaseClient: {
          async renewLease() {
            renewCalls += 1;
            return { ok: true, leaseExpiresAtMs: NOW_MS + 180_000 };
          },
          async releaseLease() {},
        },
        leaseRenewIntervalMs: 30,
        onAudit: ev => renewAudits.push(ev),
        openWs: false,
        track: runtimes,
      });
      const renewBundle = await sealDirectWakeBundle(rtRenew, {
        sessionId: 'sess-wd-renew-01',
        ownerDid,
        kUser,
        keyId,
        klPkB: klKeys.publicKeyBase64Url,
        delegateUri: 'did:jwk:kl-wd-renew',
        leaseId: 'lease-wd-renew-1',
        quoteHashFill: 'dd',
        narrowGrants,
      });
      await rtRenew.activateFromWakeGrant({ sealedBundle: renewBundle });
      const initialSec = Number(readFileSync(renewDeadline, 'utf8').trim());
      // Replace target with a directory so renameSync fails on renewal write.
      await rm(renewDeadline, { force: true });
      await mkdir(renewDeadline);
      await waitUntil(() => renewCalls > 0, 40);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.ok(renewAudits.some(a => a.event === 'lease_renew_error' && a.code === 'LEASE_WATCHDOG_WRITE_FAILED'));
      assert.equal(
        (rtRenew as unknown as { leaseExpiresAtMs?: number }).leaseExpiresAtMs,
        NOW_MS + 60_000,
        'failed renewal file write must preserve last confirmed leaseExpiresAtMs',
      );
      assert.equal(initialSec, Math.floor((NOW_MS + 60_000 - 2_000) / 1000));
      await rm(renewDeadline, { recursive: true, force: true });
      await rtRenew.initiateShutdown('explicit_stop');

      // 3. Single serialized wake publisher: delayed initial PUT + cancel + shutdown arrives in exact order,
      //    and non-ok PUT does NOT advance lastPublishedWakeKey.
      const deliveredWakeOrder: Array<number | null> = [];
      let releaseFirstPut!: () => void;
      let firstPutStarted!: () => void;
      const firstPutStartedPromise = new Promise<void>(resolve => {
        firstPutStarted = resolve;
      });
      let putSeq = 0;
      const { runtime: rtSer } = await startInteractiveWakeRuntime({
        sessionId: 'sess-wake-ser-01',
        workDir: join(workDir, 'wake-ser'),
        queueClient: makeStubQueueClient(async payload => {
          putSeq += 1;
          if (putSeq === 1) {
            firstPutStarted();
            await new Promise<void>(resolve => {
              releaseFirstPut = resolve;
            });
          }
          deliveredWakeOrder.push(payload.nextWakeAtMs);
          return { ok: true };
        }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_ser_1',
        delegateUri: 'did:jwk:ser-tab',
        requestId: 'seal-ser-1',
        track: runtimes,
      });
      const schedTime = NOW_MS + 3_600_000;
      upsertTestRoutineSchedule(rtSer, {
        id: 'sched-ser-1',
        ownerDid,
        title: 'Serialized routine',
        nextRunAt: schedTime,
        routineId: 'r-ser',
      });
      rtSer.setKeyLockerEnrolled(true);
      await firstPutStartedPromise;
      // Disable schedule and initiate shutdown while first PUT is still in flight.
      upsertTestRoutineSchedule(rtSer, {
        id: 'sched-ser-1',
        ownerDid,
        title: 'Serialized routine',
        nextRunAt: schedTime,
        routineId: 'r-ser',
        enabled: false,
      });
      const shutdownPromise = rtSer.initiateShutdown('explicit_stop');
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(deliveredWakeOrder.length, 0, 'shutdown must wait for in-flight wake PUT instead of racing');
      releaseFirstPut();
      await shutdownPromise;
      assert.deepEqual(deliveredWakeOrder, [schedTime, null], 'cancellation must arrive strictly after stale PUT');

      // 3b. Reverse sequence (delayed initial empty PUT -> add routine -> explicit shutdown) delivers [null, newSched]
      //     with strictly increasing clientSeq so the relay rejects stale reordered writes after client timeouts!
      const reverseOrder: Array<{ nextWakeAtMs: number | null; clientSeq?: number }> = [];
      let releaseEmptyPut!: () => void;
      let emptyPutStarted!: () => void;
      const emptyPutStartedPromise = new Promise<void>(resolve => {
        emptyPutStarted = resolve;
      });
      let revSeq = 0;
      const { runtime: rtRev } = await startInteractiveWakeRuntime({
        sessionId: 'sess-wake-rev-01',
        workDir: join(workDir, 'wake-rev'),
        queueClient: makeStubQueueClient(async payload => {
          revSeq += 1;
          if (revSeq === 1) {
            emptyPutStarted();
            await new Promise<void>(resolve => {
              releaseEmptyPut = resolve;
            });
          }
          reverseOrder.push({ nextWakeAtMs: payload.nextWakeAtMs, clientSeq: payload.clientSeq });
          return { ok: true };
        }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_rev_1',
        delegateUri: 'did:jwk:rev-tab',
        requestId: 'seal-rev-1',
        track: runtimes,
      });
      // Start with empty schedule (triggers PUT #1 for null) while enrolled.
      rtRev.setKeyLockerEnrolled(true);
      await emptyPutStartedPromise;
      const newRoutineWakeMs = NOW_MS + 9_000_000;
      upsertTestRoutineSchedule(rtRev, {
        id: 'sched-rev-1',
        ownerDid,
        title: 'Delayed clear then new routine',
        nextRunAt: newRoutineWakeMs,
        routineId: 'r-rev',
      });
      const revShutdown = rtRev.initiateShutdown('explicit_stop');
      await new Promise(resolve => setTimeout(resolve, 25));
      releaseEmptyPut();
      await revShutdown;
      assert.deepEqual(
        reverseOrder,
        [
          { nextWakeAtMs: null, clientSeq: 1 },
          { nextWakeAtMs: newRoutineWakeMs, clientSeq: 2 },
        ],
        'new routine wake alarm must carry strictly higher clientSeq after delayed clear',
      );

      // 3c. Stalled PUT exceeding wakeFlushTimeoutMs emits WAKE_SCHEDULE_FLUSH_FAILED audit warning.
      const timeoutAudits: AuditEvent[] = [];
      let releaseStalledPut!: () => void;
      let stalledPutStarted!: () => void;
      const stalledPutStartedPromise = new Promise<void>(resolve => {
        stalledPutStarted = resolve;
      });
      const { runtime: rtTimeout } = await startInteractiveWakeRuntime({
        sessionId: 'sess-wake-timeout-01',
        workDir: join(workDir, 'wake-timeout'),
        wakeFlushTimeoutMs: 60,
        onAudit: ev => timeoutAudits.push(ev),
        queueClient: makeStubQueueClient(async () => {
          stalledPutStarted();
          await new Promise<void>(resolve => {
            releaseStalledPut = resolve;
          });
          return { ok: true };
        }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_to_1',
        delegateUri: 'did:jwk:to-tab',
        requestId: 'seal-to-1',
        track: runtimes,
      });
      rtTimeout.setKeyLockerEnrolled(true);
      await stalledPutStartedPromise;
      await rtTimeout.initiateShutdown('explicit_stop');
      releaseStalledPut();
      assert.ok(
        timeoutAudits.some(a => a.event === 'state_sync_warning' && a.code === 'WAKE_SCHEDULE_FLUSH_FAILED'),
        'timed-out shutdown wake flush must surface WAKE_SCHEDULE_FLUSH_FAILED',
      );

      // 3d. Lost relay response after server commit MUST invalidate lastPublishedWakeKey so restoring
      //     the original alarm (or cancelling back to empty) still sends a fresh correcting clientSeq!
      const lostRespWrites: Array<{ nextWakeAtMs: number | null; clientSeq?: number }> = [];
      let dropNextWakeResponse = false;
      const { runtime: rtLost } = await startInteractiveWakeRuntime({
        sessionId: 'sess-wake-lost-01',
        workDir: join(workDir, 'wake-lost'),
        queueClient: makeStubQueueClient(async payload => {
          // Simulate server committing the write, then losing the HTTP response before reaching worker.
          lostRespWrites.push({ nextWakeAtMs: payload.nextWakeAtMs, clientSeq: payload.clientSeq });
          if (dropNextWakeResponse) {
            dropNextWakeResponse = false;
            throw new Error('Simulated dropped response after relay commit');
          }
          return { ok: true };
        }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_lost_1',
        delegateUri: 'did:jwk:lost-tab',
        requestId: 'seal-lost-1',
        track: runtimes,
      });
      const alarmT1 = NOW_MS + 4_800_000;
      const setLostSchedule = (enabled: boolean) =>
        upsertTestRoutineSchedule(rtLost, {
          id: 'sched-lost-1',
          ownerDid,
          title: 'Lost response routine',
          nextRunAt: alarmT1,
          routineId: 'r-lost',
          enabled,
        });
      setLostSchedule(true);
      rtLost.setKeyLockerEnrolled(true);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.deepEqual(lostRespWrites, [{ nextWakeAtMs: alarmT1, clientSeq: 1 }]);

      // Direction 1: Clear commits on relay, response drops -> restore alarmT1 -> MUST send clientSeq=3!
      dropNextWakeResponse = true;
      setLostSchedule(false);
      await new Promise(resolve => setTimeout(resolve, 25));
      setLostSchedule(true);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.deepEqual(lostRespWrites, [
        { nextWakeAtMs: alarmT1, clientSeq: 1 },
        { nextWakeAtMs: null, clientSeq: 2 },
        { nextWakeAtMs: alarmT1, clientSeq: 3 },
      ]);

      // Direction 2: Start from acknowledged clear -> arm commits, response drops -> cancel -> shutdown MUST send clear (seq=6)!
      setLostSchedule(false);
      await new Promise(resolve => setTimeout(resolve, 25));
      dropNextWakeResponse = true;
      setLostSchedule(true);
      await new Promise(resolve => setTimeout(resolve, 25));
      setLostSchedule(false);
      await rtLost.initiateShutdown('explicit_stop');
      assert.deepEqual(lostRespWrites.slice(-3), [
        { nextWakeAtMs: null, clientSeq: 4 },
        { nextWakeAtMs: alarmT1, clientSeq: 5 },
        { nextWakeAtMs: null, clientSeq: 6 },
      ]);

      // 4. Push delivery history emits notification-prefs state change so fresh workers keep lastDeliveredAt/lastError.
      const pushEvents: string[] = [];
      const freshDir = join(workDir, 'push-persist');
      await mkdir(freshDir, { recursive: true });
      const { BackgroundJobLedger } = await import('./background-jobs.js');
      const pushLedger = new BackgroundJobLedger({
        path: join(freshDir, 'jobs.sqlite'),
        secret: new Uint8Array(32).fill(0x2a),
        onStateChange: (_owner, domain) => pushEvents.push(domain),
      });
      try {
        const savedSub = pushLedger.upsertPushSubscription(ownerDid, {
          id: 'push-sub-delivery-1',
          endpoint: 'https://push.example/sub/delivery-test',
          endpointHost: 'push.example',
          label: 'Test Browser',
          p256dh: 'p256dh-key',
          auth: 'auth-key',
        });
        pushEvents.length = 0;
        pushLedger.updatePushSubscriptionDelivery(ownerDid, savedSub.id, {
          lastDeliveredAt: '2026-12-29T12:00:00.000Z',
          lastError: null,
        });
        assert.deepEqual(pushEvents, ['notification-prefs']);
        assert.equal(pushLedger.listPushSubscriptions(ownerDid)[0]?.lastDeliveredAt, '2026-12-29T12:00:00.000Z');
      } finally {
        pushLedger.close();
      }
    } finally {
      for (const rt of runtimes) await rt.initiateShutdown('explicit_stop').catch(() => {});
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('guards Key Locker enrollment epoch across delayed /status reads, concurrent actions, wake-sync fetches, and wake grants', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-kl-epoch-'));
    const ownerDid = 'did:dht:alice-kl-epoch-01';
    const kUser = new Uint8Array(32).fill(0x5b);
    const keyId = await deriveUserKeyId(kUser);
    const klKeys = await generateX25519RawKeyPair();
    const narrowGrants = makeNarrowWakeGrants('grant-epoch');
    const runtimes: ConfidentialWorkerRuntime[] = [];

    try {
      // 1. Delayed pre-enrollment GET /confidential/key-locker/status completing AFTER POST /action enrollment
      //    must NOT clear the newly published wake schedule (`setKeyLockerEnrolled(..., { expectedEpoch })`).
      const epochPublished: Array<{ nextWakeAtMs: number | null; clientSeq?: number }> = [];
      const { runtime: rtEpoch } = await startInteractiveWakeRuntime({
        sessionId: 'sess-kl-epoch-01',
        workDir: join(workDir, 'epoch-status'),
        queueClient: makeStubQueueClient(async payload => {
          epochPublished.push({ nextWakeAtMs: payload.nextWakeAtMs, clientSeq: payload.clientSeq });
          return { ok: true };
        }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_epoch_1',
        delegateUri: 'did:jwk:epoch-tab',
        requestId: 'seal-epoch-1',
        track: runtimes,
      });
      const alarmMs = NOW_MS + 3_600_000;
      upsertTestRoutineSchedule(rtEpoch, {
        id: 'sched-epoch-1',
        ownerDid,
        title: 'Epoch guard routine',
        nextRunAt: alarmMs,
        routineId: 'r-epoch',
      });
      // Capture epoch BEFORE delayed GET /status; then POST /action enrollment succeeds and bumps epoch.
      const preEnrollEpoch = rtEpoch.getKeyLockerEnrollmentEpoch();
      rtEpoch.setKeyLockerEnrolled(true, { clearIfUnenrolled: true });
      const postEnrollEpoch = rtEpoch.getKeyLockerEnrollmentEpoch();
      assert.equal(postEnrollEpoch, preEnrollEpoch + 1, 'authoritative action mutation must increment epoch');
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.deepEqual(epochPublished, [{ nextWakeAtMs: alarmMs, clientSeq: 1 }]);

      // Delayed pre-enrollment GET /status resolves with enrolled=false -> MUST be discarded!
      rtEpoch.setKeyLockerEnrolled(false, { expectedEpoch: preEnrollEpoch });
      assert.equal(rtEpoch.getKeyLockerEnrollmentEpoch(), postEnrollEpoch);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.deepEqual(
        epochPublished,
        [{ nextWakeAtMs: alarmMs, clientSeq: 1 }],
        'stale pre-enrollment /status must not clear newly published wake schedule',
      );

      // Fresh status read with matching expectedEpoch applies without advancing epoch and clears schedule.
      rtEpoch.setKeyLockerEnrolled(false, { expectedEpoch: postEnrollEpoch });
      assert.equal(rtEpoch.getKeyLockerEnrollmentEpoch(), postEnrollEpoch);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.deepEqual(epochPublished, [
        { nextWakeAtMs: alarmMs, clientSeq: 1 },
        { nextWakeAtMs: null, clientSeq: 2 },
      ]);
      // Stale read from even earlier epoch still cannot flip it back to enrolled.
      rtEpoch.setKeyLockerEnrolled(true, { expectedEpoch: preEnrollEpoch });
      await rtEpoch.initiateShutdown('explicit_stop');
      assert.deepEqual(epochPublished, [
        { nextWakeAtMs: alarmMs, clientSeq: 1 },
        { nextWakeAtMs: null, clientSeq: 2 },
      ]);

      // 2. Stale in-flight resolveKeyLockerEnrolledForWakeSync() across concurrent notifyKeyLockerActionCompleted()
      //    discards stale enrolled=false and immediately re-fetches via the wakeSyncDirty loop.
      const syncPublished: Array<{ nextWakeAtMs: number | null; clientSeq?: number }> = [];
      let statusCalls = 0;
      let markFirstStatusStarted!: () => void;
      const firstStatusStarted = new Promise<void>(resolve => {
        markFirstStatusStarted = resolve;
      });
      let resolveFirstStatus!: (status: { enrolled: boolean; zeroStorageOptOut: boolean }) => void;
      const { runtime: rtSync } = await startInteractiveWakeRuntime({
        sessionId: 'sess-kl-sync-01',
        workDir: join(workDir, 'epoch-sync-notify'),
        keyLockerClient: {
          ensureWorkerToken: async () => 'wt-sync-1',
          getOwnerStatus: async () => {
            statusCalls += 1;
            if (statusCalls === 1) {
              markFirstStatusStarted();
              return new Promise<{ enrolled: boolean; zeroStorageOptOut: boolean }>(resolve => {
                resolveFirstStatus = resolve;
              });
            }
            return { enrolled: true, zeroStorageOptOut: false };
          },
          zeroize: () => {},
        } as unknown as KeyLockerClient,
        queueClient: makeStubQueueClient(async payload => {
          syncPublished.push({ nextWakeAtMs: payload.nextWakeAtMs, clientSeq: payload.clientSeq });
          return { ok: true };
        }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_sync_1',
        delegateUri: 'did:jwk:sync-tab-1',
        requestId: 'seal-sync-1',
        track: runtimes,
      });
      // Initial wake sync is now awaiting getOwnerStatus() call #1.
      await firstStatusStarted;
      const syncAlarmMs = NOW_MS + 5_400_000;
      upsertTestRoutineSchedule(rtSync, {
        id: 'sched-sync-1',
        ownerDid,
        title: 'Sync notify routine',
        nextRunAt: syncAlarmMs,
        routineId: 'r-sync-1',
      });
      const epochBeforeNotify = rtSync.getKeyLockerEnrollmentEpoch();
      rtSync.notifyKeyLockerActionCompleted();
      assert.equal(rtSync.getKeyLockerEnrollmentEpoch(), epochBeforeNotify + 1);
      // Resolve pre-action getOwnerStatus() call #1 with stale enrolled=false.
      resolveFirstStatus({ enrolled: false, zeroStorageOptOut: false });
      await new Promise(resolve => setTimeout(resolve, 35));
      // Assert BEFORE initiateShutdown so finalFlush cannot mask a broken wakeSyncDirty re-fetch loop.
      assert.equal(statusCalls, 2, 'wakeSyncDirty loop must re-fetch after stale status read is discarded');
      assert.deepEqual(
        syncPublished,
        [{ nextWakeAtMs: syncAlarmMs, clientSeq: 1 }],
        'stale pre-action getOwnerStatus must never publish a clear or block post-action enrollment sync',
      );
      await rtSync.initiateShutdown('explicit_stop');
      assert.equal(statusCalls, 2);
      assert.deepEqual(syncPublished, [{ nextWakeAtMs: syncAlarmMs, clientSeq: 1 }]);

      // 3. Stale in-flight resolveKeyLockerEnrolledForWakeSync() across concurrent authoritative setKeyLockerEnrolled(true)
      //    preserves the authoritative enrollment and publishes the wake schedule without clearing.
      const syncPublished2: Array<{ nextWakeAtMs: number | null; clientSeq?: number }> = [];
      let statusCalls2 = 0;
      let markStatus2Started!: () => void;
      const status2Started = new Promise<void>(resolve => {
        markStatus2Started = resolve;
      });
      let resolveStatus2!: (status: { enrolled: boolean; zeroStorageOptOut: boolean }) => void;
      const { runtime: rtSync2 } = await startInteractiveWakeRuntime({
        sessionId: 'sess-kl-sync-02',
        workDir: join(workDir, 'epoch-sync-action'),
        keyLockerClient: {
          ensureWorkerToken: async () => 'wt-sync-2',
          getOwnerStatus: async () => {
            statusCalls2 += 1;
            markStatus2Started();
            return new Promise<{ enrolled: boolean; zeroStorageOptOut: boolean }>(resolve => {
              resolveStatus2 = resolve;
            });
          },
          zeroize: () => {},
        } as unknown as KeyLockerClient,
        queueClient: makeStubQueueClient(async payload => {
          syncPublished2.push({ nextWakeAtMs: payload.nextWakeAtMs, clientSeq: payload.clientSeq });
          return { ok: true };
        }),
        ownerDid,
        kUser,
        keyId,
        deviceId: 'dv_sync_2',
        delegateUri: 'did:jwk:sync-tab-2',
        requestId: 'seal-sync-2',
        track: runtimes,
      });
      await status2Started;
      const syncAlarmMs2 = NOW_MS + 7_200_000;
      upsertTestRoutineSchedule(rtSync2, {
        id: 'sched-sync-2',
        ownerDid,
        title: 'Sync action routine',
        nextRunAt: syncAlarmMs2,
        routineId: 'r-sync-2',
      });
      // Concurrent POST /action enrollment completes while getOwnerStatus is still in flight.
      rtSync2.setKeyLockerEnrolled(true, { clearIfUnenrolled: true });
      resolveStatus2({ enrolled: false, zeroStorageOptOut: false });
      await new Promise(resolve => setTimeout(resolve, 35));
      // Assert BEFORE initiateShutdown so finalFlush cannot mask a broken wakeSyncDirty loop.
      assert.equal(statusCalls2, 1);
      assert.deepEqual(syncPublished2, [{ nextWakeAtMs: syncAlarmMs2, clientSeq: 1 }]);
      await rtSync2.initiateShutdown('explicit_stop');
      assert.equal(statusCalls2, 1);
      assert.deepEqual(syncPublished2, [{ nextWakeAtMs: syncAlarmMs2, clientSeq: 1 }]);

      // 4. activateFromWakeGrant increments enrollment epoch so any stale expectedEpoch read is discarded.
      const wakePublished: Array<{ nextWakeAtMs: number | null; clientSeq?: number }> = [];
      const { runtime: rtWake } = await createTestWakeRuntime({
        sessionId: 'sess-kl-wake-epoch-01',
        workDir: join(workDir, 'epoch-wake-grant'),
        queueClient: makeStubQueueClient(async payload => {
          wakePublished.push({ nextWakeAtMs: payload.nextWakeAtMs, clientSeq: payload.clientSeq });
          return { ok: true };
        }),
        openWs: false,
        track: runtimes,
      });
      const epochBeforeWake = rtWake.getKeyLockerEnrollmentEpoch();
      const wakeBundle = await sealDirectWakeBundle(rtWake, {
        sessionId: 'sess-kl-wake-epoch-01',
        ownerDid,
        kUser,
        keyId,
        klPkB: klKeys.publicKeyBase64Url,
        delegateUri: 'did:jwk:kl-wake-epoch',
        leaseId: 'lease-wake-epoch-1',
        quoteHashFill: 'ee',
        narrowGrants,
      });
      await rtWake.activateFromWakeGrant({ sealedBundle: wakeBundle });
      assert.equal(rtWake.getKeyLockerEnrollmentEpoch(), epochBeforeWake + 1);
      const wakeAlarmMs = NOW_MS + 9_000_000;
      upsertTestRoutineSchedule(rtWake, {
        id: 'sched-wake-epoch-1',
        ownerDid,
        title: 'Wake epoch routine',
        nextRunAt: wakeAlarmMs,
        routineId: 'r-wake-epoch',
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      rtWake.setKeyLockerEnrolled(false, { expectedEpoch: epochBeforeWake });
      await rtWake.initiateShutdown('explicit_stop');
      assert.equal(wakePublished[wakePublished.length - 1]?.nextWakeAtMs, wakeAlarmMs);
    } finally {
      for (const rt of runtimes) await rt.initiateShutdown('explicit_stop').catch(() => {});
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('negotiates external-media-v1 relay capability backward-compatibly with zero worker_hello changes and preserves capability across reconnects', async () => {
    // 1. Subprotocol builder always includes briand-cap.external-media-v1 alongside briand-worker-v1 (and instanceId when set).
    assert.deepEqual(buildWorkerRelaySubprotocols('bw-cap-01'), [
      'briand-worker-v1',
      'briand-instance.bw-cap-01',
      'briand-cap.external-media-v1',
    ]);
    assert.deepEqual(buildWorkerRelaySubprotocols(''), ['briand-worker-v1', 'briand-cap.external-media-v1']);
    assert.deepEqual(buildWorkerRelaySubprotocols(undefined), ['briand-worker-v1', 'briand-cap.external-media-v1']);

    // 2. Reconnect preserves briand-cap.external-media-v1 alongside briand-reconnect.<token>.
    const reconnectProtocols: Array<string[] | undefined> = [];
    const reconnectSockets: Array<{ close: () => void }> = [];
    const reconnectListeners: Array<Record<string, Array<(ev: unknown) => void>>> = [];
    class CapReconnectFakeWs {
      readyState = 1;
      constructor(_url: string, opts?: string | string[]) {
        const listeners: Record<string, Array<(ev: unknown) => void>> = {};
        reconnectProtocols.push(Array.isArray(opts) ? [...opts] : undefined);
        reconnectListeners.push(listeners);
        const sock = {
          readyState: 1,
          send: () => {},
          close: () => {
            (sock as { readyState: number }).readyState = 3;
            for (const cb of listeners.close ?? []) cb({ code: 1006 });
          },
          addEventListener(type: string, cb: (ev: unknown) => void) {
            listeners[type] ??= [];
            listeners[type].push(cb);
          },
        };
        reconnectSockets.push(sock);
        return sock as unknown as CapReconnectFakeWs;
      }
    }
    const rejectedReasons: string[] = [];
    const receivedMessages: RelayToWorkerMessage[] = [];
    const capRelay = new ConfidentialRelayClient({
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-cap-recon-01/worker',
      sessionId: 'sess-cap-recon-01',
      protocols: buildWorkerRelaySubprotocols('bw-caprecon01'),
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      webSocketCtor: CapReconnectFakeWs as unknown as new (url: string) => WebSocketLike,
      onMessage: msg => {
        receivedMessages.push(msg);
      },
      onRejectedMessage: reason => {
        rejectedReasons.push(reason);
      },
    });
    capRelay.connect();
    assert.deepEqual(reconnectProtocols[0], [
      'briand-worker-v1',
      'briand-instance.bw-caprecon01',
      'briand-cap.external-media-v1',
    ]);
    for (const cb of reconnectListeners[0]!.open ?? []) cb({});
    const reconTok = 'tok_cap_reconnect_0123456789abcdef';
    for (const cb of reconnectListeners[0]!.message ?? []) {
      cb({
        data: JSON.stringify({
          type: 'worker_session_token',
          v: 1,
          sessionId: 'sess-cap-recon-01',
          workerReconnectToken: reconTok,
        }),
      });
      // Non-boolean externalMediaEnabled is rejected fail-closed.
      cb({
        data: JSON.stringify({
          type: 'relay_ready',
          v: 1,
          sessionId: 'sess-cap-recon-01',
          workerProxyToken: 'bpt_bad',
          proxyBaseUrl: 'https://private-api.briand.app',
          maxSpendMicroUsd: 500_000,
          leaseExpiresAtMs: NOW_MS + 60_000,
          externalMediaEnabled: 'true',
        }),
      });
    }
    assert.deepEqual(rejectedReasons, ['invalid_relay_ready_external_media_flag']);
    assert.equal(receivedMessages.filter(m => m.type === 'relay_ready').length, 0);

    reconnectSockets[0]!.close();
    for (let i = 0; i < 200 && reconnectProtocols.length < 2; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.deepEqual(reconnectProtocols[1], [
      'briand-worker-v1',
      'briand-instance.bw-caprecon01',
      'briand-cap.external-media-v1',
      `briand-reconnect.${reconTok}`,
    ]);
    capRelay.close('done');

    // 3. Full runtime negotiation: old relay omitting flag -> false, new relay true -> true, false -> false,
    //    rollback omitting flag -> resets to false while preserving braveApiKey, and worker_hello stays unchanged.
    const workDir = await mkdtemp(join(tmpdir(), 'briand-cap-neg-'));
    const harness = makeFakeWsHarness();
    const observedReady: Array<{ externalMediaEnabled: boolean; braveApiKey?: string }> = [];
    const audits: AuditEvent[] = [];
    const ownerDid = 'did:dht:capnegowner0001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-capneg-0001',
      instanceId: 'bw-capneg-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-capneg-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend: makeMockDwn(),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      onRelayReady: ready => {
        observedReady.push({ externalMediaEnabled: ready.externalMediaEnabled, braveApiKey: ready.braveApiKey });
      },
      onAudit: ev => audits.push(ev),
      poweroff: async () => {},
    });

    try {
      assert.equal(runtime.isExternalMediaEnabled(), false);
      await runtime.start();
      assert.deepEqual(harness.upgradeProtocols[0], [
        'briand-worker-v1',
        'briand-instance.bw-capneg-0001',
        'briand-cap.external-media-v1',
      ]);
      harness.open();
      const hello = await harness.waitForSent('worker_hello');
      // ZERO changes to worker_hello fields!
      assert.deepEqual(Object.keys(hello).sort(), [
        'guestTimeMs',
        'imageBuildSha',
        'instanceId',
        'pkW',
        'sessionId',
        'type',
        'v',
        'zone',
      ]);

      // Bind credentials so runtime.getWorkspace() exists and forwards live capability state.
      const dev = await performBrowserHandshake(harness, 'sess-capneg-0001', 'dv_cap_01', true);
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-capneg-0001',
        deviceId: 'dv_cap_01',
        frame: await dev.channel.sealFrame('confirm', { confirmTag: await dev.channel.confirmTag() }),
      });
      await harness.waitForSent('ciphertext_frame', 1);
      const sealed = await sealWorkerCredentials(dev.binding, dev.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:capneg1' }, ok: true },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date(NOW_MS).toISOString() },
        keyLockerOptOut: true,
        peerTimeSeconds: Math.floor(NOW_MS / 1000),
      });
      harness.deliver({
        type: 'ciphertext_frame',
        v: 1,
        sessionId: 'sess-capneg-0001',
        deviceId: 'dv_cap_01',
        frame: await dev.channel.sealFrame('session.seal', { envelope: sealed, requestId: 'seal-cap-1' }),
      });
      await harness.waitForSent('ciphertext_frame', 2);
      assert.equal(runtime.getWorkspace()?.isExternalMediaEnabled(), false);

      // (a) Old relay omits externalMediaEnabled -> defaults to false.
      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-capneg-0001',
        workerProxyToken: 'bpt_old_relay',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 60_000,
      });
      await harness.waitForSent('worker_status', 1);
      assert.equal(runtime.isExternalMediaEnabled(), false);
      assert.equal(runtime.getWorkspace()?.isExternalMediaEnabled(), false);

      // (b) New relay enables externalMediaEnabled: true (plus braveApiKey).
      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-capneg-0001',
        workerProxyToken: 'bpt_new_relay_on',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 120_000,
        braveApiKey: 'BSA_cap_secret',
        externalMediaEnabled: true,
      });
      await harness.waitForSent('worker_status', 2);
      assert.equal(runtime.isExternalMediaEnabled(), true);
      assert.equal(runtime.getWorkspace()?.isExternalMediaEnabled(), true);

      // (c) New relay disables externalMediaEnabled: false.
      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-capneg-0001',
        workerProxyToken: 'bpt_new_relay_off',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 180_000,
        externalMediaEnabled: false,
      });
      await harness.waitForSent('worker_status', 3);
      assert.equal(runtime.isExternalMediaEnabled(), false);
      assert.equal(runtime.getWorkspace()?.isExternalMediaEnabled(), false);

      // (d) Re-enable, then simulate relay rollback omitting externalMediaEnabled -> resets to false while keeping braveApiKey.
      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-capneg-0001',
        workerProxyToken: 'bpt_re_enable',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 240_000,
        externalMediaEnabled: true,
      });
      await harness.waitForSent('worker_status', 4);
      assert.equal(runtime.isExternalMediaEnabled(), true);

      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-capneg-0001',
        workerProxyToken: 'bpt_rollback',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 300_000,
      });
      await harness.waitForSent('worker_status', 5);
      assert.equal(runtime.isExternalMediaEnabled(), false);
      assert.equal(runtime.getWorkspace()?.isExternalMediaEnabled(), false);

      assert.deepEqual(observedReady, [
        { externalMediaEnabled: false, braveApiKey: undefined },
        { externalMediaEnabled: true, braveApiKey: 'BSA_cap_secret' },
        { externalMediaEnabled: false, braveApiKey: 'BSA_cap_secret' },
        { externalMediaEnabled: true, braveApiKey: 'BSA_cap_secret' },
        { externalMediaEnabled: false, braveApiKey: 'BSA_cap_secret' },
      ]);
      assert.equal(audits.filter(a => a.event === 'relay_rejected_message').length, 0);

      // 4. confidential-worker-main config helper mirrors exact same rollback/default semantics.
      let cfg = applyRelayReadyToWorkerConfig({ externalMediaEnabled: false }, {});
      assert.deepEqual(cfg, { braveApiKey: undefined, vapidSecret: undefined, externalMediaEnabled: false });
      cfg = applyRelayReadyToWorkerConfig(cfg, {
        braveApiKey: 'BSA_main',
        vapidSecret: 'VAPID_main',
        externalMediaEnabled: true,
      });
      assert.deepEqual(cfg, { braveApiKey: 'BSA_main', vapidSecret: 'VAPID_main', externalMediaEnabled: true });
      cfg = applyRelayReadyToWorkerConfig(cfg, { externalMediaEnabled: false });
      assert.deepEqual(cfg, { braveApiKey: 'BSA_main', vapidSecret: 'VAPID_main', externalMediaEnabled: false });
      cfg = applyRelayReadyToWorkerConfig(cfg, { externalMediaEnabled: true });
      cfg = applyRelayReadyToWorkerConfig(cfg, {});
      assert.deepEqual(cfg, { braveApiKey: 'BSA_main', vapidSecret: 'VAPID_main', externalMediaEnabled: false });
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      assert.equal(runtime.isExternalMediaEnabled(), false);
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('skips external media reconciliation during unattended Key Locker wakes and starts it on interactive device_join takeover', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-wake-media-'));
    const ownerDid = 'did:dht:alice-wake-media-01';
    const kUser = new Uint8Array(32).fill(0x6d);
    const keyId = await deriveUserKeyId(kUser);
    const narrowGrants = makeNarrowWakeGrants('grant-wake-media');
    const purchaseId = 'mp_1234567890abcdef1234567890abcdef';
    const klKeys = await generateX25519RawKeyPair();
    const getPurchaseCalls: string[] = [];
    const mediaCatalogRecord = {
      id: 'rec-media-state-1',
      module: BRIAND_PRIVATE_PROTOCOL_URI,
      path: 'catalog',
      dataCid: 'bafy-media-1',
      createdAt: new Date(NOW_MS).toISOString(),
      updatedAt: new Date(NOW_MS).toISOString(),
      data: {
        key: 'briand-state:media:v1',
        updatedAt: new Date(NOW_MS).toISOString(),
        value: {
          schemaVersion: 1,
          pointers: [
            {
              purchaseId,
              kind: 'video',
              model: 'google/veo-3.1-lite',
              filename: 'clip.mp4',
              conversationId: 'conv-wake-media-1',
              assistantMessageRecordId: 'msg-wake-media-1',
              submitDeadlineAtMs: NOW_MS + 300_000,
              createdAt: new Date(NOW_MS).toISOString(),
            },
          ],
        },
      },
    };
    let messageStatus = 'pending';
    const dwnBackend = makeMockDwn({
      async execute(op) {
        if (op.operation === 'query' && op.path === 'catalog') {
          return { records: [mediaCatalogRecord] };
        }
        if (op.operation === 'query' && op.path === 'conversation') {
          return {
            records: [
              {
                id: 'conv-wake-media-1',
                module: BRIAND_PRIVATE_PROTOCOL_URI,
                path: 'conversation',
                dataCid: 'bafy-conv-1',
                createdAt: new Date(NOW_MS).toISOString(),
                updatedAt: new Date(NOW_MS).toISOString(),
                data: { title: 'Test', updatedAt: new Date(NOW_MS).toISOString() },
              },
            ],
          };
        }
        if (op.operation === 'query' && op.path === 'message') {
          return {
            records: [
              {
                id: 'msg-wake-media-1',
                module: BRIAND_PRIVATE_PROTOCOL_URI,
                path: 'message',
                dataCid: 'bafy-msg-1',
                createdAt: new Date(NOW_MS).toISOString(),
                updatedAt: new Date(NOW_MS).toISOString(),
                data: {
                  conversationId: 'conv-wake-media-1',
                  role: 'assistant',
                  content: 'Creating your video…',
                  mediaOrder: {
                    purchaseId,
                    kind: 'video',
                    model: 'google/veo-3.1-lite',
                    filename: 'clip.mp4',
                    submitDeadlineAtMs: NOW_MS + 300_000,
                    status: messageStatus,
                  },
                },
              },
            ],
          };
        }
        if (op.operation === 'find-attachment-by-upload-id') {
          return {};
        }
        if (op.operation === 'commit' && op.path === 'message') {
          messageStatus = String((op.data.mediaOrder as { status?: string } | undefined)?.status ?? messageStatus);
          return { committed: true, recordId: 'msg-wake-media-1', dataCid: 'bafy-msg-2' };
        }
        if (op.operation === 'commit' && op.path === 'catalog') {
          mediaCatalogRecord.data.value = op.data.value as typeof mediaCatalogRecord.data.value;
          return { committed: true, recordId: 'rec-media-state-1', dataCid: 'bafy-media-2' };
        }
        return { committed: true, recordId: 'rec-generic', dataCid: 'bafy-generic' };
      },
      async refreshSession(creds) {
        return { modules: creds.allowedProtocols };
      },
    });

    const harness = makeFakeWsHarness();
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-wake-media-1',
      relayUrl: 'wss://relay.example/v1/sessions/sess-wake-media-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inferenceProvider: makeMockInference(),
      dwnBackend,
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
      externalMediaProxy: {
        async generateImage() {
          throw new Error('unused');
        },
        async ackImageDelivery() {
          throw new Error('unused');
        },
        async submitVideo() {
          throw new Error('unused');
        },
        async getPurchase(id) {
          getPurchaseCalls.push(id);
          return {
            purchaseId: id,
            kind: 'video',
            model: 'google/veo-3.1-lite',
            catalogVersion: '2027-01-01.v1',
            providerOnly: ['google-vertex'],
            dataCollection: 'deny',
            submitDeadlineAtMs: NOW_MS + 300_000,
            ceilingMicroUsd: 400_000,
            estimatedMicroUsd: 300_000,
            billing: 'released',
            billingReason: 'failed_provider',
            userDebitMicroUsd: 0,
            provider: 'failed',
          };
        },
        async downloadVideoContent() {
          throw new Error('unused');
        },
        async cancelPurchase() {
          throw new Error('unused');
        },
      },
    });
    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      harness.deliver({
        type: 'relay_ready',
        v: 1,
        sessionId: 'sess-wake-media-1',
        workerProxyToken: 'bpt_wake_media_token',
        proxyBaseUrl: 'https://private-api.briand.app',
        maxSpendMicroUsd: 500_000,
        leaseExpiresAtMs: NOW_MS + 60_000,
        externalMediaEnabled: true,
      });

      const wakeBundle = await sealDirectWakeBundle(runtime, {
        sessionId: 'sess-wake-media-1',
        ownerDid,
        kUser,
        keyId,
        klPkB: klKeys.publicKeyBase64Url,
        delegateUri: 'did:jwk:kl-wake-media',
        leaseId: 'lease-wake-media-1',
        quoteHashFill: 'cd',
        narrowGrants,
      });
      await runtime.activateFromWakeGrant({ sealedBundle: wakeBundle });

      // During unattended wake, reconciliation MUST NOT run or enqueue media.generate!
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(runtime.isUnattendedWakeActive(), true);
      assert.equal(getPurchaseCalls.length, 0, 'Unattended wake must skip external media reconciliation');
      assert.equal(
        runtime.getWorkspace()?.coordinator.jobs.list(ownerDid, { kind: 'media.generate' }).length,
        0,
        'Unattended wake must not enqueue media.generate',
      );
      assert.equal(messageStatus, 'pending');

      // Once an interactive browser takes over via device_join, reconciliation MUST start immediately!
      const join = await sendDeviceJoin(harness, {
        sessionId: 'sess-wake-media-1',
        deviceId: 'dv_media_takeover',
        requestId: 'join-media-1',
        ownerDid,
        delegateDid: 'did:jwk:interactive-media-1',
        kUser,
        keyId,
      });
      assert.equal(join.opened.type, 'join_accepted');
      await waitUntil(() => getPurchaseCalls.includes(purchaseId) && messageStatus === 'failed');
      assert.equal(runtime.isUnattendedWakeActive(), false);
      assert.deepEqual(getPurchaseCalls, [purchaseId]);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

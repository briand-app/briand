import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  ConfigfsTsmQuoteProvider,
  SoftwareFixtureQuoteProvider,
  checkClockSanity,
  enforceGuestHardeningChecks,
  randomSessionChallenge,
} from './confidential-attestation-provider.js';
import {
  assertCredentialFreeCheckpoint,
  computeReportDataCommitment,
  createConfidentialChannel,
  decryptQueueEnvelope,
  deriveUserKeyId,
  encryptQueueEnvelope,
  fromBase64Url,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  sha256Hex,
  toBase64Url,
} from './confidential-channel.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  type AuditEvent,
  type CheckpointOutboxState,
  type ConfidentialChannelBinding,
  type ConfidentialInferenceAdapter,
  type ConfidentialSessionCredentials,
  type DeviceJoinProof,
  type RelayToWorkerMessage,
  type ShutdownReason,
  type SignedReleaseManifest,
  type WorkerToRelayMessage,
} from './confidential-contracts.js';
import { assertOpaqueRelayUrl, type WebSocketLike } from './confidential-relay-client.js';
import {
  ConfidentialWorkerRuntime,
  type ConfidentialDwnBackend,
  type DwnRevocationCheckResult,
  type DwnStateProbeResult,
} from './confidential-worker-runtime.js';

const BUILD_TIME = 1_766_700_000;
const NOW_SEC = BUILD_TIME + 3_600;
const NOW_MS = NOW_SEC * 1000;

const TEST_MANIFEST: SignedReleaseManifest = {
  payload: {
    schemaVersion: 1,
    channel: 'experimental-private',
    version: '0.1.0-test',
    imageBuildTimeSeconds: BUILD_TIME,
    mrTd: '11'.repeat(48),
    rtMrs: ['aa'.repeat(48), 'bb'.repeat(48), 'cc'.repeat(48), 'dd'.repeat(48)],
    cmdlineSha256: 'ee'.repeat(32),
    dmVerityRootHash: 'ff'.repeat(32),
  },
  keyId: 'test-manifest-key',
  signature: 'AAAA',
};

function makeFakeWsHarness() {
  const sent: WorkerToRelayMessage[] = [];
  let listeners: Record<string, Array<(e: unknown) => void>> = {};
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
    constructor(_url: string) {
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
    for (let i = 0; i < 100; i++) {
      const matches = sent.filter(m => m.type === type);
      if (matches.length >= minCount) return matches[matches.length - 1] as Extract<WorkerToRelayMessage, { type: T }>;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for sent message "${type}" (saw: ${sent.map(m => m.type).join(',')})`);
  };
  const reset = () => {
    listeners = {};
    sent.length = 0;
  };
  return { FakeWebSocket, sent, open, deliver, waitForSent, reset };
}

function makeMockInference(reply = 'Private reply OK'): ConfidentialInferenceAdapter {
  return {
    providerId: 'tinfoil-ehbp',
    routerTransitiveTrust: true,
    model: 'tinfoil/test-model',
    async verifyReady() {},
    async runChat() {
      return {
        content: reply,
        model: 'tinfoil/test-model',
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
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
  tabId: string,
  isInitial: boolean,
  browserTimeSeconds = NOW_SEC,
) {
  const browserKeys = await generateX25519RawKeyPair();
  const challengeB = randomSessionChallenge();
  const prevCount = harness.sent.filter(m => m.type === 'attestation_evidence').length;
  harness.deliver({
    type: 'handshake_init',
    sessionId,
    tabId,
    isInitial,
    challengeB,
    pkB: browserKeys.publicKeyBase64Url,
    browserTimeSeconds,
  });
  const attMsg = await harness.waitForSent('attestation_evidence', prevCount + 1);
  const quoteBytes = fromBase64Url(attMsg.evidence.quote);
  const quoteHash = sha256Hex(quoteBytes);
  // Verify reportData commitment matches handshake binding.
  const expectedReportData = computeReportDataCommitment({
    challengeB,
    pkW: attMsg.evidence.pkW,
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
    pkW: attMsg.evidence.pkW,
    role: 'worker',
    peerRole: 'browser',
  };
  const channel = await createConfidentialChannel({
    binding,
    localPrivateKey: browserKeys.privateKey,
    isInitiator: true,
  });
  assert.equal(await channel.verifyConfirmTag(attMsg.confirmTag), true);
  return { browserKeys, challengeB, binding, channel, attMsg };
}

describe('Confidential channel, queue envelopes & attestation provider', () => {
  it('enforces monotonic sequence numbers, direction tags, and rejects replayed/swapped frames', async () => {
    const b = await generateX25519RawKeyPair();
    const w = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: 1,
      sessionId: 'sess-chan-0001',
      quoteHash: 'ab'.repeat(32),
      challengeB: randomSessionChallenge(),
      pkB: b.publicKeyBase64Url,
      pkW: w.publicKeyBase64Url,
      role: 'worker',
      peerRole: 'browser',
    };
    const browserChan = await createConfidentialChannel({ binding, localPrivateKey: b.privateKey, isInitiator: true });
    const workerChan = await createConfidentialChannel({ binding, localPrivateKey: w.privateKey, isInitiator: false });

    const f0 = await browserChan.sealFrame('hello', { marker: 'SECRET_CANARY_1' });
    const f1 = await browserChan.sealFrame('next', { marker: 'SECRET_CANARY_2' });
    assert.equal(f0.direction, 'i2r');
    assert.equal(f0.seq, 0);
    assert.equal(f1.seq, 1);

    // Out-of-order frame rejected.
    await assert.rejects(() => workerChan.openFrame(f1), { code: 'FRAME_REJECTED' });
    // Correct order accepted.
    assert.deepEqual(await workerChan.openFrame(f0), { type: 'hello', payload: { marker: 'SECRET_CANARY_1' } });
    // Replay rejected.
    await assert.rejects(() => workerChan.openFrame(f0), { code: 'FRAME_REJECTED' });
    // Swapped direction rejected.
    await assert.rejects(() => workerChan.openFrame({ ...f1, direction: 'r2i' }), { code: 'FRAME_REJECTED' });
    // Valid next frame accepted.
    assert.deepEqual(await workerChan.openFrame(f1), { type: 'next', payload: { marker: 'SECRET_CANARY_2' } });
    // Zeroized channel refuses further operations.
    workerChan.zeroize();
    await assert.rejects(() => workerChan.sealFrame('x', {}), { code: 'CHANNEL_CLOSED' });
  });

  it('binds K_user queue envelopes with full AAD and rejects swapped fields or stale keyId', async () => {
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = deriveUserKeyId(kUser);
    const params = {
      workspace: 'did:dht:owner1',
      jobId: 'job-123',
      keyId,
      field: 'checkpoint_ct' as const,
      direction: 'worker_to_queue' as const,
      version: QUEUE_ENVELOPE_VERSION,
    };
    const env = await encryptQueueEnvelope(kUser, params, { operationId: 'op-1', recordId: 'rec-1' });
    assert.deepEqual(await decryptQueueEnvelope(kUser, env, params), { operationId: 'op-1', recordId: 'rec-1' });

    // Swapping field fails.
    await assert.rejects(() => decryptQueueEnvelope(kUser, env, { ...params, field: 'result' }), {
      code: 'QUEUE_AAD_MISMATCH',
    });
    // Swapping keyId throws QueueKeyMismatchError.
    const otherKey = crypto.getRandomValues(new Uint8Array(32));
    await assert.rejects(
      () => decryptQueueEnvelope(otherKey, env, { ...params, keyId: deriveUserKeyId(otherKey) }),
      err => err instanceof QueueKeyMismatchError && err.code === 'KEY_ID_MISMATCH',
    );
    // Credential-free checkpoint guard catches delegate keys & K_user.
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
    if (!beforeBuild.ok) assert.equal(beforeBuild.code, 'CLOCK_BEFORE_BUILD');

    const skewed = checkClockSanity({
      guestTimeSeconds: NOW_SEC - 700,
      browserTimeSeconds: NOW_SEC,
      imageBuildTimeSeconds: BUILD_TIME,
      maxSkewSeconds: 600,
    });
    assert.equal(skewed.ok, false);
    if (!skewed.ok) {
      assert.equal(skewed.code, 'CLOCK_OUT_OF_SYNC');
      assert.match(skewed.userMessage, /check your device time/i);
    }

    // Production guard on SoftwareFixtureQuoteProvider.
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

    // Real temp-dir configfs-tsm read test.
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
      // Missing configfs-tsm fails closed (never falls back to software).
      const missingProvider = new ConfigfsTsmQuoteProvider({
        tsmReportDir: join(tsmDir, 'does-not-exist'),
        loadCollateral: async () => {
          throw new Error('should not load collateral');
        },
      });
      await assert.rejects(() => missingProvider.getQuote(new Uint8Array(64)), { code: 'TSM_UNAVAILABLE' });
      // Prepare fake pre-created configfs stub directory? Note mkdtempSync creates briand-* inside tsmDir.
      // Confirm non-64B reportData is rejected upfront.
      await assert.rejects(() => provider.getQuote(new Uint8Array(32)), { code: 'INVALID_REPORT_DATA' });

      // Simulate configfs-tsm kernel report directory and confirm quote + CCEL read.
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

describe('ConfidentialWorkerRuntime lifecycle, revocation, crash reconciliation & watchdogs', () => {
  it('completes handshake, unseals credentials, enforces live revocation on second-device join, and keeps logs clean', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-cw-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const audits: AuditEvent[] = [];
    const ownerDid = 'did:dht:alice000001';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = deriveUserKeyId(kUser);
    const sensitiveMarker = 'CANARY_PRIVATE_NOTE_ZXQ991';
    let secondDeviceAllowed = true;
    let dwnReachable = true;

    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-worker-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-worker-0001/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inference: makeMockInference(),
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
      await harness.waitForSent('worker_hello');

      // Relay injection of plaintext control field MUST be dropped.
      harness.deliver({
        type: 'ping',
        ts: NOW_MS,
        ownerDid: 'did:dht:attacker',
        tinfoilEndpoint: 'https://evil.example',
      });
      assert.ok(audits.some(a => a.event === 'relay_rejected_message'));

      // Tab 1 handshake + seal credentials.
      const tab1 = await performBrowserHandshake(harness, 'sess-worker-0001', 'tab-1', true);
      const creds: ConfidentialSessionCredentials = {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: { delegateMarker: sensitiveMarker },
        kUser: toBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      };
      const sealed = await sealWorkerCredentials(tab1.binding, tab1.binding.pkW, creds);
      harness.deliver({
        type: 'channel_frame',
        sessionId: 'sess-worker-0001',
        tabId: 'tab-1',
        frame: await tab1.channel.sealFrame('seal_credentials', sealed),
      });
      const readyMsg = await harness.waitForSent('channel_frame');
      const readyOpened = await tab1.channel.openFrame<{ ok: boolean; keyId: string }>(readyMsg.frame);
      assert.equal(readyOpened.type, 'credentials_ready');
      assert.equal(readyOpened.payload.keyId, keyId);
      assert.equal(runtime.getOwnerDid(), ownerDid);

      // Second device (valid delegate) joins cleanly.
      const tab2 = await performBrowserHandshake(harness, 'sess-worker-0001', 'tab-2', false);
      const prevFrames = harness.sent.filter(m => m.type === 'channel_frame').length;
      harness.deliver({
        type: 'channel_frame',
        sessionId: 'sess-worker-0001',
        tabId: 'tab-2',
        frame: await tab2.channel.sealFrame('device_join', {
          tabId: 'tab-2',
          ownerDid,
          delegateDid: 'did:jwk:valid-device-2',
          delegatedDwnSession: { ok: true },
          allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
          peerTimeSeconds: NOW_SEC,
        }),
      });
      const joinResp = await harness.waitForSent('channel_frame', prevFrames + 1);
      assert.equal((await tab2.channel.openFrame(joinResp.frame)).type, 'join_accepted');

      // Revoked second device MUST fail closed!
      secondDeviceAllowed = false;
      const tab3 = await performBrowserHandshake(harness, 'sess-worker-0001', 'tab-3', false);
      const prevFrames3 = harness.sent.filter(m => m.type === 'channel_frame').length;
      harness.deliver({
        type: 'channel_frame',
        sessionId: 'sess-worker-0001',
        tabId: 'tab-3',
        frame: await tab3.channel.sealFrame('device_join', {
          tabId: 'tab-3',
          ownerDid,
          delegateDid: 'did:jwk:revoked',
          delegatedDwnSession: {},
          allowedProtocols: [],
          peerTimeSeconds: NOW_SEC,
        }),
      });
      const revokedResp = await harness.waitForSent('channel_frame', prevFrames3 + 1);
      const revokedOpened = await tab3.channel.openFrame<{ code: string }>(revokedResp.frame);
      assert.equal(revokedOpened.type, 'join_rejected');
      assert.equal(revokedOpened.payload.code, 'DEVICE_REVOKED');

      // Unreachable DWN on join MUST also fail closed!
      secondDeviceAllowed = true;
      dwnReachable = false;
      const tab4 = await performBrowserHandshake(harness, 'sess-worker-0001', 'tab-4', false);
      const prevFrames4 = harness.sent.filter(m => m.type === 'channel_frame').length;
      harness.deliver({
        type: 'channel_frame',
        sessionId: 'sess-worker-0001',
        tabId: 'tab-4',
        frame: await tab4.channel.sealFrame('device_join', {
          tabId: 'tab-4',
          ownerDid,
          delegateDid: 'did:jwk:valid-device-4',
          delegatedDwnSession: {},
          allowedProtocols: [],
          peerTimeSeconds: NOW_SEC,
        }),
      });
      const unreachResp = await harness.waitForSent('channel_frame', prevFrames4 + 1);
      const unreachOpened = await tab4.channel.openFrame<{ code: string }>(unreachResp.frame);
      assert.equal(unreachOpened.type, 'join_rejected');
      assert.equal(unreachOpened.payload.code, 'DWN_UNAVAILABLE');

      // Verify zero canary markers leaked into audit logs or sent relay control envelopes.
      assert.equal(JSON.stringify(audits).includes(sensitiveMarker), false);
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('reconciles checkpoint_ct after a mid-write TERMINATE crash across all outcomes', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-rec-'));
    await mkdir(workDir, { recursive: true });
    const harness = makeFakeWsHarness();
    const ownerDid = 'did:dht:alice000002';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = deriveUserKeyId(kUser);
    const staleKey = crypto.getRandomValues(new Uint8Array(32));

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
      inference: makeMockInference(),
      dwnBackend: makeMockDwn({
        async probeRecordVersion(_m, _p, recordId) {
          return probeResults.get(recordId) ?? { status: 'missing' };
        },
      }),
      webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: {
        env: {},
        readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`,
        probeMetadata: async () => false,
      },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      harness.open();
      await harness.waitForSent('worker_hello');
      const tab = await performBrowserHandshake(harness, 'sess-reconcile-01', 'tab-1', true);

      const mkCp = async (recordId: string, expected: string | null, target: string, key = kUser) => {
        const kid = deriveUserKeyId(key);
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
            workspace: ownerDid,
            jobId: state.jobId,
            keyId: kid,
            field: 'checkpoint_ct',
            direction: 'worker_to_queue',
            version: QUEUE_ENVELOPE_VERSION,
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

      const sealed = await sealWorkerCredentials(tab.binding, tab.binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: {},
        kUser: toBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
        pendingCheckpoints,
      });
      harness.deliver({
        type: 'channel_frame',
        sessionId: 'sess-reconcile-01',
        tabId: 'tab-1',
        frame: await tab.channel.sealFrame('seal_credentials', sealed),
      });

      await harness.waitForSent('checkpoint_clear', 1);
      await new Promise(r => setTimeout(r, 40));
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

  it('triggers self-poweroff on clock skew, tab-close drain, and Key Locker lease-expiry fencing', async () => {
    // 1. Clock skew rejects handshake & shuts down immediately.
    const d1 = await mkdtemp(join(tmpdir(), 'briand-clk-'));
    let reason1: ShutdownReason | undefined;
    const h1 = makeFakeWsHarness();
    const r1 = new ConfidentialWorkerRuntime({
      sessionId: 'sess-clock-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-clock-0001/worker',
      workDir: d1,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inference: makeMockInference(),
      dwnBackend: makeMockDwn(),
      webSocketCtor: h1.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
      nowMs: () => NOW_MS,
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
      type: 'handshake_init',
      sessionId: 'sess-clock-0001',
      tabId: 't1',
      isInitial: true,
      challengeB: randomSessionChallenge(),
      pkB: b1.publicKeyBase64Url,
      browserTimeSeconds: NOW_SEC - 900, // outside ±600s max leeway
    });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(reason1, 'fatal_security_error');
    await rm(d1, { recursive: true, force: true });

    // 2. Lease-expiry watchdog fires BEFORE leaseExpiresAtMs when partitioned from Key Locker.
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
      inference: makeMockInference(),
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
    const tab = await performBrowserHandshake(h2, 'sess-lease-0001', 't1', true, Math.floor(Date.now() / 1000));
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const sealed = await sealWorkerCredentials(tab.binding, tab.binding.pkW, {
      ownerDid: 'did:dht:alice-lease',
      grantGeneration: 1,
      allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
      delegatedDwnSession: {},
      kUser: toBase64Url(kUser),
      keyId: deriveUserKeyId(kUser),
      peerTimeSeconds: Math.floor(Date.now() / 1000),
      wake: {
        reason: 'routine',
        leaseId: 'lease-1',
        leaseExpiresAtMs: leaseExpiresAt,
      },
    });
    // Temporarily align manifest build time via mock Date inside nowMs -> NOW_MS > BUILD_TIME
    h2.deliver({
      type: 'channel_frame',
      sessionId: 'sess-lease-0001',
      tabId: 't1',
      frame: await tab.channel.sealFrame('seal_credentials', sealed),
    });
    await new Promise(r => setTimeout(r, 350));
    assert.ok(reason2 === 'lease_expiring' || reason2 === 'lease_renew_failed', `got ${reason2}`);
    assert.ok(poweroffAt <= leaseExpiresAt + 20, 'worker must poweroff before lease expiry');
    await rm(d2, { recursive: true, force: true });

    // 3. Closing all tabs drains cleanly (no abort) and powers off after tabsClosedDrainMs.
    const d3 = await mkdtemp(join(tmpdir(), 'briand-drain-'));
    let reason3: ShutdownReason | undefined;
    const h3 = makeFakeWsHarness();
    const r3 = new ConfidentialWorkerRuntime({
      sessionId: 'sess-drain-0001',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-drain-0001/worker',
      workDir: d3,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      inference: makeMockInference(),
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
    h3.deliver({ type: 'tab_presence', sessionId: 'sess-drain-0001', openTabs: 0, closedTabId: 'tab-1' });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(reason3, 'tabs_closed_drained');
    await rm(d3, { recursive: true, force: true });
  });
});

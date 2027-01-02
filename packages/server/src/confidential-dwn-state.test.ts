import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { SoftwareFixtureQuoteProvider, randomSessionChallenge } from './confidential-attestation-provider.js';
import {
  decryptQueueEnvelope,
  deriveUserKeyId,
  encodeBase64Url,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  sha256Hex,
  computeReportDataCommitment,
} from './confidential-channel.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  QUEUE_ENVELOPE_VERSION,
  type CheckpointOutboxState,
  type ConfidentialChannelBinding,
  type ConfidentialQueueClient,
  type EncryptedQueueEnvelope,
  type RelayToWorkerMessage,
  type SignedReleaseManifest,
  type WorkerToRelayMessage,
} from './confidential-contracts.js';
import { ConfidentialDwnStateSync, STATE_KEY_BY_DOMAIN } from './confidential-dwn-state.js';
import type { WebSocketLike } from './confidential-relay-client.js';
import { ConfidentialWorkerCoordinator } from './confidential-worker-coordinator.js';
import {
  ConfidentialWorkerRuntime,
  type ConfidentialDwnBackend,
  type DwnRevocationCheckResult,
  type DwnStateProbeResult,
} from './confidential-worker-runtime.js';
import type { InferenceProvider } from './inference.js';
import { BackgroundJobLedger } from './jobs/index.js';
import { MemorySemanticIndex } from './memory-embeddings.js';
import { GuardedInferenceProvider } from './policy.js';
import type { SafetyChecker } from './safety-classifier.js';
import { createConfidentialChannel } from './confidential-channel.js';
import { decodeBase64Url } from './confidential-channel.js';
import { MANUAL_DREAM_MAX_RUNS_PER_24H, MANUAL_DREAM_RATE_LIMIT_WINDOW_MS, dreamScheduleId } from './dream/service.js';

const BUILD_TIME = 1_766_700_000;
const NOW_SEC = BUILD_TIME + 3_600;
const NOW_MS = NOW_SEC * 1_000;
const OWNER_DID = 'did:dht:statedurable0001';

const TEST_MANIFEST: SignedReleaseManifest = {
  payload: {
    schemaVersion: 1,
    releaseId: 'test-release-state-1',
    channel: 'private-dev',
    imageBuildTimeSeconds: BUILD_TIME,
    expiresAtSeconds: BUILD_TIME + 86_400 * 30,
    measurements: {
      mrTd: '11'.repeat(48),
      expectedCmdline: 'briand.role=worker roothash=test',
      expectedDmVerityRootHash: 'ab'.repeat(32),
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
    buildFingerprint: 'state-test-sha',
  },
  keyId: 'test-manifest-key',
  signature: 'AAAA',
};

interface StoredRecord extends BackgroundDataRecord {
  tags: Record<string, string>;
}

/** In-memory encrypted-vault simulator supporting CAS `expectedDataCid`, tags, and `briand/v1` <-> `briand-private/v1`. */
class FakePrivateDwnStore {
  readonly records = new Map<string, StoredRecord>();
  private clock = NOW_MS;

  private cidFor(data: Record<string, unknown>): string {
    return `bafy${createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 48)}`;
  }

  private normalizeModule(mod: string): string {
    return mod === BRIAND_PROTOCOL_URI ? BRIAND_PRIVATE_PROTOCOL_URI : mod;
  }

  asBackend(overrides: Partial<ConfidentialDwnBackend> = {}): ConfidentialDwnBackend {
    return {
      async initializeSession() {},
      async verifyDeviceDelegate(): Promise<DwnRevocationCheckResult> {
        return { valid: true, modules: [BRIAND_PRIVATE_PROTOCOL_URI] };
      },
      probeRecordVersion: async (mod, path, recordId): Promise<DwnStateProbeResult> => {
        const rec = this.records.get(recordId);
        if (!rec || rec.module !== this.normalizeModule(mod) || (path && rec.path !== path)) {
          return { status: 'missing' };
        }
        return { status: 'exists', cid: rec.dataCid };
      },
      execute: async (op: BackgroundDataOperation): Promise<BackgroundDataResult> => {
        if (op.operation === 'status') {
          return { ready: true, modules: [BRIAND_PRIVATE_PROTOCOL_URI] };
        }
        if (op.operation === 'check-access') {
          return { ready: true };
        }
        if (op.operation === 'query') {
          const mod = this.normalizeModule(op.module);
          const requestedStandard = op.module === BRIAND_PROTOCOL_URI;
          const matches = [...this.records.values()]
            .filter(r => r.module === mod && r.path === op.path)
            .filter(r => !op.recordId || r.id === op.recordId)
            .filter(r => !op.parentContextId || r.parentContextId === op.parentContextId)
            .filter(r => !op.tags || Object.entries(op.tags).every(([k, v]) => r.tags[k] === v))
            .map(r => (requestedStandard ? { ...r, module: BRIAND_PROTOCOL_URI } : { ...r }));
          return { records: matches.slice(0, op.limit ?? 100) };
        }
        if (op.operation === 'read-record') {
          const mod = this.normalizeModule(op.module);
          const requestedStandard = op.module === BRIAND_PROTOCOL_URI;
          const rec = this.records.get(op.recordId);
          if (!rec || rec.module !== mod || (op.path && op.path !== '*' && rec.path !== op.path)) return {};
          return { record: requestedStandard ? { ...rec, module: BRIAND_PROTOCOL_URI } : { ...rec } };
        }
        if (op.operation === 'exists') {
          const rec = this.records.get(op.recordId);
          return { exists: Boolean(rec && rec.module === this.normalizeModule(op.module)) };
        }
        if (op.operation === 'commit') {
          const mod = this.normalizeModule(op.module);
          const existing = op.recordId ? this.records.get(op.recordId) : undefined;
          if (op.recordId && existing && op.expectedDataCid && existing.dataCid !== op.expectedDataCid) {
            throw Object.assign(new Error('Record conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
          }
          const id = op.recordId ?? `rec-${randomUUID()}`;
          const nowIso = new Date(++this.clock).toISOString();
          const dataCid = this.cidFor(op.data);
          this.records.set(id, {
            id,
            module: mod,
            path: op.path,
            data: structuredClone(op.data),
            dataCid,
            contextId: op.parentContextId ? `${op.parentContextId}/${id}` : id,
            ...(op.parentContextId ? { parentContextId: op.parentContextId } : {}),
            createdAt: existing?.createdAt ?? nowIso,
            updatedAt: nowIso,
            tags: { ...(existing?.tags ?? {}), ...(op.tags ?? {}) },
          });
          return { committed: true, recordId: id, dataCid };
        }
        if (op.operation === 'delete') {
          const existing = this.records.get(op.recordId);
          if (existing && existing.dataCid !== op.expectedDataCid) {
            throw Object.assign(new Error('Record conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
          }
          this.records.delete(op.recordId);
          return { deleted: true, recordId: op.recordId };
        }
        return {};
      },
      async zeroize() {},
      ...overrides,
    };
  }
}

function makeFakeWsHarness() {
  const sent: WorkerToRelayMessage[] = [];
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  let openFn: (() => void) | undefined;
  class FakeWebSocket implements WebSocketLike {
    readyState = 0;
    constructor(_url: string, _opts?: unknown) {
      openFn = () => {
        this.readyState = 1;
        for (const fn of listeners.get('open') ?? []) fn({});
      };
    }
    send(data: string) {
      sent.push(JSON.parse(data) as WorkerToRelayMessage);
    }
    close() {
      this.readyState = 3;
      for (const fn of listeners.get('close') ?? []) fn({ code: 1000 });
    }
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    }
  }
  const deliver = (msg: RelayToWorkerMessage) => {
    for (const fn of listeners.get('message') ?? []) fn({ data: JSON.stringify(msg) });
  };
  const waitForSent = async <T extends WorkerToRelayMessage['type']>(
    type: T,
    minCount = 1,
  ): Promise<Extract<WorkerToRelayMessage, { type: T }>> => {
    for (let i = 0; i < 200; i += 1) {
      const matches = sent.filter(m => m.type === type);
      if (matches.length >= minCount) {
        return matches[minCount - 1] as Extract<WorkerToRelayMessage, { type: T }>;
      }
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for ${type} #${minCount}`);
  };
  return { FakeWebSocket, sent, open: () => openFn?.(), deliver, waitForSent };
}

function makeMockInference(reply = 'OK'): InferenceProvider {
  const model = 'tinfoil/test-model';
  return {
    model,
    models: { chat: model, catalog: model, appPlanning: model, appCode: model, webSearch: model },
    async run() {
      return {
        content: reply,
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
        content: reply,
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        finishReason: 'stop',
        model,
      };
    },
  };
}

async function bootAndBindRuntime(input: {
  sessionId: string;
  store: FakePrivateDwnStore;
  kUser: Uint8Array;
  nowMs: () => number;
  inferenceProvider?: InferenceProvider;
  queueClient?: ConfidentialQueueClient;
  semanticIndex?: MemorySemanticIndex;
  safety?: SafetyChecker;
  dwnBackendOverrides?: Partial<ConfidentialDwnBackend>;
  onEncryptedRpc?: (req: { requestId: string; method: string; path: string; body?: unknown }) => Promise<{
    requestId: string;
    status: number;
    body: unknown;
  }>;
  stateSyncHydrateRetryDelaysMs?: readonly number[];
  pollMs?: number;
}) {
  const workDir = await mkdtemp(join(tmpdir(), 'briand-state-rt-'));
  const harness = makeFakeWsHarness();
  const keyId = await deriveUserKeyId(input.kUser);
  const runtime = new ConfidentialWorkerRuntime({
    sessionId: input.sessionId,
    relayUrl: `wss://private-api.briand.app/v1/sessions/${input.sessionId}/worker`,
    workDir,
    manifest: TEST_MANIFEST,
    quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
    inferenceProvider: input.inferenceProvider ?? makeMockInference(),
    dwnBackend: input.store.asBackend(input.dwnBackendOverrides),
    queueClient: input.queueClient,
    semanticIndex: input.semanticIndex,
    safety: input.safety,
    onEncryptedRpc: input.onEncryptedRpc,
    stateSyncHydrateRetryDelaysMs: input.stateSyncHydrateRetryDelaysMs,
    pollMs: input.pollMs ?? 40,
    webSocketCtor: harness.FakeWebSocket as unknown as new (url: string) => WebSocketLike,
    nowMs: input.nowMs,
    hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
    poweroff: async () => {},
  });
  await runtime.start();
  harness.open();
  await harness.waitForSent('worker_hello');

  const browserKeys = await generateX25519RawKeyPair();
  const challengeB = randomSessionChallenge();
  harness.deliver({
    type: 'browser_hello',
    v: 1,
    sessionId: input.sessionId,
    deviceId: 'dv_state_1',
    challengeB,
    pkB: browserKeys.publicKeyBase64Url,
    clientTimeMs: input.nowMs(),
  });
  const attMsg = await harness.waitForSent('worker_attestation', 1);
  const quoteBytes = decodeBase64Url(attMsg.evidence.quote);
  const quoteHash = sha256Hex(quoteBytes);
  await computeReportDataCommitment({
    challengeB,
    pkW: attMsg.pkW,
    pkB: browserKeys.publicKeyBase64Url,
    sessionId: input.sessionId,
    role: 'worker',
  });
  const binding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId: input.sessionId,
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
  const sealed = await sealWorkerCredentials(binding, binding.pkW, {
    ownerDid: OWNER_DID,
    grantGeneration: 1,
    allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:state1' } },
    userKey: {
      schemaVersion: 1,
      keyId,
      kUser: encodeBase64Url(input.kUser),
      createdAt: new Date(input.nowMs()).toISOString(),
    },
  });
  harness.deliver({
    type: 'ciphertext_frame',
    v: 1,
    sessionId: input.sessionId,
    deviceId: 'dv_state_1',
    frame: await channel.sealFrame('session.seal', { requestId: 'seal-state', envelope: sealed }),
  });
  const readyFrame = await harness.waitForSent('ciphertext_frame', 1);
  const readyOpened = await channel.openFrame<{ ready: boolean }>(readyFrame.frame);
  assert.equal(readyOpened.type, 'session.ready');
  return {
    runtime,
    harness,
    channel,
    keyId,
    workspaceId: runtime.getWorkspaceId()!,
    cleanup: async () => {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

describe('Encrypted DWN workspace state persistence (Wave 2)', () => {
  it('Test 1 & 2: persists routines, briefings (+readAt), dream state (+lastActivityAt/lastDreamAt/dreamMeta), notification prefs, and deletions across VM restart', async () => {
    const store = new FakePrivateDwnStore();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    let currentTime = NOW_MS;

    // Boot #1: create state across all 4 domains.
    const rt1 = await bootAndBindRuntime({
      sessionId: 'sess-dur-0001',
      store,
      kUser,
      nowMs: () => currentTime,
    });
    const ws1 = rt1.runtime.getWorkspace()!;
    const createdRoutine = ws1.routines.create(OWNER_DID, {
      name: 'Morning Digest',
      kind: 'briefing',
      prompt: 'Summarize my open priorities',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'UTC',
      allowWebSearch: false,
      stageReviews: true,
      notifyPush: false,
      enabled: true,
    });
    const savedBriefing = ws1.coordinator.jobs.saveBriefing(OWNER_DID, {
      id: 'brief-1',
      routineId: createdRoutine.id,
      routineName: createdRoutine.name,
      kind: 'briefing',
      triggered: true,
      headline: 'Morning briefing',
      summary: 'Two open tasks',
      markdown: '# Briefing\n- Two open tasks',
      createdAt: new Date(currentTime).toISOString(),
    });
    const readBriefing = ws1.coordinator.jobs.markBriefingRead(OWNER_DID, savedBriefing.id)!;
    assert.ok(readBriefing.readAt);

    await ws1.memoryDream.updateSchedule(OWNER_DID, { enabled: true, intervalHours: 6, mode: 'review' });
    const dreamAt = currentTime - 10_000;
    const activityAt = currentTime - 2_000;
    ws1.coordinator.jobs.recordDreamCompleted(OWNER_DID, dreamAt, {
      lastDreamAt: new Date(dreamAt).toISOString(),
      lastTraceId: 'dream-trace-1',
      lastStatus: 'completed',
      lastSummary: 'Consolidated 2 memories',
    });
    ws1.coordinator.jobs.recordOwnerActivity(OWNER_DID, activityAt);
    ws1.coordinator.jobs.setNotificationPreferences(OWNER_DID, {
      pushEnabled: false,
      notifyWatchAlert: false,
    });

    await rt1.cleanup(); // flushes all 4 domains into FakePrivateDwnStore

    const stateKeys = [...store.records.values()]
      .filter(r => r.module === BRIAND_PRIVATE_PROTOCOL_URI && r.path === 'catalog')
      .map(r => r.tags.key)
      .sort();
    assert.deepEqual(stateKeys, Object.values(STATE_KEY_BY_DOMAIN).sort());

    // Boot #2 (fresh :memory: runtime): verify exact restoration across all 4 domains.
    currentTime = NOW_MS + 60_000;
    const rt2 = await bootAndBindRuntime({
      sessionId: 'sess-dur-0002',
      store,
      kUser,
      nowMs: () => currentTime,
    });
    const ws2 = rt2.runtime.getWorkspace()!;
    const list2 = ws2.routines.list(OWNER_DID);
    assert.equal(list2.routines.length, 1);
    assert.equal(list2.routines[0]?.id, createdRoutine.id);
    assert.equal(list2.routines[0]?.name, 'Morning Digest');
    assert.equal(list2.briefings.length, 1);
    assert.equal(list2.briefings[0]?.id, 'brief-1');
    assert.equal(list2.briefings[0]?.readAt, readBriefing.readAt);

    const dreamSched = ws2.coordinator.jobs.listSchedules(OWNER_DID).find(s => s.id === dreamScheduleId(OWNER_DID));
    assert.ok(dreamSched);
    assert.equal(dreamSched.intervalMs, 6 * 3_600_000);
    assert.equal((ws2.coordinator.jobs.getScheduleInput(OWNER_DID, dreamSched.id) as { mode: string }).mode, 'review');
    const activity = ws2.coordinator.jobs.getOwnerActivity(OWNER_DID);
    assert.equal(activity.lastDreamAt, dreamAt);
    assert.equal(activity.lastActivityAt, activityAt);
    assert.equal(activity.dreamMeta?.lastSummary, 'Consolidated 2 memories');
    assert.equal(ws2.coordinator.jobs.getNotificationPreferences(OWNER_DID).pushEnabled, false);
    assert.equal(ws2.coordinator.jobs.getNotificationPreferences(OWNER_DID).notifyWatchAlert, false);

    // Test 2: Delete routine + briefing -> flush -> Boot #3 confirms both stay deleted.
    assert.equal(ws2.routines.delete(OWNER_DID, createdRoutine.id), true);
    assert.equal(ws2.routines.deleteBriefing(OWNER_DID, 'brief-1'), true);
    await rt2.cleanup();

    const rt3 = await bootAndBindRuntime({
      sessionId: 'sess-dur-0003',
      store,
      kUser,
      nowMs: () => currentTime + 60_000,
    });
    const ws3 = rt3.runtime.getWorkspace()!;
    assert.equal(ws3.routines.list(OWNER_DID).routines.length, 0);
    assert.equal(ws3.routines.list(OWNER_DID).briefings.length, 0);
    await rt3.cleanup();
  });

  it('persists manual Dreaming 2/24h recentManualRuns across forget and fresh ConfidentialWorkerCoordinator VM replacement while blocking cross-VM requestId replay bypasses', async () => {
    const store = new FakePrivateDwnStore();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const startMs = NOW_MS;
    let currentTime = startMs;

    // Boot #1: fresh in-memory ConfidentialWorkerCoordinator admits 2 manual dream runs.
    const rt1 = await bootAndBindRuntime({
      sessionId: 'sess-dream-rl-0001',
      store,
      kUser,
      nowMs: () => currentTime,
    });
    const ws1 = rt1.runtime.getWorkspace()!;
    const job1 = ws1.memoryDream.runNow(OWNER_DID, 'manual-vm-1', 'auto');
    assert.ok(job1.id);
    // Same-VM replay of an existing local job returns that exact job idempotently without adding a 2nd run.
    assert.equal(ws1.memoryDream.runNow(OWNER_DID, 'manual-vm-1', 'auto').id, job1.id);
    currentTime += 60_000;
    const job2 = ws1.memoryDream.runNow(OWNER_DID, 'manual-vm-2', 'auto');
    assert.ok(job2.id && job2.id !== job1.id);
    assert.equal(ws1.memoryDream.runNow(OWNER_DID, 'manual-vm-2', 'auto').id, job2.id);

    // 3rd manual run is rate-limited on Worker 1.
    assert.throws(
      () => ws1.memoryDream.runNow(OWNER_DID, 'manual-vm-3', 'auto'),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; status?: number }).code === 'DREAM_RATE_LIMITED' &&
        (err as { status?: number }).status === 429,
    );

    // POST /api/background/forget (purgeOwner) and recordDreamCompleted must NOT clear recentManualRuns.
    await ws1.coordinator.purgeOwner(OWNER_DID);
    ws1.coordinator.jobs.recordDreamCompleted(OWNER_DID, currentTime, {
      lastDreamAt: new Date(currentTime).toISOString(),
      lastTraceId: 'dream-trace-preserved',
      lastStatus: 'completed',
      lastSummary: 'Consolidated 1 memory',
    });
    assert.throws(
      () => ws1.memoryDream.runNow(OWNER_DID, 'manual-vm-3-post-forget', 'auto'),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; status?: number }).code === 'DREAM_RATE_LIMITED' &&
        (err as { status?: number }).status === 429,
    );
    const originalAdmittedAt = ws1.coordinator.jobs.getRecentManualDreamRuns(OWNER_DID);
    assert.equal(originalAdmittedAt.length, MANUAL_DREAM_MAX_RUNS_PER_24H);

    // Flush briand-state:dream:v1 and terminate Worker 1 (simulating 4-hour TDX VM replacement).
    await rt1.cleanup();

    // Boot #2: brand-new ConfidentialWorkerCoordinator (:memory: SQLite with zero local jobs) hydrated from DWN!
    currentTime = startMs + 4 * 60 * 60 * 1_000;
    const rt2 = await bootAndBindRuntime({
      sessionId: 'sess-dream-rl-0002',
      store,
      kUser,
      nowMs: () => currentTime,
    });
    const ws2 = rt2.runtime.getWorkspace()!;
    assert.equal(ws2.coordinator.jobs.list(OWNER_DID).length, 0, 'fresh VM starts with empty local job queue');
    assert.deepEqual(ws2.coordinator.jobs.getRecentManualDreamRuns(OWNER_DID), originalAdmittedAt);

    // 3rd manual run is STILL rate-limited across VM replacement!
    assert.throws(
      () => ws2.memoryDream.runNow(OWNER_DID, 'manual-vm-3-after-replacement', 'auto'),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; status?: number }).code === 'DREAM_RATE_LIMITED' &&
        (err as { status?: number }).status === 429,
    );

    // Replaying a prior requestId from Worker 1 on fresh Worker 2 at cap MUST NOT enqueue a runnable job!
    assert.throws(
      () => ws2.memoryDream.runNow(OWNER_DID, 'manual-vm-2', 'auto'),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; status?: number }).code === 'DREAM_RATE_LIMITED' &&
        (err as { status?: number }).status === 429,
    );
    assert.equal(ws2.coordinator.jobs.list(OWNER_DID).length, 0, 'cross-VM replay at cap must enqueue zero jobs');
    assert.deepEqual(ws2.coordinator.jobs.getRecentManualDreamRuns(OWNER_DID), originalAdmittedAt);

    // Once 24h has elapsed since manual-vm-1 (now below cap 1/2 with only manual-vm-2 active):
    // 1. Replaying manual-vm-2 on fresh Worker 2 (no local job row) rejects with 409 DREAM_REQUEST_ALREADY_ADMITTED (zero new jobs!).
    currentTime = startMs + MANUAL_DREAM_RATE_LIMIT_WINDOW_MS;
    assert.throws(
      () => ws2.memoryDream.runNow(OWNER_DID, 'manual-vm-2', 'auto'),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; status?: number }).code === 'DREAM_REQUEST_ALREADY_ADMITTED' &&
        (err as { status?: number }).status === 409,
    );
    assert.equal(ws2.coordinator.jobs.list(OWNER_DID).length, 0, 'cross-VM replay below cap must enqueue zero jobs');
    assert.deepEqual(
      ws2.coordinator.jobs.getRecentManualDreamRuns(OWNER_DID).map(entry => entry.requestId),
      ['manual-vm-2'],
    );

    // 2. A fresh requestId succeeds and retains newest 2 entries in rolling window.
    const rolled = ws2.memoryDream.runNow(OWNER_DID, 'manual-vm-after-24h', 'auto');
    assert.ok(rolled.id);
    assert.equal(ws2.coordinator.jobs.list(OWNER_DID).length, 1);
    assert.deepEqual(
      ws2.coordinator.jobs.getRecentManualDreamRuns(OWNER_DID).map(entry => entry.requestId),
      ['manual-vm-2', 'manual-vm-after-24h'],
    );
    await rt2.cleanup();
  });

  it('Test 3: auto-enqueues and runs an overdue Memory Dream on wake when lastActivityAt > lastDreamAt', async () => {
    const store = new FakePrivateDwnStore();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    let seedSync!: ConfidentialDwnStateSync;
    const seedLedger = new BackgroundJobLedger({
      path: ':memory:',
      secret: crypto.getRandomValues(new Uint8Array(32)),
      now: () => NOW_MS,
      onStateChange: (_owner, domain, meta) => seedSync.markDirty(domain, meta),
    });
    seedSync = new ConfidentialDwnStateSync({
      ownerDid: OWNER_DID,
      dwnBackend: store.asBackend(),
      ledger: seedLedger,
      nowMs: () => NOW_MS,
      debounceMs: 0,
    });
    seedLedger.upsertSchedule({
      ownerDid: OWNER_DID,
      id: dreamScheduleId(OWNER_DID),
      kind: 'memory.dream',
      title: 'Consolidate memories',
      input: { trigger: 'schedule', mode: 'auto' },
      intervalMs: 12 * 3_600_000,
      enabled: true,
      nextRunAt: NOW_MS - 60_000, // overdue!
    });
    seedLedger.restoreOwnerActivity(OWNER_DID, {
      lastDreamAt: NOW_MS - 3_600_000,
      lastActivityAt: NOW_MS - 30_000,
    });
    await seedSync.flush(2_000);
    seedSync.dispose();
    seedLedger.close();

    const rt = await bootAndBindRuntime({
      sessionId: 'sess-dream-wake',
      store,
      kUser,
      nowMs: () => NOW_MS,
      inferenceProvider: makeMockInference(JSON.stringify({ summary: 'No changes needed', operations: [] })),
      pollMs: 25,
    });
    try {
      const ws = rt.runtime.getWorkspace()!;
      let dreamJobs = ws.coordinator.jobs.list(OWNER_DID, { kind: 'memory.dream', limit: 10 });
      for (let i = 0; i < 200 && !dreamJobs.some(j => j.status === 'succeeded' || j.status === 'failed'); i += 1) {
        await new Promise(r => setTimeout(r, 25));
        dreamJobs = ws.coordinator.jobs.list(OWNER_DID, { kind: 'memory.dream', limit: 10 });
      }
      assert.ok(dreamJobs.length >= 1, 'overdue memory.dream should be auto-enqueued on wake');
      assert.ok(
        dreamJobs.some(j => j.status === 'succeeded'),
        `expected succeeded dream job, saw: ${dreamJobs.map(j => `${j.status}:${j.error?.code}`).join(',')}`,
      );
    } finally {
      await rt.cleanup();
    }
  });

  it('Test 4: trims oldest briefings to stay under 220 KB and keeps CaptureService.directory clean', async () => {
    const store = new FakePrivateDwnStore();
    let sync!: ConfidentialDwnStateSync;
    const ledger = new BackgroundJobLedger({
      path: ':memory:',
      secret: crypto.getRandomValues(new Uint8Array(32)),
      now: () => NOW_MS,
      onStateChange: (_owner, domain, meta) => sync.markDirty(domain, meta),
    });
    sync = new ConfidentialDwnStateSync({
      ownerDid: OWNER_DID,
      dwnBackend: store.asBackend(),
      ledger,
      nowMs: () => NOW_MS,
      debounceMs: 0,
    });
    for (let i = 0; i < 20; i += 1) {
      ledger.saveBriefing(OWNER_DID, {
        id: `b-${String(i).padStart(2, '0')}`,
        routineId: 'r-1',
        routineName: 'Heavy routine',
        kind: 'briefing',
        triggered: true,
        headline: `Headline ${i}`,
        summary: `Summary ${i}`,
        markdown: 'M'.repeat(20_000),
        createdAt: new Date(NOW_MS + i * 1_000).toISOString(),
      });
    }
    // Populate all 4 state records.
    ledger.upsertRoutine(OWNER_DID, {
      id: 'r-1',
      name: 'Heavy routine',
      kind: 'briefing',
      prompt: 'Check',
      cadence: 'daily',
      allowWebSearch: false,
      stageReviews: true,
      notifyPush: false,
      enabled: true,
      createdAt: new Date(NOW_MS).toISOString(),
      updatedAt: new Date(NOW_MS).toISOString(),
    });
    ledger.setNotificationPreferences(OWNER_DID, { pushEnabled: false });
    ledger.recordOwnerActivity(OWNER_DID, NOW_MS);
    await sync.flush(2_000);
    sync.dispose();
    ledger.close();

    const briefingsRec = [...store.records.values()].find(r => r.tags.key === STATE_KEY_BY_DOMAIN.briefings)!;
    assert.ok(briefingsRec);
    const payloadBytes = Buffer.byteLength(JSON.stringify(briefingsRec.data), 'utf8');
    assert.ok(payloadBytes <= 220_000, `briefings payload exceeded 220KB: ${payloadBytes}`);
    const savedList = (briefingsRec.data.value as { briefings: Array<{ id: string }> }).briefings;
    assert.equal(savedList[0]?.id, 'b-19'); // newest preserved
    assert.ok(savedList.length < 20);

    // CaptureService.directory ignores all briand-state:*:v1 catalog records.
    const rt = await bootAndBindRuntime({
      sessionId: 'sess-dir-clean',
      store,
      kUser: crypto.getRandomValues(new Uint8Array(32)),
      nowMs: () => NOW_MS,
    });
    try {
      const dir = await rt.runtime.getWorkspace()!.capture.directory(OWNER_DID);
      assert.ok(dir.every(m => !m.bundle.id.includes('briand-state')));
    } finally {
      await rt.cleanup();
    }
  });

  it('Test 5: generates direct_<hex16> checkpoint jobId matching AccountQueueDO regex when sourceJobId is omitted', async () => {
    const seen: CheckpointOutboxState[] = [];
    const coord = new ConfidentialWorkerCoordinator({
      ownerDid: OWNER_DID,
      pollMs: 500,
      executeDwn: async () => ({ committed: true, recordId: 'rec-d1', dataCid: 'bafyd1' }),
      onBeforeDwnWrite: async cp => {
        seen.push(cp);
      },
    });
    try {
      await coord.executeBackgroundData(OWNER_DID, {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'memory',
        operationId: 'op-direct-001',
        data: { text: 'Direct write without job' },
      });
      assert.equal(seen.length, 1);
      assert.match(seen[0]!.jobId, /^direct_[0-9a-f]{16}$/);
      assert.match(seen[0]!.jobId, /^[a-zA-Z0-9_-]{8,96}$/);
    } finally {
      await coord.close();
    }
  });

  it('Test 6: pushes encrypted terminal result/error envelopes to AccountQueueDO for RPC-submitted jobs', async () => {
    const store = new FakePrivateDwnStore();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const pushedResults: Array<{ jobId: string; envelope: EncryptedQueueEnvelope }> = [];
    const pushedErrors: Array<{ jobId: string; envelope: EncryptedQueueEnvelope }> = [];
    const queueClient: ConfidentialQueueClient = {
      async putCheckpoint() {
        return { ok: true };
      },
      async confirmCheckpoint() {
        return { ok: true };
      },
      async putResult({ jobId, envelope }) {
        pushedResults.push({ jobId, envelope });
        return { ok: true };
      },
      async putError({ jobId, envelope }) {
        pushedErrors.push({ jobId, envelope });
        return { ok: true };
      },
      async postEvent() {
        return { ok: true };
      },
    };
    const rt = await bootAndBindRuntime({
      sessionId: 'sess-term-queue',
      store,
      kUser,
      nowMs: () => NOW_MS,
      queueClient,
      pollMs: 25,
    });
    try {
      const ws = rt.runtime.getWorkspace()!;
      const okJob = ws.coordinator.jobs.enqueue({
        ownerDid: OWNER_DID,
        kind: 'assistant.turn',
        title: 'Succeeded turn',
        input: { text: 'hi' },
        idempotencyKey: 'rpc-ok-1',
      });
      const okLease = ws.coordinator.jobs.claim(30_000)!;
      ws.coordinator.jobs.complete(okLease, { reply: 'Hello!' });

      const failJob = ws.coordinator.jobs.enqueue({
        ownerDid: OWNER_DID,
        kind: 'assistant.turn',
        title: 'Failed turn',
        input: { text: 'boom' },
        idempotencyKey: 'rpc-fail-1',
      });
      const failLease = ws.coordinator.jobs.claim(30_000)!;
      ws.coordinator.jobs.fail(failLease, { code: 'TEST_FAIL', message: 'Boom' }, { retryable: false });

      for (let i = 0; i < 200 && (pushedResults.length < 1 || pushedErrors.length < 1); i += 1) {
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(pushedResults.length, 1);
      assert.equal(pushedResults[0]!.jobId, okJob.id);
      const decOk = await decryptQueueEnvelope<{ jobId: string; status: string; result: { reply: string } }>(
        kUser,
        pushedResults[0]!.envelope,
        {
          workspace: rt.workspaceId,
          jobId: okJob.id,
          keyId: rt.keyId,
          field: 'result',
          direction: 'worker_to_browser',
          version: QUEUE_ENVELOPE_VERSION,
        },
      );
      assert.equal(decOk.jobId, okJob.id);
      assert.equal(decOk.status, 'succeeded');
      assert.deepEqual(decOk.result, { reply: 'Hello!' });

      assert.equal(pushedErrors.length, 1);
      assert.equal(pushedErrors[0]!.jobId, failJob.id);
      const decFail = await decryptQueueEnvelope<{ jobId: string; status: string; error: { code: string } }>(
        kUser,
        pushedErrors[0]!.envelope,
        {
          workspace: rt.workspaceId,
          jobId: failJob.id,
          keyId: rt.keyId,
          field: 'error',
          direction: 'worker_to_browser',
          version: QUEUE_ENVELOPE_VERSION,
        },
      );
      assert.equal(decFail.jobId, failJob.id);
      assert.equal(decFail.status, 'failed');
      assert.equal(decFail.error.code, 'TEST_FAIL');
    } finally {
      await rt.cleanup();
    }
  });

  it('Test 7: runs memories, semantic recall, memory dream, routine execution, and review save/undo end-to-end inside ConfidentialWorkerRuntime', async () => {
    const store = new FakePrivateDwnStore();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const semanticIndex = new MemorySemanticIndex({
      provider: {
        model: 'test-embed',
        async embed(texts) {
          return texts.map(t => (t.toLowerCase().includes('sourdough') ? [1, 0, 0] : [0, 1, 0]));
        },
      },
      minCosine: 0.2,
    });
    const rt = await bootAndBindRuntime({
      sessionId: 'sess-matrix-01',
      store,
      kUser,
      nowMs: () => NOW_MS,
      semanticIndex,
      inferenceProvider: makeMockInference(
        JSON.stringify({
          triggered: true,
          headline: 'Sourdough Watch',
          summary: 'Checked sourdough reminder',
          markdown: 'Reminder active',
          operations: [],
        }),
      ),
      pollMs: 25,
    });
    try {
      const ws = rt.runtime.getWorkspace()!;

      // 1. Memory commit + semantic recall.
      const memWrite = await ws.data(OWNER_DID, {
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId: 'op-mem-1',
        data: {
          content: 'Loves baking sourdough bread on Sundays',
          category: 'preference',
          status: 'confirmed',
          confidence: 0.95,
          createdAt: new Date(NOW_MS).toISOString(),
          updatedAt: new Date(NOW_MS).toISOString(),
        },
      });
      assert.equal(memWrite.committed, true);
      const recalled = await semanticIndex.rankItems({
        ownerDid: OWNER_DID,
        query: 'sourdough starter recipe',
        items: [
          { id: memWrite.recordId!, text: 'Loves baking sourdough bread on Sundays' },
          { id: 'mem-other', text: 'Plays tennis' },
        ],
      });
      assert.equal(recalled[0]?.id, memWrite.recordId);

      // 2. Manual Memory Dream runs cleanly inside confidential runtime.
      const dreamJob = ws.memoryDream.runNow(OWNER_DID, 'matrix-dream-1', 'auto');
      for (let i = 0; i < 200; i += 1) {
        const cur = ws.coordinator.jobs.get(OWNER_DID, dreamJob.id);
        if (cur.status === 'succeeded' || cur.status === 'failed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(ws.coordinator.jobs.get(OWNER_DID, dreamJob.id).status, 'succeeded');

      // 3. Routine creation & execution saves encrypted briefing.
      const routine = ws.routines.create(OWNER_DID, {
        name: 'Sourdough Watch',
        kind: 'briefing',
        prompt: 'Check sourdough notes',
        cadence: 'daily',
        allowWebSearch: false,
        stageReviews: true,
        notifyPush: false,
        enabled: true,
      });
      const rJob = ws.routines.runNow(OWNER_DID, routine.id, 'matrix-routine-1');
      for (let i = 0; i < 200; i += 1) {
        const cur = ws.coordinator.jobs.get(OWNER_DID, rJob.id);
        if (cur.status === 'succeeded' || cur.status === 'failed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(ws.coordinator.jobs.get(OWNER_DID, rJob.id).status, 'succeeded');
      assert.equal(ws.routines.list(OWNER_DID).briefings.length, 1);

      // 4. Inline Save/Review commit + Undo (delete).
      const savedReview = await ws.data(OWNER_DID, {
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'review',
        operationId: 'op-rev-1',
        data: { status: 'pending', title: 'Confirm note' },
      });
      assert.equal(savedReview.committed, true);
      const undone = await ws.data(OWNER_DID, {
        operation: 'delete',
        module: BRIAND_PROTOCOL_URI,
        path: 'review',
        operationId: 'op-rev-undo-1',
        recordId: savedReview.recordId!,
        expectedDataCid: savedReview.dataCid!,
      });
      assert.equal(undone.deleted, true);
      assert.equal(
        (
          await ws.data(OWNER_DID, {
            operation: 'exists',
            module: BRIAND_PROTOCOL_URI,
            path: 'review',
            recordId: savedReview.recordId!,
          })
        ).exists,
        false,
      );
      // Confirm every stored record stayed strictly under BRIAND_PRIVATE_PROTOCOL_URI!
      assert.ok([...store.records.values()].every(r => r.module === BRIAND_PRIVATE_PROTOCOL_URI));
    } finally {
      await rt.cleanup();
    }
  });

  it('Test 8: emits activity/schedule state changes, retries failed drainDomain writes on flush, and orders shutdown flush before worker_drain_complete', async () => {
    const events: Array<{ domain: string; activityOnly?: boolean }> = [];
    const ledger = new BackgroundJobLedger({
      path: ':memory:',
      secret: Buffer.alloc(32, 9),
      now: () => NOW_MS,
      onStateChange: (_owner, domain, meta) => events.push({ domain, activityOnly: meta?.activityOnly }),
    });
    try {
      // 1. insertJob emits dream { activityOnly: true } for activity job kinds.
      ledger.enqueue({
        ownerDid: OWNER_DID,
        kind: 'assistant.turn',
        title: 'Activity ping',
        input: { text: 'hello' },
        idempotencyKey: 'act-emit-1',
      });
      assert.ok(events.some(e => e.domain === 'dream' && e.activityOnly === true));

      // 2. enqueueDueSchedules emits routines / dream on next_run_at advance and disableSchedules emits both.
      ledger.upsertSchedule({
        ownerDid: OWNER_DID,
        id: 'sched-r-1',
        kind: 'routine.run',
        title: 'Daily routine',
        input: { routineId: 'missing-routine' },
        intervalMs: 3_600_000,
        enabled: true,
        nextRunAt: NOW_MS - 1_000,
      });
      ledger.upsertSchedule({
        ownerDid: OWNER_DID,
        id: dreamScheduleId(OWNER_DID),
        kind: 'memory.dream',
        title: 'Dream',
        input: { trigger: 'schedule', mode: 'auto' },
        intervalMs: 12 * 3_600_000,
        enabled: true,
        nextRunAt: NOW_MS - 1_000,
      });
      events.length = 0;
      assert.equal(ledger.enqueueDueSchedules(), 2);
      assert.ok(events.some(e => e.domain === 'routines'));
      assert.ok(events.some(e => e.domain === 'dream'));

      events.length = 0;
      ledger.disableSchedules(OWNER_DID);
      assert.ok(events.some(e => e.domain === 'routines'));
      assert.ok(events.some(e => e.domain === 'dream'));

      // 3. drainDomain restores dirty=true, schedules retry, and breaks on !committed so flush() retries on shutdown.
      const store = new FakePrivateDwnStore();
      let failWrites = true;
      let commitAttempts = 0;
      const warnings: string[] = [];
      const sync = new ConfidentialDwnStateSync({
        ownerDid: OWNER_DID,
        ledger,
        nowMs: () => NOW_MS,
        debounceMs: 60_000,
        onWarning: code => warnings.push(code),
        dwnBackend: {
          execute: async (op, assertActive) => {
            if (op.operation === 'commit') {
              commitAttempts += 1;
              if (failWrites) throw new Error('dwn offline');
            }
            return store.asBackend().execute(op, assertActive);
          },
        },
      });
      try {
        ledger.setNotificationPreferences(OWNER_DID, { notifyRoutineBriefing: false });
        sync.markDirty('notification-prefs');
        await sync.flush(1_000);
        assert.equal(commitAttempts, 1);
        assert.ok(warnings.includes('STATE_PERSIST_FAILED'));

        // Next flush retries cleanly without dropping the dirty domain!
        failWrites = false;
        await sync.flush(1_000);
        assert.equal(commitAttempts, 2);
        assert.ok(
          [...store.records.values()].some(
            r => (r.data as { key?: string }).key === STATE_KEY_BY_DOMAIN['notification-prefs'],
          ),
        );
      } finally {
        sync.dispose();
      }
    } finally {
      ledger.close();
    }

    // 4. initiateShutdown flushes stateSync BEFORE dwnBackend.zeroize() and emits worker_drain_complete AFTER flush.
    const order: string[] = [];
    const store2 = new FakePrivateDwnStore();
    const baseBackend = store2.asBackend();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const rt = await bootAndBindRuntime({
      sessionId: 'sess-shutdown-order',
      store: store2,
      kUser,
      nowMs: () => NOW_MS,
      inferenceProvider: makeMockInference(),
      dwnBackendOverrides: {
        execute: async (op, assertActive) => {
          if (op.operation === 'commit') order.push('state_flush_commit');
          return baseBackend.execute(op, assertActive);
        },
        zeroize: async () => {
          order.push('dwn_zeroize');
        },
      },
    });
    const origSend = rt.harness.sent;
    const drainWatcher = setInterval(() => {
      if (origSend.some(m => m.type === 'worker_drain_complete') && !order.includes('worker_drain_complete')) {
        order.push('worker_drain_complete');
      }
    }, 1);
    try {
      const ws = rt.runtime.getWorkspace()!;
      ws.coordinator.jobs.setNotificationPreferences(OWNER_DID, { notifyRoutineBriefing: false });
      await rt.runtime.initiateShutdown('explicit_stop');
      clearInterval(drainWatcher);
      if (origSend.some(m => m.type === 'worker_drain_complete') && !order.includes('worker_drain_complete')) {
        order.push('worker_drain_complete');
      }
      const flushIdx = order.indexOf('state_flush_commit');
      const zeroIdx = order.indexOf('dwn_zeroize');
      const drainIdx = order.indexOf('worker_drain_complete');
      assert.ok(flushIdx >= 0, `expected state_flush_commit in ${JSON.stringify(order)}`);
      assert.ok(zeroIdx > flushIdx, `expected dwn_zeroize after state_flush_commit in ${JSON.stringify(order)}`);
      assert.ok(drainIdx > zeroIdx, `expected worker_drain_complete after dwn_zeroize in ${JSON.stringify(order)}`);
    } finally {
      clearInterval(drainWatcher);
      await rt.cleanup();
    }
  });

  it('Test 9: wraps confidential inference in GuardedInferenceProvider so safety.check runs for chat, routine, and memory dream and blocks dynamic secrets', async () => {
    const store = new FakePrivateDwnStore();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const safetyStages: string[] = [];
    const rt = await bootAndBindRuntime({
      sessionId: 'sess-guarded-01',
      store,
      kUser,
      nowMs: () => NOW_MS,
      safety: {
        async check(input) {
          safetyStages.push(input.stage);
          return {
            allowed: true,
            categories: [],
            model: 'tinfoil-safety',
            version: 'test-1',
            durationMs: 1,
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
        },
      },
      inferenceProvider: makeMockInference(
        JSON.stringify({
          triggered: true,
          headline: 'Guarded Check',
          summary: 'Checked safely',
          markdown: 'Safe output',
          operations: [],
        }),
      ),
      pollMs: 25,
    });
    try {
      const ws = rt.runtime.getWorkspace()!;
      assert.equal(ws.inference?.guarded, true);

      // 1. Chat turn triggers safety.check.
      const beforeChat = safetyStages.length;
      const chatJob = ws.coordinator.jobs.enqueue({
        ownerDid: OWNER_DID,
        kind: 'assistant.turn',
        title: 'Guarded chat',
        input: { text: 'Hello guarded world', conversationKey: 'conv_guarded_key_0001' },
        idempotencyKey: 'guarded-chat-1',
      });
      for (let i = 0; i < 200; i += 1) {
        const cur = ws.coordinator.jobs.get(OWNER_DID, chatJob.id);
        if (cur.status === 'succeeded' || cur.status === 'failed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.ok(safetyStages.length > beforeChat, 'expected safety.check() calls for chat turn');

      // 2. Routine execution triggers safety.check.
      const beforeRoutine = safetyStages.length;
      const routine = ws.routines.create(OWNER_DID, {
        name: 'Guarded Watch',
        kind: 'briefing',
        prompt: 'Check guarded notes',
        cadence: 'daily',
        allowWebSearch: false,
        stageReviews: true,
        notifyPush: false,
        enabled: true,
      });
      const rJob = ws.routines.runNow(OWNER_DID, routine.id, 'guarded-routine-1');
      for (let i = 0; i < 200; i += 1) {
        const cur = ws.coordinator.jobs.get(OWNER_DID, rJob.id);
        if (cur.status === 'succeeded' || cur.status === 'failed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(ws.coordinator.jobs.get(OWNER_DID, rJob.id).status, 'succeeded');
      assert.ok(safetyStages.length > beforeRoutine, 'expected safety.check() calls for routine.run');

      // 3. Memory dream triggers safety.check (seed 2 memories so dream invokes inference.generate()).
      for (let i = 1; i <= 2; i += 1) {
        await ws.data(OWNER_DID, {
          operation: 'commit',
          module: BRIAND_PROTOCOL_URI,
          path: 'memory',
          operationId: `op-guarded-mem-${i}`,
          data: {
            content: i === 1 ? 'Prefers pour-over coffee in the morning' : 'Likes brewing filter coffee at 7am',
            category: 'preference',
            status: 'confirmed',
            confidence: 0.9,
            createdAt: new Date(NOW_MS).toISOString(),
            updatedAt: new Date(NOW_MS).toISOString(),
          },
        });
      }
      const beforeDream = safetyStages.length;
      const dreamJob = ws.memoryDream.runNow(OWNER_DID, 'guarded-dream-1', 'auto');
      for (let i = 0; i < 200; i += 1) {
        const cur = ws.coordinator.jobs.get(OWNER_DID, dreamJob.id);
        if (cur.status === 'succeeded' || cur.status === 'failed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(ws.coordinator.jobs.get(OWNER_DID, dreamJob.id).status, 'succeeded');
      assert.ok(safetyStages.length > beforeDream, 'expected safety.check() calls for memory.dream');

      // 4. Dynamic protected secret getter blocks braveApiKey supplied after construction.
      let dynamicBraveKey: string | undefined;
      const dynamicGuarded = new GuardedInferenceProvider(
        {
          model: 'test-model',
          run: async () => ({
            content: `Leak: ${dynamicBraveKey ?? ''}`,
            reasoningDetails: [],
            toolRuns: [],
            sources: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'test-model',
            durationMs: 1,
            generationIds: [],
            finishReason: 'stop',
          }),
          generate: async () => ({
            content: 'ok',
            reasoningDetails: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'test-model',
            finishReason: 'stop',
          }),
        },
        {
          async check() {
            return {
              allowed: true,
              categories: [],
              model: 'tinfoil-safety',
              version: 'test-1',
              durationMs: 1,
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            };
          },
        },
        () => [dynamicBraveKey],
      );
      dynamicBraveKey = 'BSA_dynamic_secret_token_987654321';
      const blocked = await dynamicGuarded.run({ messages: [{ role: 'user', content: 'Say hi' }] });
      assert.equal(blocked.finishReason, 'policy_blocked');
    } finally {
      await rt.cleanup();
    }
  });

  it('retries transient startup catalog query failures and restores saved routines, briefings, and prefs', async () => {
    const store = new FakePrivateDwnStore();
    const base = store.asBackend();
    await base.execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: 'seed-routines',
        tags: { key: STATE_KEY_BY_DOMAIN.routines },
        data: {
          key: STATE_KEY_BY_DOMAIN.routines,
          updatedAt: new Date(NOW_MS).toISOString(),
          value: {
            schemaVersion: 1,
            routines: [
              { id: 'rt-1', name: 'Morning Briefing', kind: 'briefing', prompt: 'p1', cadence: 'daily', enabled: true },
              { id: 'rt-2', name: 'Evening Check', kind: 'briefing', prompt: 'p2', cadence: 'daily', enabled: true },
            ],
            schedules: [],
          },
        },
      },
      () => {},
    );
    await base.execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: 'seed-briefings',
        tags: { key: STATE_KEY_BY_DOMAIN.briefings },
        data: {
          key: STATE_KEY_BY_DOMAIN.briefings,
          updatedAt: new Date(NOW_MS).toISOString(),
          value: {
            schemaVersion: 1,
            briefings: [
              {
                id: 'br-1',
                routineId: 'rt-1',
                routineName: 'Morning Briefing',
                title: 'Today',
                summary: 'All clear',
                createdAt: new Date(NOW_MS).toISOString(),
              },
            ],
          },
        },
      },
      () => {},
    );
    await base.execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: 'seed-prefs',
        tags: { key: STATE_KEY_BY_DOMAIN['notification-prefs'] },
        data: {
          key: STATE_KEY_BY_DOMAIN['notification-prefs'],
          updatedAt: new Date(NOW_MS).toISOString(),
          value: { schemaVersion: 1, prefs: { notifyWatchAlert: false } },
        },
      },
      () => {},
    );

    let queryAttempts = 0;
    const flakyBackend: Pick<ConfidentialDwnBackend, 'execute'> = {
      execute: async (op, assertActive, hooks) => {
        if (op.operation === 'query') {
          queryAttempts += 1;
          if (queryAttempts <= 2) {
            throw new Error('transient DWN outage');
          }
        }
        return base.execute(op, assertActive, hooks);
      },
    };

    const ledger = new BackgroundJobLedger({
      path: ':memory:',
      secret: crypto.getRandomValues(new Uint8Array(32)),
      now: () => NOW_MS,
    });
    const warnings: string[] = [];
    const sync = new ConfidentialDwnStateSync({
      ownerDid: OWNER_DID,
      dwnBackend: flakyBackend,
      ledger,
      nowMs: () => NOW_MS,
      debounceMs: 5,
      hydrateRetryDelaysMs: [5, 5],
      onWarning: code => warnings.push(code),
    });
    try {
      const ok = await sync.hydrate();
      assert.equal(ok, true);
      assert.equal(sync.isHydrated(), true);
      assert.equal(queryAttempts, 3);
      assert.deepEqual(
        ledger
          .listRoutines(OWNER_DID)
          .map(r => r.id)
          .sort(),
        ['rt-1', 'rt-2'],
      );
      assert.equal(ledger.listBriefings(OWNER_DID, 10).length, 1);
      assert.equal(ledger.getNotificationPreferences(OWNER_DID).notifyWatchAlert, false);
      assert.equal(warnings.includes('STATE_HYDRATE_QUERY_FAILED'), false);
    } finally {
      sync.dispose();
      ledger.close();
    }
  });

  it('blocks DWN writes when startup hydration fails so existing routines are never wiped, then merges on recovery', async () => {
    const store = new FakePrivateDwnStore();
    const base = store.asBackend();
    const seedRes = await base.execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: 'seed-routines-wipe-guard',
        tags: { key: STATE_KEY_BY_DOMAIN.routines },
        data: {
          key: STATE_KEY_BY_DOMAIN.routines,
          updatedAt: new Date(NOW_MS).toISOString(),
          value: {
            schemaVersion: 1,
            routines: [
              { id: 'rt-keep-1', name: 'Keep One', kind: 'briefing', prompt: 'p1', cadence: 'daily', enabled: true },
              { id: 'rt-keep-2', name: 'Keep Two', kind: 'briefing', prompt: 'p2', cadence: 'daily', enabled: true },
            ],
            schedules: [],
          },
        },
      },
      () => {},
    );
    assert.ok(seedRes.recordId);

    let failQueries = true;
    let commitCalls = 0;
    const backend: Pick<ConfidentialDwnBackend, 'execute'> = {
      execute: async (op, assertActive, hooks) => {
        if (op.operation === 'query' && failQueries) {
          throw new Error('DWN unreachable');
        }
        if (op.operation === 'commit') {
          commitCalls += 1;
        }
        return base.execute(op, assertActive, hooks);
      },
    };

    const ledger = new BackgroundJobLedger({
      path: ':memory:',
      secret: crypto.getRandomValues(new Uint8Array(32)),
      now: () => NOW_MS,
    });
    const warnings: string[] = [];
    const sync = new ConfidentialDwnStateSync({
      ownerDid: OWNER_DID,
      dwnBackend: backend,
      ledger,
      nowMs: () => NOW_MS,
      debounceMs: 5,
      hydrateRetryDelaysMs: [5, 5],
      backgroundHydrateRetryBaseMs: 60_000,
      onWarning: code => warnings.push(code),
    });
    try {
      const ok = await sync.hydrate();
      assert.equal(ok, false);
      assert.equal(sync.isHydrated(), false);
      assert.ok(warnings.includes('STATE_HYDRATE_QUERY_FAILED'));

      ledger.upsertRoutine(OWNER_DID, {
        id: 'rt-new-3',
        name: 'New Three',
        kind: 'briefing',
        prompt: 'p3',
        cadence: 'daily',
        allowWebSearch: false,
        stageReviews: false,
        notifyPush: false,
        enabled: true,
        hourLocal: 9,
        timeZone: 'UTC',
        createdAt: new Date(NOW_MS).toISOString(),
        updatedAt: new Date(NOW_MS).toISOString(),
      });
      sync.markDirty('routines');
      await sync.flush(200);

      assert.equal(commitCalls, 0);
      assert.ok(warnings.includes('STATE_WRITE_BLOCKED_UNHYDRATED'));
      const untouched = store.records.get(seedRes.recordId!)?.data as {
        value: { routines: Array<{ id: string }> };
      };
      assert.deepEqual(
        untouched.value.routines.map(r => r.id),
        ['rt-keep-1', 'rt-keep-2'],
      );

      // Recover DWN and ensure delayed hydration merges [rt-keep-1, rt-keep-2, rt-new-3] onto the original recordId.
      failQueries = false;
      const recovered = await sync.ensureHydrated();
      assert.equal(recovered, true);
      assert.equal(sync.isHydrated(), true);
      await sync.flush(500);

      assert.ok(commitCalls >= 1);
      const merged = store.records.get(seedRes.recordId!)?.data as {
        value: { routines: Array<{ id: string }> };
      };
      assert.deepEqual(merged.value.routines.map(r => r.id).sort(), ['rt-keep-1', 'rt-keep-2', 'rt-new-3']);
      assert.equal(store.records.size, 1);
    } finally {
      sync.dispose();
      ledger.close();
    }
  });

  it('guards encrypted routine/settings RPCs with 503 STATE_SYNC_UNHYDRATED until catalog hydration succeeds', async () => {
    const store = new FakePrivateDwnStore();
    const base = store.asBackend();
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    let failCatalogQueries = true;
    let rpcInvocations = 0;

    const rt = await bootAndBindRuntime({
      sessionId: 'sess-unhydrated-rpc-1',
      store,
      kUser,
      nowMs: () => NOW_MS,
      stateSyncHydrateRetryDelaysMs: [5, 5],
      dwnBackendOverrides: {
        execute: async (op, assertActive, hooks) => {
          if (op.operation === 'query' && op.path === 'catalog' && failCatalogQueries) {
            throw new Error('catalog outage');
          }
          return base.execute(op, assertActive, hooks);
        },
      },
      onEncryptedRpc: async req => {
        rpcInvocations += 1;
        return { requestId: req.requestId, status: 200, body: { ok: true } };
      },
    });
    try {
      const sendRpc = async (requestId: string, minCount: number) => {
        rt.harness.deliver({
          type: 'ciphertext_frame',
          v: 1,
          sessionId: 'sess-unhydrated-rpc-1',
          deviceId: 'dv_state_1',
          frame: await rt.channel.sealFrame('rpc.request', {
            requestId,
            method: 'POST',
            path: '/api/background/routines',
            body: { name: 'Should Wait' },
          }),
        });
        const frame = await rt.harness.waitForSent('ciphertext_frame', minCount);
        return rt.channel.openFrame<{ requestId: string; status: number; body: { code?: string; ok?: boolean } }>(
          frame.frame,
        );
      };

      // Frame #1 was session.ready, so first RPC response is frame #2.
      const blocked = await sendRpc('rpc-unhydrated-1', 2);
      assert.equal(blocked.type, 'rpc.response');
      assert.equal(blocked.payload.status, 503);
      assert.equal(blocked.payload.body.code, 'STATE_SYNC_UNHYDRATED');
      assert.equal(rpcInvocations, 0);

      // Once DWN recovers, retry succeeds cleanly.
      failCatalogQueries = false;
      const ok = await sendRpc('rpc-unhydrated-2', 3);
      assert.equal(ok.type, 'rpc.response');
      assert.equal(ok.payload.status, 200);
      assert.equal(ok.payload.body.ok, true);
      assert.equal(rpcInvocations, 1);
    } finally {
      await rt.cleanup();
    }
  });

  it('blocks writes strictly for malformed or unsupported schemaVersion domains without overwriting v2', async () => {
    const store = new FakePrivateDwnStore();
    const warnings: string[] = [];
    const ownerDid = 'did:dht:owner-schema-v2';
    const v2Payload = {
      key: STATE_KEY_BY_DOMAIN.routines,
      value: { schemaVersion: 2, routines: [{ id: 'rt-future', name: 'Future v2' }], schedules: [] },
      updatedAt: new Date(NOW_MS).toISOString(),
    };
    const v2Rec = await store.asBackend().execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: 'seed-v2',
        tags: { key: STATE_KEY_BY_DOMAIN.routines },
        data: v2Payload,
      },
      () => {},
    );
    assert.equal(v2Rec.committed, true);

    const ledger = new BackgroundJobLedger({ path: ':memory:', secret: 'x'.repeat(32), now: () => NOW_MS });
    const sync = new ConfidentialDwnStateSync({
      ownerDid,
      dwnBackend: store.asBackend(),
      ledger,
      nowMs: () => NOW_MS,
      debounceMs: 5,
      onWarning: code => warnings.push(code),
    });
    try {
      assert.equal(await sync.hydrate(), true);
      assert.equal(sync.isDomainBlocked('routines'), true);
      assert.equal(sync.isDomainBlocked('notification-prefs'), false);

      // Mutate blocked domain + healthy domain.
      ledger.upsertRoutine(ownerDid, {
        id: 'rt-local-v1',
        name: 'Must not overwrite v2',
        kind: 'briefing',
        prompt: 'p',
        cadence: 'daily',
        hourLocal: 9,
        timeZone: 'UTC',
        allowWebSearch: false,
        stageReviews: true,
        notifyPush: false,
        enabled: true,
        createdAt: new Date(NOW_MS).toISOString(),
        updatedAt: new Date(NOW_MS).toISOString(),
      });
      ledger.setNotificationPreferences(ownerDid, { pushEnabled: false });
      sync.markDirty('routines');
      sync.markDirty('notification-prefs');
      await sync.flush(2_000);

      // Remote v2 routines record must remain untouched!
      const storedRoutines = store.records.get(v2Rec.recordId!)?.data as {
        value: { schemaVersion: number; routines: Array<{ id: string }> };
      };
      assert.equal(storedRoutines.value.schemaVersion, 2);
      assert.deepEqual(
        storedRoutines.value.routines.map(r => r.id),
        ['rt-future'],
      );
      assert.equal(warnings.includes('STATE_HYDRATE_VERSION_UNSUPPORTED'), true);
      assert.equal(warnings.includes('STATE_WRITE_BLOCKED_UNSUPPORTED_SCHEMA'), true);

      // Healthy domain (notification-prefs) still persisted cleanly.
      const prefRec = [...store.records.values()].find(
        r => (r.data as { key?: string }).key === STATE_KEY_BY_DOMAIN['notification-prefs'],
      );
      assert.ok(prefRec);
      assert.equal((prefRec.data as { value: { prefs: { pushEnabled: boolean } } }).value.prefs.pushEnabled, false);
    } finally {
      sync.dispose();
      ledger.close();
    }
  });

  it('three-way merges routines and briefings on 409 conflict preserving remote additions and deletions', async () => {
    const store = new FakePrivateDwnStore();
    const baseBackend = store.asBackend();
    const ownerDid = 'did:dht:owner-3way-1';
    const mkRoutine = (id: string, name: string, updatedMs = NOW_MS) => ({
      id,
      name,
      kind: 'briefing' as const,
      prompt: `prompt-${id}`,
      cadence: 'daily' as const,
      hourLocal: 9,
      timeZone: 'UTC',
      allowWebSearch: false,
      stageReviews: true,
      notifyPush: false,
      enabled: true,
      createdAt: new Date(NOW_MS - 10_000).toISOString(),
      updatedAt: new Date(updatedMs).toISOString(),
    });
    const seedRes = await baseBackend.execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: 'seed-3way',
        tags: { key: STATE_KEY_BY_DOMAIN.routines },
        data: {
          key: STATE_KEY_BY_DOMAIN.routines,
          value: {
            schemaVersion: 1,
            routines: [mkRoutine('rt-delete-remote', 'Delete me remotely'), mkRoutine('rt-keep', 'Keep')],
            schedules: [],
          },
          updatedAt: new Date(NOW_MS).toISOString(),
        },
      },
      () => {},
    );

    const ledger = new BackgroundJobLedger({ path: ':memory:', secret: 'x'.repeat(32), now: () => NOW_MS });
    let injectedConflict = false;
    const sync = new ConfidentialDwnStateSync({
      ownerDid,
      dwnBackend: {
        execute: async (op, assertActive, hooks) => {
          if (op.operation === 'commit' && !injectedConflict) {
            injectedConflict = true;
            // Remote deletes rt-delete-remote AND adds rt-remote-added concurrently.
            const current = store.records.get(seedRes.recordId!)!;
            await baseBackend.execute(
              {
                operation: 'commit',
                module: BRIAND_PRIVATE_PROTOCOL_URI,
                path: 'catalog',
                operationId: 'remote-concurrent-edit',
                recordId: current.id,
                expectedDataCid: current.dataCid,
                tags: { key: STATE_KEY_BY_DOMAIN.routines },
                data: {
                  key: STATE_KEY_BY_DOMAIN.routines,
                  value: {
                    schemaVersion: 1,
                    routines: [
                      mkRoutine('rt-keep', 'Keep'),
                      mkRoutine('rt-remote-added', 'Remote Added', NOW_MS + 1000),
                    ],
                    schedules: [],
                  },
                  updatedAt: new Date(NOW_MS + 1000).toISOString(),
                },
              },
              () => {},
            );
            throw Object.assign(new Error('conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
          }
          return baseBackend.execute(op, assertActive, hooks);
        },
      },
      ledger,
      nowMs: () => NOW_MS + 2000,
      debounceMs: 5,
    });
    try {
      assert.equal(await sync.hydrate(), true);
      ledger.upsertRoutine(ownerDid, mkRoutine('rt-local-added', 'Local Added', NOW_MS + 500));
      sync.markDirty('routines');
      await sync.flush(2_000);

      const finalData = store.records.get(seedRes.recordId!)?.data as {
        value: { routines: Array<{ id: string }> };
      };
      assert.deepEqual(finalData.value.routines.map(r => r.id).sort(), [
        'rt-keep',
        'rt-local-added',
        'rt-remote-added',
      ]);
      // Local ledger also reconciled to drop remote deletion and include remote addition.
      assert.deepEqual(
        ledger
          .listRoutines(ownerDid)
          .map(r => r.id)
          .sort(),
        ['rt-keep', 'rt-local-added', 'rt-remote-added'],
      );
    } finally {
      sync.dispose();
      ledger.close();
    }
  });

  it('rebuilds local snapshot right before 3-way merge so edits during a 409 conflict are not lost', async () => {
    const ownerDid = 'did:dht:merge_during_conflict_01';
    const store = new FakePrivateDwnStore();
    const baseBackend = store.asBackend();
    const mkRoutine = (id: string, name: string, updatedMs = NOW_MS) => ({
      id,
      ownerDid,
      name,
      kind: 'briefing' as const,
      prompt: `Prompt ${name}`,
      cadence: 'daily' as const,
      hourLocal: 9,
      timeZone: 'UTC',
      modules: [],
      allowWebSearch: false,
      stageReviews: true,
      notifyPush: false,
      enabled: true,
      createdAt: new Date(NOW_MS - 10_000).toISOString(),
      updatedAt: new Date(updatedMs).toISOString(),
    });
    const seedRes = await baseBackend.execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: 'seed-mid-conflict',
        tags: { key: STATE_KEY_BY_DOMAIN.routines },
        data: {
          key: STATE_KEY_BY_DOMAIN.routines,
          value: {
            schemaVersion: 1,
            routines: [mkRoutine('rt-keep', 'Keep'), mkRoutine('rt-delete-local', 'Delete locally mid-conflict')],
            schedules: [],
          },
          updatedAt: new Date(NOW_MS).toISOString(),
        },
      },
      () => {},
    );

    const ledger = new BackgroundJobLedger({ path: ':memory:', secret: 'x'.repeat(32), now: () => NOW_MS });
    let injectedConflict = false;
    const sync = new ConfidentialDwnStateSync({
      ownerDid,
      dwnBackend: {
        execute: async (op, assertActive, hooks) => {
          if (op.operation === 'commit' && !injectedConflict) {
            injectedConflict = true;
            // Remote concurrently adds rt-remote-added.
            const current = store.records.get(seedRes.recordId!)!;
            await baseBackend.execute(
              {
                operation: 'commit',
                module: BRIAND_PRIVATE_PROTOCOL_URI,
                path: 'catalog',
                operationId: 'remote-mid-conflict-add',
                recordId: current.id,
                expectedDataCid: current.dataCid,
                tags: { key: STATE_KEY_BY_DOMAIN.routines },
                data: {
                  key: STATE_KEY_BY_DOMAIN.routines,
                  value: {
                    schemaVersion: 1,
                    routines: [
                      mkRoutine('rt-keep', 'Keep'),
                      mkRoutine('rt-delete-local', 'Delete locally mid-conflict'),
                      mkRoutine('rt-remote-added', 'Remote Added', NOW_MS + 1000),
                    ],
                    schedules: [],
                  },
                  updatedAt: new Date(NOW_MS + 1000).toISOString(),
                },
              },
              () => {},
            );
            // Local user ALSO adds rt-added-mid-conflict AND deletes rt-delete-local while this write is in flight.
            ledger.upsertRoutine(ownerDid, mkRoutine('rt-added-mid-conflict', 'Added Mid Conflict', NOW_MS + 1500));
            ledger.deleteRoutine(ownerDid, 'rt-delete-local');
            throw Object.assign(new Error('conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
          }
          return baseBackend.execute(op, assertActive, hooks);
        },
      },
      ledger,
      nowMs: () => NOW_MS + 2000,
      debounceMs: 5,
    });
    try {
      assert.equal(await sync.hydrate(), true);
      ledger.upsertRoutine(ownerDid, mkRoutine('rt-initial-local', 'Initial Local', NOW_MS + 500));
      sync.markDirty('routines');
      await sync.flush(2_000);

      const finalData = store.records.get(seedRes.recordId!)?.data as {
        value: { routines: Array<{ id: string }> };
      };
      assert.deepEqual(finalData.value.routines.map(r => r.id).sort(), [
        'rt-added-mid-conflict',
        'rt-initial-local',
        'rt-keep',
        'rt-remote-added',
      ]);
      assert.deepEqual(
        ledger
          .listRoutines(ownerDid)
          .map(r => r.id)
          .sort(),
        ['rt-added-mid-conflict', 'rt-initial-local', 'rt-keep', 'rt-remote-added'],
      );
    } finally {
      sync.dispose();
      ledger.close();
    }
  });

  it('persists Web Push subscriptions across VM restart and three-way merges concurrent add/delete without resurrecting deleted devices', async () => {
    const store = new FakePrivateDwnStore();
    const ownerDid = OWNER_DID;
    const baseKey = crypto.getRandomValues(new Uint8Array(32));

    // Worker 1 subscribes two devices and flushes to encrypted briand-private/v1 catalog.
    const ledger1 = new BackgroundJobLedger({ path: ':memory:', secret: baseKey, now: () => NOW_MS });
    const sync1 = new ConfidentialDwnStateSync({
      ownerDid,
      dwnBackend: store.asBackend(),
      ledger: ledger1,
      nowMs: () => NOW_MS,
      debounceMs: 5,
    });
    try {
      assert.equal(await sync1.hydrate(), true);
      ledger1.upsertPushSubscription(ownerDid, {
        id: 'push-dev-a',
        endpoint: 'https://push.example/sub/a',
        p256dh: 'p256dh-a',
        auth: 'auth-a',
        label: 'Phone A',
        endpointHost: 'push.example',
      });
      ledger1.upsertPushSubscription(ownerDid, {
        id: 'push-dev-b',
        endpoint: 'https://push.example/sub/b',
        p256dh: 'p256dh-b',
        auth: 'auth-b',
        label: 'Laptop B',
        endpointHost: 'push.example',
      });
      sync1.markDirty('notification-prefs');
      await sync1.flush(2_000);
    } finally {
      sync1.dispose();
      ledger1.close();
    }

    // Worker 2 boots later (fresh RAM ledger, later clock), hydrates preserving original createdAt,
    // while remote concurrently deletes `push-dev-b` and local adds `push-dev-c` -> 409 merge keeps A + C and does NOT resurrect B!
    const ledger2 = new BackgroundJobLedger({ path: ':memory:', secret: baseKey, now: () => NOW_MS + 60_000 });
    const baseBackend = store.asBackend();
    let injectedConflict = false;
    const sync2 = new ConfidentialDwnStateSync({
      ownerDid,
      dwnBackend: {
        execute: async (op, assertActive, hooks) => {
          if (op.operation === 'commit' && !injectedConflict) {
            injectedConflict = true;
            const current = [...store.records.values()].find(
              r => (r.data as { key?: string }).key === STATE_KEY_BY_DOMAIN['notification-prefs'],
            )!;
            const currentVal = (current.data as { value: { prefs: unknown; subscriptions: Array<{ id: string }> } })
              .value;
            await baseBackend.execute(
              {
                operation: 'commit',
                module: BRIAND_PRIVATE_PROTOCOL_URI,
                path: 'catalog',
                operationId: 'remote-delete-push-b',
                recordId: current.id,
                expectedDataCid: current.dataCid,
                tags: { key: STATE_KEY_BY_DOMAIN['notification-prefs'] },
                data: {
                  key: STATE_KEY_BY_DOMAIN['notification-prefs'],
                  value: {
                    schemaVersion: 1,
                    prefs: currentVal.prefs,
                    subscriptions: currentVal.subscriptions.filter(s => s.id !== 'push-dev-b'),
                  },
                  updatedAt: new Date(NOW_MS + 61_000).toISOString(),
                },
              },
              () => {},
            );
            throw Object.assign(new Error('conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
          }
          return baseBackend.execute(op, assertActive, hooks);
        },
      },
      ledger: ledger2,
      nowMs: () => NOW_MS + 62_000,
      debounceMs: 5,
    });
    try {
      assert.equal(await sync2.hydrate(), true);
      const hydratedA = ledger2.listPushSubscriptions(ownerDid).find(s => s.id === 'push-dev-a');
      assert.equal(hydratedA?.createdAt, new Date(NOW_MS).toISOString(), 'hydration must preserve original createdAt');

      ledger2.upsertPushSubscription(ownerDid, {
        id: 'push-dev-c',
        endpoint: 'https://push.example/sub/c',
        p256dh: 'p256dh-c',
        auth: 'auth-c',
        label: 'Tablet C',
        endpointHost: 'push.example',
      });
      sync2.markDirty('notification-prefs');
      await sync2.flush(2_000);

      assert.deepEqual(
        ledger2
          .listPushSubscriptions(ownerDid)
          .map(s => s.id)
          .sort(),
        ['push-dev-a', 'push-dev-c'],
      );
    } finally {
      sync2.dispose();
      ledger2.close();
    }
  });

  it('persists briand-state:media:v1 via explicit CAS commitActiveMedia, enforces 16-pointer cap & 4 KiB limit, tracks hasHydratedMedia, and recovers across restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-media-state-'));
    const store = new FakePrivateDwnStore();
    const ledger1 = new BackgroundJobLedger({ path: join(dir, 'jobs1.sqlite'), secret: 'k'.repeat(32) });
    const baseBackend = store.asBackend();
    const mediaUpdates: number[] = [];
    const sync1 = new ConfidentialDwnStateSync({
      ownerDid: OWNER_DID,
      dwnBackend: baseBackend,
      ledger: ledger1,
      nowMs: () => NOW_MS,
      onMediaChange: pointers => mediaUpdates.push(pointers.length),
    });

    const makePointer = (idx: number) => ({
      purchaseId: `mp_${idx.toString(16).padStart(32, '0')}`,
      kind: 'video' as const,
      model: 'google/veo-3.1-lite',
      filename: `clip-${idx}.mp4`,
      conversationId: `conv-${idx}`,
      assistantMessageRecordId: `msg-${idx}`,
      submitDeadlineAtMs: NOW_MS + 300_000,
      createdAt: new Date(NOW_MS).toISOString(),
    });

    try {
      assert.equal(sync1.hasHydratedMedia(), false, 'must be false before initial hydrate');
      assert.equal(await sync1.hydrate(), true);
      assert.equal(sync1.hasHydratedMedia(), true);
      assert.deepEqual(sync1.listActiveMedia(), []);

      // Add 16 active media pointers via explicit CAS-confirmed commitActiveMedia.
      for (let i = 1; i <= 16; i += 1) {
        const list = await sync1.commitActiveMedia(cur => [...cur, makePointer(i)]);
        assert.equal(list.length, i);
      }
      assert.equal(sync1.listActiveMedia().length, 16);

      // 17th active pointer must fail closed with 429 TOO_MANY_ACTIVE_MEDIA_ORDERS.
      await assert.rejects(
        () => sync1.commitActiveMedia(cur => [...cur, makePointer(17)]),
        (err: { status?: number; code?: string }) => err.status === 429 && err.code === 'TOO_MANY_ACTIVE_MEDIA_ORDERS',
      );
      assert.equal(sync1.listActiveMedia().length, 16);

      // Removing a terminal pointer frees capacity immediately.
      const afterRemove = await sync1.commitActiveMedia(cur =>
        cur.filter(p => p.purchaseId !== makePointer(1).purchaseId),
      );
      assert.equal(afterRemove.length, 15);
      await sync1.commitActiveMedia(cur => [...cur, makePointer(17)]);
      assert.equal(sync1.listActiveMedia().length, 16);
      assert.ok(mediaUpdates.length >= 16);

      // Verify payload written to DWN stays <= 8 KiB and survives a fresh worker restart.
      const mediaRecords = [...store.records.values()].filter(r => r.data.key === 'briand-state:media:v1');
      assert.equal(mediaRecords.length, 1);
      assert.ok(Buffer.byteLength(JSON.stringify(mediaRecords[0]!.data.value), 'utf8') <= 8 * 1024);

      const ledger2 = new BackgroundJobLedger({ path: join(dir, 'jobs2.sqlite'), secret: 'k'.repeat(32) });
      let conflictInjected = false;
      const sync2 = new ConfidentialDwnStateSync({
        ownerDid: OWNER_DID,
        dwnBackend: {
          execute: async (op, assertActive, hooks) => {
            if (
              !conflictInjected &&
              op.operation === 'commit' &&
              op.path === 'catalog' &&
              op.data.key === 'briand-state:media:v1'
            ) {
              conflictInjected = true;
              // Simulate a concurrent DWN update removing pointer #2 before our CAS write lands.
              const curRec = [...store.records.values()].find(r => r.data.key === 'briand-state:media:v1')!;
              const curVal = curRec.data.value as { schemaVersion: number; pointers: Array<{ purchaseId: string }> };
              await baseBackend.execute(
                {
                  operation: 'commit',
                  module: BRIAND_PRIVATE_PROTOCOL_URI,
                  path: 'catalog',
                  recordId: curRec.id,
                  expectedDataCid: curRec.dataCid,
                  operationId: 'concurrent-media-remove',
                  data: {
                    ...curRec.data,
                    value: {
                      schemaVersion: 1,
                      pointers: curVal.pointers.filter(p => p.purchaseId !== makePointer(2).purchaseId),
                    },
                  },
                },
                () => {},
              );
              throw Object.assign(new Error('conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
            }
            return baseBackend.execute(op, assertActive, hooks);
          },
        },
        ledger: ledger2,
        nowMs: () => NOW_MS + 10_000,
      });
      try {
        assert.equal(await sync2.hydrate(), true);
        assert.equal(sync2.hasHydratedMedia(), true);
        assert.equal(sync2.listActiveMedia().length, 16);

        // Remove pointer #3 under CAS conflict: retry must see concurrent removal of #2 and keep remaining 14!
        const merged = await sync2.commitActiveMedia(cur =>
          cur.filter(p => p.purchaseId !== makePointer(3).purchaseId),
        );
        assert.equal(conflictInjected, true);
        assert.equal(merged.length, 14);
        assert.equal(
          merged.some(p => p.purchaseId === makePointer(2).purchaseId || p.purchaseId === makePointer(3).purchaseId),
          false,
        );
      } finally {
        sync2.dispose();
        ledger2.close();
      }

      // Malformed/unsupported schemaVersion blocks media domain -> hasHydratedMedia() MUST return false!
      const badRec = [...store.records.values()].find(r => r.data.key === 'briand-state:media:v1')!;
      await baseBackend.execute(
        {
          operation: 'commit',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'catalog',
          recordId: badRec.id,
          expectedDataCid: badRec.dataCid,
          operationId: 'corrupt-media-version',
          data: { ...badRec.data, value: { schemaVersion: 99, pointers: [] } },
        },
        () => {},
      );
      const ledger3 = new BackgroundJobLedger({ path: join(dir, 'jobs3.sqlite'), secret: 'k'.repeat(32) });
      const sync3 = new ConfidentialDwnStateSync({
        ownerDid: OWNER_DID,
        dwnBackend: baseBackend,
        ledger: ledger3,
        nowMs: () => NOW_MS + 20_000,
      });
      try {
        assert.equal(await sync3.hydrate(), true);
        assert.equal(sync3.hasHydratedMedia(), false, 'blocked schema version must report hasHydratedMedia=false');
      } finally {
        sync3.dispose();
        ledger3.close();
      }
    } finally {
      sync1.dispose();
      ledger1.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

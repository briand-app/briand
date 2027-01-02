import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  computeTinfoilChatCostMicroUsd,
  computeTinfoilSttCostMicroUsd,
  computeTinfoilTtsCostMicroUsd,
} from '@briand/shared/tinfoil-pricing';
import express from 'express';
import { mountSpeechRoutes } from './app/speech-routes.js';
import { BackgroundJobLedger } from './background-jobs.js';
import type { JobExecutionContext } from './background-job-runner.js';
import { createBackgroundRouter } from './background-routes.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import { createLoopbackErrorHandler } from './confidential-worker-main.js';
import {
  MANUAL_DREAM_MAX_RUNS_PER_24H,
  MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
  MemoryDreamService,
  dreamScheduleId,
} from './dream/index.js';
import { ExternalMediaProxyError, formatMediaStatusCopy, type ExternalMediaProxy } from './external-media/index.js';
import { EntitlementError, type OwnerAuth } from './http-error.js';
import {
  DEFAULT_TINFOIL_MODELS,
  InferenceError,
  METERING_TASK_ID_PATTERN,
  TinfoilEhbpError,
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  getMeteringContext,
  runWithMeteringContext,
  sanitizeMeteringTaskId,
  type MeteringTaskCategory,
} from './inference/index.js';
import { LocalEhbpMockServer } from './inference/tinfoil-test-harness.js';
import { computeFirstRoutineRunAtOrAfterMs } from './jobs/schedules.js';
import { MemoryMcpError, MemoryMcpServer } from './mcp/server/index.js';
import { MemorySemanticIndex, TinfoilEhbpEmbeddingProvider } from './memory-embeddings.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from './protocols.js';
import {
  BACKGROUND_HOLD_BUSY_MAX_ATTEMPTS,
  BACKGROUND_HOLD_BUSY_RETRY_DELAY_MS,
  BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS,
  BACKGROUND_HOLD_BUSY_TERMINAL_SCHEDULED_MESSAGE,
  BACKGROUND_HOLD_BUSY_TERMINAL_TASK_MESSAGE,
} from './routine-service.js';
import { TinfoilEhbpSafetyClassifier } from './safety-classifier.js';
import { TinfoilEhbpSpeechSynthesizer } from './speech-synthesis.js';
import { TinfoilEhbpSpeechTranscriber } from './speech-transcription.js';
import { createWorkspaceTestEnv } from './test-support/background-workspace-harness.js';
import { InMemoryMcpStore, createDefaultLocalConnectorEntry } from './test-support/in-memory-mcp-store.js';

const SECRET = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex');

function makeWavBytes(payloadLen = 64): Buffer {
  const buf = Buffer.alloc(44 + payloadLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + payloadLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(payloadLen, 40);
  return buf;
}

async function createMockTransport(server: LocalEhbpMockServer, extraModels?: readonly string[]) {
  return TinfoilEhbpTransport.createWithClientFactoryForTests(
    {
      proxyURL: server.proxyURL,
      workerProxyToken: 'worker-proxy-test-token',
      sessionId: 'sess-meter-01',
      mode: 'router-ehbp',
      allowLoopbackProxyForTests: true,
      meteringRetryDelayMs: 5,
      ...(extraModels
        ? { models: { extraApproved: [...(DEFAULT_TINFOIL_MODELS.extraApproved ?? []), ...extraModels] } }
        : {}),
    },
    ({ guardedFetch, proxyHref, verificationCheck }) =>
      server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
  );
}

test('per-call Tinfoil chat settlement sends X-Briand-Task-* headers, settles with 1 retry on 500, and fires task-release on completion', async () => {
  let settleAttempts = 0;
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () => ({
        status: 200,
        meterId: 'mtr-chat-001',
        streamChunks: [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello world' } }] })}\n\n`,
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ],
      }),
      handleSettle: async () => {
        settleAttempts += 1;
        return settleAttempts === 1
          ? { status: 500, body: { error: 'transient' } }
          : { status: 200, body: { ok: true } };
      },
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await createMockTransport(server);
    const provider = new TinfoilEhbpProvider(transport);
    await runWithMeteringContext({ taskId: 'task-chat-1', category: 'interactive', singleCall: false }, async () => {
      const res = await provider.run({ messages: [{ role: 'user', content: 'Say hi' }] });
      assert.equal(res.content, 'Hello world');
    });

    assert.equal(server.observedProxyHops.length, 1);
    const hop = server.observedProxyHops[0]!;
    assert.equal(hop.headers['x-briand-task-id'], 'task-chat-1');
    assert.equal(hop.headers['x-briand-task-category'], 'interactive');
    assert.equal(hop.headers['x-briand-task-done'], undefined);
    assert.equal(hop.headers['x-briand-session-id'], 'sess-meter-01');

    // Settle retried once after transient 500 with exact usage_calculated cost.
    assert.equal(settleAttempts, 2);
    assert.equal(server.observedSettles.length, 2);
    const expected = computeTinfoilChatCostMicroUsd(DEFAULT_TINFOIL_MODELS.chat, {
      promptTokens: 1000,
      completionTokens: 500,
      totalTokens: 1500,
    });
    assert.deepEqual(server.observedSettles[1]!.body, {
      requestId: 'mtr-chat-001',
      actualMicroUsd: expected.actualMicroUsd,
      costSource: 'usage_calculated',
    });
    assert.equal(server.observedSettles[1]!.headers['x-briand-session-id'], 'sess-meter-01');

    // Multi-round context fired exactly one task-release in finally.
    assert.equal(server.observedTaskReleases.length, 1);
    assert.deepEqual(server.observedTaskReleases[0]!.body, { taskId: 'task-chat-1' });
    assert.equal(server.observedTaskReleases[0]!.headers['x-briand-session-id'], 'sess-meter-01');
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('per-call settlement handles uncatalogued model fallback ($0.60/$1.50), TTS, and STT (usage.seconds + byte-length fallback)', async () => {
  let reqIndex = 0;
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        reqIndex += 1;
        if (req.path === '/v1/chat/completions') {
          return {
            status: 200,
            meterId: 'mtr-uncat-1',
            streamChunks: [
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`,
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
              })}\n\n`,
              'data: [DONE]\n\n',
            ],
          };
        }
        if (req.path === '/v1/audio/speech') {
          return {
            status: 200,
            meterId: 'mtr-tts-1',
            contentType: 'audio/mpeg',
            body: new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3]),
          };
        }
        if (req.path === '/v1/audio/transcriptions') {
          const withSeconds = reqIndex === 3;
          return {
            status: 200,
            meterId: withSeconds ? 'mtr-stt-sec' : 'mtr-stt-bytes',
            contentType: 'application/json',
            body: JSON.stringify(
              withSeconds
                ? { text: 'Hello from audio', usage: { type: 'duration', seconds: 12 } }
                : { text: 'Fallback audio' },
            ),
          };
        }
        throw new Error(`Unexpected path ${req.path}`);
      },
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await createMockTransport(server, ['custom-uncatalogued-v1']);
    const provider = new TinfoilEhbpProvider(transport);
    await runWithMeteringContext({ taskId: 'task-uncat', category: 'interactive', singleCall: true }, () =>
      provider.generate({ system: 's', prompt: 'p', purpose: 'capture', modelOverride: 'custom-uncatalogued-v1' }),
    );

    const synth = new TinfoilEhbpSpeechSynthesizer({ transport });
    const ttsText = 'Speak this exact sentence.';
    await runWithMeteringContext({ taskId: 'task-tts', category: 'interactive', singleCall: true }, async () => {
      const out = await synth.synthesize({ text: ttsText }, { signal: new AbortController().signal });
      await out.audio.cancel();
    });

    const transcriber = new TinfoilEhbpSpeechTranscriber({ transport });
    const wavBytes = makeWavBytes(32_000);
    const wavB64 = wavBytes.toString('base64');
    await runWithMeteringContext({ taskId: 'task-stt-1', category: 'interactive', singleCall: true }, () =>
      transcriber.transcribe({ audio: wavB64, format: 'wav' }, { signal: new AbortController().signal }),
    );
    await runWithMeteringContext({ taskId: 'task-stt-2', category: 'interactive', singleCall: true }, () =>
      transcriber.transcribe({ audio: wavB64, format: 'wav' }, { signal: new AbortController().signal }),
    );

    assert.equal(
      server.observedTaskReleases.length,
      0,
      'singleCall contexts send X-Briand-Task-Done: 1 and skip task-release',
    );
    for (const hop of server.observedProxyHops) {
      assert.equal(hop.headers['x-briand-task-done'], '1');
    }

    assert.equal(server.observedSettles.length, 4);
    assert.deepEqual(server.observedSettles[0]!.body, {
      requestId: 'mtr-uncat-1',
      actualMicroUsd: 2_100_000,
      costSource: 'estimated',
      taskDone: true,
    });
    assert.deepEqual(server.observedSettles[1]!.body, {
      requestId: 'mtr-tts-1',
      actualMicroUsd: computeTinfoilTtsCostMicroUsd(ttsText.length).actualMicroUsd,
      costSource: 'usage_calculated',
      taskDone: true,
    });
    assert.deepEqual(server.observedSettles[2]!.body, {
      requestId: 'mtr-stt-sec',
      actualMicroUsd: computeTinfoilSttCostMicroUsd(12, wavBytes.byteLength).actualMicroUsd,
      costSource: 'usage_calculated',
      taskDone: true,
    });
    assert.deepEqual(server.observedSettles[3]!.body, {
      requestId: 'mtr-stt-bytes',
      actualMicroUsd: computeTinfoilSttCostMicroUsd(undefined, wavBytes.byteLength).actualMicroUsd,
      costSource: 'estimated',
      taskDone: true,
    });
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('aborted SSE chat stream and short-timeout aborted embedding call both capture X-Briand-Meter-Id on 2xx headers and settle estimated cost', async () => {
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        if (req.path === '/v1/chat/completions') {
          return {
            status: 200,
            meterId: 'mtr-abort-sse',
            streamChunks: [
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial answer before stop...' } }] })}\n\n`,
            ],
            // Truncated stream (no [DONE] and no usage chunk!) simulates mid-stream abort/interruption.
          };
        }
        if (req.path === '/v1/embeddings') {
          return {
            status: 200,
            meterId: 'mtr-abort-embed',
            bodyDelayMs: 400,
            body: JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }], usage: { prompt_tokens: 10 } }),
          };
        }
        throw new Error(`Unexpected path ${req.path}`);
      },
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await createMockTransport(server);

    // 1. Aborted/truncated SSE stream missing final usage settles as 'estimated' AND releases task slot.
    const provider = new TinfoilEhbpProvider(transport);
    await runWithMeteringContext({ taskId: 'task-abort-sse', category: 'interactive', singleCall: false }, async () => {
      await assert.rejects(() => provider.run({ messages: [{ role: 'user', content: 'Tell me a long story.' }] }));
    });
    assert.equal(server.observedSettles.length, 1);
    assert.equal(server.observedSettles[0]!.body.requestId, 'mtr-abort-sse');
    assert.equal(server.observedSettles[0]!.body.costSource, 'estimated');
    assert.ok(Number(server.observedSettles[0]!.body.actualMicroUsd) > 0);
    assert.equal(server.observedTaskReleases.length, 1);
    assert.deepEqual(server.observedTaskReleases[0]!.body, { taskId: 'task-abort-sse' });

    // 2. Short-timeout embedding call receives 2xx headers with X-Briand-Meter-Id, aborts while awaiting body,
    // fails open to [] in MemorySemanticIndex, and STILL fires settle so the $0.05 hold never leaks!
    const embedProvider = new TinfoilEhbpEmbeddingProvider({ transport });
    const semanticIndex = new MemorySemanticIndex({ provider: embedProvider, defaultTimeoutMs: 80 });
    const ranked = await runWithMeteringContext(
      { taskId: 'task-abort-embed', category: 'interactive', singleCall: true },
      () =>
        semanticIndex.rankItems({
          ownerDid: 'did:dht:owner-embed-abort',
          query: 'dentist appointment',
          items: [{ id: 'rec-1', text: 'Dentist appointment at 3pm' }],
          timeoutMs: 80,
        }),
    );
    assert.deepEqual(ranked, []);
    assert.equal(server.observedSettles.length, 2);
    assert.equal(server.observedSettles[1]!.body.requestId, 'mtr-abort-embed');
    assert.equal(server.observedSettles[1]!.body.costSource, 'estimated');
    assert.equal(server.observedSettles[1]!.body.taskDone, true);
    assert.ok(Number(server.observedSettles[1]!.body.actualMicroUsd) > 0);
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('parses all structured 402/403/429/503 denial payloads with exact codes, safety bucket wording, and zero dollar/credit strings', async () => {
  const cases: Array<{
    status: number;
    payload: Record<string, unknown>;
    expectCode: string;
    expectStatus?: number;
    expectMessage?: string;
    expectMessagePattern?: RegExp;
    rawUnencrypted?: boolean;
  }> = [
    {
      status: 402,
      payload: {
        code: 'WEEKLY_LIMIT_REACHED',
        bucket: 'private_ai',
        resetsAt: '2027-01-08T00:00:00.000Z',
        isFinalWeek: false,
      },
      expectCode: 'WEEKLY_LIMIT_REACHED',
      expectMessage: 'You’ve reached your weekly Private AI allowance.',
    },
    {
      status: 402,
      payload: {
        code: 'WEEKLY_LIMIT_REACHED',
        bucket: 'safety',
        resetsAt: '2027-01-08T00:00:00.000Z',
        isFinalWeek: false,
      },
      expectCode: 'WEEKLY_LIMIT_REACHED',
      expectMessage: 'Background safety check limit reached for this week.',
    },
    {
      status: 402,
      payload: { code: 'BACKGROUND_RESERVE_REACHED', bucket: 'private_ai', resetsAt: '2027-01-08T00:00:00.000Z' },
      expectCode: 'BACKGROUND_RESERVE_REACHED',
    },
    {
      status: 402,
      payload: {
        code: 'COMPLETION_BUFFER_EXHAUSTED',
        bucket: 'private_ai',
        resetsAt: '2027-01-08T00:00:00.000Z',
        isFinalWeek: true,
      },
      expectCode: 'COMPLETION_BUFFER_EXHAUSTED',
    },
    {
      status: 402,
      payload: { code: 'DREAM_SAFETY_CAP_REACHED', resetsAt: '2027-01-08T00:00:00.000Z' },
      expectCode: 'DREAM_SAFETY_CAP_REACHED',
      expectMessage: 'Memory consolidation paused for this run; it will continue on the next scheduled run.',
    },
    {
      status: 402,
      payload: { code: 'AI_PLAN_EXPIRED', bucket: 'private_ai', aiExpiresAt: '2027-04-02T00:00:00.000Z' },
      expectCode: 'AI_PLAN_EXPIRED',
    },
    {
      status: 403,
      payload: { code: 'ACCOUNT_SUSPENDED' },
      expectCode: 'ACCOUNT_SUSPENDED',
    },
    {
      status: 429,
      payload: { code: 'BACKGROUND_HOLD_BUSY', bucket: 'private_ai' },
      expectCode: 'BACKGROUND_HOLD_BUSY',
      expectMessagePattern: /retry shortly/i,
      rawUnencrypted: true,
    },
    {
      status: 429,
      payload: { code: 'SESSION_SPEND_CAP_EXCEEDED' },
      expectCode: 'SESSION_SPEND_CAP_EXCEEDED',
      expectMessagePattern: /start a new session to continue/i,
      rawUnencrypted: true,
    },
    {
      status: 429,
      payload: { code: 'DAILY_SPEND_CAP_EXCEEDED' },
      expectCode: 'DAILY_SPEND_CAP_EXCEEDED',
      expectMessagePattern: /daily usage limit reached/i,
      rawUnencrypted: true,
    },
    {
      status: 429,
      payload: { code: 'TOO_MANY_CONCURRENT_TASKS' },
      expectCode: 'TOO_MANY_CONCURRENT_TASKS',
      expectMessagePattern: /too many concurrent tasks/i,
      rawUnencrypted: true,
    },
    {
      status: 503,
      payload: { code: 'OPERATOR_CAPACITY_LIMIT' },
      expectCode: 'OPERATOR_CAPACITY_LIMIT',
      expectMessagePattern: /temporarily at capacity/i,
      rawUnencrypted: true,
    },
  ];

  let activeCase: (typeof cases)[number] | { rawStatus: number; rawBody: string } = cases[0]!;
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () => {
        if ('rawStatus' in activeCase) {
          return {
            rawStatusWithoutNonce: activeCase.rawStatus,
            contentType: 'application/json',
            rawUnencryptedErrorBody: activeCase.rawBody,
          };
        }
        if (activeCase.rawUnencrypted) {
          return {
            rawStatusWithoutNonce: activeCase.status,
            contentType: 'application/json',
            rawUnencryptedErrorBody: JSON.stringify(activeCase.payload),
          };
        }
        return {
          status: activeCase.status,
          contentType: 'application/json',
          body: JSON.stringify(activeCase.payload),
        };
      },
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await createMockTransport(server);
    const provider = new TinfoilEhbpProvider(transport);
    for (const c of cases) {
      activeCase = c;
      const assertStructuredError = (err: unknown) => {
        assert.ok(err instanceof EntitlementError, `expected EntitlementError for ${c.expectCode}`);
        assert.equal(err.status, c.expectStatus ?? c.status);
        assert.equal(err.code, c.expectCode);
        assert.doesNotMatch(err.message, /\$\d|credits/i);
        if (c.expectMessage) assert.equal(err.message, c.expectMessage);
        if (c.expectMessagePattern) assert.match(err.message, c.expectMessagePattern);
        if (c.expectCode === 'DREAM_SAFETY_CAP_REACHED') {
          assert.doesNotMatch(err.message, /weekly|allowance/i);
        }
        if (c.payload.bucket === 'safety') {
          assert.doesNotMatch(err.message, /private ai allowance/i);
        }
        if (c.expectCode === 'BACKGROUND_HOLD_BUSY') {
          assert.equal(err.resetsAt, undefined);
        }
        if (c.payload.bucket) assert.equal(err.bucket, c.payload.bucket);
        if (c.payload.resetsAt) assert.equal(err.resetsAt, c.payload.resetsAt);
        if (c.payload.isFinalWeek !== undefined) assert.equal(err.isFinalWeek, c.payload.isFinalWeek);
        if (c.payload.aiExpiresAt) assert.equal(err.aiExpiresAt, c.payload.aiExpiresAt);
        return true;
      };
      await assert.rejects(
        () => transport!.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
        assertStructuredError,
      );
      if (c.status === 429 || c.status === 503 || c.payload.bucket === 'safety') {
        await assert.rejects(
          () => provider.run({ messages: [{ role: 'user', content: 'hi' }] }),
          assertStructuredError,
        );
      }
    }

    // Generic upstream 429 / 503 without a structured proxy code still map to INFERENCE_RATE_LIMITED / TINFOIL_PROVIDER_ERROR.
    activeCase = { rawStatus: 429, rawBody: JSON.stringify({ error: 'upstream_rate_limit' }) };
    await assert.rejects(
      () => provider.run({ messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => err instanceof InferenceError && err.status === 429 && err.code === 'INFERENCE_RATE_LIMITED',
    );
    activeCase = { rawStatus: 503, rawBody: JSON.stringify({ error: 'upstream_unavailable' }) };
    await assert.rejects(
      () => provider.run({ messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => err instanceof InferenceError && err.status === 502 && err.code === 'TINFOIL_PROVIDER_ERROR',
    );

    // Non-2xx denials never fire settle or task-release.
    assert.equal(server.observedSettles.length, 0);
    assert.equal(server.observedTaskReleases.length, 0);
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('MemoryDreamService runs as category dream (inheriting into safety.check) and defers calmly on DREAM_SAFETY_CAP_REACHED and AI_PLAN_EXPIRED', async () => {
  const owner = 'did:dht:dream-metering-owner';
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const observedCategories: Array<{ source: string; category?: MeteringTaskCategory }> = [];
  let mode: 'ok' | 'dream_cap' | 'expired' = 'ok';
  const memories: BackgroundDataRecord[] = [
    {
      id: 'mem-1',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-1',
      dataCid: 'cid-1',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Likes dark roast coffee.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    {
      id: 'mem-2',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-2',
      dataCid: 'cid-2',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Prefers dark roast coffee in the morning.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
      },
    },
  ];

  const workspace = {
    coordinator: { jobs: ledger },
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async () => {
        throw new Error('unexpected run');
      },
      generate: async () => {
        observedCategories.push({ source: 'generate', category: getMeteringContext()?.category });
        if (mode === 'dream_cap') {
          throw new EntitlementError('Dream cap reached', 402, 'DREAM_SAFETY_CAP_REACHED', {
            resetsAt: '2027-01-08T00:00:00.000Z',
          });
        }
        if (mode === 'expired') {
          throw new EntitlementError('Plan expired', 402, 'AI_PLAN_EXPIRED', {
            bucket: 'private_ai',
            aiExpiresAt: '2027-01-01T00:00:00.000Z',
          });
        }
        return {
          content: JSON.stringify({
            merges: [
              { keepId: 'mem-1', mergeIds: ['mem-2'], mergedContent: 'Prefers dark roast coffee.', reason: 'dup' },
            ],
            reconciliations: [],
            archivals: [],
            conflicts: [],
          }),
          reasoningDetails: [],
          usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
          finishReason: 'stop',
          model: DEFAULT_TINFOIL_MODELS.chat,
        };
      },
    },
    capture: {
      records: async (_o: string, _m: string, path: string) => (path === 'memory' ? memories : []),
      directory: async () => [],
    },
    data: async (_o: string, req: { operation: string }) => {
      if (req.operation === 'status') return { modules: [] };
      return { committed: true, recordId: 'mem-1', dataCid: 'cid-updated' };
    },
  } as unknown as BackgroundWorkspace;

  const dreamService = new MemoryDreamService(workspace, {
    safety: {
      check: async () => {
        observedCategories.push({ source: 'safety', category: getMeteringContext()?.category });
        return {
          allowed: true,
          categories: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          model: DEFAULT_TINFOIL_MODELS.safety,
          version: 'test',
          durationMs: 1,
        };
      },
    },
  });

  const makeCtx = (jobId: string): JobExecutionContext => ({
    lease: {
      ownerDid: owner,
      job: { id: jobId, kind: 'memory.dream' } as JobExecutionContext['lease']['job'],
      token: 'tok',
      input: {},
      generation: 1,
      expiresAt: Date.now() + 60_000,
      checkpoint: undefined,
    },
    signal: new AbortController().signal,
    assertActive() {},
    checkpoint() {},
  });

  try {
    // 1. Both generate() and internal safety.check() inherit category: 'dream' via AsyncLocalStorage.
    const okOutcome = await dreamService.run({ trigger: 'manual', force: true, mode: 'auto' }, makeCtx('dream-job-1'));
    assert.equal((okOutcome.result as { status: string }).status, 'completed');
    assert.deepEqual(observedCategories, [
      { source: 'generate', category: 'dream' },
      { source: 'safety', category: 'dream' },
    ]);

    // 2. DREAM_SAFETY_CAP_REACHED -> calm skipOutcome('deferred', ...), zero dollars/credits/weekly-allowance copy.
    mode = 'dream_cap';
    const capOutcome = await dreamService.run({ trigger: 'manual', force: true }, makeCtx('dream-job-2'));
    assert.equal((capOutcome.result as { status: string }).status, 'skipped');
    assert.equal((capOutcome.result as { skipReason: string }).skipReason, 'deferred');
    const capSummary = (capOutcome.result as { summary: string }).summary;
    assert.equal(capSummary, 'Memory consolidation paused for this run; it will continue on the next scheduled run.');
    assert.doesNotMatch(capSummary, /weekly|allowance|\$\d|credits/i);

    // 3. AI_PLAN_EXPIRED -> calm skipOutcome('deferred', ...), zero dollars/credits.
    mode = 'expired';
    const expOutcome = await dreamService.run({ trigger: 'manual', force: true }, makeCtx('dream-job-3'));
    assert.equal((expOutcome.result as { status: string }).status, 'skipped');
    assert.equal((expOutcome.result as { skipReason: string }).skipReason, 'deferred');
    assert.doesNotMatch((expOutcome.result as { summary: string }).summary, /\$\d|credits/i);
  } finally {
    ledger.close();
  }
});

test('MemoryDreamService writes journal trace and records partial state when DREAM_SAFETY_CAP_REACHED or AI_PLAN_EXPIRED hits after actions were already applied', async () => {
  const owner = 'did:dht:dream-partial-trace-owner';
  let nowMs = Date.parse('2027-01-06T12:00:00.000Z');
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET, now: () => nowMs });
  const writtenTraces: Array<Record<string, unknown>> = [];
  let safetyCalls = 0;
  let scenario: 'mid_merge_cap' | 'prepass_expired' | 'complete_next' = 'mid_merge_cap';

  const makeMemories = (): BackgroundDataRecord[] => [
    {
      id: 'mem-a1',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-a1',
      dataCid: 'cid-a1',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Likes dark roast coffee.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    {
      id: 'mem-a2',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-a2',
      dataCid: 'cid-a2',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Prefers dark roast coffee in the morning.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    {
      id: 'mem-b1',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-b1',
      dataCid: 'cid-b1',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Lives in Seattle.',
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    {
      id: 'mem-b2',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-b2',
      dataCid: 'cid-b2',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Currently based in Seattle, WA.',
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    ...(scenario === 'prepass_expired'
      ? [
          {
            id: 'mem-exp',
            module: BRIAND_PROTOCOL_URI,
            path: 'memory',
            contextId: 'mem-exp',
            dataCid: 'cid-exp',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            data: {
              content: 'Out of office until Jan 2.',
              category: 'fact',
              kind: 'fact',
              status: 'confirmed',
              originClass: 'user',
              expiresAt: '2027-01-02T00:00:00.000Z',
            },
          },
        ]
      : []),
  ];

  const workspace = {
    coordinator: { jobs: ledger },
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async () => {
        throw new Error('unused');
      },
      generate: async () => {
        if (scenario === 'prepass_expired') {
          throw new EntitlementError('Plan expired', 402, 'AI_PLAN_EXPIRED', {
            bucket: 'private_ai',
            aiExpiresAt: '2027-01-06T00:00:00.000Z',
          });
        }
        return {
          content: JSON.stringify({
            merges:
              scenario === 'mid_merge_cap'
                ? [
                    {
                      keepId: 'mem-a1',
                      mergeIds: ['mem-a2'],
                      mergedContent: 'Prefers dark roast coffee.',
                      reason: 'dup-1',
                    },
                    { keepId: 'mem-b1', mergeIds: ['mem-b2'], mergedContent: 'Lives in Seattle, WA.', reason: 'dup-2' },
                  ]
                : [],
            reconciliations: [],
            archivals: [],
            conflicts: [],
          }),
          reasoningDetails: [],
          usage: { promptTokens: 120, completionTokens: 40, totalTokens: 160 },
          finishReason: 'stop',
          model: DEFAULT_TINFOIL_MODELS.chat,
        };
      },
    },
    capture: {
      records: async (_o: string, _m: string, path: string) => (path === 'memory' ? makeMemories() : []),
      directory: async () => [],
      upsertModule: async (_o: string, _m: string, path: string, _recordId: string, data: Record<string, unknown>) => {
        if (path === 'trace') {
          writtenTraces.push(data);
        }
        return `trace-${writtenTraces.length}`;
      },
    },
    data: async (
      _o: string,
      req: { operation: string; path?: string; recordId?: string; data?: Record<string, unknown> },
    ) => {
      if (req.operation === 'status') return { modules: [] };
      return { committed: true, recordId: req.recordId ?? 'mem-new', dataCid: 'cid-updated' };
    },
  } as unknown as BackgroundWorkspace;

  const dreamService = new MemoryDreamService(workspace, {
    now: () => nowMs,
    safety: {
      check: async () => {
        safetyCalls += 1;
        if (scenario === 'mid_merge_cap' && safetyCalls === 2) {
          throw new EntitlementError(
            'Memory consolidation paused for this run; it will continue on the next scheduled run.',
            402,
            'DREAM_SAFETY_CAP_REACHED',
          );
        }
        return {
          allowed: true,
          categories: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          model: DEFAULT_TINFOIL_MODELS.safety,
          version: 'test',
          durationMs: 1,
        };
      },
    },
  });

  const makeCtx = (jobId: string): JobExecutionContext => ({
    lease: {
      ownerDid: owner,
      job: { id: jobId, kind: 'memory.dream' } as JobExecutionContext['lease']['job'],
      token: 'tok',
      input: {},
      generation: 1,
      expiresAt: nowMs + 60_000,
      checkpoint: undefined,
    },
    signal: new AbortController().signal,
    assertActive() {},
    checkpoint() {},
  });

  try {
    // 1. Mid-reconciliation DREAM_SAFETY_CAP_REACHED after merge #1 was applied -> writes journal trace & records partial run state!
    ledger.recordOwnerActivity(owner, nowMs - 60_000);
    const partialCap = await dreamService.run({ trigger: 'schedule', mode: 'auto' }, makeCtx('dream-partial-cap'));
    const partialCapResult = partialCap.result as {
      status: string;
      skipReason: string;
      appliedCount: number;
      summary: string;
      traceId: string;
    };
    assert.equal(partialCapResult.status, 'skipped');
    assert.equal(partialCapResult.skipReason, 'deferred');
    assert.equal(partialCapResult.appliedCount, 1);
    assert.equal(partialCapResult.traceId, 'dream-partial-cap');
    assert.match(partialCapResult.summary, /1 update applied before pausing/i);
    assert.doesNotMatch(partialCapResult.summary, /weekly|allowance|\$\d|credits/i);
    assert.equal(writtenTraces.length, 1, 'partial dream run must still write a journal trace');
    assert.equal(writtenTraces[0]!.traceId, 'dream-partial-cap');
    assert.equal(writtenTraces[0]!.status, 'skipped');
    assert.equal(writtenTraces[0]!.skipReason, 'deferred');
    assert.equal(writtenTraces[0]!.model, DEFAULT_TINFOIL_MODELS.chat);
    assert.equal((writtenTraces[0]!.actions as Array<{ type: string; applied: boolean }>).length, 1);
    assert.equal((writtenTraces[0]!.actions as Array<{ type: string; applied: boolean }>)[0]!.type, 'merged');
    const activityAfterPartial = ledger.getOwnerActivity(owner);
    assert.equal(activityAfterPartial.dreamMeta?.lastTraceId, 'dream-partial-cap');
    assert.equal(activityAfterPartial.dreamMeta?.lastStatus, 'skipped');
    assert.match(activityAfterPartial.dreamMeta?.lastSummary ?? '', /1 update applied before pausing/i);

    // 2. Subsequent scheduled run without new user activity is NOT blocked by no_new_activity because prior run deferred partway through!
    scenario = 'complete_next';
    nowMs += 12 * 60 * 60 * 1000;
    const resumed = await dreamService.run(
      { trigger: 'schedule', mode: 'auto' },
      makeCtx('dream-resumed-after-partial'),
    );
    assert.equal((resumed.result as { status: string }).status, 'completed');

    // 3. Deterministic pre-pass archives an expired memory, then AI_PLAN_EXPIRED hits on generate() -> still writes journal trace!
    scenario = 'prepass_expired';
    nowMs += 60_000;
    const partialExp = await dreamService.run(
      { trigger: 'manual', force: true, mode: 'auto' },
      makeCtx('dream-partial-expired'),
    );
    const partialExpResult = partialExp.result as {
      status: string;
      skipReason: string;
      appliedCount: number;
      summary: string;
    };
    assert.equal(partialExpResult.status, 'skipped');
    assert.equal(partialExpResult.skipReason, 'deferred');
    assert.equal(partialExpResult.appliedCount, 1);
    assert.doesNotMatch(partialExpResult.summary, /\$\d|credits/i);
    const expTrace = writtenTraces.at(-1)!;
    assert.equal(expTrace.traceId, 'dream-partial-expired');
    assert.equal(expTrace.status, 'skipped');
    assert.equal(expTrace.skipReason, 'deferred');
    assert.equal(
      (expTrace.actions as Array<{ type: string; memoryId?: string; applied: boolean }>)[0]!.type,
      'archived',
    );
    assert.equal(
      (expTrace.actions as Array<{ type: string; memoryId?: string; applied: boolean }>)[0]!.memoryId,
      'mem-exp',
    );
    assert.equal(ledger.getOwnerActivity(owner).dreamMeta?.lastTraceId, 'dream-partial-expired');
    assert.equal(ledger.getOwnerActivity(owner).dreamMeta?.lastStatus, 'skipped');
  } finally {
    ledger.close();
  }
});

test('MemoryDreamService writes partial journal trace and rethrows when DAILY_SPEND_CAP_EXCEEDED, SESSION_SPEND_CAP_EXCEEDED, or a generic network error interrupts mid-run after a merge', async () => {
  const owner = 'did:dht:dream-partial-error-owner';
  let nowMs = Date.parse('2027-01-06T12:00:00.000Z');
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET, now: () => nowMs });
  const writtenTraces: Array<Record<string, unknown>> = [];
  let safetyCalls = 0;
  let commitCalls = 0;
  let scenario: 'daily_cap' | 'session_cap' | 'network_error' | 'retry_complete' | 'fail_before_mutation' = 'daily_cap';

  const makeMemories = (): BackgroundDataRecord[] => [
    {
      id: 'mem-a1',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-a1',
      dataCid: 'cid-a1',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Likes dark roast coffee.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    {
      id: 'mem-a2',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-a2',
      dataCid: 'cid-a2',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Prefers dark roast coffee in the morning.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    {
      id: 'mem-b1',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-b1',
      dataCid: 'cid-b1',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Lives in Seattle.',
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
      },
    },
    {
      id: 'mem-b2',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      contextId: 'mem-b2',
      dataCid: 'cid-b2',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      data: {
        content: 'Currently based in Seattle, WA.',
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
      },
    },
  ];

  const workspace = {
    coordinator: { jobs: ledger },
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async () => {
        throw new Error('unused');
      },
      generate: async () => {
        if (scenario === 'fail_before_mutation') {
          throw new EntitlementError(
            'Daily usage limit reached. Please try again later.',
            429,
            'DAILY_SPEND_CAP_EXCEEDED',
          );
        }
        return {
          content: JSON.stringify({
            merges:
              scenario === 'retry_complete'
                ? [{ keepId: 'mem-b1', mergeIds: ['mem-b2'], mergedContent: 'Lives in Seattle, WA.', reason: 'dup-2' }]
                : [
                    {
                      keepId: 'mem-a1',
                      mergeIds: ['mem-a2'],
                      mergedContent: 'Prefers dark roast coffee.',
                      reason: 'dup-1',
                    },
                    {
                      keepId: 'mem-b1',
                      mergeIds: ['mem-b2'],
                      mergedContent: 'Lives in Seattle, WA.',
                      reason: 'dup-2',
                    },
                  ],
            reconciliations: [],
            archivals: [],
            conflicts: [],
          }),
          reasoningDetails: [],
          usage: { promptTokens: 120, completionTokens: 40, totalTokens: 160 },
          finishReason: 'stop',
          model: DEFAULT_TINFOIL_MODELS.chat,
        };
      },
    },
    capture: {
      records: async (_o: string, _m: string, path: string) => (path === 'memory' ? makeMemories() : []),
      directory: async () => [],
      upsertModule: async (_o: string, _m: string, path: string, _recordId: string, data: Record<string, unknown>) => {
        if (path === 'trace') writtenTraces.push(data);
        return `trace-${writtenTraces.length}`;
      },
    },
    data: async (
      _o: string,
      req: { operation: string; path?: string; recordId?: string; data?: Record<string, unknown> },
    ) => {
      if (req.operation === 'status') return { modules: [] };
      commitCalls += 1;
      // Merge #1 commits 2 writes (update keep + archive dup); fail on merge #2's first write in network_error scenario.
      if (scenario === 'network_error' && commitCalls === 3) {
        throw new Error('ECONNRESET upstream DWN socket closed');
      }
      return { committed: true, recordId: req.recordId ?? 'mem-new', dataCid: 'cid-updated' };
    },
  } as unknown as BackgroundWorkspace;

  const dreamService = new MemoryDreamService(workspace, {
    now: () => nowMs,
    safety: {
      check: async () => {
        safetyCalls += 1;
        if (scenario === 'daily_cap' && safetyCalls === 2) {
          throw new EntitlementError(
            'Daily usage limit reached. Please try again later.',
            429,
            'DAILY_SPEND_CAP_EXCEEDED',
          );
        }
        if (scenario === 'session_cap' && safetyCalls === 2) {
          throw new EntitlementError(
            'Session usage limit reached. Start a new session to continue.',
            429,
            'SESSION_SPEND_CAP_EXCEEDED',
          );
        }
        return {
          allowed: true,
          categories: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          model: DEFAULT_TINFOIL_MODELS.safety,
          version: 'test',
          durationMs: 1,
        };
      },
    },
  });

  const makeCtx = (jobId: string, attempts = 1): JobExecutionContext => ({
    lease: {
      ownerDid: owner,
      job: { id: jobId, kind: 'memory.dream', attempts, maxAttempts: 3 } as JobExecutionContext['lease']['job'],
      token: 'tok',
      input: {},
      generation: 1,
      expiresAt: nowMs + 60_000,
      checkpoint: undefined,
    },
    signal: new AbortController().signal,
    assertActive() {},
    checkpoint() {},
  });

  try {
    // 1. DAILY_SPEND_CAP_EXCEEDED mid-run after merge #1 -> writes partial failed journal trace AND rethrows!
    ledger.recordOwnerActivity(owner, nowMs - 60_000);
    await assert.rejects(
      () => dreamService.run({ trigger: 'schedule', mode: 'auto' }, makeCtx('dream-daily-cap')),
      err => err instanceof EntitlementError && err.code === 'DAILY_SPEND_CAP_EXCEEDED',
    );
    assert.equal(writtenTraces.length, 1, 'DAILY_SPEND_CAP_EXCEEDED after merge #1 must write partial journal trace');
    const dailyTrace = writtenTraces[0]!;
    assert.equal(dailyTrace.traceId, 'dream-daily-cap');
    assert.equal(dailyTrace.status, 'failed');
    assert.equal((dailyTrace.error as { code?: string })?.code, 'DAILY_SPEND_CAP_EXCEEDED');
    assert.match(String(dailyTrace.summary), /1 update applied before stopping/i);
    assert.doesNotMatch(String(dailyTrace.summary), /\$\d|credits/i);
    const dailyActions = dailyTrace.actions as Array<{
      type: string;
      memoryId?: string;
      supersededMemoryIds?: string[];
      applied: boolean;
    }>;
    assert.equal(dailyActions.length, 1);
    assert.equal(dailyActions[0]!.type, 'merged');
    assert.equal(dailyActions[0]!.applied, true);
    assert.equal(dailyActions[0]!.memoryId, 'mem-a1');
    assert.deepEqual(dailyActions[0]!.supersededMemoryIds, ['mem-a2']);
    const afterDaily = ledger.getOwnerActivity(owner);
    assert.equal(afterDaily.dreamMeta?.lastTraceId, 'dream-daily-cap');
    assert.equal(afterDaily.dreamMeta?.lastStatus, 'failed');

    // 2. SESSION_SPEND_CAP_EXCEEDED mid-run after merge #1 -> writes partial failed journal trace AND rethrows!
    scenario = 'session_cap';
    safetyCalls = 0;
    commitCalls = 0;
    nowMs += 60_000;
    await assert.rejects(
      () => dreamService.run({ trigger: 'manual', force: true, mode: 'auto' }, makeCtx('dream-session-cap')),
      err => err instanceof EntitlementError && err.code === 'SESSION_SPEND_CAP_EXCEEDED',
    );
    assert.equal(writtenTraces.length, 2);
    const sessionTrace = writtenTraces[1]!;
    assert.equal(sessionTrace.traceId, 'dream-session-cap');
    assert.equal(sessionTrace.status, 'failed');
    assert.equal((sessionTrace.error as { code?: string })?.code, 'SESSION_SPEND_CAP_EXCEEDED');
    assert.equal((sessionTrace.actions as Array<unknown>).length, 1);

    // 3. Generic network error during merge #2 write after merge #1 succeeded -> writes partial journal trace
    //    without leaking raw exception text, and rethrows original error; retry attempt 2 is NOT skipped and
    //    uses an attempt-scoped traceId so attempt 1's partial trace is preserved!
    scenario = 'network_error';
    safetyCalls = 0;
    commitCalls = 0;
    nowMs += 60_000;
    await assert.rejects(
      () => dreamService.run({ trigger: 'schedule', mode: 'auto' }, makeCtx('dream-net-err', 1)),
      err => err instanceof Error && err.message === 'ECONNRESET upstream DWN socket closed',
    );
    assert.equal(writtenTraces.length, 3, 'generic network error after merge #1 must write partial journal trace');
    const netTrace = writtenTraces[2]!;
    assert.equal(netTrace.traceId, 'dream-net-err');
    assert.equal(netTrace.status, 'failed');
    assert.equal((netTrace.actions as Array<{ type: string; applied: boolean }>).length, 1);
    assert.equal((netTrace.actions as Array<{ type: string; applied: boolean }>)[0]!.type, 'merged');
    assert.match(String(netTrace.summary), /1 update applied before stopping/i);
    assert.doesNotMatch(String(netTrace.summary), /ECONNRESET|socket closed/i);
    assert.doesNotMatch(String((netTrace.error as { message?: string })?.message ?? ''), /ECONNRESET|socket closed/i);
    assert.equal(ledger.getOwnerActivity(owner).dreamMeta?.lastStatus, 'failed');

    // Attempt 2 on the same scheduled job without new user activity must proceed and preserve attempt 1's trace!
    scenario = 'retry_complete';
    safetyCalls = 0;
    commitCalls = 0;
    nowMs += 5_000;
    const retryOutcome = await dreamService.run({ trigger: 'schedule', mode: 'auto' }, makeCtx('dream-net-err', 2));
    assert.equal((retryOutcome.result as { status: string }).status, 'completed');
    assert.equal(writtenTraces.length, 4);
    assert.equal(writtenTraces[3]!.traceId, 'dream-net-err:attempt-2');
    assert.equal(writtenTraces[3]!.status, 'completed');
    assert.equal(ledger.getOwnerActivity(owner).dreamMeta?.lastTraceId, 'dream-net-err:attempt-2');
    assert.equal(ledger.getOwnerActivity(owner).dreamMeta?.lastStatus, 'completed');

    // 4. Error BEFORE any memory mutation -> rethrows without writing an empty partial trace.
    scenario = 'fail_before_mutation';
    const traceCountBefore = writtenTraces.length;
    await assert.rejects(
      () => dreamService.run({ trigger: 'manual', force: true, mode: 'auto' }, makeCtx('dream-no-mutation')),
      err => err instanceof EntitlementError && err.code === 'DAILY_SPEND_CAP_EXCEEDED',
    );
    assert.equal(
      writtenTraces.length,
      traceCountBefore,
      'no journal trace should be written when zero mutations occurred',
    );
  } finally {
    ledger.close();
  }
});

test('RoutineService pauses at 90% reserve, reschedules nextRunAt >= resetsAt preserving cadence/tz/Dreaming wakes, tags scheduled capture followups as routine, and runs manual Run now as interactive', async () => {
  // Unit-check computeFirstRoutineRunAtOrAfterMs across daily, weekdays, weekly, and hourly.
  // Exact match at targetMs (Fri 08:00 America/New_York = 13:00 UTC in January EST)
  const fri8amEstMs = Date.parse('2027-01-08T13:00:00.000Z');
  assert.equal(
    computeFirstRoutineRunAtOrAfterMs({
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'America/New_York',
      targetMs: fri8amEstMs,
      nowMs: Date.parse('2027-01-06T13:00:00.000Z'),
    }),
    fri8amEstMs,
  );
  // Weekdays: reset on Saturday -> jumps cleanly to Monday 08:00 EST (2027-01-11T13:00:00Z)
  assert.equal(
    computeFirstRoutineRunAtOrAfterMs({
      cadence: 'weekdays',
      hourLocal: 8,
      timeZone: 'America/New_York',
      targetMs: Date.parse('2027-01-09T15:00:00.000Z'),
      nowMs: Date.parse('2027-01-08T13:00:00.000Z'),
    }),
    Date.parse('2027-01-11T13:00:00.000Z'),
  );

  // Full workspace integration test: scheduled routine + capture.records followup + 90% pause + manual Run now + AI_PLAN_EXPIRED.
  const nowMs = Date.parse('2027-01-06T13:00:00.000Z'); // Wed 08:00 EST
  const resetsAt = '2027-01-08T14:00:00.000Z'; // Fri 09:00 EST -> next daily 08:00 EST occurrence is Sat 2027-01-09T13:00:00Z
  const expectedRescheduledIso = '2027-01-09T13:00:00.000Z';

  let inferenceBehavior: 'ok_with_proposal' | 'reserve_90' | 'expired' = 'reserve_90';
  const seenRunCategories: MeteringTaskCategory[] = [];
  const seenCaptureSafetyCategories: MeteringTaskCategory[] = [];
  const watchlistModule = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.id === 'stock-watchlists')!.definition.module;

  const env = await createWorkspaceTestEnv({
    prefix: 'routine-metering',
    now: () => nowMs,
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async () => {
        const cat = getMeteringContext()?.category;
        if (cat) seenRunCategories.push(cat);
        if (inferenceBehavior === 'reserve_90' && cat === 'routine') {
          throw new EntitlementError('Background reserve reached', 402, 'BACKGROUND_RESERVE_REACHED', {
            bucket: 'private_ai',
            resetsAt,
          });
        }
        if (inferenceBehavior === 'expired') {
          throw new EntitlementError('Plan expired', 402, 'AI_PLAN_EXPIRED', {
            bucket: 'private_ai',
            aiExpiresAt: '2027-01-06T00:00:00.000Z',
          });
        }
        return {
          content: JSON.stringify({
            triggered: true,
            headline: 'Morning update',
            summary: 'One watchlist item found.',
            markdown: 'Morning briefing body.',
            proposedRecords: [
              {
                module: watchlistModule,
                path: 'watchlist',
                data: { name: 'Budget Watch' },
              },
            ],
          }),
          reasoningDetails: [],
          usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
          model: DEFAULT_TINFOIL_MODELS.chat,
          durationMs: 10,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          sources: [],
        };
      },
      generate: async () => {
        throw new Error('unused');
      },
    },
    workspace: {
      safety: {
        check: async () => {
          const cat = getMeteringContext()?.category;
          if (cat) seenCaptureSafetyCategories.push(cat);
          return {
            allowed: true,
            categories: [],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            model: DEFAULT_TINFOIL_MODELS.safety,
            version: 'test',
            durationMs: 1,
          };
        },
      },
    },
  });

  try {
    env.workspace.start();
    // Create an earlier Dreaming schedule to prove routine pause never delays Dreaming!
    const dreamSchedule = env.workspace.memoryDream.ensureDefaultSchedule(env.owner);
    const dreamNextRunBefore = dreamSchedule.nextRunAt;

    const routine = env.workspace.routines.create(env.owner, {
      name: 'Morning Brief',
      kind: 'briefing',
      prompt: 'Summarize my day.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'America/New_York',
      stageReviews: true,
    });

    // 1. Scheduled routine at 90% -> runs as 'routine', hits BACKGROUND_RESERVE_REACHED,
    // sets status 'paused_limit', reschedules nextRunAt to first 08:00 EST >= resetsAt, preserves Dreaming schedule!
    const schedJob1 = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'sched-90-1',
      { channel: 'system', actorId: env.owner },
    );
    const done1 = await env.untilJob(schedJob1.id, 'succeeded');
    assert.equal((done1.result as { reason?: string }).reason, 'paused_limit');
    assert.equal(seenRunCategories.at(-1), 'routine');

    const listed1 = env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!;
    assert.equal(listed1.lastStatus, 'paused_limit');
    assert.equal(listed1.nextRunAt, expectedRescheduledIso);
    assert.ok(Date.parse(listed1.nextRunAt!) >= Date.parse(resetsAt));
    // Earlier Dreaming schedule is completely untouched!
    const dreamAfter = env.ledger.listSchedules(env.owner).find(s => s.id === dreamScheduleId(env.owner))!;
    assert.equal(dreamAfter.nextRunAt, dreamNextRunBefore);

    // 2. Manual "Run now" while STILL at 95% (routine reserve blocked) -> runs as 'interactive' and SUCCEEDS!
    const manualJob = env.workspace.routines.runNow(env.owner, routine.id, 'manual-95-1');
    const doneManual = await env.untilJob(manualJob.id, 'succeeded');
    assert.equal((doneManual.result as { routineId?: string }).routineId, routine.id);
    assert.equal(seenRunCategories.at(-1), 'interactive');
    assert.equal(
      env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!.lastStatus,
      'succeeded',
    );

    // 3. Scheduled routine succeeding with staged review spawns capture.records followup running as 'routine'!
    inferenceBehavior = 'ok_with_proposal';
    seenCaptureSafetyCategories.length = 0;
    const schedJob2 = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'sched-ok-followup-1',
      { channel: 'system', actorId: env.owner },
    );
    await env.untilJob(schedJob2.id, 'succeeded');
    const captureJobs = env.ledger
      .list(env.owner, { kind: 'capture.records' })
      .filter(j => j.title === 'Review from Morning Brief');
    assert.ok(captureJobs.length >= 1);
    const latestCapture = captureJobs[0]!;
    await env.untilJob(latestCapture.id, 'waiting_review');
    // Verify capture followup carried meteringCategory: 'routine' and ran safety checks under 'routine'!
    const captureInput = env.ledger.input(env.owner, latestCapture.id) as { meteringCategory?: string };
    assert.equal(captureInput.meteringCategory, 'routine');
    assert.ok(
      seenCaptureSafetyCategories.includes('routine'),
      `expected scheduled routine capture followup to run safety checks under category 'routine', got ${JSON.stringify(seenCaptureSafetyCategories)}`,
    );

    // 4. Scheduled routine on AI_PLAN_EXPIRED -> sets status 'paused_expired'.
    inferenceBehavior = 'expired';
    const schedJob3 = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'sched-expired-1',
      { channel: 'system', actorId: env.owner },
    );
    const doneExp = await env.untilJob(schedJob3.id, 'succeeded');
    assert.equal((doneExp.result as { reason?: string }).reason, 'paused_expired');
    assert.equal(
      env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!.lastStatus,
      'paused_expired',
    );
  } finally {
    env.workspace.dispose();
    await env.cleanup();
  }
});

test('RoutineService treats BACKGROUND_HOLD_BUSY (429) as a short retryable error without pausing until next week, unlike BACKGROUND_RESERVE_REACHED', async () => {
  let nowMs = Date.parse('2027-01-06T13:00:00.000Z'); // Wed 08:00 EST
  const expectedTomorrowIso = '2027-01-07T13:00:00.000Z'; // Thu 08:00 EST
  const nextWeekResetsAt = '2027-01-08T14:00:00.000Z'; // Fri 09:00 EST -> Sat 08:00 EST
  const expectedNextWeekIso = '2027-01-09T13:00:00.000Z';

  let mode: 'hold_busy_once' | 'reserve_90' = 'hold_busy_once';
  let attempts = 0;

  const env = await createWorkspaceTestEnv({
    prefix: 'routine-hold-busy',
    now: () => nowMs,
    workspace: { now: () => nowMs },
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async () => {
        attempts += 1;
        if (mode === 'hold_busy_once' && attempts === 1) {
          throw new EntitlementError(
            'Private AI is briefly busy finishing another request. This routine will retry shortly.',
            429,
            'BACKGROUND_HOLD_BUSY',
          );
        }
        if (mode === 'reserve_90') {
          throw new EntitlementError(
            'Background routines are paused until your weekly Private AI allowance resets.',
            402,
            'BACKGROUND_RESERVE_REACHED',
            { bucket: 'private_ai', resetsAt: nextWeekResetsAt },
          );
        }
        return {
          content: JSON.stringify({
            triggered: true,
            headline: 'Morning update after hold cleared',
            summary: 'Hold cleared cleanly.',
            markdown: 'Routine succeeded on short retry.',
          }),
          reasoningDetails: [],
          usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
          model: DEFAULT_TINFOIL_MODELS.chat,
          durationMs: 5,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          sources: [],
        };
      },
      generate: async () => {
        throw new Error('unused');
      },
    },
  });

  try {
    env.workspace.start();
    const routine = env.workspace.routines.create(env.owner, {
      name: 'Hold Busy Brief',
      kind: 'briefing',
      prompt: 'Summarize my open tasks.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'America/New_York',
    });
    assert.equal(routine.nextRunAt, expectedTomorrowIso);

    // 1. Attempt 1 hits 429 BACKGROUND_HOLD_BUSY (no resetsAt) -> job queues for short retry (15s),
    // routine is NOT marked paused_limit and nextRunAt stays tomorrow (NOT pushed to next week!).
    const busyJob = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'sched-hold-busy-1',
      { channel: 'system', actorId: env.owner },
    );
    const deadline = Date.now() + 5_000;
    let retrying = env.ledger.get(env.owner, busyJob.id);
    while (retrying.stage !== 'retrying' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      retrying = env.ledger.get(env.owner, busyJob.id);
    }
    assert.equal(retrying.status, 'queued');
    assert.equal(retrying.stage, 'retrying');
    assert.equal(retrying.attempts, 1);
    assert.equal(retrying.error?.code, 'BACKGROUND_HOLD_BUSY');
    assert.equal(retrying.error?.retryable, true);
    assert.equal(Date.parse(retrying.nextAttemptAt), nowMs + BACKGROUND_HOLD_BUSY_RETRY_DELAY_MS);

    const afterBusyRoutine = env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!;
    assert.notEqual(afterBusyRoutine.lastStatus, 'paused_limit');
    assert.equal(afterBusyRoutine.nextRunAt, expectedTomorrowIso);

    // 2. Advance clock past short retry delay -> attempt 2 succeeds cleanly!
    nowMs += BACKGROUND_HOLD_BUSY_RETRY_DELAY_MS;
    env.runner.tick();
    const succeeded = await env.untilJob(busyJob.id, 'succeeded');
    assert.equal((succeeded.result as { routineId?: string }).routineId, routine.id);
    assert.equal(attempts, 2);
    const afterRetryRoutine = env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!;
    assert.equal(afterRetryRoutine.lastStatus, 'succeeded');
    assert.equal(afterRetryRoutine.nextRunAt, expectedTomorrowIso);

    // 3. Contrast: settled usage over 90% -> 402 BACKGROUND_RESERVE_REACHED pauses & reschedules >= resetsAt!
    mode = 'reserve_90';
    const pausedJob = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'sched-reserve-90-contrast',
      { channel: 'system', actorId: env.owner },
    );
    const pausedDone = await env.untilJob(pausedJob.id, 'succeeded');
    assert.equal((pausedDone.result as { reason?: string }).reason, 'paused_limit');
    const pausedRoutine = env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!;
    assert.equal(pausedRoutine.lastStatus, 'paused_limit');
    assert.equal(pausedRoutine.nextRunAt, expectedNextWeekIso);
  } finally {
    env.workspace.dispose();
    await env.cleanup();
  }
});

test('RoutineService retries BACKGROUND_HOLD_BUSY progressively across the ~10-minute hold window and records failed routine status with truthful terminal copy on exhaustion', async () => {
  const totalRetryWindowMs = BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
  assert.ok(
    totalRetryWindowMs >= 10 * 60_000,
    `expected BACKGROUND_HOLD_BUSY retry window >= 10m, got ${totalRetryWindowMs}ms`,
  );

  let nowMs = Date.parse('2027-01-06T13:00:00.000Z'); // Wed 08:00 EST
  const expectedTomorrowIso = '2027-01-07T13:00:00.000Z'; // Thu 08:00 EST
  let busyAttempts = 0;
  let succeedOnAttempt = Number.POSITIVE_INFINITY;

  const env = await createWorkspaceTestEnv({
    prefix: 'routine-hold-busy-window',
    now: () => nowMs,
    workspace: {
      now: () => nowMs,
    },
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async () => {
        busyAttempts += 1;
        if (busyAttempts < succeedOnAttempt) {
          throw new EntitlementError(
            'Private AI is briefly busy finishing another request. This routine will retry shortly.',
            429,
            'BACKGROUND_HOLD_BUSY',
          );
        }
        return {
          content: JSON.stringify({
            triggered: true,
            headline: 'Recovered after long hold',
            summary: 'Hold cleared after several minutes.',
            markdown: 'Routine succeeded after extended retry window.',
          }),
          reasoningDetails: [],
          usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
          model: DEFAULT_TINFOIL_MODELS.chat,
          durationMs: 5,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          sources: [],
        };
      },
      generate: async () => {
        throw new Error('unused');
      },
    },
  });

  const waitForJobState = async (
    jobId: string,
    predicate: (job: ReturnType<typeof env.ledger.get>) => boolean,
    label: string,
  ) => {
    const deadline = Date.now() + 5_000;
    let job = env.ledger.get(env.owner, jobId);
    while (!predicate(job) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      job = env.ledger.get(env.owner, jobId);
    }
    assert.ok(predicate(job), `timed out waiting for ${label}: ${JSON.stringify(job)}`);
    return job;
  };

  try {
    env.workspace.start();
    const routine = env.workspace.routines.create(env.owner, {
      name: 'Extended Hold Busy Brief',
      kind: 'briefing',
      prompt: 'Summarize my open tasks.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'America/New_York',
    });

    // 1. Persistently busy across all 7 attempts (6 progressive retries spanning 10m 45s) ->
    //    verifies each progressive delay AND terminal failure updates routine status + truthful copy!
    const exhaustedJob = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'sched-hold-busy-exhausted',
      { channel: 'system', actorId: env.owner },
    );

    for (let i = 0; i < BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS.length; i += 1) {
      const attemptNum = i + 1;
      const expectedDelay = BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS[i]!;
      const retrying = await waitForJobState(
        exhaustedJob.id,
        j => j.status === 'queued' && j.stage === 'retrying' && j.attempts === attemptNum,
        `retry attempt ${attemptNum}`,
      );
      assert.equal(retrying.maxAttempts, 3 + attemptNum);
      assert.equal(retrying.error?.code, 'BACKGROUND_HOLD_BUSY');
      assert.equal(retrying.error?.retryable, true);
      assert.equal(Date.parse(retrying.nextAttemptAt), nowMs + expectedDelay);

      const midRoutine = env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!;
      assert.equal(
        midRoutine.lastStatus,
        undefined,
        `attempt ${attemptNum} should not mark routine failed prematurely`,
      );
      assert.equal(midRoutine.nextRunAt, expectedTomorrowIso);

      nowMs += expectedDelay;
      env.runner.tick();
    }

    // Attempt 7 exhausts the retry budget -> fails terminally, records routine status, and replaces "retry shortly"!
    const failedJob = await waitForJobState(exhaustedJob.id, j => j.status === 'failed', 'terminal exhaustion');
    assert.equal(failedJob.stage, 'failed');
    assert.equal(failedJob.attempts, BACKGROUND_HOLD_BUSY_MAX_ATTEMPTS);
    assert.equal(failedJob.maxAttempts, 3 + BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS.length);
    assert.equal(failedJob.error?.code, 'BACKGROUND_HOLD_BUSY');
    assert.equal(failedJob.error?.message, BACKGROUND_HOLD_BUSY_TERMINAL_SCHEDULED_MESSAGE);
    assert.doesNotMatch(failedJob.error?.message ?? '', /retry shortly/i);
    assert.equal(busyAttempts, BACKGROUND_HOLD_BUSY_MAX_ATTEMPTS);

    const exhaustedRoutine = env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!;
    assert.equal(exhaustedRoutine.lastStatus, 'failed');
    assert.equal(exhaustedRoutine.lastSummary, BACKGROUND_HOLD_BUSY_TERMINAL_SCHEDULED_MESSAGE);
    assert.equal(exhaustedRoutine.lastRunAt, new Date(nowMs).toISOString());
    assert.doesNotMatch(exhaustedRoutine.lastSummary ?? '', /retry shortly/i);
    assert.equal(exhaustedRoutine.nextRunAt, expectedTomorrowIso);

    // 2. Routine whose busy hold clears on attempt 5 (~3m 45s in) succeeds instead of being dropped after 30s!
    busyAttempts = 0;
    succeedOnAttempt = 5;
    const recoveredJob = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'sched-hold-busy-recovered-5',
      { channel: 'system', actorId: env.owner },
    );
    for (let i = 0; i < 4; i += 1) {
      const attemptNum = i + 1;
      await waitForJobState(
        recoveredJob.id,
        j => j.status === 'queued' && j.stage === 'retrying' && j.attempts === attemptNum,
        `recovery retry attempt ${attemptNum}`,
      );
      nowMs += BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS[i]!;
      env.runner.tick();
    }
    const recoveredDone = await env.untilJob(recoveredJob.id, 'succeeded');
    assert.equal((recoveredDone.result as { routineId?: string }).routineId, routine.id);
    assert.equal(busyAttempts, 5);
    const recoveredRoutine = env.workspace.routines.list(env.owner).routines.find(r => r.id === routine.id)!;
    assert.equal(recoveredRoutine.lastStatus, 'succeeded');

    // 3. Generic wrapped handler (`registerWrappedJobHandler` in workspace/handlers.ts) also retries progressively
    //    and replaces "retry shortly" with truthful task copy on terminal exhaustion!
    env.workspace.register('memory.propose', async () => {
      throw new EntitlementError(
        'Private AI is briefly busy finishing another request. This routine will retry shortly.',
        429,
        'BACKGROUND_HOLD_BUSY',
      );
    });
    const wrappedJob = env.workspace.submit(
      env.owner,
      'memory.propose',
      { source: 'site', text: 'Hold busy wrapped task' },
      'wrapped-hold-busy-exhausted',
      { channel: 'system', actorId: env.owner },
    );
    for (let i = 0; i < BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS.length; i += 1) {
      const attemptNum = i + 1;
      const retrying = await waitForJobState(
        wrappedJob.id,
        j => j.status === 'queued' && j.stage === 'retrying' && j.attempts === attemptNum,
        `wrapped retry attempt ${attemptNum}`,
      );
      assert.equal(retrying.maxAttempts, 3 + attemptNum);
      assert.equal(Date.parse(retrying.nextAttemptAt), nowMs + BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS[i]!);
      nowMs += BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS[i]!;
      env.runner.tick();
    }
    const failedWrapped = await waitForJobState(
      wrappedJob.id,
      j => j.status === 'failed',
      'wrapped terminal exhaustion',
    );
    assert.equal(failedWrapped.attempts, BACKGROUND_HOLD_BUSY_MAX_ATTEMPTS);
    assert.equal(failedWrapped.maxAttempts, 3 + BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS.length);
    assert.equal(failedWrapped.error?.code, 'BACKGROUND_HOLD_BUSY');
    assert.equal(failedWrapped.error?.message, BACKGROUND_HOLD_BUSY_TERMINAL_TASK_MESSAGE);
    assert.doesNotMatch(failedWrapped.error?.message ?? '', /retry shortly/i);
  } finally {
    env.workspace.dispose();
    await env.cleanup();
  }
});

test('BACKGROUND_HOLD_BUSY grants strictly +1 replacement attempt per refusal so mixed ordinary failures still exhaust after 3 ordinary attempts and maxAttempts=1 jobs never retry', async () => {
  let nowMs = Date.parse('2027-01-06T13:00:00.000Z');
  let routineCalls = 0;
  let ordinaryRoutineCalls = 0;
  let routineMode: 'hold_then_ordinary' | 'always_hold' = 'hold_then_ordinary';

  const env = await createWorkspaceTestEnv({
    prefix: 'hold-busy-mixed-budget',
    now: () => nowMs,
    workspace: { now: () => nowMs },
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async () => {
        routineCalls += 1;
        if (routineMode === 'always_hold' || routineCalls === 1) {
          throw new EntitlementError(
            'Private AI is briefly busy finishing another request. This routine will retry shortly.',
            429,
            'BACKGROUND_HOLD_BUSY',
          );
        }
        ordinaryRoutineCalls += 1;
        throw new InferenceError('Upstream provider error', 502, 'TINFOIL_PROVIDER_ERROR');
      },
      generate: async () => {
        throw new Error('unused');
      },
    },
  });

  const waitForJobState = async (
    jobId: string,
    predicate: (job: ReturnType<typeof env.ledger.get>) => boolean,
    label: string,
  ) => {
    const deadline = Date.now() + 5_000;
    let job = env.ledger.get(env.owner, jobId);
    while (!predicate(job) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      job = env.ledger.get(env.owner, jobId);
    }
    assert.ok(predicate(job), `timed out waiting for ${label}: ${JSON.stringify(job)}`);
    return job;
  };

  try {
    env.workspace.start();
    const routine = env.workspace.routines.create(env.owner, {
      name: 'Mixed Error Budget Brief',
      kind: 'briefing',
      prompt: 'Summarize my open tasks.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'America/New_York',
    });

    // 1. 1 BACKGROUND_HOLD_BUSY followed by ordinary retryable failures:
    //    attempt 1 bumps maxAttempts 3 -> 4 (NOT 7!), then 3 ordinary failures exhaust terminally on attempt 4.
    const mixedJob = env.workspace.submit(
      env.owner,
      'routine.run',
      { trigger: 'schedule', routineId: routine.id },
      'mixed-hold-then-ordinary',
      { channel: 'system', actorId: env.owner },
    );

    const afterHold = await waitForJobState(
      mixedJob.id,
      j => j.status === 'queued' && j.stage === 'retrying' && j.attempts === 1,
      'mixed attempt 1 hold retry',
    );
    assert.equal(afterHold.maxAttempts, 4);
    assert.equal(afterHold.error?.code, 'BACKGROUND_HOLD_BUSY');
    assert.equal(Date.parse(afterHold.nextAttemptAt), nowMs + BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS[0]);
    nowMs = Date.parse(afterHold.nextAttemptAt);
    env.runner.tick();

    for (const attemptNum of [2, 3]) {
      const retrying = await waitForJobState(
        mixedJob.id,
        j => j.status === 'queued' && j.stage === 'retrying' && j.attempts === attemptNum,
        `mixed ordinary retry attempt ${attemptNum}`,
      );
      assert.equal(retrying.maxAttempts, 4);
      assert.equal(retrying.error?.code, 'EXECUTION_FAILED');
      nowMs = Date.parse(retrying.nextAttemptAt);
      env.runner.tick();
    }

    const failedMixed = await waitForJobState(mixedJob.id, j => j.status === 'failed', 'mixed terminal failure');
    assert.equal(failedMixed.attempts, 4);
    assert.equal(failedMixed.maxAttempts, 4);
    assert.equal(failedMixed.error?.code, 'EXECUTION_FAILED');
    assert.equal(routineCalls, 4);
    assert.equal(ordinaryRoutineCalls, 3);

    // 2. Interleaved mixed sequence (2 ordinary + 1 BACKGROUND_HOLD_BUSY + 1 ordinary) on wrapped handler:
    //    ordinary budget remains strictly 3 and hold refusal grants exactly +1 replacement attempt with delay 15s.
    let wrappedCalls = 0;
    let wrappedOrdinaryCalls = 0;
    env.workspace.register('memory.propose', async () => {
      wrappedCalls += 1;
      if (wrappedCalls === 3) {
        throw new EntitlementError(
          'Private AI is briefly busy finishing another request. This routine will retry shortly.',
          429,
          'BACKGROUND_HOLD_BUSY',
        );
      }
      wrappedOrdinaryCalls += 1;
      throw new InferenceError('Transient provider error', 502, 'TINFOIL_PROVIDER_ERROR');
    });

    const interleavedJob = env.workspace.submit(
      env.owner,
      'memory.propose',
      { source: 'site', text: 'Interleaved mixed failure budget' },
      'mixed-2ord-1hold-1ord',
      { channel: 'system', actorId: env.owner },
    );

    for (const attemptNum of [1, 2]) {
      const retrying = await waitForJobState(
        interleavedJob.id,
        j => j.status === 'queued' && j.stage === 'retrying' && j.attempts === attemptNum,
        `interleaved ordinary attempt ${attemptNum}`,
      );
      assert.equal(retrying.maxAttempts, 3);
      nowMs = Date.parse(retrying.nextAttemptAt);
      env.runner.tick();
    }

    const interleavedHold = await waitForJobState(
      interleavedJob.id,
      j => j.status === 'queued' && j.stage === 'retrying' && j.attempts === 3,
      'interleaved hold attempt 3',
    );
    assert.equal(interleavedHold.maxAttempts, 4);
    assert.equal(interleavedHold.error?.code, 'BACKGROUND_HOLD_BUSY');
    assert.equal(Date.parse(interleavedHold.nextAttemptAt), nowMs + BACKGROUND_HOLD_BUSY_RETRY_DELAYS_MS[0]);
    nowMs = Date.parse(interleavedHold.nextAttemptAt);
    env.runner.tick();

    const failedInterleaved = await waitForJobState(
      interleavedJob.id,
      j => j.status === 'failed',
      'interleaved terminal failure',
    );
    assert.equal(failedInterleaved.attempts, 4);
    assert.equal(failedInterleaved.maxAttempts, 4);
    assert.equal(wrappedCalls, 4);
    assert.equal(wrappedOrdinaryCalls, 3);

    // 3. Single-attempt (maxAttempts: 1) jobs never retry on BACKGROUND_HOLD_BUSY (both routine.run and wrapped handlers).
    routineMode = 'always_hold';
    routineCalls = 0;
    const singleRoutineJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'routine.run',
      title: 'Single-attempt routine',
      input: { trigger: 'schedule', routineId: routine.id },
      idempotencyKey: 'single-attempt-routine-hold',
      maxAttempts: 1,
      origin: { channel: 'system', actorId: env.owner },
    });
    env.runner.tick();
    const failedSingleRoutine = await waitForJobState(
      singleRoutineJob.id,
      j => j.status === 'failed',
      'single-attempt routine terminal failure',
    );
    assert.equal(failedSingleRoutine.attempts, 1);
    assert.equal(failedSingleRoutine.maxAttempts, 1);
    assert.equal(failedSingleRoutine.error?.code, 'BACKGROUND_HOLD_BUSY');
    assert.equal(failedSingleRoutine.error?.message, BACKGROUND_HOLD_BUSY_TERMINAL_SCHEDULED_MESSAGE);
    assert.equal(routineCalls, 1);

    let singleWrappedCalls = 0;
    env.workspace.register('memory.propose', async () => {
      singleWrappedCalls += 1;
      throw new EntitlementError(
        'Private AI is briefly busy finishing another request. This routine will retry shortly.',
        429,
        'BACKGROUND_HOLD_BUSY',
      );
    });
    const singleWrappedJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'memory.propose',
      title: 'Single-attempt wrapped task',
      input: { source: 'site', text: 'No retry on maxAttempts=1' },
      idempotencyKey: 'single-attempt-wrapped-hold',
      maxAttempts: 1,
      origin: { channel: 'system', actorId: env.owner },
    });
    env.runner.tick();
    const failedSingleWrapped = await waitForJobState(
      singleWrappedJob.id,
      j => j.status === 'failed',
      'single-attempt wrapped terminal failure',
    );
    assert.equal(failedSingleWrapped.attempts, 1);
    assert.equal(failedSingleWrapped.maxAttempts, 1);
    assert.equal(failedSingleWrapped.error?.code, 'BACKGROUND_HOLD_BUSY');
    assert.equal(failedSingleWrapped.error?.message, BACKGROUND_HOLD_BUSY_TERMINAL_TASK_MESSAGE);
    assert.equal(singleWrappedCalls, 1);
  } finally {
    env.workspace.dispose();
    await env.cleanup();
  }
});

test('MCP write safety screening uses category safety on AI_PLAN_EXPIRED while optional semanticIndex skips gracefully and copy uses manage your plan', async () => {
  let failSafety = false;
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        const category = String(req.headers['x-briand-task-category'] ?? '');
        if (req.path === '/v1/embeddings') {
          // Simulate Weeks 14-52: aiActive === false returns 402 AI_PLAN_EXPIRED on interactive embeddings.
          return {
            status: 402,
            contentType: 'application/json',
            body: JSON.stringify({
              code: 'AI_PLAN_EXPIRED',
              bucket: 'private_ai',
              aiExpiresAt: '2027-01-01T00:00:00.000Z',
            }),
          };
        }
        if (req.path === '/v1/chat/completions') {
          if (category !== 'safety') {
            return {
              status: 402,
              contentType: 'application/json',
              body: JSON.stringify({
                code: 'AI_PLAN_EXPIRED',
                bucket: 'private_ai',
                aiExpiresAt: '2027-01-01T00:00:00.000Z',
              }),
            };
          }
          if (failSafety) {
            return {
              status: 402,
              contentType: 'application/json',
              body: JSON.stringify({
                code: 'WEEKLY_LIMIT_REACHED',
                bucket: 'safety',
                resetsAt: '2027-01-08T00:00:00.000Z',
              }),
            };
          }
          return {
            status: 200,
            meterId: 'mtr-mcp-safety-1',
            contentType: 'application/json',
            body: JSON.stringify({
              choices: [
                { finish_reason: 'stop', message: { content: JSON.stringify({ allowed: true, categories: [] }) } },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
            }),
          };
        }
        throw new Error(`Unexpected path ${req.path}`);
      },
    },
  });

  let transport: TinfoilEhbpTransport | undefined;
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  try {
    transport = await createMockTransport(server);
    const safety = new TinfoilEhbpSafetyClassifier({ transport });
    const semanticIndex = new MemorySemanticIndex({ provider: new TinfoilEhbpEmbeddingProvider({ transport }) });

    const ownerDid = 'did:dht:mcp-year1-owner';
    const entry = await createDefaultLocalConnectorEntry({
      ownerDid,
      clientId: 'claude-desktop',
      allowedMemoryScopes: ['*'],
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      grantedScopes: ['memory:read', 'memory:propose', 'session:read', 'conversation:sync', 'apps:manage'],
    });
    const store = new InMemoryMcpStore();
    store.memories.push({
      id: 'mem-lex-1',
      content: 'User lives in Austin, Texas.',
      category: 'profile',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });

    const submittedJobs: Array<{ kind: string; input: unknown }> = [];
    const fakeBg = {
      coordinator: { jobs: ledger },
      submit: (
        owner: string,
        kind: 'memory.propose' | 'conversation.sync',
        input: unknown,
        key: string,
        origin: any,
      ) => {
        submittedJobs.push({ kind, input });
        return ledger.enqueue({ ownerDid: owner, kind, title: kind, input, idempotencyKey: `${kind}:${key}`, origin });
      },
      apps: async () => {
        throw new EntitlementError('Your Private AI plan has expired.', 402, 'AI_PLAN_EXPIRED', {
          bucket: 'private_ai',
          aiExpiresAt: '2027-01-01T00:00:00.000Z',
        });
      },
    } as unknown as BackgroundWorkspace;

    const mcp = new MemoryMcpServer({
      ownerDid,
      connectorEntry: entry,
      siteOrigin: 'https://private.briand.app',
      production: true,
      store,
      background: fakeBg,
      safety,
      semanticIndex,
    });

    // 1. memory_recall skips optional semanticIndex gracefully on AI_PLAN_EXPIRED and returns lexical match!
    const recalled = (await mcp.callTool('memory_recall', { query: 'Austin' })) as {
      memories: Array<{ id: string }>;
    };
    assert.equal(recalled.memories.length, 1);
    assert.equal(recalled.memories[0]!.id, 'mem-lex-1');
    const embedHop = server.observedProxyHops.find(h => h.path === '/v1/embeddings');
    assert.ok(embedHop, 'attempted optional embedding under interactive category');
    assert.equal(embedHop.headers['x-briand-task-category'], 'interactive');

    // 2. memory_propose screens via category: 'safety' + X-Briand-Task-Done: 1 and SUCCEEDS even though AI plan expired!
    const proposed = await mcp.callTool('memory_propose', {
      content: 'Prefers window seats on flights.',
      kind: 'preference',
      idempotencyKey: 'mcp-year1-prop-1',
    });
    assert.ok(proposed);
    assert.equal(submittedJobs.length, 1);
    const safetyHop = server.observedProxyHops.find(h => h.path === '/v1/chat/completions');
    assert.ok(safetyHop);
    assert.equal(safetyHop.headers['x-briand-task-category'], 'safety');
    assert.equal(safetyHop.headers['x-briand-task-done'], '1');
    assert.equal(server.observedSettles.length, 1);
    assert.equal(server.observedSettles[0]!.body.requestId, 'mtr-mcp-safety-1');
    assert.equal(server.observedSettles[0]!.body.taskDone, true);

    // 3. When safety screening hits WEEKLY_LIMIT_REACHED, MCP writes STILL fail closed AND propagate 402 WEEKLY_LIMIT_REACHED!
    failSafety = true;
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          content: 'Another preference while safety is capped.',
          kind: 'preference',
          idempotencyKey: 'mcp-year1-prop-2',
        }),
      (err: unknown) =>
        err instanceof MemoryMcpError &&
        err.status === 402 &&
        err.code === 'WEEKLY_LIMIT_REACHED' &&
        err.message.includes('manage your plan') &&
        !/\$\d|credits/i.test(err.message),
    );
    assert.equal(submittedJobs.length, 1, 'fail-closed safety cap never submits the write job');

    // 4. EntitlementError message uses "manage your plan" with ZERO "credits".
    await assert.rejects(
      () => mcp.callTool('app_list', {}),
      (err: unknown) =>
        err instanceof MemoryMcpError &&
        err.status === 402 &&
        err.code === 'AI_PLAN_EXPIRED' &&
        err.message.includes('manage your plan') &&
        !/\$\d|credits/i.test(err.message),
    );
  } finally {
    ledger.close();
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('external-media receipts produce strictly zero dollar and zero credit copy across every failure and billing state', () => {
  const failureCodes = [
    'closed_unsubmitted',
    'rejected',
    'provider_cancelled',
    'provider_failed',
    'expired',
    'unresolved_no_receipt',
    'undelivered_not_charged',
    'undelivered_charged',
    'output_too_large',
  ] as const;

  for (const kind of ['image', 'video'] as const) {
    for (const failureCode of failureCodes) {
      for (const userDebitMicroUsd of [0, 50_000, 350_000]) {
        for (const billing of ['reserved', 'settled', 'released'] as const) {
          const copy = formatMediaStatusCopy({
            status: 'failed',
            kind,
            failureCode,
            userDebitMicroUsd,
            billing,
          });
          assert.doesNotMatch(copy, /\$\d|credits/i, `unexpected $ or credits in (${kind}, ${failureCode}): ${copy}`);
        }
      }
    }
    for (const failureCode of [undefined, 'closed_unsubmitted'] as const) {
      const copy = formatMediaStatusCopy({ status: 'abandoned', kind, failureCode });
      assert.doesNotMatch(copy, /\$\d|credits/i, `unexpected $ or credits in abandoned copy: ${copy}`);
    }
  }
});

test('mountSpeechRoutes wraps transcribe and speak in singleCall interactive metering context and preserves structured 402 responses', async () => {
  const seenContexts: Array<{ path: string; category?: MeteringTaskCategory; singleCall?: boolean; taskId?: string }> =
    [];
  let throwLimit = false;
  const app = express();
  const auth: OwnerAuth = {
    account: () => 'did:dht:voice-owner',
    principal: () => 'did:dht:voice-owner',
    requireManagement: async () => 'did:dht:voice-owner',
  };
  mountSpeechRoutes(app, {
    auth,
    speechTranscriber: {
      transcribe: async () => {
        const ctx = getMeteringContext();
        seenContexts.push({
          path: 'transcribe',
          category: ctx?.category,
          singleCall: ctx?.singleCall,
          taskId: ctx?.taskId,
        });
        if (throwLimit) {
          throw new EntitlementError('You’ve reached your weekly Private AI allowance.', 402, 'WEEKLY_LIMIT_REACHED', {
            bucket: 'private_ai',
            resetsAt: '2027-01-08T00:00:00.000Z',
            isFinalWeek: false,
          });
        }
        return {
          text: 'hello',
          model: DEFAULT_TINFOIL_MODELS.speechTranscription,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    },
    speechSynthesizer: {
      model: DEFAULT_TINFOIL_MODELS.speechSynthesis,
      defaultVoice: 'neutral_female',
      voices: [{ id: 'neutral_female', label: 'Neutral Female' }],
      synthesize: async () => {
        const ctx = getMeteringContext();
        seenContexts.push({ path: 'speak', category: ctx?.category, singleCall: ctx?.singleCall, taskId: ctx?.taskId });
        return {
          audio: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              controller.close();
            },
          }),
          contentType: 'audio/mpeg',
          model: DEFAULT_TINFOIL_MODELS.speechSynthesis,
          voice: 'neutral_female',
        };
      },
    },
  });
  app.use(createLoopbackErrorHandler());
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => srv.once('listening', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    const tRes = await fetch(`http://127.0.0.1:${port}/api/inference/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-briand-loopback-rpc-id': 'rpc-stt-1' },
      body: JSON.stringify({ audio: makeWavBytes(64).toString('base64'), format: 'wav' }),
    });
    assert.equal(tRes.status, 200);

    const sRes = await fetch(`http://127.0.0.1:${port}/api/inference/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-briand-loopback-rpc-id': 'rpc-tts-1' },
      body: JSON.stringify({ text: 'Hello!' }),
    });
    assert.equal(sRes.status, 200);
    await sRes.arrayBuffer();

    assert.deepEqual(seenContexts, [
      { path: 'transcribe', category: 'interactive', singleCall: true, taskId: 'stt-rpc-stt-1' },
      { path: 'speak', category: 'interactive', singleCall: true, taskId: 'tts-rpc-tts-1' },
    ]);

    throwLimit = true;
    const blocked = await fetch(`http://127.0.0.1:${port}/api/inference/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio: makeWavBytes(64).toString('base64'), format: 'wav' }),
    });
    assert.equal(blocked.status, 402);
    const body = (await blocked.json()) as Record<string, unknown>;
    assert.equal(body.code, 'WEEKLY_LIMIT_REACHED');
    assert.equal(body.bucket, 'private_ai');
    assert.equal(body.resetsAt, '2027-01-08T00:00:00.000Z');
    assert.equal(body.isFinalWeek, false);
    assert.doesNotMatch(String(body.error ?? ''), /\$\d|credits/i);
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
});

test('external-media service maps WEEKLY_LIMIT_REACHED, AI_PLAN_EXPIRED, ACCOUNT_SUSPENDED, and DAILY_SPEND_CAP_EXCEEDED with zero dollars or credits', async () => {
  const denialCodes = [
    { code: 'WEEKLY_LIMIT_REACHED', status: 402, expectPattern: /weekly image generation allowance/i },
    { code: 'COMPLETION_BUFFER_EXHAUSTED', status: 402, expectPattern: /weekly image generation allowance is full/i },
    { code: 'AI_PLAN_EXPIRED', status: 402, expectPattern: /plan has expired/i },
    { code: 'ACCOUNT_SUSPENDED', status: 403, expectPattern: /suspended/i },
    { code: 'DAILY_SPEND_CAP_EXCEEDED', status: 429, expectPattern: /temporarily unavailable/i },
  ];
  let activeDenial = denialCodes[0]!;
  const proxy: ExternalMediaProxy = {
    generateImage: async () => {
      throw new ExternalMediaProxyError(activeDenial.status, activeDenial.code, 'Denied');
    },
    ackImageDelivery: async () => {
      throw new Error('unused');
    },
    submitVideo: async () => {
      throw new Error('unused');
    },
    getPurchase: async () => {
      throw new Error('unused');
    },
    downloadVideoContent: async () => {
      throw new Error('unused');
    },
    cancelPurchase: async () => {
      throw new Error('unused');
    },
  };

  const env = await createWorkspaceTestEnv({
    prefix: 'ext-media-denials',
    inference: {
      model: DEFAULT_TINFOIL_MODELS.chat,
      run: async input => {
        const genTool = input.tools?.find(t => t.definition.function.name === 'generate_image');
        if (genTool) {
          await genTool.execute(
            { prompt: 'A quiet mountain lake at sunrise' },
            { signal: new AbortController().signal, callId: 'c-img' },
          );
        }
        return {
          content: 'Drafted image.',
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          model: DEFAULT_TINFOIL_MODELS.chat,
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          sources: [],
        };
      },
      generate: async () => {
        throw new Error('unused');
      },
    },
    workspace: {
      externalMediaEnabled: true,
      externalMedia: { getProxyClient: () => proxy },
    },
  });

  try {
    env.workspace.start();
    for (const [idx, c] of denialCodes.entries()) {
      activeDenial = c;
      const turn = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: `Make image ${idx}`, conversationKey: `conversation-media-denial-${idx}` },
        `req-denial-${idx}`,
        { channel: 'site', actorId: env.owner },
      );
      const wait = await env.untilJob(turn.id, 'waiting_review');
      const pm = wait.progress!.pendingMedia!;
      env.workspace.decideMediaApproval(env.owner, turn.id, {
        action: 'approve',
        requestId: pm.requestId,
        revision: pm.revision,
        prompt: pm.draft.prompt,
        model: pm.draft.model,
        filename: pm.draft.filename,
        aspectRatio: pm.draft.aspectRatio,
        resolution: pm.draft.resolution,
        expectedCatalogVersion: pm.draft.quote.catalogVersion,
        expectedCeilingMicroUsd: pm.draft.quote.ceilingMicroUsd,
        expectedProviderOnly: pm.draft.quote.providerOnly,
        expectedDataCollection: pm.draft.quote.dataCollection,
      });
      const done = await env.untilJob(turn.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const content = String((done.result as { assistantMessage: { content: string } }).assistantMessage.content);
      assert.match(content, c.expectPattern, `expected pattern for ${c.code}, got: ${content}`);
      assert.doesNotMatch(content, /\$\d|credits/i, `found $ or credits in ${c.code}: ${content}`);
    }
  } finally {
    env.workspace.dispose();
    await env.cleanup();
  }
});

test('MCP record_prepare and its capture.records job run safety checks under category safety on AI_PLAN_EXPIRED and fail closed when safety screening fails', async () => {
  let failSafety = false;
  let safetyCalls = 0;
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        const category = String(req.headers['x-briand-task-category'] ?? '');
        if (category !== 'safety') {
          return {
            status: 402,
            contentType: 'application/json',
            body: JSON.stringify({
              code: 'AI_PLAN_EXPIRED',
              bucket: 'private_ai',
              aiExpiresAt: '2027-01-01T00:00:00.000Z',
            }),
          };
        }
        safetyCalls += 1;
        if (failSafety) {
          return {
            status: 402,
            contentType: 'application/json',
            body: JSON.stringify({
              code: 'WEEKLY_LIMIT_REACHED',
              bucket: 'safety',
              resetsAt: '2027-01-08T00:00:00.000Z',
            }),
          };
        }
        return {
          status: 200,
          meterId: `mtr-mcp-cap-safety-${safetyCalls}`,
          contentType: 'application/json',
          body: JSON.stringify({
            choices: [
              { finish_reason: 'stop', message: { content: JSON.stringify({ allowed: true, categories: [] }) } },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
        };
      },
    },
  });

  let transport: TinfoilEhbpTransport | undefined;
  const watchlistModule = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.id === 'stock-watchlists')!.definition.module;
  let env: Awaited<ReturnType<typeof createWorkspaceTestEnv>> | undefined;
  try {
    transport = await createMockTransport(server);
    const safety = new TinfoilEhbpSafetyClassifier({ transport });
    env = await createWorkspaceTestEnv({
      prefix: 'mcp-record-prepare-year1',
      workspace: {
        safety,
        connectorAccess: {
          connectorModuleAccess: () => ({
            read: true,
            write: true,
            delete: false,
            name: 'Claude Desktop',
            grantedScopes: ['module:read', 'module:prepare'],
          }),
          approveConnectorModules: () => {},
        },
      },
    });
    env.workspace.start();

    const entry = await createDefaultLocalConnectorEntry({
      ownerDid: env.owner,
      clientId: 'claude-desktop',
      allowedMemoryScopes: ['*'],
      allowedProtocols: [BRIAND_PROTOCOL_URI, watchlistModule],
      moduleAccess: { [watchlistModule]: 'write' },
      grantedScopes: ['module:read', 'module:prepare'],
    });
    const mcp = new MemoryMcpServer({
      ownerDid: env.owner,
      connectorEntry: entry,
      siteOrigin: 'https://private.briand.app',
      production: true,
      store: new InMemoryMcpStore(),
      background: env.workspace,
      safety,
    });

    // 1. Multi-record MCP record_prepare triggers handleRecordPrepare safety screening AND capture.records
    // precheckBatchSafety/assertCandidateSafety — ALL must carry category: 'safety' and succeed under AI_PLAN_EXPIRED!
    const prepared = (await mcp.callTool('record_prepare', {
      items: [
        { protocol: watchlistModule, path: 'watchlist', data: { name: 'Year-1 Watchlist A' } },
        { protocol: watchlistModule, path: 'watchlist', data: { name: 'Year-1 Watchlist B' } },
      ],
      sourceText: 'Save these two watchlists please.',
      idempotencyKey: 'mcp-cap-year1-batch-1',
    })) as { jobId: string };
    assert.ok(prepared.jobId);
    const completed = await env.untilJob(prepared.jobId, 'succeeded');
    assert.equal(completed.status, 'succeeded');

    // Every single Tinfoil hop across both handleRecordPrepare and capture.records must be category 'safety' + task-done!
    assert.ok(
      server.observedProxyHops.length >= 3,
      `expected safety checks in record_prepare + capture.records, got ${server.observedProxyHops.length}`,
    );
    for (const hop of server.observedProxyHops) {
      assert.equal(hop.headers['x-briand-task-category'], 'safety');
      assert.equal(hop.headers['x-briand-task-done'], '1');
    }

    // 2. When safety cap rejects, BOTH MCP record_prepare AND capture.records fail closed with structured 402 WEEKLY_LIMIT_REACHED!
    failSafety = true;
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          items: [{ protocol: watchlistModule, path: 'watchlist', data: { name: 'Blocked At Prepare' } }],
          sourceText: 'Save this watchlist please.',
          idempotencyKey: 'mcp-cap-prepare-fail-closed',
        }),
      (err: unknown) =>
        err instanceof MemoryMcpError &&
        err.status === 402 &&
        err.code === 'WEEKLY_LIMIT_REACHED' &&
        err.message.includes('manage your plan') &&
        !/\$\d|credits/i.test(err.message),
    );
    const failedJob = env.workspace.submit(
      env.owner,
      'capture.records',
      {
        source: 'mcp',
        sourceId: 'mcp-cap-fail-closed-1',
        actorId: entry.spiffeId,
        text: 'Save this watchlist please.',
        candidates: [
          {
            module: watchlistModule,
            path: 'watchlist',
            data: { name: 'Blocked When Safety Fails' },
            excerpt: 'Save this watchlist please.',
            confidence: 0.95,
          },
        ],
      },
      'mcp-cap-fail-closed-1',
      {
        channel: 'mcp',
        actorId: entry.spiffeId,
        grantGeneration: entry.grantGeneration,
        lineageGeneration: entry.grantGeneration,
        grantedScopes: ['module:read', 'module:prepare'],
      },
    );
    const failed = await env.untilJob(failedJob.id, 'failed');
    assert.equal(failed.error?.code, 'WEEKLY_LIMIT_REACHED');
    assert.equal(failed.error?.bucket, 'safety');
  } finally {
    env?.workspace.dispose();
    await env?.cleanup();
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('background-routes preserves structured entitlement metadata on ExternalMediaProxyError through loopback error handler', async () => {
  const resetsAt = '2027-01-08T00:00:00.000Z';
  const app = express();
  app.use(express.json());
  const auth: OwnerAuth = {
    account: () => 'did:dht:media-err-owner',
    principal: () => 'did:dht:media-err-owner',
    requireManagement: async () => 'did:dht:media-err-owner',
  };
  const fakeWorkspace = {
    externalMedia: {
      stopWaiting: async () => {
        throw new ExternalMediaProxyError(402, 'WEEKLY_LIMIT_REACHED', 'Weekly video limit reached.', undefined, {
          bucket: 'video_gen',
          resetsAt,
          isFinalWeek: true,
        });
      },
    },
  } as unknown as BackgroundWorkspace;
  app.use('/api/background', createBackgroundRouter({ auth, workspace: fakeWorkspace }));
  app.use(createLoopbackErrorHandler());
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => srv.once('listening', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/api/background/media-orders/mp_0123456789abcdef0123456789abcdef/stop-waiting`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    assert.equal(res.status, 402);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.code, 'WEEKLY_LIMIT_REACHED');
    assert.equal(body.bucket, 'video_gen');
    assert.equal(body.resetsAt, resetsAt);
    assert.equal(body.isFinalWeek, true);
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
});

test('eight sequential first-call 503 failures release task slots so the 9th turn succeeds under a concurrency cap of 8', async () => {
  const MAX_CONCURRENT_TASKS = 8;
  const admittedTasks = new Set<string>();
  let calls = 0;

  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        calls += 1;
        const taskId = String(req.headers['x-briand-task-id'] ?? '');
        const taskDone = req.headers['x-briand-task-done'] === '1';
        assert.ok(taskId, 'expected X-Briand-Task-Id on inference request');
        assert.equal(taskDone, false, 'multi-call turns must not set X-Briand-Task-Done: 1');

        if (!admittedTasks.has(taskId)) {
          if (admittedTasks.size >= MAX_CONCURRENT_TASKS) {
            return {
              rawStatusWithoutNonce: 429,
              contentType: 'application/json',
              rawUnencryptedErrorBody: JSON.stringify({ code: 'TOO_MANY_CONCURRENT_TASKS' }),
            };
          }
          admittedTasks.add(taskId);
        }

        if (calls <= MAX_CONCURRENT_TASKS) {
          return {
            rawStatusWithoutNonce: 503,
            contentType: 'application/json',
            rawUnencryptedErrorBody: JSON.stringify({ error: 'upstream_unavailable' }),
          };
        }

        return {
          status: 200,
          meterId: 'mtr-turn-9',
          streamChunks: [
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'Turn 9 ok' } }] })}\n\n`,
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ],
        };
      },
      handleTaskRelease: async req => {
        const taskId = String(req.body.taskId ?? '');
        const released = admittedTasks.delete(taskId);
        return { status: 200, body: { ok: true, released } };
      },
    },
  });

  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await createMockTransport(server);
    const provider = new TinfoilEhbpProvider(transport);

    for (let i = 1; i <= MAX_CONCURRENT_TASKS; i += 1) {
      const taskId = `task-503-${i}`;
      await assert.rejects(
        () =>
          runWithMeteringContext({ taskId, category: 'interactive', singleCall: false }, () =>
            provider.run({ messages: [{ role: 'user', content: `Turn ${i}` }] }),
          ),
        (err: unknown) => err instanceof InferenceError && err.status === 502 && err.code === 'TINFOIL_PROVIDER_ERROR',
      );
      assert.equal(server.observedTaskReleases.length, i, `turn ${i} must release its admitted task slot in finally`);
      assert.deepEqual(server.observedTaskReleases[i - 1]!.body, { taskId });
      assert.equal(admittedTasks.size, 0, `no leaked admitted tasks after turn ${i}`);
      assert.equal(server.observedSettles.length, 0);
    }

    const ninth = await runWithMeteringContext(
      { taskId: 'task-ok-9', category: 'interactive', singleCall: false },
      () => provider.run({ messages: [{ role: 'user', content: 'Turn 9' }] }),
    );
    assert.equal(ninth.content, 'Turn 9 ok');
    assert.equal(server.observedSettles.length, 1);
    assert.equal(server.observedSettles[0]!.body.requestId, 'mtr-turn-9');
    assert.equal(server.observedTaskReleases.length, MAX_CONCURRENT_TASKS + 1);
    assert.deepEqual(
      server.observedTaskReleases.map(r => r.body.taskId),
      [
        'task-503-1',
        'task-503-2',
        'task-503-3',
        'task-503-4',
        'task-503-5',
        'task-503-6',
        'task-503-7',
        'task-503-8',
        'task-ok-9',
      ],
    );
    assert.equal(admittedTasks.size, 0);
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('multi-call task retrying internally after a first-sub-call 503 keeps admission open and fires task-release exactly once on exit', async () => {
  const admittedTasks = new Set<string>();
  let callCount = 0;
  let secondCallSawExistingAdmission = false;

  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        callCount += 1;
        const taskId = String(req.headers['x-briand-task-id'] ?? '');
        if (callCount === 1) {
          admittedTasks.add(taskId);
          return {
            rawStatusWithoutNonce: 503,
            contentType: 'application/json',
            rawUnencryptedErrorBody: JSON.stringify({ error: 'transient_upstream_503' }),
          };
        }
        secondCallSawExistingAdmission = admittedTasks.has(taskId);
        return {
          status: 200,
          meterId: 'mtr-internal-retry-2',
          streamChunks: [
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered on retry' } }] })}\n\n`,
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ],
        };
      },
      handleTaskRelease: async req => {
        const taskId = String(req.body.taskId ?? '');
        const released = admittedTasks.delete(taskId);
        return { status: 200, body: { ok: true, released } };
      },
    },
  });

  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await createMockTransport(server);
    const provider = new TinfoilEhbpProvider(transport);

    const output = await runWithMeteringContext(
      { taskId: 'task-internal-retry', category: 'interactive', singleCall: false },
      async () => {
        await assert.rejects(
          () => provider.run({ messages: [{ role: 'user', content: 'First sub-call' }] }),
          (err: unknown) => err instanceof InferenceError && err.code === 'TINFOIL_PROVIDER_ERROR',
        );
        // Failed sub-call must NOT release the outer task's admission slot early.
        assert.equal(server.observedTaskReleases.length, 0);
        assert.equal(admittedTasks.has('task-internal-retry'), true);

        const retryRes = await provider.run({ messages: [{ role: 'user', content: 'Retry sub-call' }] });
        assert.equal(server.observedTaskReleases.length, 0);
        return retryRes.content;
      },
    );

    assert.equal(output, 'Recovered on retry');
    assert.equal(secondCallSawExistingAdmission, true);
    assert.equal(server.observedProxyHops.length, 2);
    assert.equal(server.observedProxyHops[0]!.headers['x-briand-task-id'], 'task-internal-retry');
    assert.equal(server.observedProxyHops[1]!.headers['x-briand-task-id'], 'task-internal-retry');
    assert.equal(server.observedProxyHops[0]!.headers['x-briand-task-done'], undefined);
    assert.equal(server.observedProxyHops[1]!.headers['x-briand-task-done'], undefined);
    assert.equal(server.observedSettles.length, 1);
    assert.equal(server.observedSettles[0]!.body.requestId, 'mtr-internal-retry-2');
    assert.equal(server.observedTaskReleases.length, 1);
    assert.deepEqual(server.observedTaskReleases[0]!.body, { taskId: 'task-internal-retry' });
    assert.equal(admittedTasks.size, 0);
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('multi-call releaseTask fires for failed embeddings, TTS, STT (postFormData), and network errors, and handles unknown-task no-ops or release failures without throwing', async () => {
  let taskReleaseMode: 'noop' | 'fail503' = 'noop';
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () => ({
        rawStatusWithoutNonce: 503,
        contentType: 'application/json',
        rawUnencryptedErrorBody: JSON.stringify({ error: 'upstream_503' }),
      }),
      handleTaskRelease: async () =>
        taskReleaseMode === 'fail503'
          ? { status: 503, body: { error: 'release_unavailable' } }
          : { status: 200, body: { ok: true, released: false } },
    },
  });

  let transport: TinfoilEhbpTransport | undefined;
  let netFailTransport: TinfoilEhbpTransport | undefined;
  try {
    transport = await createMockTransport(server);
    const embeddings = new TinfoilEhbpEmbeddingProvider({ transport });
    const synth = new TinfoilEhbpSpeechSynthesizer({ transport });
    const transcriber = new TinfoilEhbpSpeechTranscriber({ transport });

    // 1. Multi-call embeddings, TTS (postJson), and STT (postFormData) all register releaser before fetch.
    await assert.rejects(() =>
      runWithMeteringContext({ taskId: 'task-embed-503', category: 'interactive', singleCall: false }, () =>
        embeddings.embed(['hello world']),
      ),
    );
    await assert.rejects(() =>
      runWithMeteringContext({ taskId: 'task-tts-503', category: 'interactive', singleCall: false }, () =>
        synth.synthesize({ text: 'Speak this' }, { signal: new AbortController().signal }),
      ),
    );
    await assert.rejects(() =>
      runWithMeteringContext({ taskId: 'task-stt-503', category: 'interactive', singleCall: false }, () =>
        transcriber.transcribe(
          { audio: makeWavBytes(64).toString('base64'), format: 'wav' },
          { signal: new AbortController().signal },
        ),
      ),
    );
    assert.deepEqual(
      server.observedTaskReleases.map(r => r.body.taskId),
      ['task-embed-503', 'task-tts-503', 'task-stt-503'],
    );

    // 2. Network error on inference fetch still fires releaseTask in finally; unknown-task 200 no-op completes in 1 call.
    netFailTransport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      {
        proxyURL: server.proxyURL,
        workerProxyToken: 'worker-proxy-test-token',
        sessionId: 'sess-meter-01',
        mode: 'router-ehbp',
        allowLoopbackProxyForTests: true,
        meteringRetryDelayMs: 5,
        fetch: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith('/v1/chat/completions')) {
            throw new TypeError('fetch failed');
          }
          return fetch(input, init);
        },
      },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    await assert.rejects(
      () =>
        runWithMeteringContext({ taskId: 'task-net-err', category: 'interactive', singleCall: false }, () =>
          netFailTransport!.postJson('/v1/chat/completions', {
            model: DEFAULT_TINFOIL_MODELS.chat,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        ),
      (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_NETWORK_ERROR',
    );
    assert.deepEqual(
      server.observedTaskReleases.map(r => r.body.taskId),
      ['task-embed-503', 'task-tts-503', 'task-stt-503', 'task-net-err'],
    );

    // 3. Persistent 503 on task-release retries once and never throws out of finally or masks the original error.
    taskReleaseMode = 'fail503';
    const beforeReleases = server.observedTaskReleases.length;
    await assert.rejects(
      () =>
        runWithMeteringContext({ taskId: 'task-release-503', category: 'interactive', singleCall: false }, async () => {
          await embeddings.embed(['fails with 503']);
        }),
      (err: unknown) => err instanceof Error && /Confidential embeddings provider/.test(err.message),
    );
    const releaseAttempts = server.observedTaskReleases.slice(beforeReleases);
    assert.equal(releaseAttempts.length, 2, 'task-release retries once on 503 and swallows persistent failure');
    assert.equal(releaseAttempts[0]!.body.taskId, 'task-release-503');
    assert.equal(releaseAttempts[1]!.body.taskId, 'task-release-503');

    // 4. A synchronously throwing releaser inside runWithMeteringContext never escapes finally.
    const result = await runWithMeteringContext(
      { taskId: 'task-sync-throw-releaser', category: 'interactive', singleCall: false },
      async () => {
        const ctx = getMeteringContext()!;
        ctx.dispatchedCalls += 1;
        ctx.releasers.add(() => {
          throw new Error('sync releaser boom');
        });
        return 'ok';
      },
    );
    assert.equal(result, 'ok');
  } finally {
    await netFailTransport?.close().catch(() => {});
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('sanitizeMeteringTaskId aligns strictly with proxy TASK_ID_PATTERN across long stt/steer IDs and invalid chars', async () => {
  // 1. Empty / whitespace inputs still generate fresh random task UUIDs matching TASK_ID_PATTERN.
  const emptyA = sanitizeMeteringTaskId();
  const emptyB = sanitizeMeteringTaskId('   \t\n ');
  assert.match(emptyA, METERING_TASK_ID_PATTERN);
  assert.match(emptyB, METERING_TASK_ID_PATTERN);
  assert.ok(emptyA.startsWith('task-'));
  assert.ok(emptyB.startsWith('task-'));
  assert.notEqual(emptyA, emptyB);

  // 2. Valid IDs up to 96 chars (including boundary 96) pass through unchanged (trimmed).
  const boundary96 = `stt-${'a'.repeat(92)}`;
  assert.equal(boundary96.length, 96);
  assert.equal(sanitizeMeteringTaskId(boundary96), boundary96);
  assert.equal(sanitizeMeteringTaskId('  job:alpha_1.2-3  '), 'job:alpha_1.2-3');

  // 3. Oversized 97..160 char stt-${rpcId} / tts-${rpcId} / steer-${jobId} / plan-${jobId} and non-matching chars
  // deterministically hash to `task-${sha256(trimmed).slice(0, 32)}` matching TASK_ID_PATTERN.
  const oversizedAndInvalid = [
    `stt-${'r'.repeat(93)}`, // 97 chars
    `stt-${'r'.repeat(156)}`, // 160 chars
    `tts-${'t'.repeat(120)}`, // 124 chars
    `steer-${'j'.repeat(85)}-1234abcd`, // 100 chars
    `plan-${'p'.repeat(110)}-deadbeef`, // 124 chars
    'steer-job/with spaces?and$symbols',
    'task-with\nnewline-and\tcontrols',
    'task-unicode-café',
  ];
  const seenOutputs = new Set<string>();
  for (const raw of oversizedAndInvalid) {
    const trimmed = raw.trim();
    const expected = `task-${createHash('sha256').update(trimmed).digest('hex').slice(0, 32)}`;
    const first = sanitizeMeteringTaskId(raw);
    const second = sanitizeMeteringTaskId(raw);
    assert.equal(first, expected, `expected deterministic sha256 hash for ${raw}`);
    assert.equal(second, first, `same input must always map to the same sanitized taskId`);
    assert.match(first, METERING_TASK_ID_PATTERN);
    assert.ok(first.length <= 96);
    seenOutputs.add(first);
  }
  assert.equal(seenOutputs.size, oversizedAndInvalid.length, 'distinct inputs must hash to distinct taskIds');

  // 4. End-to-end check: mountSpeechRoutes with a 120-char rpcId produces a TASK_ID_PATTERN-compliant deterministic taskId.
  const seenSpeechTaskIds: string[] = [];
  const app = express();
  const auth: OwnerAuth = {
    account: () => 'did:dht:long-rpc-owner',
    principal: () => 'did:dht:long-rpc-owner',
    requireManagement: async () => 'did:dht:long-rpc-owner',
  };
  mountSpeechRoutes(app, {
    auth,
    speechTranscriber: {
      transcribe: async () => {
        seenSpeechTaskIds.push(getMeteringContext()?.taskId ?? '');
        return {
          text: 'ok',
          model: DEFAULT_TINFOIL_MODELS.speechTranscription,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    },
  });
  app.use(createLoopbackErrorHandler());
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => srv.once('listening', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    const longRpcId = 'x'.repeat(120);
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`http://127.0.0.1:${port}/api/inference/transcribe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-briand-loopback-rpc-id': longRpcId },
        body: JSON.stringify({ audio: makeWavBytes(64).toString('base64'), format: 'wav' }),
      });
      assert.equal(res.status, 200);
    }
    assert.equal(seenSpeechTaskIds.length, 2);
    assert.equal(seenSpeechTaskIds[0], seenSpeechTaskIds[1]);
    assert.match(seenSpeechTaskIds[0]!, METERING_TASK_ID_PATTERN);
    assert.equal(seenSpeechTaskIds[0], sanitizeMeteringTaskId(`stt-${longRpcId}`));
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
});

test('MemoryMcpServer.screenProposalSafety propagates EntitlementError (402 WEEKLY_LIMIT_REACHED, 402 VM_SEAT_REQUIRED, 403 ACCOUNT_SUSPENDED) across MCP write tools while keeping generic errors at 503', async () => {
  const ownerDid = 'did:dht:mcp-entitlement-screen';
  const watchlistModule = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.id === 'stock-watchlists')!.definition.module;
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'claude-desktop',
    allowedMemoryScopes: ['*'],
    allowedProtocols: [BRIAND_PROTOCOL_URI, watchlistModule],
    moduleAccess: { [watchlistModule]: 'write' },
    grantedScopes: [
      'memory:read',
      'memory:propose',
      'module:read',
      'module:prepare',
      'conversation:sync',
      'apps:manage',
    ],
  });
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const submitted: string[] = [];
  const waitingAppJob = ledger.enqueue({
    ownerDid,
    kind: 'apps.build',
    title: 'Build app',
    input: { modules: [watchlistModule] },
    idempotencyKey: 'ent-screen-app-wait',
    origin: {
      channel: 'mcp',
      actorId: entry.spiffeId,
      grantGeneration: entry.grantGeneration,
      lineageGeneration: entry.grantGeneration,
      grantedScopes: ['apps:manage'],
    },
  });
  const lease = ledger.claim(30_000, ['apps.build'])!;
  ledger.wait(
    lease,
    'waiting_review',
    { code: 'APP_CLARIFICATION_REQUIRED', message: 'Clarify layout.' },
    { question: 'Which columns?' },
  );

  let nextSafetyError: Error = new Error('transient');
  const fakeBg = {
    coordinator: { jobs: ledger, jobRunner: { tick() {} } },
    capture: {
      directory: async () => [
        { bundle: ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.id === 'stock-watchlists')!, capture: { mode: 'review' } },
      ],
    },
    connectorOwnsApp: () => true,
    submit: (owner: string, kind: any, input: unknown, key: string, origin: any) => {
      submitted.push(kind);
      return ledger.enqueue({ ownerDid: owner, kind, title: kind, input, idempotencyKey: `${kind}:${key}`, origin });
    },
  } as unknown as BackgroundWorkspace;

  const mcp = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    siteOrigin: 'https://private.briand.app',
    production: true,
    store: new InMemoryMcpStore(),
    background: fakeBg,
    safety: {
      check: async () => {
        throw nextSafetyError;
      },
    },
  });

  try {
    // 1. Direct screenProposalSafety rethrows EntitlementError intact.
    const weeklyErr = new EntitlementError('Weekly safety screening allowance reached.', 402, 'WEEKLY_LIMIT_REACHED', {
      bucket: 'safety',
      resetsAt: '2027-01-08T00:00:00.000Z',
    });
    nextSafetyError = weeklyErr;
    await assert.rejects(
      () => mcp.screenProposalSafety('Prefers aisle seats.'),
      (err: unknown) => err === weeklyErr,
    );

    // 2. callTool translates EntitlementError across memory_propose, record_prepare, conversation_sync, app_build, job_respond(answer).
    const entitlementCases = [
      {
        error: new EntitlementError('Weekly safety screening allowance reached.', 402, 'WEEKLY_LIMIT_REACHED', {
          bucket: 'safety',
          resetsAt: '2027-01-08T00:00:00.000Z',
        }),
        status: 402,
        code: 'WEEKLY_LIMIT_REACHED',
      },
      {
        error: new EntitlementError('An active Briand plan is required.', 402, 'VM_SEAT_REQUIRED'),
        status: 402,
        code: 'VM_SEAT_REQUIRED',
      },
      {
        error: new EntitlementError('This account is currently suspended.', 403, 'ACCOUNT_SUSPENDED'),
        status: 403,
        code: 'ACCOUNT_SUSPENDED',
      },
    ];

    for (const [idx, c] of entitlementCases.entries()) {
      nextSafetyError = c.error;
      const assertStructured = (err: unknown) =>
        err instanceof MemoryMcpError &&
        err.status === c.status &&
        err.code === c.code &&
        err.message.includes('https://private.briand.app/?view=settings') &&
        !/\$\d|credits/i.test(err.message);

      await assert.rejects(
        () =>
          mcp.callTool('memory_propose', {
            content: `User prefers option ${idx}.`,
            kind: 'preference',
            idempotencyKey: `ent-mem-${idx}`,
          }),
        assertStructured,
      );
      await assert.rejects(
        () =>
          mcp.callTool('record_prepare', {
            items: [{ protocol: watchlistModule, path: 'watchlist', data: { name: `Watchlist ${idx}` } }],
            sourceText: `Save watchlist ${idx}`,
            idempotencyKey: `ent-rec-${idx}`,
          }),
        assertStructured,
      );
      await assert.rejects(
        () =>
          mcp.callTool('conversation_sync', {
            title: `Sync ${idx}`,
            idempotencyKey: `ent-sync-${idx}`,
            messages: [{ role: 'user', content: `Hello ${idx}` }],
          }),
        assertStructured,
      );
      await assert.rejects(
        () =>
          mcp.callTool('app_build', {
            request: `Build watchlist tracker ${idx}`,
            modules: [watchlistModule],
            idempotencyKey: `ent-app-${idx}`,
          }),
        assertStructured,
      );
      await assert.rejects(
        () =>
          mcp.callTool('job_respond', {
            jobId: waitingAppJob.id,
            action: 'answer',
            answer: `Show symbol and price ${idx}`,
          }),
        assertStructured,
      );
    }

    // 3. Generic safety errors STILL fail closed as 503 SAFETY_UNAVAILABLE.
    nextSafetyError = new Error('Tinfoil safety upstream timeout');
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          content: 'Prefers concise answers.',
          kind: 'preference',
          idempotencyKey: 'generic-safety-fail-1',
        }),
      (err: unknown) => err instanceof MemoryMcpError && err.status === 503 && err.code === 'SAFETY_UNAVAILABLE',
    );
    assert.equal(submitted.length, 0, 'blocked safety checks must never submit jobs');
  } finally {
    ledger.close();
  }
});

test('POST /api/background/jobs rejects direct memory.dream and POST /api/background/memory/dream/run enforces persistent 24h manual rate limit without blocking scheduled runs', async () => {
  let nowMs = Date.parse('2027-01-06T12:00:00.000Z');
  const env = await createWorkspaceTestEnv({
    prefix: 'dream-manual-rl',
    now: () => nowMs,
    workspace: { now: () => nowMs },
  });
  let currentOwner = env.owner;
  const auth: OwnerAuth = {
    account: () => currentOwner,
    principal: () => currentOwner,
    requireManagement: async () => currentOwner,
  };
  const mountApp = () => {
    const app = express();
    app.use(express.json());
    app.use('/api/background', createBackgroundRouter({ auth, workspace: env.workspace }));
    app.use(createLoopbackErrorHandler());
    return app;
  };
  const srv = mountApp().listen(0, '127.0.0.1');
  await new Promise<void>(resolve => srv.once('listening', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/api/background`;

  try {
    // 1. Direct POST /api/background/jobs with kind: 'memory.dream' is rejected with 400.
    const directRes = await fetch(`${baseUrl}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'memory.dream',
        input: { trigger: 'manual', force: true, mode: 'auto' },
        requestId: 'direct-dream-bypass-1',
      }),
    });
    assert.equal(directRes.status, 400);
    const directBody = (await directRes.json()) as { error?: string };
    assert.match(String(directBody.error ?? ''), /cannot be submitted directly/i);

    // 2. Scheduled memory.dream runs do NOT consume the manual 24h allowance.
    env.ledger.upsertSchedule({
      ownerDid: env.owner,
      id: dreamScheduleId(env.owner),
      kind: 'memory.dream',
      title: 'Consolidate memories',
      input: { trigger: 'schedule', mode: 'auto' },
      intervalMs: 12 * 60 * 60 * 1000,
      enabled: true,
      nextRunAt: nowMs - 1_000,
    });
    assert.equal(env.ledger.enqueueDueSchedules(), 1, 'initial scheduled dream enqueues normally');

    // 3. First two manual triggers succeed (202), and replaying the 2nd requestId is idempotent (not 429).
    const run1 = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'manual-dream-1', mode: 'auto' }),
    });
    assert.equal(run1.status, 202);
    const job1 = ((await run1.json()) as { job: { id: string } }).job;
    assert.ok(job1.id);

    nowMs += 60_000; // +1m
    const run2 = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'manual-dream-2', mode: 'auto' }),
    });
    assert.equal(run2.status, 202);
    const job2 = ((await run2.json()) as { job: { id: string } }).job;
    assert.ok(job2.id && job2.id !== job1.id);

    const replay2 = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'manual-dream-2', mode: 'auto' }),
    });
    assert.equal(replay2.status, 202);
    assert.equal(((await replay2.json()) as { job: { id: string } }).job.id, job2.id);

    // 4. Third manual trigger within rolling 24h returns clean 429 DREAM_RATE_LIMITED with zero $/credits copy.
    const run3 = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'manual-dream-3', mode: 'auto' }),
    });
    assert.equal(run3.status, 429);
    const run3Body = (await run3.json()) as { code?: string; error?: string };
    assert.equal(run3Body.code, 'DREAM_RATE_LIMITED');
    assert.doesNotMatch(String(run3Body.error ?? ''), /\$\d|credits/i);
    assert.equal(
      env.ledger.getRecentManualDreamRuns(env.owner, MANUAL_DREAM_RATE_LIMIT_WINDOW_MS).length,
      MANUAL_DREAM_MAX_RUNS_PER_24H,
    );

    // 4b. POST /api/background/forget and subsequent recordDreamCompleted must NOT clear recentManualRuns!
    const forgetRes = await fetch(`${baseUrl}/forget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(forgetRes.status, 200);
    env.ledger.recordDreamCompleted(env.owner, nowMs, {
      lastDreamAt: new Date(nowMs).toISOString(),
      lastTraceId: 'dream-trace-after-forget',
      lastStatus: 'completed',
      lastSummary: 'Completed scheduled run.',
    });
    assert.equal(
      env.ledger.getRecentManualDreamRuns(env.owner, MANUAL_DREAM_RATE_LIMIT_WINDOW_MS).length,
      MANUAL_DREAM_MAX_RUNS_PER_24H,
    );
    const runAfterForget = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'manual-dream-after-forget', mode: 'auto' }),
    });
    assert.equal(runAfterForget.status, 429);
    assert.equal(((await runAfterForget.json()) as { code?: string }).code, 'DREAM_RATE_LIMITED');

    // 5. Rate limit persists across SQLite reopen (process restart) and fresh in-memory coordinator restoring synced DreamRunMeta.
    const reopenedLedger = new BackgroundJobLedger({ path: env.ledgerPath, secret: env.secret, now: () => nowMs });
    try {
      const persistedRuns = reopenedLedger.getRecentManualDreamRuns(env.owner, MANUAL_DREAM_RATE_LIMIT_WINDOW_MS);
      assert.equal(persistedRuns.length, MANUAL_DREAM_MAX_RUNS_PER_24H);
      const restartedDream = new MemoryDreamService(
        {
          coordinator: { jobs: reopenedLedger, jobRunner: { tick() {} } },
          submit: () => {
            throw new Error('should be rate-limited before submit');
          },
        } as unknown as BackgroundWorkspace,
        { now: () => nowMs },
      );
      assert.throws(
        () => restartedDream.runNow(env.owner, 'manual-dream-after-restart', 'auto'),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string; status?: number }).code === 'DREAM_RATE_LIMITED' &&
          (err as { status?: number }).status === 429,
      );
    } finally {
      reopenedLedger.close();
    }

    // 6. Another owner is unaffected by the first owner's manual dream rate limit.
    currentOwner = 'did:dht:other-dream-owner';
    const otherOwnerRun = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'other-owner-manual-1', mode: 'auto' }),
    });
    assert.equal(otherOwnerRun.status, 202);
    currentOwner = env.owner;

    // 7. Scheduled runs remain completely unaffected while manual triggers are rate-limited.
    nowMs += 12 * 60 * 60 * 1000; // +12h (still inside 24h window for manual runs 1 & 2, next schedule is due!)
    assert.equal(env.ledger.enqueueDueSchedules(), 1, 'scheduled dream still enqueues when manual limit is reached');
    const stillBlocked = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'manual-dream-still-blocked', mode: 'auto' }),
    });
    assert.equal(stillBlocked.status, 429);
    assert.equal(((await stillBlocked.json()) as { code?: string }).code, 'DREAM_RATE_LIMITED');

    // 8. Once 24h has elapsed since manual run #1, a new manual run succeeds again (rolling window).
    nowMs = Date.parse('2027-01-06T12:00:00.000Z') + MANUAL_DREAM_RATE_LIMIT_WINDOW_MS;
    const afterWindow = await fetch(`${baseUrl}/memory/dream/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'manual-dream-after-24h', mode: 'auto' }),
    });
    assert.equal(afterWindow.status, 202);
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
    env.workspace.dispose();
    await env.cleanup();
  }
});

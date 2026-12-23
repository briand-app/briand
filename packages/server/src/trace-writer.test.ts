import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  formatReasoningDetails,
  reassembleTraceChunks,
  type AnyTraceRecord,
  type AssistantTurnTrace,
} from '@briand/shared/traces';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { CaptureService } from './capture/index.js';
import { MAX_SINGLE_TRACE_BYTES, writeTrace, writeTraceBestEffort } from './trace-writer.js';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';

test('writeTrace stores normal traces directly and splits oversized traces with UTF-8 emojis cleanly', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'trace-writer.sqlite'),
    acquire: f.acquire,
    resolveBundle: async mod => internalWorkspaceBundle(mod),
  });
  const capture = new CaptureService({
    data: async (_owner, op, ctx) => dwn.execute(op, ctx?.assertActive),
  });

  try {
    const small: AssistantTurnTrace = {
      schemaVersion: 1,
      traceId: 'job-small-1',
      kind: 'assistant.turn',
      conversationId: 'conv-1',
      userMessageId: 'msg-1',
      assistantMessageId: 'msg-2',
      status: 'completed',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
      durationMs: 250,
      rounds: [
        {
          round: 0,
          phase: 'final',
          model: 'deepseek/deepseek-v4.1-flash-1017',
          finishReason: 'stop',
          durationMs: 250,
          usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
          reasoningDetails: [{ type: 'reasoning.text', text: 'Thought carefully.' }],
          assistantText: 'Done!',
          toolCalls: [],
          toolRuns: [],
          subagents: [],
        },
      ],
      createdAt: '2026-11-25T00:00:00Z',
    };

    const resSmall = await writeTrace({ capture }, owner, small);
    assert.equal(resSmall.chunked, false);
    assert.equal(resSmall.chunkCount, 0);

    // Oversized trace (~2.2 MB) with 4-byte UTF-8 emojis to verify surrogate pair boundary safety.
    const hugePrompt = '🔍✨ '.repeat(550_000);
    const large: AssistantTurnTrace = {
      ...small,
      traceId: 'job-large-1',
      systemPrompt: hugePrompt,
    };
    assert.ok(Buffer.byteLength(JSON.stringify(large), 'utf8') > MAX_SINGLE_TRACE_BYTES);

    const resLarge = await writeTrace({ capture }, owner, large);
    assert.equal(resLarge.chunked, true);
    assert.ok(resLarge.chunkCount >= 2, `Expected multiple chunks, got ${resLarge.chunkCount}`);

    const rawRows =
      (await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace', limit: 50 })).records ?? [];
    for (const row of rawRows) {
      assert.ok(
        Buffer.byteLength(JSON.stringify(row.data), 'utf8') <= MAX_SINGLE_TRACE_BYTES + 1024,
        'Every stored trace/chunk record stays well under 2 MiB limit',
      );
    }

    const chunkRows = rawRows.filter(r => r.data.kind === 'trace.chunk');
    assert.equal(chunkRows.length, resLarge.chunkCount);
    assert.ok(chunkRows.every(r => r.data.conversationId === 'conv-1'));

    const assembled = reassembleTraceChunks(rawRows.map(r => ({ ...r.data, id: r.id })));
    assert.equal(assembled.length, 2);
    const reconstructedLarge = assembled.find(t => t.traceId === 'job-large-1') as AnyTraceRecord & AssistantTurnTrace;
    assert.ok(reconstructedLarge);
    assert.equal(reconstructedLarge.id, resLarge.id);
    assert.equal(reconstructedLarge.systemPrompt, hugePrompt, 'Reassembled UTF-8 text matches verbatim');

    // Shrinking the same traceId later preserves valid reassembly without corrupting with stale chunks.
    const shrunk: AssistantTurnTrace = { ...small, traceId: 'job-large-1', systemPrompt: 'compact-now' };
    const resShrunk = await writeTrace({ capture }, owner, shrunk);
    assert.equal(resShrunk.chunked, false);
    const rawAfter =
      (await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace', limit: 50 })).records ?? [];
    const reassembledAfter = reassembleTraceChunks(rawAfter.map(r => ({ ...r.data, id: r.id })));
    const foundShrunk = reassembledAfter.find(t => t.traceId === 'job-large-1') as AssistantTurnTrace;
    assert.equal(foundShrunk.systemPrompt, 'compact-now');

    // writeTraceBestEffort swallows errors cleanly.
    const failingCapture = {
      capture: {
        upsertModule: async () => {
          throw new Error('Simulated DWN offline');
        },
      },
    };
    const bestEffort = await writeTraceBestEffort(failingCapture, owner, small);
    assert.equal(bestEffort, undefined);
  } finally {
    const ledger = new BackgroundJobLedger({
      path: join(f.dir, 'unused.sqlite'),
      secret: 'unused-secret-at-least-32-bytes-long',
    });
    const runner = new BackgroundJobRunner(ledger);
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('formatReasoningDetails formats reasoning entries and reassembleTraceChunks enforces totalParts, dedup, and contiguous indices', () => {
  assert.equal(formatReasoningDetails(undefined), undefined);
  assert.equal(formatReasoningDetails([]), undefined);
  assert.equal(
    formatReasoningDetails(['Step 1', { text: 'Step 2' }, { summary: 'Step 3' }, { type: 'reasoning.encrypted' }]),
    'Step 1\nStep 2\nStep 3',
  );
  assert.equal(
    formatReasoningDetails([{ type: 'reasoning.encrypted', data: 'abc' }], { fallbackJson: true }),
    '{"type":"reasoning.encrypted","data":"abc"}',
  );

  const payloadFull = JSON.stringify({
    schemaVersion: 1,
    traceId: 'tr-1',
    kind: 'assistant.turn',
    conversationId: 'c1',
    status: 'completed',
    systemPrompt: 'full-assembled-body',
    createdAt: '2026-12-01T00:00:00Z',
  });
  const half = Math.floor(payloadFull.length / 2);
  const p0 = payloadFull.slice(0, half);
  const p1 = payloadFull.slice(half);

  // Without chunkIds, totalParts must be honored: single partial chunk must NOT parse as complete!
  const truncatedStubOnly = reassembleTraceChunks([
    { traceId: 'tr-1', kind: 'assistant.turn', chunked: true, createdAt: '2026-12-01T00:00:00Z', status: 'completed' },
    {
      kind: 'trace.chunk',
      parentTraceId: 'tr-1',
      partIndex: 0,
      totalParts: 2,
      payload:
        '{"schemaVersion":1,"traceId":"tr-1","kind":"assistant.turn","status":"completed","systemPrompt":"TRUNCATED","createdAt":"2026-12-01T00:00:00Z"}',
    },
  ]);
  assert.equal((truncatedStubOnly[0] as AssistantTurnTrace).systemPrompt, undefined);
  assert.equal(truncatedStubOnly[0].chunked, true);

  // Duplicate partIndex 0 (missing partIndex 1) must NOT parse as complete even when chunk count == expectedTotal!
  const duplicateChunk = reassembleTraceChunks([
    {
      traceId: 'tr-1',
      kind: 'assistant.turn',
      chunked: true,
      chunkIds: ['c0', 'c1'],
      createdAt: '2026-12-01T00:00:00Z',
      status: 'completed',
    },
    { id: 'c0', kind: 'trace.chunk', parentTraceId: 'tr-1', partIndex: 0, totalParts: 2, payload: p0 },
    { id: 'c1', kind: 'trace.chunk', parentTraceId: 'tr-1', partIndex: 0, totalParts: 2, payload: p0 },
  ]);
  assert.equal((duplicateChunk[0] as AssistantTurnTrace).systemPrompt, undefined);

  // Gap in partIndex (0 and 2 instead of 0 and 1) must NOT parse as complete!
  const nonContiguous = reassembleTraceChunks([
    {
      traceId: 'tr-1',
      kind: 'assistant.turn',
      chunked: true,
      chunkIds: ['c0', 'c2'],
      createdAt: '2026-12-01T00:00:00Z',
      status: 'completed',
    },
    { id: 'c0', kind: 'trace.chunk', parentTraceId: 'tr-1', partIndex: 0, totalParts: 2, payload: p0 },
    { id: 'c2', kind: 'trace.chunk', parentTraceId: 'tr-1', partIndex: 2, totalParts: 2, payload: p1 },
  ]);
  assert.equal((nonContiguous[0] as AssistantTurnTrace).systemPrompt, undefined);

  // Valid out-of-order + duplicate chunks with contiguous 0..totalParts-1 assemble cleanly!
  const validWithDup = reassembleTraceChunks([
    { traceId: 'tr-1', kind: 'assistant.turn', chunked: true, createdAt: '2026-12-01T00:00:00Z', status: 'completed' },
    { kind: 'trace.chunk', parentTraceId: 'tr-1', partIndex: 1, totalParts: 2, payload: p1 },
    { kind: 'trace.chunk', parentTraceId: 'tr-1', partIndex: 0, totalParts: 2, payload: p0 },
    { kind: 'trace.chunk', parentTraceId: 'tr-1', partIndex: 0, totalParts: 2, payload: p0 },
  ]);
  assert.equal((validWithDup[0] as AssistantTurnTrace).systemPrompt, 'full-assembled-body');
});

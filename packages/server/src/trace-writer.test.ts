import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { formatReasoningDetails, type AssistantTurnTrace } from '@briand/shared/traces';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { CaptureService } from './capture/index.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { MAX_SINGLE_TRACE_BYTES, writeTrace, writeTraceBestEffort } from './trace-writer.js';

test('writeTrace stores normal traces directly and trims oversized traces below 1.8 MiB in a single record', async () => {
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
        },
      ],
      createdAt: '2026-11-25T00:00:00Z',
    };

    const resSmall = await writeTrace({ capture }, owner, small);
    assert.equal(resSmall.trimmed, false);

    // Oversized trace (~2.2 MB) trims bulky fields so it still lands in a single DWN record.
    const hugePrompt = '🔍✨ '.repeat(550_000);
    const large: AssistantTurnTrace = {
      ...small,
      traceId: 'job-large-1',
      systemPrompt: hugePrompt,
    };
    assert.ok(Buffer.byteLength(JSON.stringify(large), 'utf8') > MAX_SINGLE_TRACE_BYTES);

    const resLarge = await writeTrace({ capture }, owner, large);
    assert.equal(resLarge.trimmed, true);

    const rawRows =
      (await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace', limit: 50 })).records ?? [];
    assert.equal(rawRows.length, 2);
    for (const row of rawRows) {
      assert.ok(
        Buffer.byteLength(JSON.stringify(row.data), 'utf8') <= MAX_SINGLE_TRACE_BYTES,
        'Every stored trace record stays within the single-record ceiling',
      );
    }
    const storedLarge = rawRows.find(r => r.data.traceId === 'job-large-1')?.data as unknown as AssistantTurnTrace;
    assert.ok(storedLarge);
    assert.equal(storedLarge.systemPrompt, undefined);
    assert.equal(storedLarge.rounds?.length, 1);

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

test('formatReasoningDetails extracts text/summary lines and handles encrypted fallback', () => {
  assert.deepEqual([formatReasoningDetails(undefined), formatReasoningDetails([])], [undefined, undefined]);
  assert.equal(
    formatReasoningDetails(['S1', { text: 'S2' }, { summary: 'S3' }, { type: 'reasoning.encrypted' }]),
    'S1\nS2\nS3',
  );
  const enc = [{ type: 'reasoning.encrypted', data: 'abc' }];
  assert.equal(formatReasoningDetails(enc, { fallbackJson: true }), JSON.stringify(enc[0]));
});

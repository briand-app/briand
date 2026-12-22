import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { UsageLedger, projectUsageMetadata, sumReportedCosts } from './usage-ledger.js';
const date = '2026-11-05T12:00:00.000Z';
const begin = (ledger: UsageLedger, accountId = 'owner-a', operationId = 'operation-1') =>
  ledger.begin({ accountId, operationId, purpose: 'answer', requestedModel: 'requested/model', streaming: true });
const usage = {
  prompt_tokens: 120,
  completion_tokens: 30,
  total_tokens: 150,
  prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 12 },
  cost: 0.001,
};

test('durable metadata survives restart; interrupted requests remain unknown, never zero', () => {
  const directory = mkdtempSync(join(tmpdir(), 'enbox-usage-'));
  const path = join(directory, 'usage.sqlite');
  let ledger = new UsageLedger({ path, now: () => date });
  try {
    const id = begin(ledger);
    ledger.update(id, { generationId: 'generation-1' });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    ledger.close();
    ledger = new UsageLedger({ path, now: () => date });
    const entry = ledger.list('owner-a').entries[0];
    assert.equal(entry.id, id);
    assert.equal(entry.status, 'unknown');
    assert.equal(entry.inputTokens, null);
    assert.equal(entry.reportedCostDecimal, null);
    assert.equal(ledger.summary('owner-a').inputTokens.total, null);
    assert.equal(ledger.summary('owner-a').inputTokens.unknownAttempts, 1);
    assert.equal(ledger.listPendingReconciliation()[0].generationId, 'generation-1');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
test('tracks reported cached and noncached tokens, actual model and UTC date without guessed zeros', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const a = begin(ledger);
    ledger.finish(a, { status: 'completed', generationId: 'generation-a', actualModel: 'actual/model', usage });
    const b = begin(ledger);
    ledger.finish(b, { status: 'failed', usage: { prompt_tokens: 10, completion_tokens: 0 } });
    const rows = ledger.list('owner-a').entries;
    assert.equal(rows[0].cachedInputTokens, null);
    assert.equal(rows[0].nonCachedInputTokens, null);
    assert.equal(rows[1].cachedInputTokens, 80);
    assert.equal(rows[1].nonCachedInputTokens, 40);
    const total = ledger.summary('owner-a');
    assert.deepEqual(total.inputTokens, { total: '130', knownAttempts: 2, unknownAttempts: 0 });
    assert.deepEqual(total.cachedInputTokens, { total: '80', knownAttempts: 1, unknownAttempts: 1 });
    assert.equal(total.byDay[0].date, '2026-11-05');
    assert.equal(total.byModel.find(model => model.actualModel === 'actual/model')?.attempts, 1);
    assert.equal(total.byModel.find(model => model.actualModel === null)?.attempts, 1);
    assert.equal(total.providerReportedCost.unknownAttempts, 1);
  } finally {
    ledger.close();
  }
});
test('each retry is a row, but duplicate provider generations contribute once', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const first = begin(ledger);
    ledger.finish(first, { status: 'completed', generationId: 'same-generation', usage });
    const duplicate = begin(ledger);
    ledger.finish(duplicate, { status: 'completed', generationId: 'same-generation', usage });
    assert.equal(ledger.list('owner-a').entries.length, 2);
    assert.equal(ledger.list('owner-a').entries[0].duplicateOf, first);
    assert.equal(ledger.summary('owner-a').attempts, 1);
    assert.equal(ledger.summary('owner-a').providerReportedCost.total, '0.001');
    const retry = begin(ledger);
    ledger.finish(retry, { status: 'completed', generationId: 'new-generation', usage });
    assert.equal(ledger.summary('owner-a').attempts, 2);
    assert.equal(ledger.summary('owner-a').inputTokens.total, '240');
  } finally {
    ledger.close();
  }
});
test('precise provider cost survives metadata-only changes; reconciliation corrects that same row once', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const id = begin(ledger);
    const exact = '0.0000000001234567890123456789';
    ledger.update(id, { generationId: 'generation-exact', usage, reportedCostDecimal: exact });
    ledger.update(id, { actualModel: 'actual/model', providerStats: { provider_name: 'Groq' } });
    ledger.finish(id, { status: 'completed' });
    assert.equal(ledger.list('owner-a').entries[0].reportedCostDecimal, exact);
    assert.equal(ledger.list('owner-a').entries[0].costSource, 'reported-decimal');
    ledger.markReconciled(id, {
      providerStats: { total_cost: 0.002 },
      reportedCostDecimal: '0.002000000000000000000001',
    });
    ledger.markReconciled(id, {
      providerStats: { total_cost: 0.002 },
      reportedCostDecimal: '0.002000000000000000000001',
    });
    ledger.update(id, { usage: { cost: 0.001 } });
    assert.equal(ledger.summary('owner-a').attempts, 1);
    assert.equal(ledger.summary('owner-a').providerReportedCost.total, '0.002000000000000000000001');
  } finally {
    ledger.close();
  }
});
test('a fresh generation-statistics cost takes precedence over older response usage cost', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const id = begin(ledger);
    ledger.finish(id, { status: 'completed', generationId: 'generation-stats', usage });
    ledger.markReconciled(id, { providerStats: { total_cost: 0.003 } });
    assert.equal(ledger.summary('owner-a').providerReportedCost.total, '0.003');
    assert.equal(ledger.list('owner-a').entries[0].usage?.cost, 0.001);
  } finally {
    ledger.close();
  }
});
test('own-account reads and pagination cannot expose or move another account generation', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const a = begin(ledger);
    ledger.finish(a, { status: 'completed', generationId: 'owned', usage });
    const b = begin(ledger, 'owner-b');
    assert.throws(() => ledger.finish(b, { status: 'completed', generationId: 'owned', usage }), /conflicts/);
    assert.equal(ledger.summary('owner-b').inputTokens.total, null);
    assert.equal(ledger.summary('owner-a').inputTokens.total, '120');
    assert.equal(ledger.list('owner-b').entries[0].generationId, null);
    const c = begin(ledger);
    ledger.finish(c, { status: 'failed' });
    const first = ledger.list('owner-a', { limit: 1 });
    assert.equal(first.entries[0].id, c);
    assert.equal(ledger.list('owner-a', { limit: 1, cursor: first.nextCursor! }).entries[0].id, a);
    assert.equal(ledger.summary('owner-a', { from: '2026-11-06T00:00:00Z' }).attempts, 0);
  } finally {
    ledger.close();
  }
});
test('reconciliation is durable, bounded and can retain a final unknown outcome', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const id = begin(ledger);
    ledger.finish(id, { status: 'cancelled', generationId: 'cancelled-generation' });
    assert.equal(ledger.listPendingReconciliation().length, 1);
    ledger.deferReconciliation(id, '2026-11-05T13:00:00Z', 'provider_unavailable');
    assert.equal(ledger.listPendingReconciliation().length, 0);
    assert.equal(ledger.listPendingReconciliation(5, '2026-11-05T14:00:00Z')[0].reconcileAttempts, 1);
    ledger.deferReconciliation(id, null, 'generation_not_found');
    assert.equal(ledger.listPendingReconciliation(5, '2026-11-06T00:00:00Z').length, 0);
    assert.equal(ledger.list('owner-a').entries[0].reportedCostDecimal, null);
    assert.equal(ledger.list('owner-a').entries[0].reconciliation, 'unavailable');
  } finally {
    ledger.close();
  }
});
test('projection retains numeric API statistics without persisting text, searches or credentials', () => {
  const value = projectUsageMetadata({
    prompt_tokens: 42,
    details: { cached_tokens: 10, prompt: 'private prompt' },
    query: 'private search',
    response: 'private response',
    headers: { authorization: 'secret' },
    api_key: 'key',
    arbitraryString: 'private',
    cost: '0.00000000000000001',
  });
  assert.deepEqual(value, { prompt_tokens: 42, details: { cached_tokens: 10 }, cost: '0.00000000000000001' });
  assert.deepEqual(
    projectUsageMetadata(
      {
        provider_name: 'Groq',
        finish_reason: 'stop',
        created_at: date,
        latency: 14,
        prompt: 'private',
        query: 'secret',
        choices: [{ content: 'reply' }],
      },
      true,
    ),
    { provider_name: 'Groq', finish_reason: 'stop', created_at: date, latency: 14 },
  );
  assert.equal(sumReportedCosts(['0.1', '0.2', '1e-20']), '0.30000000000000000001');
  assert.equal(sumReportedCosts([]), null);
  assert.equal(sumReportedCosts(['0']), '0');
});

test('numeric statistic arrays are bounded and keep shape without text or credentials', () => {
  const result = projectUsageMetadata({
    histogram: [1, null, true, 'private text', { count: 4, authorization: 'secret' }],
    nested: { samples: Array.from({ length: 50 }, (_, index) => index) },
    prompt: ['private input'],
  });
  assert.deepEqual(result?.histogram, [1, null, true, null, { count: 4 }]);
  assert.equal((result?.nested as { samples: number[] }).samples.length, 32);
  assert.equal('prompt' in result!, false);
});

test('reported decimal discounts and credits retain precision without becoming inferred costs', () => {
  const metadata = {
    cache_discount: '0.000000000000000123456789',
    credits: '1.234567890123456789e-8',
    discount: 'not-a-number',
    total_credits: '<script>private</script>',
  };
  assert.deepEqual(projectUsageMetadata(metadata), {
    cache_discount: metadata.cache_discount,
    credits: metadata.credits,
  });
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const id = begin(ledger);
    ledger.finish(id, {
      status: 'completed',
      usage: metadata,
      providerStats: { cache_discount: metadata.cache_discount },
    });
    const row = ledger.list('owner-a').entries[0];
    assert.equal(row.usage?.credits, metadata.credits);
    assert.equal(row.providerStats?.cache_discount, metadata.cache_discount);
    assert.equal(row.reportedCostDecimal, null);
    assert.equal(ledger.summary('owner-a').providerReportedCost.total, null);
  } finally {
    ledger.close();
  }
});

test('reconciliation preserves observed aggregate counters and a once-only untruncated usage snapshot', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const original = {
      input_tokens: 500,
      output_tokens: 120,
      input_tokens_details: { cached_tokens: 300 },
      output_tokens_details: { reasoning_tokens: 40 },
      cost: '0.2',
      details: { a: { b: { c: { count: 7 } } } },
    };
    const id = begin(ledger);
    ledger.finish(id, { status: 'completed', generationId: 'aggregate-generation', usage: original });
    const observed = ledger.list('owner-a').entries[0].usage;
    ledger.markReconciled(id, {
      usage: {
        prompt_tokens: 80,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 20 },
        completion_tokens_details: { reasoning_tokens: 10 },
        cost: 0.3,
      },
      providerStats: {
        native_tokens_prompt: 80,
        native_tokens_completion: 30,
        observed_response_usage: { input_tokens: 999 },
      },
      reportedCostDecimal: '0.3',
    });
    let row = ledger.list('owner-a').entries[0];
    assert.equal(row.inputTokens, 500);
    assert.equal(row.outputTokens, 120);
    assert.equal(row.cachedInputTokens, 300);
    assert.equal(row.nonCachedInputTokens, 200);
    assert.equal(row.reasoningTokens, 40);
    assert.equal(row.usage?.prompt_tokens, undefined);
    assert.equal(row.usage?.cost, '0.2');
    assert.equal(row.reportedCostDecimal, '0.3');
    assert.deepEqual(row.providerStats?.observed_response_usage, observed);
    assert.equal(row.providerStats?.native_tokens_prompt, 80);
    ledger.markReconciled(id, {
      usage: { prompt_tokens: 60, completion_tokens: 20 },
      providerStats: { native_tokens_prompt: 60, observed_response_usage: { input_tokens: 888 } },
      reportedCostDecimal: '0.4',
    });
    row = ledger.list('owner-a').entries[0];
    assert.deepEqual(row.providerStats?.observed_response_usage, observed);
    assert.equal(row.inputTokens, 500);
    assert.equal(row.providerStats?.native_tokens_prompt, 60);
    assert.equal(row.reportedCostDecimal, '0.4');
  } finally {
    ledger.close();
  }
});
test('generation statistics fill missing counters while original absent usage remains explicit', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const id = begin(ledger);
    ledger.finish(id, { status: 'completed', generationId: 'partial-generation', usage: { prompt_tokens: 500 } });
    ledger.markReconciled(id, {
      usage: { prompt_tokens: 80, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } },
    });
    const row = ledger.list('owner-a').entries[0];
    assert.equal(row.inputTokens, 500);
    assert.equal(row.outputTokens, 30);
    assert.equal(row.cachedInputTokens, 20);
    assert.equal(row.nonCachedInputTokens, 480);
    assert.deepEqual(row.providerStats?.observed_response_usage, { prompt_tokens: 500 });
    const missing = begin(ledger);
    ledger.finish(missing, { status: 'unknown', generationId: 'missing-generation' });
    ledger.markReconciled(missing, { usage: { prompt_tokens: 4, completion_tokens: 2 } });
    ledger.markReconciled(missing, { usage: { prompt_tokens: 6 } });
    const restored = ledger.list('owner-a').entries.find(item => item.id === missing)!;
    assert.equal(restored.providerStats?.observed_response_usage, null);
    assert.equal(restored.inputTokens, 4);
  } finally {
    ledger.close();
  }
});

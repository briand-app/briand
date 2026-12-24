import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatMicros, UsageLedger, usdToMicros } from './usage-ledger.js';

const date = '2026-11-05T12:00:00.000Z';
const begin = (ledger: UsageLedger, accountId = 'owner-a', operationId = 'operation-1', purpose = 'answer') =>
  ledger.begin({ accountId, operationId, purpose, requestedModel: 'requested/model', streaming: true });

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
    assert.equal(entry.costMicros, null);
    assert.equal(entry.reportedCostDecimal, null);
    assert.equal(ledger.summary('owner-a').inputTokens.total, null);
    assert.equal(ledger.summary('owner-a').inputTokens.unknownAttempts, 1);
    assert.equal(ledger.listUnpricedGenerations()[0].generationId, 'generation-1');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SQL summary aggregates tokens, integer micro-USD cost, actual model, UTC date, and purpose without guessed zeros', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const a = begin(ledger, 'owner-a', 'op-1', 'answer');
    ledger.finish(a, {
      status: 'completed',
      generationId: 'generation-a',
      actualModel: 'actual/model',
      inputTokens: 120,
      outputTokens: 30,
      costMicros: 1_000,
    });
    const b = begin(ledger, 'owner-a', 'op-2', 'media');
    ledger.finish(b, { status: 'failed', usage: { prompt_tokens: 10, completion_tokens: 0 } });
    const total = ledger.summary('owner-a');
    assert.deepEqual(total.inputTokens, { total: '130', knownAttempts: 2, unknownAttempts: 0 });
    assert.deepEqual(total.outputTokens, { total: '30', knownAttempts: 2, unknownAttempts: 0 });
    assert.equal(total.costMicros, 1_000);
    assert.deepEqual(total.providerReportedCost, { total: '0.001', knownAttempts: 1, unknownAttempts: 1 });
    assert.equal(total.byDay[0].date, '2026-11-05');
    assert.equal(total.byModel.find(model => model.actualModel === 'actual/model')?.attempts, 1);
    assert.equal(total.byModel.find(model => model.actualModel === null)?.attempts, 1);
    assert.equal(ledger.accountSpentMicros('owner-a'), 1_000);

    const byPurpose = ledger.accountPurposeSummary('owner-a');
    assert.equal(byPurpose.totalSpentMicros, 1_000);
    assert.equal(byPurpose.periodCalls, 2);
    assert.equal(byPurpose.byPurpose[0].purpose, 'answer');
    assert.equal(byPurpose.byPurpose[0].spentMicros, 1_000);

    const totals = ledger.listAccountTotals();
    assert.equal(totals.spentMap.get('owner-a'), 1_000);
    assert.equal(totals.accounts[0].totalCostUsd, '0.001');
  } finally {
    ledger.close();
  }
});

test('cost survives metadata-only changes, reportedCostDecimal converts cleanly, and usdToMicros/formatMicros stay exact', () => {
  assert.equal(usdToMicros('1.2500'), 1_250_000);
  assert.equal(usdToMicros('0'), 0);
  assert.equal(usdToMicros(0.00045), 450);
  assert.equal(usdToMicros('not-a-number'), null);
  assert.equal(usdToMicros('-1'), null);
  assert.equal(formatMicros(1_250_000), '1.25');
  assert.equal(formatMicros(450), '0.00045');
  assert.equal(formatMicros(0), '0');
  assert.equal(formatMicros(null), null);

  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const id = begin(ledger);
    ledger.update(id, {
      generationId: 'generation-exact',
      inputTokens: 100,
      outputTokens: 20,
      reportedCostDecimal: '1.2500',
    });
    ledger.update(id, { actualModel: 'actual/model' });
    ledger.finish(id, { status: 'completed' });
    const entry = ledger.list('owner-a').entries[0];
    assert.equal(entry.costMicros, 1_250_000);
    assert.equal(entry.reportedCostDecimal, '1.25');
    assert.equal(entry.inputTokens, 100);
    assert.equal(ledger.summary('owner-a').providerReportedCost.total, '1.25');
    assert.throws(() => ledger.update(id, { reportedCostDecimal: 'bad' }), /Invalid reported provider cost/);
  } finally {
    ledger.close();
  }
});

test('own-account reads and pagination cannot expose or move another account generation', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const a = begin(ledger);
    ledger.finish(a, {
      status: 'completed',
      generationId: 'owned',
      inputTokens: 120,
      outputTokens: 30,
      costMicros: 1_000,
    });
    const b = begin(ledger, 'owner-b');
    assert.throws(
      () => ledger.finish(b, { status: 'completed', generationId: 'owned', inputTokens: 120, outputTokens: 30 }),
      /conflicts/,
    );
    assert.equal(ledger.summary('owner-b').inputTokens.total, null);
    assert.equal(ledger.summary('owner-a').inputTokens.total, '120');
    assert.equal(ledger.list('owner-b').entries[0].generationId, null);

    const c = begin(ledger);
    ledger.finish(c, { status: 'failed' });
    const first = ledger.list('owner-a', { limit: 1 });
    assert.equal(first.entries[0].id, c);
    assert.equal(ledger.list('owner-a', { limit: 1, cursor: first.nextCursor! }).entries[0].id, a);
    assert.equal(ledger.summary('owner-a', { from: '2026-11-06T00:00:00Z' }).attempts, 0);
    assert.equal(ledger.globalSummary({ accountId: 'owner-a' }).attempts, 2);
    assert.equal(ledger.listRecent({ accountId: 'owner-a', limit: 1 })[0].id, c);
  } finally {
    ledger.close();
  }
});

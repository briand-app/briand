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

    const monthly = ledger.monthlyCosts({ from: '2026-11-01', to: '2026-12-01' });
    assert.equal(monthly[0].inference, 1000);
    assert.equal(monthly[0].unknown, 1);
    const breakdown = ledger.costBreakdown({ accountId: 'owner-a' });
    assert.equal(breakdown.byPurpose[0].purpose, 'answer');
    assert.equal(breakdown.byPurpose[1].providerReportedCost.total, null);
    assert.equal(breakdown.unpriced.total, 1);
    assert.equal(breakdown.unpriced.tracked, 0);
    assert.equal(ledger.costBreakdown({ from: '2026-12-01' }).byPurpose.length, 0);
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

test('each retry is a diagnostic row, but duplicate provider generations count once and merge late metadata', () => {
  const ledger = new UsageLedger({ path: ':memory:', now: () => date });
  try {
    const first = begin(ledger, 'owner-a', 'op-1', 'answer');
    ledger.finish(first, {
      status: 'completed',
      generationId: 'gen-1',
      actualModel: 'model/a',
      costMicros: 1_250,
      inputTokens: 20,
      outputTokens: 5,
      httpStatus: 200,
    });
    const duplicate = begin(ledger, 'owner-a', 'op-1', 'answer');
    ledger.finish(duplicate, {
      status: 'completed',
      generationId: 'gen-1',
      actualModel: 'model/a',
      costMicros: 1_250,
      inputTokens: 20,
      outputTokens: 5,
      httpStatus: 200,
    });
    const second = begin(ledger, 'owner-a', 'op-2', 'answer');
    ledger.finish(second, {
      status: 'completed',
      generationId: 'gen-2',
      actualModel: 'model/a',
      costMicros: 1_250,
      inputTokens: 20,
      outputTokens: 5,
      httpStatus: 200,
    });

    assert.equal(ledger.list('owner-a').entries.length, 3);
    assert.equal(ledger.listRecent({ accountId: 'owner-a' }).length, 3);
    const dupEntry = ledger.list('owner-a').entries.find(e => e.id === duplicate)!;
    assert.equal(dupEntry.generationId, 'gen-1');
    assert.equal(dupEntry.costMicros, null);
    assert.equal(dupEntry.inputTokens, null);
    assert.equal(dupEntry.outputTokens, null);

    const summary = ledger.summary('owner-a');
    assert.equal(summary.attempts, 2);
    assert.equal(summary.costMicros, 2_500);
    assert.equal(summary.inputTokens.total, '40');
    assert.equal(summary.outputTokens.total, '10');
    assert.equal(ledger.globalSummary({ accountId: 'owner-a' }).attempts, 2);
    assert.equal(ledger.globalSummary({ accountId: 'owner-a' }).costMicros, 2_500);
    assert.equal(ledger.accountSpentMicros('owner-a'), 2_500);

    const purpose = ledger.accountPurposeSummary('owner-a');
    assert.equal(purpose.totalSpentMicros, 2_500);
    assert.equal(purpose.periodSpentMicros, 2_500);
    assert.equal(purpose.periodCalls, 2);
    assert.equal(purpose.periodInputTokens, 40);

    const totals = ledger.listAccountTotals();
    assert.equal(totals.spentMap.get('owner-a'), 2_500);
    assert.equal(totals.accounts[0].attempts, 2);

    // Late metadata on a duplicate merges into the canonical row without clobbering known fields when omitted
    const lateCanon = begin(ledger, 'owner-a', 'op-3', 'answer');
    ledger.finish(lateCanon, { status: 'unknown', generationId: 'gen-late', httpStatus: 200 });
    assert.equal(
      ledger.listUnpricedGenerations().some(r => r.id === lateCanon),
      true,
    );

    const lateDup = begin(ledger, 'owner-a', 'op-3', 'answer');
    ledger.finish(lateDup, {
      status: 'completed',
      generationId: 'gen-late',
      actualModel: 'model/late',
      costMicros: 750,
      inputTokens: 15,
      outputTokens: 4,
    });
    // Subsequent duplicate omitting cost/tokens/model must not clobber canonical values
    const lateDup2 = begin(ledger, 'owner-a', 'op-3', 'answer');
    ledger.finish(lateDup2, { status: 'completed', generationId: 'gen-late' });
    // Later failed duplicate keeps its own diagnostic status without downgrading canonical completion
    const lateDupFail = begin(ledger, 'owner-a', 'op-3', 'answer');
    ledger.finish(lateDupFail, { status: 'failed', generationId: 'gen-late' });

    const canonEntry = ledger.list('owner-a').entries.find(e => e.id === lateCanon)!;
    assert.equal(canonEntry.status, 'completed');
    assert.equal(canonEntry.costMicros, 750);
    assert.equal(canonEntry.inputTokens, 15);
    assert.equal(canonEntry.outputTokens, 4);
    assert.equal(canonEntry.actualModel, 'model/late');
    assert.equal(canonEntry.httpStatus, 200);
    assert.equal(ledger.list('owner-a').entries.find(e => e.id === lateDupFail)!.status, 'failed');
    assert.equal(ledger.listUnpricedGenerations().length, 0);

    // Failed canonical row is promoted to completed when a duplicate completes
    const failCanon = begin(ledger, 'owner-a', 'op-fail', 'answer');
    ledger.finish(failCanon, { status: 'failed', generationId: 'gen-fail-recover' });
    const failRecoverDup = begin(ledger, 'owner-a', 'op-fail', 'answer');
    ledger.finish(failRecoverDup, {
      status: 'completed',
      generationId: 'gen-fail-recover',
      costMicros: 300,
      inputTokens: 10,
    });
    assert.equal(ledger.list('owner-a').entries.find(e => e.id === failCanon)!.status, 'completed');

    // Rescue pre-generationId metadata from a duplicate row when the canonical row lacked it
    const rescueCanon = begin(ledger, 'owner-a', 'op-4', 'answer');
    ledger.finish(rescueCanon, { status: 'unknown', generationId: 'gen-rescue' });
    const rescueDup = begin(ledger, 'owner-a', 'op-4', 'answer');
    ledger.update(rescueDup, { actualModel: 'model/rescued', costMicros: 500, inputTokens: 12, outputTokens: 3 });
    ledger.finish(rescueDup, { status: 'completed', generationId: 'gen-rescue' });
    const rescuedEntry = ledger.list('owner-a').entries.find(e => e.id === rescueCanon)!;
    assert.equal(rescuedEntry.status, 'completed');
    assert.equal(rescuedEntry.costMicros, 500);
    assert.equal(rescuedEntry.inputTokens, 12);
    assert.equal(rescuedEntry.outputTokens, 3);
    assert.equal(rescuedEntry.actualModel, 'model/rescued');
    assert.equal(ledger.accountSpentMicros('owner-a'), 2_500 + 750 + 300 + 500);
    assert.equal(ledger.summary('owner-a').statuses.completed, 5);
    assert.equal(ledger.summary('owner-a').statuses.failed, 0);
    assert.equal(ledger.summary('owner-a').statuses.unknown, 0);

    // Cross-account duplicate generation still throws and preserves isolation
    const other = begin(ledger, 'owner-b', 'op-other', 'answer');
    assert.throws(
      () => ledger.finish(other, { status: 'completed', generationId: 'gen-1', costMicros: 1_250, inputTokens: 20 }),
      /conflicts/,
    );
    assert.equal(ledger.accountSpentMicros('owner-b'), 0);
  } finally {
    ledger.close();
  }
});

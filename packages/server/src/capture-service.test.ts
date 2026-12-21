import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { findModule } from '@briand/shared/module-directory';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { CaptureService, isExcerptSupported, parseGeneratedJson, type CaptureInput } from './capture-service.js';
import { isExplicitUpdateRequest } from './record-requests.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Capture job did not reach its expected state.');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('structured model output is read despite words after it or a dropped final bracket, and nothing else', () => {
  assert.deepEqual(parseGeneratedJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseGeneratedJson('{"a":{"b":[1,2]}} Let me know if you want changes.'), { a: { b: [1, 2] } });
  // The slip that made every plan in a build unreadable: one closing brace short, so a later key lands a level deep.
  assert.deepEqual(
    parseGeneratedJson('{"name":"Board","workflow":{"outcome":"x","interactions":[{"uses":[]}],"dataSources":[]}'),
    { name: 'Board', workflow: { outcome: 'x', interactions: [{ uses: [] }], dataSources: [] } },
  );
  assert.deepEqual(parseGeneratedJson('[1,{"b":"]}"}'), [1, { b: ']}' }]);
  for (const text of ['', 'not json', '{"a":1]}', '{"a":"cut off in a string', '{"a":1,}']) {
    assert.throws(() => parseGeneratedJson(text), /invalid structured response/, text);
  }
});
test('routine capture saves under consent, deduplicates across channels, and requires review for sensitive changes and edited drafts', async () => {
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'capture-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === STOCKS_PROTOCOL_URI ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'capture-jobs.sqlite'),
    secret: 'test-capture-encryption-key-at-least-32-bytes',
  });
  const capture = new CaptureService({ data: async (_owner, op, context) => dwn.execute(op, context?.assertActive) });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  runner.register('capture.records', (input, context) => capture.run(input, context));
  runner.register('capture.undo', (input, context) => capture.undo(input, context));
  const submit = (sourceId: string, data: Record<string, unknown>, text: string, source: 'site' | 'mcp' = 'site') => {
    const input: CaptureInput = {
      source,
      sourceId,
      text,
      candidates: [{ module: STOCKS_PROTOCOL_URI, path: 'holding', data, excerpt: text, confidence: 0.99 }],
    };
    const job = ledger.enqueue({
      ownerDid: f.owner.did.uri,
      kind: 'capture.records',
      title: 'Capture stock data',
      input,
      idempotencyKey: sourceId,
    });
    runner.tick();
    return job;
  };
  try {
    // Exercise the private import path, including issuer-defined matching and review hints.
    const imported = {
      ...f.stockBundle,
      source: 'imported' as const,
      capture: {
        identityFields: { holding: ['symbol'] },
        sensitiveFields: ['shares', 'averageCost'],
      },
    };
    await capture.upsertModule(
      f.owner.did.uri,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: imported,
        updatedAt: new Date().toISOString(),
      },
      'import-private-stocks',
    );
    assert.equal(
      (await capture.directory(f.owner.did.uri)).find(module => module.bundle.definition.module === STOCKS_PROTOCOL_URI)
        ?.bundle.source,
      'imported',
    );
    await capture.setPolicy(f.owner.did.uri, STOCKS_PROTOCOL_URI, 'automatic', 'enable-stocks');
    runner.start();
    const first = submit('site-message-1', { symbol: 'EXAMPLE', status: 'watching' }, 'Add EXAMPLE to my watchlist.');
    await until(() => ledger.get(f.owner.did.uri, first.id).status === 'succeeded');
    const repeat = submit(
      'mcp-message-1',
      { symbol: 'EXAMPLE', status: 'watching' },
      'Add EXAMPLE to my watchlist.',
      'mcp',
    );
    await until(() => ledger.get(f.owner.did.uri, repeat.id).status === 'succeeded');
    assert.equal((ledger.get(f.owner.did.uri, repeat.id).result as any).records[0].status, 'duplicate');
    // Changing the schema contract expires the original automatic-consent fingerprint.
    const holdingSchemaUri = Object.keys(imported.schemas)[0];
    const revised = {
      ...imported,
      schemas: {
        ...imported.schemas,
        [holdingSchemaUri]: {
          ...(imported.schemas[holdingSchemaUri] as Record<string, unknown>),
          description: 'Revised holding schema contract.',
        },
      },
    };
    await capture.upsertModule(
      f.owner.did.uri,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: revised,
        updatedAt: new Date().toISOString(),
      },
      'revise-private-schema-contract',
    );
    const changed = submit('changed-fingerprint', { symbol: 'RECHECK', status: 'watching' }, 'Watch RECHECK.');
    await until(() => ledger.get(f.owner.did.uri, changed.id).status === 'waiting_review');
    const changeReview = (await capture.reviews(f.owner.did.uri)).find(item => item.jobId === changed.id)!;
    assert.match(changeReview.reason, /not enabled for this module version/i);
    await capture.decideReview(f.owner.did.uri, changeReview.reviewId, 'dismissed', 'dismiss-old-fingerprint');
    ledger.resume(f.owner.did.uri, changed.id);
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, changed.id).status === 'succeeded');
    await capture.setPolicy(f.owner.did.uri, STOCKS_PROTOCOL_URI, 'automatic', 'approve-new-fingerprint');
    const sensitive = submit(
      'site-message-2',
      { symbol: 'EXAMPLE', status: 'holding', shares: 2 },
      'I own 2 shares of EXAMPLE.',
    );
    await until(() => ledger.get(f.owner.did.uri, sensitive.id).status === 'waiting_review');
    const before = await dwn.execute({ operation: 'query', module: STOCKS_PROTOCOL_URI, path: 'holding' });
    assert.equal(before.records?.length, 1);
    assert.equal(before.records?.[0].data.status, 'watching');
    const review = (await capture.reviews(f.owner.did.uri)).find(review => review.jobId === sensitive.id)!;
    assert.match(review.reason, /sensitive/);
    await capture.decideReview(f.owner.did.uri, review.reviewId, 'approved', 'approve-edited-shares', {
      symbol: 'EXAMPLE',
      status: 'holding',
      shares: 5,
    });
    ledger.resume(f.owner.did.uri, sensitive.id);
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, sensitive.id).status === 'succeeded');
    const after = await dwn.execute({ operation: 'query', module: STOCKS_PROTOCOL_URI, path: 'holding' });
    assert.equal(after.records?.length, 1);
    assert.equal(after.records?.[0].data.shares, 5, 'User-edited review replaces the earlier resolved draft');
    assert.equal(after.records?.[0].id, before.records?.[0].id);
    const receipts = await capture.receipts(f.owner.did.uri);
    const editedReceipt = receipts.find(item => (item.after as any).shares === 5)!;
    const undo = ledger.enqueue({
      ownerDid: f.owner.did.uri,
      kind: 'capture.undo',
      title: 'Undo captured update',
      input: { operationId: editedReceipt.operationId },
      idempotencyKey: 'undo-edited',
    });
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, undo.id).status === 'succeeded');
    assert.deepEqual((await capture.records(f.owner.did.uri, STOCKS_PROTOCOL_URI, 'holding'))[0].data, {
      symbol: 'EXAMPLE',
      status: 'watching',
    });
    const fresh = submit('temporary-stock', { symbol: 'TEMP', status: 'watching' }, 'Watch TEMP.');
    await until(() => ledger.get(f.owner.did.uri, fresh.id).status === 'succeeded');
    const freshReceipt = (await capture.receipts(f.owner.did.uri)).find(item => (item.after as any).symbol === 'TEMP')!;
    const remove = ledger.enqueue({
      ownerDid: f.owner.did.uri,
      kind: 'capture.undo',
      title: 'Undo captured create',
      input: { operationId: freshReceipt.operationId },
      idempotencyKey: 'undo-created',
    });
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, remove.id).status === 'succeeded');
    assert.equal((await capture.records(f.owner.did.uri, STOCKS_PROTOCOL_URI, 'holding')).length, 1);
    assert.ok(
      (await capture.receipts(f.owner.did.uri)).find(item => item.operationId === freshReceipt.operationId)?.undoneAt,
    );
    // Undo never overwrites a later edit, and says so rather than waiting in the Inbox for nothing.
    const kept = submit('kept-stock', { symbol: 'KEPT', status: 'watching' }, 'Watch KEPT.');
    await until(() => ledger.get(f.owner.did.uri, kept.id).status === 'succeeded');
    const keptReceipt = (await capture.receipts(f.owner.did.uri)).find(item => (item.after as any).symbol === 'KEPT')!;
    const keptRecord = (
      await dwn.execute({
        operation: 'query',
        module: STOCKS_PROTOCOL_URI,
        path: 'holding',
        recordId: keptReceipt.recordId,
      })
    ).records![0];
    await dwn.execute({
      operation: 'commit',
      module: STOCKS_PROTOCOL_URI,
      path: 'holding',
      operationId: 'edit-kept',
      recordId: keptReceipt.recordId,
      expectedDataCid: keptRecord.dataCid,
      data: { ...keptRecord.data, notes: 'Edited by hand' },
    });
    const lateUndo = ledger.enqueue({
      ownerDid: f.owner.did.uri,
      kind: 'capture.undo',
      title: 'Undo captured create',
      input: { operationId: keptReceipt.operationId },
      idempotencyKey: 'undo-kept',
    });
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, lateUndo.id).status === 'failed');
    assert.equal(ledger.get(f.owner.did.uri, lateUndo.id).error?.code, 'UNDO_RECORD_CHANGED');
    await dwn.execute({
      operation: 'commit',
      module: STOCKS_PROTOCOL_URI,
      path: 'holding',
      operationId: 'conflict-a',
      data: { symbol: 'DUPLICATE', status: 'watching', notes: 'First' },
    });
    const secondMatch = await dwn.execute({
      operation: 'commit',
      module: STOCKS_PROTOCOL_URI,
      path: 'holding',
      operationId: 'conflict-b',
      data: { symbol: 'DUPLICATE', status: 'watching', notes: 'Second' },
    });
    const conflicted = submit(
      'conflicting-source',
      { symbol: 'DUPLICATE', status: 'watching', notes: 'Updated note' },
      'Update my DUPLICATE note.',
    );
    await until(() => ledger.get(f.owner.did.uri, conflicted.id).status === 'waiting_review');
    const conflictReview = (await capture.reviews(f.owner.did.uri)).find(item => item.jobId === conflicted.id)!;
    assert.equal(conflictReview.recordChoices?.length, 2);
    await capture.decideReview(
      f.owner.did.uri,
      conflictReview.reviewId,
      'approved',
      'choose-existing',
      conflictReview.candidate.data,
      secondMatch.recordId,
    );
    ledger.resume(f.owner.did.uri, conflicted.id);
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, conflicted.id).status === 'succeeded');
    const resolved = (await capture.records(f.owner.did.uri, STOCKS_PROTOCOL_URI, 'holding')).filter(
      record => record.data.symbol === 'DUPLICATE',
    );
    assert.equal(resolved.find(record => record.id === secondMatch.recordId)?.data.notes, 'Updated note');
    assert.equal(resolved.find(record => record.id !== secondMatch.recordId)?.data.notes, 'First');
    await capture.setPolicy(f.owner.did.uri, STOCKS_PROTOCOL_URI, 'disabled', 'disable-stocks');
    const disabled = submit('site-message-3', { symbol: 'ANOTHER', status: 'watching' }, 'Watch ANOTHER.');
    await until(() => ledger.get(f.owner.did.uri, disabled.id).status === 'succeeded');
    assert.equal(
      (await dwn.execute({ operation: 'query', module: STOCKS_PROTOCOL_URI, path: 'holding' })).records?.length,
      4,
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('a newly recognized module opens review and can opt into routine saving while granting access', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const moduleUri = f.stockBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'new-module-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? (uri === moduleUri ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'new-module-jobs.sqlite'),
    secret: 'new-module-capture-test-encryption-secret',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  let authorized = false;
  const capture = new CaptureService({
    data: async (_owner, operation, context) => {
      if ('module' in operation && operation.module === moduleUri && !authorized)
        throw new Error('Module access has not been approved.');
      const result = await dwn.execute(operation, context?.assertActive);
      return operation.operation === 'status' && !authorized
        ? { ...result, modules: result.modules?.filter(uri => uri !== moduleUri) }
        : result;
    },
  });
  runner.register('capture.records', (input, context) => capture.run(input, context));
  const submit = (sourceId: string, symbol: string) =>
    ledger.enqueue({
      ownerDid: f.owner.did.uri,
      kind: 'capture.records',
      title: 'Recognize a module',
      idempotencyKey: sourceId,
      input: {
        source: 'site',
        sourceId,
        text: `Save a watchlist named ${symbol}.`,
        candidates: [
          {
            module: moduleUri,
            path: 'watchlist',
            data: { name: symbol },
            excerpt: `Save a watchlist named ${symbol}.`,
            confidence: 0.99,
          },
        ],
      },
    });
  try {
    const job = submit('first-module', 'FIRST');
    runner.start();
    await until(() => ledger.get(f.owner.did.uri, job.id).status === 'waiting_review');
    assert.equal(ledger.get(f.owner.did.uri, job.id).error?.code, 'CAPTURE_MODULE_ACCESS_REQUIRED');
    const review = (await capture.reviews(f.owner.did.uri))[0];
    assert.match(review.reason, /enable wallet access/);
    authorized = true;
    await capture.setPolicy(f.owner.did.uri, moduleUri, 'automatic', 'opt-in-during-review');
    await capture.decideReview(f.owner.did.uri, review.reviewId, 'approved', 'approve-first-module');
    ledger.resume(f.owner.did.uri, job.id);
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, job.id).status === 'succeeded');
    const next = submit('routine-after-opt-in', 'NEXT');
    runner.tick();
    await until(() => ledger.get(f.owner.did.uri, next.id).status === 'succeeded');
    assert.equal((await capture.records(f.owner.did.uri, moduleUri, 'watchlist')).length, 2);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('a request with several records waits once, so the owner can review them together', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'batch-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === STOCKS_PROTOCOL_URI ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'batch-jobs.sqlite'),
    secret: 'test-capture-encryption-key-at-least-32-bytes',
  });
  const capture = new CaptureService({ data: async (_owner, op, context) => dwn.execute(op, context?.assertActive) });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  runner.register('capture.records', (input, context) => capture.run(input, context));
  try {
    await capture.upsertModule(
      owner,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: { ...f.stockBundle, source: 'imported', capture: { sensitiveFields: ['shares'] } },
        updatedAt: new Date().toISOString(),
      },
      'import-private-stocks',
    );
    runner.start();
    const text = 'I own 3 shares of EXA, 5 of EXB and 7 of EXC.';
    const holdings = [
      ['EXA', 3],
      ['EXB', 5],
      ['EXC', 7],
    ] as const;
    const input: CaptureInput = {
      source: 'site',
      sourceId: 'three-holdings',
      text,
      candidates: holdings.map(([symbol, shares]) => ({
        module: STOCKS_PROTOCOL_URI,
        path: 'holding',
        data: { symbol, status: 'holding', shares },
        excerpt: text,
        confidence: 0.99,
      })),
    };
    const job = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Capture holdings',
      input,
      idempotencyKey: 'three-holdings',
    });
    runner.tick();
    await until(() => ledger.get(owner, job.id).status === 'waiting_review');
    const reviews = (await capture.reviews(owner)).filter(review => review.jobId === job.id);
    assert.equal(reviews.length, 3, 'every record is ready for review after the first pass');
    const waiting = ledger.get(owner, job.id).result as { reviewIds: string[] };
    assert.deepEqual([...waiting.reviewIds].sort(), reviews.map(review => review.reviewId).sort());
    assert.equal(ledger.get(owner, job.id).error?.message, '3 records are waiting for your review.');

    // Two approved, one dismissed, then a single resume finishes the request.
    const [first, second, third] = reviews.sort((a, b) =>
      String(a.candidate.data.symbol).localeCompare(String(b.candidate.data.symbol)),
    );
    await capture.decideReview(owner, first.reviewId, 'approved', 'approve-first');
    await capture.decideReview(owner, second.reviewId, 'approved', 'approve-second', {
      ...second.candidate.data,
      shares: 6,
    });
    await capture.decideReview(owner, third.reviewId, 'dismissed', 'dismiss-third');
    ledger.resume(owner, job.id);
    runner.tick();
    await until(() => ledger.get(owner, job.id).status === 'succeeded');
    const saved = (await capture.records(owner, STOCKS_PROTOCOL_URI, 'holding'))
      .map(record => [record.data.symbol, record.data.shares])
      .sort();
    assert.deepEqual(saved, [
      ['EXA', 3],
      ['EXB', 6],
    ]);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('saving a request’s records survives one decision failing, and a request left fully decided is continued', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'decide-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === STOCKS_PROTOCOL_URI ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'decide-jobs.sqlite'),
    secret: 'test-capture-encryption-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  // The wallet as the workspace reaches it, with a way to make one write fail and a count of writes in flight.
  let failReviewWrites = 0,
    writing = 0,
    mostAtOnce = 0,
    reads = 0;
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      const review = 'path' in op && op.path === 'review';
      if (review && op.operation === 'query') reads++;
      if (!review || op.operation !== 'commit') return dwn.execute(op, options?.assertActive);
      if (failReviewWrites-- > 0)
        throw Object.assign(new Error('Briand’s worker for your account did not answer in time. Try again.'), {
          status: 504,
          code: 'WORKER_TIMEOUT',
        });
      mostAtOnce = Math.max(mostAtOnce, ++writing);
      try {
        await new Promise(resolve => setTimeout(resolve, 25));
        return await dwn.execute(op, options?.assertActive);
      } finally {
        writing--;
      }
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { decidedGraceMs: 0 });
  const capture = workspace.capture;
  const holdings = (prefix: string) =>
    ['A', 'B', 'C', 'D', 'E'].map((letter, index) => ({
      module: STOCKS_PROTOCOL_URI,
      path: 'holding',
      data: { symbol: prefix + letter, status: 'holding', shares: index + 1 },
      excerpt: 'My holdings.',
      confidence: 0.99,
    }));
  const waitingReviews = async (jobId: string) =>
    (await workspace.reviews(owner)).filter(review => review.jobId === jobId && review.status === 'pending');
  const saved = async () =>
    (await capture.records(owner, STOCKS_PROTOCOL_URI, 'holding')).map(record => String(record.data.symbol)).sort();
  try {
    await capture.upsertModule(
      owner,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: { ...f.stockBundle, source: 'imported', capture: { sensitiveFields: ['shares'] } },
        updatedAt: new Date().toISOString(),
      },
      'import-private-stocks',
    );
    workspace.start();
    const job = workspace.submit(
      owner,
      'capture.records',
      { source: 'site', sourceId: 'five-holdings', text: 'My holdings.', candidates: holdings('EX') },
      'five-holdings',
    );
    await until(() => ledger.get(owner, job.id).status === 'waiting_review');
    const reviews = await waitingReviews(job.id);
    assert.equal(reviews.length, 5);

    // One of the five writes fails. The call reports it, the other four are decided, and their job moves on.
    failReviewWrites = 1;
    reads = 0;
    const approveAll = (list: typeof reviews, requestId: string) =>
      workspace.decideReviews(
        owner,
        list.map(review => ({ reviewId: review.reviewId, verdict: 'approved' as const })),
        requestId,
      );
    await assert.rejects(approveAll(reviews, 'first-try'), /did not answer in time/);
    assert.ok(
      mostAtOnce > 1 && mostAtOnce <= 4,
      `decisions go a few at a time, not one by one or all at once (saw ${mostAtOnce})`,
    );
    assert.equal(reads, 5, 'each decision reads its record once');
    // The job saves the four approved records and waits again for the one still undecided.
    await until(async () => (await saved()).length === 4 && ledger.get(owner, job.id).status === 'waiting_review');
    const left = await waitingReviews(job.id);
    assert.equal(left.length, 1);

    // Saving again decides only what is left, and the request finishes.
    await approveAll(left, 'second-try');
    await until(() => ledger.get(owner, job.id).status === 'succeeded');
    assert.deepEqual(await saved(), ['EXA', 'EXB', 'EXC', 'EXD', 'EXE']);

    // A request whose records were all approved but whose job was never continued (the step was lost) has
    // nothing left for the owner to press. Looking at the list continues it.
    const stuck = workspace.submit(
      owner,
      'capture.records',
      { source: 'site', sourceId: 'more-holdings', text: 'My holdings.', candidates: holdings('FY').slice(0, 2) },
      'more-holdings',
    );
    await until(() => ledger.get(owner, stuck.id).status === 'waiting_review');
    for (const [index, review] of (await waitingReviews(stuck.id)).entries())
      await capture.decideReview(owner, review.reviewId, 'approved', `lost-${index}`);
    assert.equal(ledger.get(owner, stuck.id).status, 'waiting_review', 'nothing continued it');
    await workspace.reviews(owner);
    await until(() => ledger.get(owner, stuck.id).status === 'succeeded');
    assert.deepEqual(
      (await saved()).filter(symbol => symbol.startsWith('FY')),
      ['FYA', 'FYB'],
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('organizing a message files tickers as stocks inside the owner’s watchlist, never as watchlists of their own', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri,
    watchlists = f.stockBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'nested-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === watchlists ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'nested-jobs.sqlite'),
    secret: 'test-capture-encryption-key-at-least-32-bytes',
  });
  const prompts: string[] = [];
  // The extractor makes the mistake seen in production: one ticker filed as a watchlist named
  // after it, one stock with no parent, and a repeat of the same stock.
  const inference = {
    model: 'nested-test',
    generate: async (input: { system: string; prompt: string }) => {
      prompts.push(input.prompt);
      const content = input.system.startsWith('Match')
        ? JSON.stringify({ modules: [watchlists] })
        : JSON.stringify({
            records: [
              { module: watchlists, path: 'watchlist', data: { name: 'XYZ' }, excerpt: 'XYZ', confidence: 0.9 },
              {
                module: watchlists,
                path: 'watchlist/stock',
                data: { symbol: 'GOOG', state: 'watching' },
                excerpt: 'GOOG',
                confidence: 0.9,
              },
              {
                module: watchlists,
                path: 'watchlist/stock',
                data: { symbol: 'GOOG', state: 'watching' },
                excerpt: 'GOOG',
                confidence: 0.9,
              },
            ],
          });
      return {
        content,
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
  };
  const capture = new CaptureService({
    data: async (_owner, op, context) => dwn.execute(op, context?.assertActive),
    inference: inference as never,
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  runner.register('capture.records', (input, context) => capture.run(input, context));
  try {
    const list = await dwn.execute({
      operation: 'commit',
      module: watchlists,
      path: 'watchlist',
      operationId: 'tech-list',
      data: { name: 'Tech' },
    });
    await capture.setPolicy(owner, watchlists, 'automatic', 'save-watchlists');
    runner.start();
    const text = 'I like XYZ and GOOG.';
    const job = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Organize conversation data',
      input: { source: 'site', sourceId: 'nested-message', text },
      idempotencyKey: 'nested',
    });
    runner.tick();
    await until(() =>
      ['succeeded', 'failed', 'waiting_review', 'waiting_permission'].includes(ledger.get(owner, job.id).status),
    );
    assert.equal(ledger.get(owner, job.id).status, 'succeeded', JSON.stringify(ledger.get(owner, job.id).error));
    assert.match(
      prompts.at(-1)!,
      /"path":"watchlist\/stock","inside":"watchlist"/,
      'The extractor is shown that stocks live inside a watchlist.',
    );
    const tech = (await capture.records(owner, watchlists, 'watchlist')).map(record => record.data.name);
    assert.deepEqual(tech, ['Tech'], 'No watchlist is created for a ticker.');
    const stocks = await capture.records(
      owner,
      watchlists,
      'watchlist/stock',
      undefined,
      undefined,
      (await dwn.execute({ operation: 'query', module: watchlists, path: 'watchlist' })).records![0].contextId,
    );
    assert.deepEqual(stocks.map(record => record.data.symbol).sort(), ['GOOG', 'XYZ']);
    assert.ok(list.recordId);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('the Inbox lists come from memory: read once, then kept current by Briand’s own writes', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'listing-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === STOCKS_PROTOCOL_URI ? f.stockBundle : undefined),
  });
  let queries = 0;
  const changed: string[] = [];
  let gate: Promise<void> | undefined;
  const capture = new CaptureService({
    data: async (_owner, op, context) => {
      const result = await dwn.execute(op, context?.assertActive);
      if (op.operation === 'query' && !op.tags) {
        queries++;
        if (gate) await gate;
      }
      return result;
    },
    onListingChange: (_owner, _module, path) => changed.push(path),
  });
  const review = (id: string, status: string) => ({
    schemaVersion: 1,
    reviewId: id,
    jobId: 'job-1',
    status,
    reason: 'Review.',
    createdAt: '2026-11-19T00:00:00Z',
    candidate: {
      id,
      module: STOCKS_PROTOCOL_URI,
      path: 'holding',
      data: { symbol: id },
      confidence: 1,
      ambiguous: false,
      evidence: { source: 'site', sourceId: 's', excerpt: '' },
    },
  });
  try {
    await capture.upsert(owner, 'review', 'first', review('first', 'pending'), 'write-first');
    assert.deepEqual(
      (await capture.reviews(owner)).map(item => item.reviewId),
      ['first'],
    );
    assert.deepEqual(
      (await capture.reviews(owner)).map(item => item.reviewId),
      ['first'],
    );
    assert.equal(queries, 1, 'The second read is served from memory.');
    await capture.upsert(owner, 'review', 'second', review('second', 'pending'), 'write-second');
    await capture.upsert(owner, 'review', 'first', review('first', 'dismissed'), 'decide-first');
    const now = await capture.reviews(owner);
    assert.deepEqual(now.map(item => [item.reviewId, item.status]).sort(), [
      ['first', 'dismissed'],
      ['second', 'pending'],
    ]);
    assert.equal(queries, 1, 'Writes update the list in place, without reading the wallet again.');
    assert.deepEqual(changed, ['review', 'review', 'review']);
    assert.ok(
      now.every(item => item.id),
      'Each row keeps its record ID.',
    );
    // A write that lands while the list is still loading is not lost when that (older) read returns.
    let open!: () => void;
    gate = new Promise(resolve => {
      open = resolve;
    });
    const loading = capture.receipts(owner);
    await new Promise(resolve => setTimeout(resolve, 50));
    await capture.upsert(
      owner,
      'receipt',
      'op-1',
      { schemaVersion: 1, operationId: 'op-1', createdAt: '2026-11-19T00:00:00Z' },
      'write-receipt',
    );
    open();
    assert.deepEqual(
      (await loading).map(item => item.operationId),
      ['op-1'],
    );
    assert.deepEqual(
      (await capture.receipts(owner)).map(item => item.operationId),
      ['op-1'],
    );
  } finally {
    dwn.close();
    await f.close();
  }
});

test('nested records extracted before module access is granted stage review with requiredAccess and link to My watchlist on resume', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri,
    watchlists = f.stockBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'ungranted-nested.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === watchlists ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'ungranted-nested-jobs.sqlite'),
    secret: 'test-capture-encryption-key-at-least-32-bytes',
  });
  let allowed = false;
  const inference = {
    model: 'nested-test',
    generate: async (input: { system: string; purpose?: string }) => {
      assert.equal(input.purpose, 'capture');
      const content = input.system.startsWith('Match')
        ? JSON.stringify({ modules: [watchlists] })
        : JSON.stringify({
            records: [
              {
                module: watchlists,
                path: 'watchlist/stock',
                data: { symbol: 'AAPL', state: 'watching' },
                excerpt: 'AAPL',
                confidence: 0.95,
              },
              {
                module: watchlists,
                path: 'watchlist/stock',
                data: { symbol: 'NVDA', state: 'watching' },
                excerpt: 'NVDA',
                confidence: 0.95,
              },
            ],
          });
      return {
        content,
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
  };
  const capture = new CaptureService({
    data: async (_owner, op, context) => {
      const result = await dwn.execute(op, context?.assertActive);
      return op.operation === 'status'
        ? { ...result, modules: result.modules?.filter(uri => allowed || uri !== watchlists) }
        : result;
    },
    inference: inference as never,
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  runner.register('capture.records', (input, context) => capture.run(input, context, { directRequest: true }));
  try {
    runner.start();
    const job = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Track stocks',
      input: { source: 'site', sourceId: 'missing-perm', text: 'Track aapl and nvda.' },
      idempotencyKey: 'missing-perm',
    });
    runner.tick();
    await until(() =>
      ['waiting_review', 'waiting_permission', 'succeeded', 'failed'].includes(ledger.get(owner, job.id).status),
    );
    const paused = ledger.get(owner, job.id);
    assert.equal(paused.status, 'waiting_review');
    assert.deepEqual((paused.result as { requiredAccess?: Record<string, string> }).requiredAccess, {
      [watchlists]: 'write',
    });
    const reviews = (await capture.reviews(owner)).filter(r => r.jobId === job.id);
    assert.equal(reviews.length, 2);
    // Owner approves the proposed records and grants Watchlists wallet access.
    allowed = true;
    for (const review of reviews) {
      await capture.decideReview(
        owner,
        review.reviewId,
        'approved',
        `approve-${review.reviewId}`,
        review.candidate.data,
      );
    }
    ledger.resume(owner, job.id);
    runner.tick();
    await until(() => ['succeeded', 'failed', 'waiting_permission'].includes(ledger.get(owner, job.id).status));
    assert.equal(ledger.get(owner, job.id).status, 'succeeded', JSON.stringify(ledger.get(owner, job.id).error));
    const lists = await capture.records(owner, watchlists, 'watchlist');
    assert.equal(lists.length, 1);
    assert.equal(lists[0].data.name, 'My watchlist');
    const stocks = await capture.records(
      owner,
      watchlists,
      'watchlist/stock',
      undefined,
      undefined,
      lists[0].contextId,
    );
    assert.deepEqual(stocks.map(record => record.data.symbol).sort(), ['AAPL', 'NVDA']);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('extraction sends clock, timeZone, utterances, distinguish notes, examples and repairs Ajv failures once', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const eventsBundle = findModule('events')!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'repair-extract-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'repair-extract-jobs.sqlite'),
    secret: 'test-capture-repair-secret-at-least-32-bytes',
  });
  const prompts: Array<{ system: string; prompt: string }> = [];
  let phase = 0;
  const inference = {
    model: 'repair-test',
    generate: async (input: { system: string; prompt: string; purpose?: string }) => {
      prompts.push({ system: input.system, prompt: input.prompt });
      phase++;
      if (phase === 1)
        return {
          content: JSON.stringify({ modules: [EVENTS] }),
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: 'stop',
        };
      if (phase === 2) {
        // Invalid status enum 'pending' instead of 'planned' triggers the 1-shot schema-repair pass.
        return {
          content: JSON.stringify({
            records: [
              {
                module: EVENTS,
                path: 'event',
                data: { title: 'Team review', startsOn: '2026-12-01', state: 'pending' },
                excerpt: 'Team review on Dec 1',
                confidence: 0.95,
                ambiguous: false,
              },
            ],
          }),
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: 'stop',
        };
      }
      return {
        content: JSON.stringify({
          records: [
            {
              index: 0,
              module: EVENTS,
              path: 'event',
              data: { title: 'Team review', startsOn: '2026-12-01', state: 'planned' },
              excerpt: 'Team review on Dec 1',
              confidence: 0.95,
              ambiguous: false,
            },
          ],
        }),
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
  };
  const capture = new CaptureService({
    data: async (_owner, op, context) => dwn.execute(op, context?.assertActive),
    inference: inference as never,
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  runner.register('capture.records', (input, context) => capture.run(input, context, { directRequest: true }));
  try {
    await f.approveModule(eventsBundle);
    await capture.setPolicy(owner, EVENTS, 'automatic', 'auto-events-repair');
    runner.start();
    const job = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Save event',
      input: {
        source: 'site',
        sourceId: 'event-repair-1',
        timeZone: 'America/Los_Angeles',
        recentContext: [{ role: 'assistant', content: 'When is the meeting?' }],
        text: 'Save Team review on Dec 1.',
      },
      idempotencyKey: 'event-repair-1',
    });
    runner.tick();
    await until(() => ['succeeded', 'failed', 'waiting_review'].includes(ledger.get(owner, job.id).status));
    assert.equal(ledger.get(owner, job.id).status, 'succeeded', JSON.stringify(ledger.get(owner, job.id).error));
    assert.equal(prompts.length, 3, 'Stage 1 + Stage 2 + 1-shot schema repair');
    const stage1 = JSON.parse(prompts[0].prompt);
    assert.ok(stage1.recentContext?.length === 1);
    assert.ok(stage1.directory.some((entry: { distinguish?: string }) => Boolean(entry.distinguish)));
    assert.match(prompts[1].system, /Current server UTC time:/);
    assert.match(prompts[1].system, /America\/Los_Angeles/);
    const stage2 = JSON.parse(prompts[1].prompt);
    assert.ok(stage2.modules[0].agentGuidance);
    assert.ok(stage2.modules[0].paths[0].example);
    assert.match(prompts[2].system, /^Fix schema validation errors/);
    const saved = await capture.records(owner, EVENTS, 'event');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].data.state, 'planned');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('multi-parent nested capture attaches to an unambiguously named parent and handles excerpt punctuation/ellipses', async () => {
  assert.equal(isExcerptSupported('Save my “electric bill” ($140, due Fri)!', '“electric bill” ($140'), true);
  assert.equal(isExcerptSupported('Save my “electric bill” ($140, due Fri)!', '"electric bill"'), true);
  assert.equal(isExcerptSupported('Add electric bill for $140 due next Friday.', 'electric bill...next Friday'), true);
  assert.equal(isExcerptSupported('I have a golden dog', 'fabricated quote'), false);

  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const WATCHLIST = f.stockBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'multi-parent-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === WATCHLIST ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'multi-parent-jobs.sqlite'),
    secret: 'test-capture-multiparent-secret-32-bytes',
  });
  const inference = {
    model: 'multiparent-test',
    generate: async (input: { system: string }) => {
      const content = input.system.startsWith('Match')
        ? JSON.stringify({ modules: [WATCHLIST] })
        : JSON.stringify({
            records: [
              {
                module: WATCHLIST,
                path: 'watchlist/stock',
                data: { symbol: 'NVDA', state: 'watching' },
                excerpt: 'NVDA to my Tech',
                confidence: 0.95,
                ambiguous: false,
              },
            ],
          });
      return {
        content,
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
  };
  const capture = new CaptureService({
    data: async (_owner, op, context) => dwn.execute(op, context?.assertActive),
    inference: inference as never,
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  runner.register('capture.records', (input, context) => capture.run(input, context, { directRequest: true }));
  try {
    const tech = await dwn.execute({
      operation: 'commit',
      module: WATCHLIST,
      path: 'watchlist',
      operationId: 'wl-tech',
      data: { name: 'Tech' },
    });
    const retirement = await dwn.execute({
      operation: 'commit',
      module: WATCHLIST,
      path: 'watchlist',
      operationId: 'wl-retire',
      data: { name: 'Retirement' },
    });
    await capture.setPolicy(owner, WATCHLIST, 'automatic', 'auto-wl-multi');
    runner.start();
    const job = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Watchlist add',
      input: { source: 'site', sourceId: 'multi-named', text: 'Add NVDA to my Tech watchlist.' },
      idempotencyKey: 'multi-named',
    });
    runner.tick();
    await until(() => ['succeeded', 'failed', 'waiting_review'].includes(ledger.get(owner, job.id).status));
    assert.equal(ledger.get(owner, job.id).status, 'succeeded');
    const techStocks = await capture.records(owner, WATCHLIST, 'watchlist/stock', undefined, undefined, tech.recordId);
    const retireStocks = await capture.records(
      owner,
      WATCHLIST,
      'watchlist/stock',
      undefined,
      undefined,
      retirement.recordId,
    );
    assert.deepEqual(
      techStocks.map(r => r.data.symbol),
      ['NVDA'],
    );
    assert.deepEqual(retireStocks, []);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('isExplicitUpdateRequest recognizes explicit record update intents and ignores app UI edit requests', () => {
  for (const text of [
    'Update my electric bill to $165.',
    'Mark the dentist task done.',
    'Change NVDA shares to 25 and clear the note.',
    'Please reschedule my standup to 10am.',
  ]) {
    assert.equal(isExplicitUpdateRequest(text), true, text);
  }
  for (const text of [
    'Update the app UI to dark mode.',
    'Should I update my budget?',
    'Never change my saved schedule.',
    'What is the weather in Tokyo?',
  ]) {
    assert.equal(isExplicitUpdateRequest(text), false, text);
  }
});

test('CaptureService batches multi-record safety checks into 1 call, honors preVetted, and persists before diffs and validationIssues on reviews', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'batch-safety-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === STOCKS_PROTOCOL_URI ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'batch-safety-jobs.sqlite'),
    secret: 'batch-safety-secret-at-least-32-bytes',
  });
  const safetyCalls: Array<{ stage: string; content: unknown }> = [];
  const safety = {
    check: async (req: { stage: string; content: unknown }) => {
      safetyCalls.push({ stage: req.stage, content: req.content });
      return {
        allowed: true,
        categories: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'guard',
        version: 'test',
        durationMs: 1,
      };
    },
  };
  const capture = new CaptureService({
    data: async (_owner, op, context) => dwn.execute(op, context?.assertActive),
    safety: safety as never,
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  let preVettedFlag = false;
  runner.register('capture.records', (input, context) =>
    capture.run(input, context, { directRequest: true, preVetted: preVettedFlag }),
  );
  try {
    await capture.upsertModule(
      owner,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: {
          ...f.stockBundle,
          source: 'imported',
          capture: { identityFields: { holding: ['symbol'] }, sensitiveFields: ['shares'] },
        },
        updatedAt: new Date().toISOString(),
      },
      'import-batch-safety',
    );
    runner.start();

    // 1. Five routine records save in one pass using ONE batched safety check (not 5).
    const fiveJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Batch 5 stocks',
      idempotencyKey: 'batch-five-stocks',
      input: {
        source: 'site',
        sourceId: 'batch-five',
        text: 'Watch AAA, BBB, CCC, DDD, EEE.',
        candidates: ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'].map(symbol => ({
          module: STOCKS_PROTOCOL_URI,
          path: 'holding',
          data: { symbol, status: 'watching' },
          excerpt: 'Watch AAA, BBB, CCC, DDD, EEE.',
          confidence: 0.99,
        })),
      },
    });
    runner.tick();
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, fiveJob.id).status));
    assert.equal(ledger.get(owner, fiveJob.id).status, 'succeeded', ledger.get(owner, fiveJob.id).error?.message);
    assert.equal(safetyCalls.length, 1, '5 records should share 1 batched safety check');

    // 2. preVetted: true skips duplicate safety checks.
    safetyCalls.length = 0;
    preVettedFlag = true;
    const preJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Pre-vetted stocks',
      idempotencyKey: 'prevetted-stocks',
      input: {
        source: 'site',
        sourceId: 'prevetted-1',
        text: 'Watch FFF, GGG.',
        candidates: ['FFF', 'GGG'].map(symbol => ({
          module: STOCKS_PROTOCOL_URI,
          path: 'holding',
          data: { symbol, status: 'watching' },
          excerpt: 'Watch FFF, GGG.',
          confidence: 0.99,
        })),
      },
    });
    runner.tick();
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, preJob.id).status));
    assert.equal(ledger.get(owner, preJob.id).status, 'succeeded');
    assert.equal(safetyCalls.length, 0, 'preVetted tool call skips duplicate safety check');

    // 3. Sensitive update review persists `before` so the UI can show a before → after diff.
    preVettedFlag = false;
    const updJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Sensitive holding update',
      idempotencyKey: 'sensitive-upd-before',
      input: {
        source: 'site',
        sourceId: 'sensitive-upd-1',
        text: 'I now own 10 shares of AAA.',
        candidates: [
          {
            module: STOCKS_PROTOCOL_URI,
            path: 'holding',
            data: { symbol: 'AAA', status: 'holding', shares: 10 },
            excerpt: 'I now own 10 shares of AAA.',
            confidence: 0.99,
          },
        ],
      },
    });
    runner.tick();
    await until(() => ledger.get(owner, updJob.id).status === 'waiting_review');
    const updReview = (await capture.reviews(owner)).find(r => r.jobId === updJob.id)!;
    assert.deepEqual(updReview.before, { symbol: 'AAA', status: 'watching' });
    assert.equal(updReview.candidate.data.shares, 10);

    // 4. Schema-invalid candidate persists structured validationIssues on CaptureReview.
    const invalidJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Invalid holding',
      idempotencyKey: 'invalid-holding-issues',
      input: {
        source: 'site',
        sourceId: 'invalid-1',
        text: 'Save bad holding.',
        candidates: [
          {
            module: STOCKS_PROTOCOL_URI,
            path: 'holding',
            data: { symbol: 'ZZZ', status: 'invalid-enum-value' },
            excerpt: 'Save bad holding.',
            confidence: 0.99,
          },
        ],
      },
    });
    runner.tick();
    await until(() => ledger.get(owner, invalidJob.id).status === 'waiting_review');
    const badReview = (await capture.reviews(owner)).find(r => r.jobId === invalidJob.id)!;
    assert.ok(
      Array.isArray(badReview.validationIssues) && badReview.validationIssues.length >= 1,
      'validationIssues persisted on CaptureReview',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('O(1) exists check and validateRecordReferences verify real RecordReferences, reject fabricated IDs, and skip cross-tenant/unauthorized targets', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const placesBundle = findModule('places')!.bundle;
  const PLACES = placesBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'refcheck-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const capture = new CaptureService({ data: async (_owner, op, context) => dwn.execute(op, context?.assertActive) });
  const fakeContext = {
    lease: { job: { id: 'job-ref', createdAt: new Date().toISOString() }, ownerDid: owner, generation: 1 },
    assertActive: () => {},
    checkpoint: () => {},
  } as any;
  try {
    await f.approveModule(placesBundle);
    const saved = await dwn.execute({
      operation: 'commit',
      module: PLACES,
      path: 'place',
      operationId: 'place-ref-1',
      data: { name: 'Blue Bottle Coffee' },
    });
    assert.ok(saved.recordId);

    // O(1) exists finds real record and returns false for fabricated ID.
    assert.equal(
      (await dwn.execute({ operation: 'exists', module: PLACES, recordId: saved.recordId!, path: 'place' })).exists,
      true,
    );
    assert.equal(
      (
        await dwn.execute({
          operation: 'exists',
          module: PLACES,
          recordId: 'bafyreifakefabricatedid000000000000000000000000000000000',
          path: 'place',
        })
      ).exists,
      false,
    );

    // Valid owner-local RecordReference passes.
    const validIssues = await capture.validateRecordReferences(
      owner,
      { title: 'Coffee chat', locationRef: { recordId: saved.recordId!, moduleUri: PLACES, modulePath: 'place' } },
      [PLACES],
      fakeContext,
    );
    assert.deepEqual(validIssues, []);

    // Fabricated RecordReference on an authorized module fails cleanly.
    const invalidIssues = await capture.validateRecordReferences(
      owner,
      { title: 'Coffee chat', locationRef: { recordId: 'bafyreifake000', moduleUri: PLACES, modulePath: 'place' } },
      [PLACES],
      fakeContext,
    );
    assert.equal(invalidIssues.length, 1);
    assert.equal(invalidIssues[0].path, '/locationRef');
    assert.match(invalidIssues[0].message, /does not exist/);

    // Cross-tenant RecordReference and unauthorized module are skipped (never false-rejected).
    const skippedIssues = await capture.validateRecordReferences(
      owner,
      {
        sharedRef: { recordId: 'bafyreiremote000', moduleUri: PLACES, tenantDid: 'did:jwk:someone-else' },
        unauthRef: { recordId: 'bafyreiunauth000', moduleUri: 'https://enbox.id/modules/contacts/v1' },
      },
      [PLACES],
      fakeContext,
    );
    assert.deepEqual(skippedIssues, []);
  } finally {
    dwn.close();
    await f.close();
  }
});

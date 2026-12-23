import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { findModule, type ModuleCaptureHints } from '@briand/shared/module-directory';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { internalWorkspaceBundle, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { CaptureService, isExcerptSupported, parseGeneratedJson, type CaptureInput } from './capture/index.js';
import { validateRecordReferences } from './capture/links.js';
import { MemorySemanticIndex } from './memory-embeddings.js';
import { isExplicitUpdateRequest } from './record-requests.js';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { CANONICAL_STOCKS_PROTOCOL_URI } from './test-support/background-dwn-harness.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  until,
} from './test-support/background-workspace-harness.js';

const PRIVATE_HOLDINGS_URI = 'https://private.example/modules/holdings/v1';
const PRIVATE_HOLDING_SCHEMA_URI = `${PRIVATE_HOLDINGS_URI}/schemas/holding`;

function createPrivateHoldingsBundle(capture?: ModuleCaptureHints): ProtocolBundle {
  return {
    id: 'private-holdings',
    label: 'Private Holdings',
    description: 'Private imported stock holdings fixture.',
    source: 'imported',
    ...(capture ? { capture } : {}),
    definition: {
      module: PRIVATE_HOLDINGS_URI,
      published: false,
      types: {
        holding: {
          schema: PRIVATE_HOLDING_SCHEMA_URI,
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: { holding: {} },
    },
    schemas: {
      [PRIVATE_HOLDING_SCHEMA_URI]: {
        type: 'object',
        additionalProperties: false,
        required: ['symbol', 'status'],
        properties: {
          symbol: { type: 'string', minLength: 1 },
          status: { type: 'string', enum: ['watching', 'holding', 'sold'] },
          shares: { type: 'number', minimum: 0 },
          averageCost: { type: 'number', minimum: 0 },
          notes: { type: 'string' },
        },
      },
    },
  };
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
  const imported = createPrivateHoldingsBundle({
    identityFields: { holding: ['symbol'] },
    sensitiveFields: ['shares', 'averageCost'],
  });
  const env = await createWorkspaceTestEnv({
    prefix: 'capture',
    secret: 'test-capture-encryption-key-at-least-32-bytes',
    resolveBundle: async (module, f) =>
      module === PRIVATE_HOLDINGS_URI
        ? imported
        : (internalWorkspaceBundle(module) ??
          (module === f.stockBundle.definition.module ? f.stockBundle : undefined) ??
          findModule(module)?.bundle),
  });
  const { f, ledger, runner, workspace } = env;
  const dwn = env.dwn!;
  const capture = workspace.capture;
  const submit = (sourceId: string, data: Record<string, unknown>, text: string, source: 'site' | 'mcp' = 'site') => {
    const input: CaptureInput = {
      source,
      sourceId,
      text,
      candidates: [{ module: PRIVATE_HOLDINGS_URI, path: 'holding', data, excerpt: text, confidence: 0.99 }],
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
    await f.approveModule(imported, 'delete');
    await capture.upsertModule(
      f.owner.did.uri,
      BRIAND_PROTOCOL_URI,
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
      (await capture.directory(f.owner.did.uri)).find(
        module => module.bundle.definition.module === PRIVATE_HOLDINGS_URI,
      )?.bundle.source,
      'imported',
    );
    await capture.setPolicy(f.owner.did.uri, PRIVATE_HOLDINGS_URI, 'automatic', 'enable-stocks');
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
      BRIAND_PROTOCOL_URI,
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
    await capture.setPolicy(f.owner.did.uri, PRIVATE_HOLDINGS_URI, 'automatic', 'approve-new-fingerprint');
    const sensitive = submit(
      'site-message-2',
      { symbol: 'EXAMPLE', status: 'holding', shares: 2 },
      'I own 2 shares of EXAMPLE.',
    );
    await until(() => ledger.get(f.owner.did.uri, sensitive.id).status === 'waiting_review');
    const before = await dwn.execute({ operation: 'query', module: PRIVATE_HOLDINGS_URI, path: 'holding' });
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
    const after = await dwn.execute({ operation: 'query', module: PRIVATE_HOLDINGS_URI, path: 'holding' });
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
    assert.deepEqual((await capture.records(f.owner.did.uri, PRIVATE_HOLDINGS_URI, 'holding'))[0].data, {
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
    assert.equal((await capture.records(f.owner.did.uri, PRIVATE_HOLDINGS_URI, 'holding')).length, 1);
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
        module: PRIVATE_HOLDINGS_URI,
        path: 'holding',
        recordId: keptReceipt.recordId,
      })
    ).records![0];
    await dwn.execute({
      operation: 'commit',
      module: PRIVATE_HOLDINGS_URI,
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
      module: PRIVATE_HOLDINGS_URI,
      path: 'holding',
      operationId: 'conflict-a',
      data: { symbol: 'DUPLICATE', status: 'watching', notes: 'First' },
    });
    const secondMatch = await dwn.execute({
      operation: 'commit',
      module: PRIVATE_HOLDINGS_URI,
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
    const resolved = (await capture.records(f.owner.did.uri, PRIVATE_HOLDINGS_URI, 'holding')).filter(
      record => record.data.symbol === 'DUPLICATE',
    );
    assert.equal(resolved.find(record => record.id === secondMatch.recordId)?.data.notes, 'Updated note');
    assert.equal(resolved.find(record => record.id !== secondMatch.recordId)?.data.notes, 'First');
    await capture.setPolicy(f.owner.did.uri, PRIVATE_HOLDINGS_URI, 'disabled', 'disable-stocks');
    const disabled = submit('site-message-3', { symbol: 'ANOTHER', status: 'watching' }, 'Watch ANOTHER.');
    await until(() => ledger.get(f.owner.did.uri, disabled.id).status === 'succeeded');
    assert.equal(
      (await dwn.execute({ operation: 'query', module: PRIVATE_HOLDINGS_URI, path: 'holding' })).records?.length,
      4,
    );
  } finally {
    await env.cleanup();
  }
});

test('a newly recognized module opens review and can opt into routine saving while granting access', async () => {
  let authorized = false;
  let moduleUri = '';
  const env = await createWorkspaceTestEnv({
    prefix: 'new-module',
    executeBackgroundData: async (_owner, operation, options, fallback) => {
      if ('module' in operation && operation.module === moduleUri && !authorized)
        throw new Error('Module access has not been approved.');
      const result = (await fallback(operation, options)) as BackgroundDataResult;
      return operation.operation === 'status' && !authorized
        ? { ...result, modules: result.modules?.filter(uri => uri !== moduleUri) }
        : result;
    },
  });
  const { f, ledger, runner, workspace } = env;
  moduleUri = f.stockBundle.definition.module;
  const capture = workspace.capture;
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
    await env.cleanup();
  }
});

test('a request with several records waits once, so the owner can review them together', async () => {
  const imported = createPrivateHoldingsBundle({ sensitiveFields: ['shares'] });
  const env = await createWorkspaceTestEnv({
    prefix: 'batch',
    resolveBundle: async (module, f) =>
      module === PRIVATE_HOLDINGS_URI
        ? imported
        : (internalWorkspaceBundle(module) ??
          (module === f.stockBundle.definition.module ? f.stockBundle : undefined) ??
          findModule(module)?.bundle),
  });
  const { f, owner, ledger, runner, workspace } = env;
  const capture = workspace.capture;
  try {
    await f.approveModule(imported, 'delete');
    await capture.upsertModule(
      owner,
      BRIAND_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: imported,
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
        module: PRIVATE_HOLDINGS_URI,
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
    const saved = (await capture.records(owner, PRIVATE_HOLDINGS_URI, 'holding'))
      .map(record => [record.data.symbol, record.data.shares])
      .sort();
    assert.deepEqual(saved, [
      ['EXA', 3],
      ['EXB', 6],
    ]);
  } finally {
    await env.cleanup();
  }
});

test('saving a request’s records survives one decision failing, and a request left fully decided is continued', async () => {
  // The wallet as the workspace reaches it, with a way to make one write fail and a count of writes in flight.
  let failReviewWrites = 0,
    writing = 0,
    mostAtOnce = 0,
    reads = 0;
  const imported = createPrivateHoldingsBundle({ sensitiveFields: ['shares'] });
  const env = await createWorkspaceTestEnv({
    prefix: 'decide',
    workspace: { decidedGraceMs: 0 },
    resolveBundle: async (module, f) =>
      module === PRIVATE_HOLDINGS_URI
        ? imported
        : (internalWorkspaceBundle(module) ??
          (module === f.stockBundle.definition.module ? f.stockBundle : undefined) ??
          findModule(module)?.bundle),
    executeBackgroundData: async (_owner, op, options, fallback) => {
      const review = 'path' in op && op.path === 'review';
      if (review && op.operation === 'query') reads++;
      if (!review || op.operation !== 'commit') return fallback(op, options);
      if (failReviewWrites-- > 0)
        throw Object.assign(new Error('Briand’s worker for your account did not answer in time. Try again.'), {
          status: 504,
          code: 'WORKER_TIMEOUT',
        });
      mostAtOnce = Math.max(mostAtOnce, ++writing);
      try {
        await new Promise(resolve => setTimeout(resolve, 25));
        return await fallback(op, options);
      } finally {
        writing--;
      }
    },
  });
  const { f, owner, ledger, workspace } = env;
  const capture = workspace.capture;
  const holdings = (prefix: string) =>
    ['A', 'B', 'C', 'D', 'E'].map((letter, index) => ({
      module: PRIVATE_HOLDINGS_URI,
      path: 'holding',
      data: { symbol: prefix + letter, status: 'holding', shares: index + 1 },
      excerpt: 'My holdings.',
      confidence: 0.99,
    }));
  const waitingReviews = async (jobId: string) =>
    (await workspace.reviews(owner)).filter(review => review.jobId === jobId && review.status === 'pending');
  const saved = async () =>
    (await capture.records(owner, PRIVATE_HOLDINGS_URI, 'holding')).map(record => String(record.data.symbol)).sort();
  try {
    await f.approveModule(imported, 'delete');
    await capture.upsertModule(
      owner,
      BRIAND_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: imported,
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
    await env.cleanup();
  }
});

test('organizing a message files stocks inside the owner’s single existing watchlist and deduplicates repeats', async () => {
  const prompts: string[] = [];
  let watchlists = '';
  const inference = createStubInference({
    model: 'nested-test',
    generate: async input => {
      prompts.push(input.prompt);
      const content = input.system.startsWith('Match')
        ? JSON.stringify({ modules: [watchlists] })
        : JSON.stringify({
            records: [
              {
                module: watchlists,
                path: 'watchlist/stock',
                data: { symbol: 'XYZ', state: 'watching' },
                excerpt: 'XYZ',
                confidence: 0.9,
              },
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
      return generateResult(content);
    },
  });
  const env = await createWorkspaceTestEnv({ prefix: 'nested', inference });
  const { f, owner, ledger, runner, workspace } = env;
  const dwn = env.dwn!;
  const capture = workspace.capture;
  watchlists = f.stockBundle.definition.module;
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
    await env.cleanup();
  }
});

test('the Inbox lists come from memory: read once, then kept current by Briand’s own writes', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'listing' });
  const { owner } = env;
  const dwn = env.dwn!;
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
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      data: { name: id },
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
    await env.cleanup();
  }
});

test('nested records extracted before module access is granted stage review with requiredAccess and link to My watchlist on resume', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'ungranted-nested' });
  const { f, owner, ledger, runner } = env;
  const dwn = env.dwn!;
  const watchlists = f.stockBundle.definition.module;
  let allowed = false;
  const inference = createStubInference({
    model: 'nested-test',
    generate: async input => {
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
      return generateResult(content);
    },
  });
  const capture = new CaptureService({
    data: async (_owner, op, context) => {
      const result = await dwn.execute(op, context?.assertActive);
      return op.operation === 'status'
        ? { ...result, modules: result.modules?.filter(uri => allowed || uri !== watchlists) }
        : result;
    },
    inference,
  });
  runner.register('capture.records', (input, context) => capture.run(input, context, { directRequest: true }));
  try {
    await dwn.execute({
      operation: 'commit',
      module: watchlists,
      path: 'watchlist',
      operationId: 'existing-my-watchlist',
      data: { name: 'My watchlist' },
    });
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
    await env.cleanup();
  }
});

test('extraction sends clock, timeZone, utterances, distinguish notes, examples and repairs Ajv failures once', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'repair-extract' });
  const { f, owner, ledger, runner } = env;
  const dwn = env.dwn!;
  const eventsBundle = findModule('events')!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const prompts: Array<{ system: string; prompt: string }> = [];
  let phase = 0;
  const inference = createStubInference({
    model: 'repair-test',
    generate: async input => {
      prompts.push({ system: input.system, prompt: input.prompt });
      phase++;
      if (phase === 1) return generateResult(JSON.stringify({ modules: [EVENTS] }));
      if (phase === 2) {
        // Invalid status enum 'pending' instead of 'planned' triggers the 1-shot schema-repair pass.
        return generateResult(
          JSON.stringify({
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
        );
      }
      return generateResult(
        JSON.stringify({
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
      );
    },
  });
  const capture = new CaptureService({
    data: async (_owner, op, context) => dwn.execute(op, context?.assertActive),
    inference,
  });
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
    await env.cleanup();
  }
});

test('multi-parent nested capture attaches to an unambiguously named parent and handles excerpt punctuation/ellipses', async () => {
  assert.equal(isExcerptSupported('Save my “electric bill” ($140, due Fri)!', '“electric bill” ($140'), true);
  assert.equal(isExcerptSupported('Save my “electric bill” ($140, due Fri)!', '"electric bill"'), true);
  assert.equal(isExcerptSupported('Add electric bill for $140 due next Friday.', 'electric bill...next Friday'), true);
  assert.equal(isExcerptSupported('I have a golden dog', 'fabricated quote'), false);

  const env = await createWorkspaceTestEnv({ prefix: 'multi-parent' });
  const { f, owner, ledger, runner } = env;
  const dwn = env.dwn!;
  const WATCHLIST = f.stockBundle.definition.module;
  const inference = createStubInference({
    model: 'multiparent-test',
    generate: async input => {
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
      return generateResult(content);
    },
  });
  const capture = new CaptureService({
    data: async (_owner, op, context) => dwn.execute(op, context?.assertActive),
    inference,
  });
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
    await env.cleanup();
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
  const imported = createPrivateHoldingsBundle({
    identityFields: { holding: ['symbol'] },
    sensitiveFields: ['shares'],
  });
  const env = await createWorkspaceTestEnv({
    prefix: 'batch-safety',
    resolveBundle: async (module, f) =>
      module === PRIVATE_HOLDINGS_URI
        ? imported
        : (internalWorkspaceBundle(module) ??
          (module === f.stockBundle.definition.module ? f.stockBundle : undefined) ??
          findModule(module)?.bundle),
  });
  const { f, owner, ledger, runner } = env;
  const dwn = env.dwn!;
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
  let preVettedFlag = false;
  runner.register('capture.records', (input, context) =>
    capture.run(input, context, { directRequest: true, preVetted: preVettedFlag }),
  );
  try {
    await f.approveModule(imported, 'delete');
    await capture.upsertModule(
      owner,
      BRIAND_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: imported,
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
          module: PRIVATE_HOLDINGS_URI,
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
          module: PRIVATE_HOLDINGS_URI,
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
            module: PRIVATE_HOLDINGS_URI,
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
            module: PRIVATE_HOLDINGS_URI,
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
    await env.cleanup();
  }
});

test('O(1) exists check and validateRecordReferences verify real RecordReferences, reject fabricated IDs, and skip cross-tenant/unauthorized targets', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'refcheck', approveModules: ['places'] });
  const { owner } = env;
  const dwn = env.dwn!;
  const PLACES = findModule('places')!.bundle.definition.module;
  const refHost = {
    options: {
      data: async (_owner: string, op: BackgroundDataOperation, context?: any) =>
        dwn.execute(op, context?.assertActive),
    },
  };
  const fakeContext = {
    lease: { job: { id: 'job-ref', createdAt: new Date().toISOString() }, ownerDid: owner, generation: 1 },
    assertActive: () => {},
    checkpoint: () => {},
  } as any;
  try {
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
    const validIssues = await validateRecordReferences(
      refHost,
      owner,
      { title: 'Coffee chat', locationRef: { recordId: saved.recordId!, moduleUri: PLACES, modulePath: 'place' } },
      [PLACES],
      fakeContext,
    );
    assert.deepEqual(validIssues, []);

    // Fabricated RecordReference on an authorized module fails cleanly.
    const invalidIssues = await validateRecordReferences(
      refHost,
      owner,
      { title: 'Coffee chat', locationRef: { recordId: 'bafyreifake000', moduleUri: PLACES, modulePath: 'place' } },
      [PLACES],
      fakeContext,
    );
    assert.equal(invalidIssues.length, 1);
    assert.equal(invalidIssues[0].path, '/locationRef');
    assert.match(invalidIssues[0].message, /does not exist/);

    // Cross-tenant RecordReference and unauthorized module are skipped (never false-rejected).
    const skippedIssues = await validateRecordReferences(
      refHost,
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
    await env.cleanup();
  }
});

test('Batch 1 listings: retains newest reviews/receipts past 2,000 AND generation invalidation prevents stale in-flight write-back', async () => {
  // 1. Over 2,050 paginated rows (oldest-first from DWN): newest rows and pending review at #2050 are retained, NOT dropped!
  const totalRows = 2_050;
  const rows: BackgroundDataRecord[] = Array.from({ length: totalRows }, (_, i) => {
    const ts = new Date(Date.parse('2025-01-01T00:00:00Z') + i * 60_000).toISOString();
    return {
      id: `rev-${String(i).padStart(4, '0')}`,
      module: WORKSPACE_PROTOCOL_URI,
      path: 'review',
      data: {
        schemaVersion: 1,
        reviewId: `r-${i}`,
        jobId: `j-${i}`,
        status: i === totalRows - 1 ? 'pending' : 'committed',
        createdAt: ts,
        updatedAt: ts,
      },
      dataCid: `cid-${i}`,
      createdAt: ts,
      updatedAt: ts,
    };
  });

  const capLarge = new CaptureService({
    data: async (_owner, op) => {
      if (op.operation === 'query') {
        const offset = typeof op.cursor === 'number' ? op.cursor : 0;
        const limit = op.limit ?? 100;
        const slice = rows.slice(offset, offset + limit);
        return {
          records: slice,
          ...(offset + limit < rows.length ? { cursor: offset + limit } : {}),
        };
      }
      return {};
    },
  });
  const listed = await capLarge.listed('did:dht:big', WORKSPACE_PROTOCOL_URI, 'review');
  assert.equal(listed.length, 2_000);
  assert.ok(
    listed.some(r => r.id === `rev-${totalRows - 1}`),
    'newest pending review past #2,000 must be retained instead of dropped',
  );
  assert.equal(
    listed.some(r => r.id === 'rev-0000'),
    false,
    'oldest committed review #0 is evicted before newest rows',
  );

  // 2. Generation counter prevents stale in-flight loadListing from overwriting post-invalidation cache!
  let fetchCount = 0;
  let releaseFirstFetch!: () => void;
  const firstFetchGate = new Promise<void>(resolve => {
    releaseFirstFetch = resolve;
  });
  const staleRow: BackgroundDataRecord = {
    id: 'stale-row',
    module: WORKSPACE_PROTOCOL_URI,
    path: 'review',
    data: { reviewId: 'stale', status: 'pending' },
    dataCid: 'cid-stale',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  const freshRow: BackgroundDataRecord = {
    id: 'fresh-row',
    module: WORKSPACE_PROTOCOL_URI,
    path: 'review',
    data: { reviewId: 'fresh', status: 'pending' },
    dataCid: 'cid-fresh',
    createdAt: '2026-01-02T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
  };
  const capRace = new CaptureService({
    data: async () => {
      const n = ++fetchCount;
      if (n === 1) {
        await firstFetchGate;
        return { records: [staleRow] };
      }
      return { records: [freshRow] };
    },
  });

  const inFlightOld = capRace.listed('did:dht:race', WORKSPACE_PROTOCOL_URI, 'review');
  // Invalidate while fetch #1 is still in flight
  capRace.invalidateListing('did:dht:race', WORKSPACE_PROTOCOL_URI, 'review');
  // Fetch #2 starts immediately (does NOT reuse fetch #1 promise) and populates freshRow
  const freshResult = await capRace.listed('did:dht:race', WORKSPACE_PROTOCOL_URI, 'review');
  assert.equal(fetchCount, 2, 'listed() after invalidateListing must start a fresh fetch');
  assert.deepEqual(
    freshResult.map(r => r.id),
    ['fresh-row'],
  );
  // Now resolve the stale pre-invalidation fetch #1 -> must NOT write staleRow back into cache!
  releaseFirstFetch();
  await inFlightOld;
  assert.deepEqual(
    capRace.cachedListing('did:dht:race', WORKSPACE_PROTOCOL_URI, 'review')?.map(r => r.id),
    ['fresh-row'],
    'stale pre-invalidation loadListing must never overwrite cache with stale data',
  );
});

test('Batch 1 capture: promoteFileLinks respects review policy, array fileLinks keep all files, and continueDecidedReviews resumes all-dismissed jobs', async () => {
  const BILLS = findModule('bills')!.bundle;
  const BILLS_URI = BILLS.definition.module;
  const FILES_BUNDLE = findModule(FILES_PROTOCOL_URI)!.bundle;
  let promotedCount = 0;

  const env = await createWorkspaceTestEnv({
    prefix: 'capture-files-reviews',
    approveModules: ['bills'],
    workspace: { decidedGraceMs: 0 },
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      if (op.operation === 'promote-attachment-to-file') promotedCount++;
      return fallback(op, opts);
    },
  });
  const { f, owner, workspace } = env;
  const dwn = env.dwn!;

  try {
    await f.approveModule(FILES_BUNDLE);
    const att1 = await dwn.execute({
      operation: 'write-attachment',
      operationId: 'b1-att-1',
      filename: 'invoice-1.txt',
      mimeType: 'text/plain',
      data: Buffer.from('Invoice #1 $88').toString('base64'),
    });
    const att2 = await dwn.execute({
      operation: 'write-attachment',
      operationId: 'b1-att-2',
      filename: 'invoice-2.txt',
      mimeType: 'text/plain',
      data: Buffer.from('Invoice #2 $10').toString('base64'),
    });

    // 1. Under policy.mode === 'review', explicit fileLinks MUST NOT promote attachments to files/v1 before approval!
    await workspace.setPolicy(owner, BILLS_URI, 'review', 'bills-review-policy');
    workspace.start();
    const reviewJob = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'file-gate-1',
        text: 'Save my electric bill $88 due Dec 15.',
        candidates: [
          {
            module: BILLS_URI,
            path: 'bill',
            data: {
              payee: 'Austin Energy',
              amount: { value: '88.00', currency: 'USD' },
              dueOn: '2026-12-15',
              state: 'open',
            },
            excerpt: 'Save my electric bill $88 due Dec 15.',
            confidence: 0.99,
            fileLinks: [
              {
                field: 'document',
                kind: 'attachment',
                targetRecordId: att1.recordId!,
                name: 'invoice-1.txt',
                mediaType: 'text/plain',
              },
            ],
          },
        ],
      },
      'file-gate-job-1',
    );
    await env.untilJob(reviewJob.id, 'waiting_review', 15_000);
    assert.equal(promotedCount, 0, 'attachment must NOT be promoted to files/v1 before review approval');

    // Dismissing the review directly via capture.decideReview (simulating lost resume) -> continueDecidedReviews resumes all-dismissed job!
    const stagedReviews = (await workspace.capture.reviews(owner)).filter(r => r.jobId === reviewJob.id);
    assert.equal(stagedReviews.length, 1);
    await workspace.capture.decideReview(owner, stagedReviews[0]!.reviewId, 'dismissed', 'dismiss-file-gate');
    // Calling workspace.reviews() triggers continueDecidedReviews even when all reviews are dismissed!
    await workspace.reviews(owner);
    await env.untilJob(reviewJob.id, 'succeeded', 15_000);
    assert.equal(promotedCount, 0, 'dismissed review leaves zero orphaned files in files/v1');

    // 2. Array RecordReference[] fileLinks: attaching 2 files to the same array field preserves BOTH (never overwrites!)
    await workspace.capture.upsert(
      owner,
      'review',
      'array-link-rev',
      {
        schemaVersion: 1,
        reviewId: 'array-link-rev',
        jobId: reviewJob.id,
        status: 'pending',
        reason: 'Attach multiple files',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        candidate: {
          id: 'cand-arr-1',
          module: BILLS_URI,
          path: 'bill',
          data: { payee: 'Multi File', amount: '10.00', currency: 'USD', dueOn: '2026-12-20', state: 'upcoming' },
          confidence: 1,
          ambiguous: false,
          evidence: { source: 'site', sourceId: 's', excerpt: '' },
        },
      },
      'seed-array-link-rev',
    );
    const decidedArr = await workspace.capture.decideReview(
      owner,
      'array-link-rev',
      'approved',
      'attach-two-files',
      undefined,
      undefined,
      undefined,
      [
        { field: 'sources', kind: 'attachment', targetRecordId: att1.recordId!, isArray: true, name: 'invoice-1.txt' },
        { field: 'sources', kind: 'attachment', targetRecordId: att2.recordId!, isArray: true, name: 'invoice-2.txt' },
      ],
    );
    assert.equal(decidedArr.candidate.fileLinks?.length, 2, 'array RecordReference[] must retain all attached files');
    assert.deepEqual(
      decidedArr.candidate.fileLinks?.map(l => l.targetRecordId),
      [att1.recordId!, att2.recordId!],
    );
  } finally {
    await env.cleanup();
  }
});

test('Batch 1 conflict guards: delete persists reviewedDataCid against concurrent edits & save conflict refreshes before/expectedDataCid', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let injectSaveConflictOnce = true;

  const env = await createWorkspaceTestEnv({
    prefix: 'capture-conflicts',
    approveModules: ['events'],
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      if (op.operation === 'commit' && op.module === EVENTS && op.recordId && injectSaveConflictOnce) {
        injectSaveConflictOnce = false;
        // Simulate a concurrent edit happening right before this commit lands!
        await fallback(
          {
            operation: 'commit',
            module: EVENTS,
            path: 'event',
            operationId: 'concurrent-external-edit',
            recordId: op.recordId,
            expectedDataCid: op.expectedDataCid,
            data: { title: 'Concurrent External Title', startsOn: '2026-12-01' },
          },
          opts,
        );
      }
      return fallback(op, opts);
    },
  });
  const { owner, workspace } = env;
  const dwn = env.dwn!;

  try {
    await env.f.approveModule(findModule('events')!.bundle, 'delete');
    workspace.start();
    // 1. Delete review persists reviewedDataCid; concurrent edit before approval stops delete with CAPTURE_RECORD_CONFLICT!
    const createdForDelete = await dwn.execute({
      operation: 'commit',
      module: EVENTS,
      path: 'event',
      operationId: 'seed-del-1',
      data: { title: 'Original Event', startsOn: '2026-12-01' },
    });
    const delJob = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'del-conflict-1',
        text: 'Delete Original Event',
        candidates: [
          {
            operation: 'delete',
            module: EVENTS,
            path: 'event',
            recordId: createdForDelete.recordId!,
            data: { title: 'Original Event', startsOn: '2026-12-01' },
            excerpt: 'Delete Original Event',
            confidence: 1,
          },
        ],
      },
      'del-conflict-job',
    );
    await env.untilJob(delJob.id, 'waiting_review', 15_000);
    const delRev = (await workspace.reviews(owner)).find(r => r.jobId === delJob.id)!;
    assert.ok(delRev.reviewedDataCid, 'delete review must persist reviewedDataCid');
    assert.equal(delRev.reviewedDataCid, createdForDelete.dataCid);

    // Concurrent edit changes the record AFTER review was staged!
    const editedBeforeDelete = await dwn.execute({
      operation: 'commit',
      module: EVENTS,
      path: 'event',
      operationId: 'concurrent-edit-before-delete',
      recordId: createdForDelete.recordId!,
      expectedDataCid: createdForDelete.dataCid!,
      data: { title: 'Important Concurrent Update', startsOn: '2026-12-02' },
    });
    await workspace.decideReviews(owner, [{ reviewId: delRev.reviewId, verdict: 'approved' }], 'approve-stale-del');
    await env.untilJob(delJob.id, 'waiting_review', 15_000);
    const conflictDelJob = env.ledger.get(owner, delJob.id);
    assert.equal(conflictDelJob.error?.code, 'CAPTURE_RECORD_CONFLICT', 'stale delete must stop on concurrent edit');
    const stillPresent = await workspace.capture.readRecordById(owner, EVENTS, 'event', createdForDelete.recordId!);
    assert.equal(
      stillPresent?.data.title,
      'Important Concurrent Update',
      'concurrent edit must not be silently deleted',
    );
    const refreshedDelRev = (await workspace.reviews(owner)).find(r => r.jobId === delJob.id)!;
    assert.equal(
      refreshedDelRev.reviewedDataCid,
      editedBeforeDelete.dataCid,
      're-staged delete carries fresh reviewedDataCid',
    );

    // 2. Save conflict refreshes `before`, `expectedDataCid`, and `reviewedDataCid` so approving succeeds on next pass!
    await workspace.setPolicy(owner, EVENTS, 'automatic', 'auto-events-conflict');
    const createdForSave = await dwn.execute({
      operation: 'commit',
      module: EVENTS,
      path: 'event',
      operationId: 'seed-save-conflict',
      data: { title: 'Initial Title', startsOn: '2026-12-01' },
    });
    const saveJob = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'save-conflict-1',
        text: 'Update event title to My New Title',
        candidates: [
          {
            operation: 'update',
            module: EVENTS,
            path: 'event',
            recordId: createdForSave.recordId!,
            data: { title: 'My New Title', startsOn: '2026-12-01' },
            excerpt: 'Update event title to My New Title',
            confidence: 1,
          },
        ],
      },
      'save-conflict-job',
    );
    await env.untilJob(saveJob.id, 'waiting_review', 15_000);
    const saveConflictRev = (await workspace.reviews(owner)).find(r => r.jobId === saveJob.id)!;
    assert.equal(
      (saveConflictRev.before as { title?: string })?.title,
      'Concurrent External Title',
      'save conflict review refreshes `before` from live DWN record',
    );
    assert.ok(saveConflictRev.reviewedDataCid && saveConflictRev.reviewedDataCid !== createdForSave.dataCid);
    assert.equal(saveConflictRev.candidate.expectedDataCid, saveConflictRev.reviewedDataCid);

    await workspace.decideReviews(
      owner,
      [{ reviewId: saveConflictRev.reviewId, verdict: 'approved', data: saveConflictRev.candidate.data }],
      'approve-refreshed-save',
    );
    await env.untilJob(saveJob.id, 'succeeded', 15_000);
    const finalSaved = await workspace.capture.readRecordById(owner, EVENTS, 'event', createdForSave.recordId!);
    assert.equal(finalSaved?.data.title, 'My New Title');
  } finally {
    await env.cleanup();
  }
});

test('Batch 1 connector-records: allows files/v1 metadata path only (rejects file/content) and preserves lexical hits past row #150 during semantic fusion', async () => {
  const TASKS = findModule('tasks')!.bundle.definition.module;
  const semanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'mock-embed',
      async embed(texts) {
        return texts.map(t => (t.includes('semantic target') || t.includes('quarterly budget') ? [1, 0] : [0, 1]));
      },
    },
    minCosine: 0.3,
  });

  const fakeTasks: BackgroundDataRecord[] = Array.from({ length: 200 }, (_, idx) => ({
    id: `task-${String(idx).padStart(3, '0')}`,
    module: TASKS,
    path: 'task',
    data: {
      title:
        idx === 4
          ? 'Review quarterly budget deck'
          : idx === 179
            ? 'Unique semantic target row 180'
            : `Routine item ${idx}`,
      state: 'todo',
    },
    dataCid: `cid-t-${idx}`,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }));
  const fakeFileMeta: BackgroundDataRecord = {
    id: 'file-meta-1',
    module: FILES_PROTOCOL_URI,
    path: 'file',
    data: { name: 'lease-2026.pdf', mediaType: 'application/pdf', byteLength: 1024 },
    dataCid: 'cid-file-1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  const fakeFileContent: BackgroundDataRecord = {
    id: 'file-content-1',
    module: FILES_PROTOCOL_URI,
    path: 'file/content',
    data: { rawBytes: 'SHOULD_NEVER_BE_READ' },
    dataCid: 'cid-content-1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };

  const env = await createWorkspaceTestEnv({
    prefix: 'connector-records-b1',
    workspace: {
      semanticIndex,
      connectorAccess: {
        connectorModuleAccess: () => ({ name: 'Claude', read: true, write: false }),
        approveConnectorModules() {},
      },
    },
    executeBackgroundData: async (_owner, op) => {
      if (op.operation === 'read-record' && op.module === FILES_PROTOCOL_URI) {
        if (op.recordId === fakeFileMeta.id) return { record: fakeFileMeta };
        if (op.recordId === fakeFileContent.id) return { record: fakeFileContent };
        return {};
      }
      if (op.operation === 'query' && op.module === FILES_PROTOCOL_URI && op.path === 'file') {
        return { records: [fakeFileMeta] };
      }
      if (op.operation === 'query' && op.module === TASKS && op.path === 'task') {
        const offset = typeof op.cursor === 'number' ? op.cursor : 0;
        const limit = op.limit ?? 100;
        const slice = fakeTasks.slice(offset, offset + limit);
        return {
          records: slice,
          ...(offset + limit < fakeTasks.length ? { cursor: offset + limit } : {}),
        };
      }
      return { records: [] };
    },
  });
  const origin = { channel: 'mcp' as const, actorId: 'mcp-test', grantGeneration: 1 };

  try {
    // 1. FILES_PROTOCOL_URI allows read-only metadata path 'file' (and '*') and rejects 'file/content'!
    const filesList = (await env.workspace.readConnectorRecords(env.owner, origin, {
      module: FILES_PROTOCOL_URI,
      path: 'file',
      query: 'lease',
    })) as { records?: Array<{ id: string }> };
    assert.equal(filesList.records?.length, 1);
    assert.equal(filesList.records?.[0]?.id, 'file-meta-1');

    const filesWildcard = (await env.workspace.readConnectorRecords(env.owner, origin, {
      module: FILES_PROTOCOL_URI,
      path: '*',
      recordId: 'file-meta-1',
    })) as { record?: { id: string } };
    assert.equal(filesWildcard.record?.id, 'file-meta-1');

    await assert.rejects(
      () =>
        env.workspace.readConnectorRecords(env.owner, origin, {
          module: FILES_PROTOCOL_URI,
          path: 'file/content',
        }),
      (err: unknown) => (err as { code?: string }).code === 'MODULE_PATH_NOT_FOUND',
    );
    await assert.rejects(
      () =>
        env.workspace.readConnectorRecords(env.owner, origin, {
          module: FILES_PROTOCOL_URI,
          path: '*',
          recordId: 'file-content-1',
        }),
      (err: unknown) => (err as { code?: string }).code === 'NOT_FOUND',
    );

    // 2. Semantic fusion over >150 rows preserves lexical match from row #180 alongside semantic hit from row #5!
    const searchRes = (await env.workspace.readConnectorRecords(env.owner, origin, {
      module: TASKS,
      path: 'task',
      query: 'semantic target',
      limit: 10,
    })) as { records?: Array<{ id: string }> };
    const ids = (searchRes.records ?? []).map(r => r.id);
    assert.ok(ids.includes('task-179'), `lexical match at row #180 must be preserved after semantic fusion: ${ids}`);
    assert.ok(ids.includes('task-004'), `semantic hit at row #5 must also be included: ${ids}`);
  } finally {
    await env.cleanup();
  }
});

test('P2 regressions: getReceiptDetail preserves DWN/403 read errors as unavailable, precheckBatchSafety skips review-required batches, and pending child reviews preserve requireReview', async () => {
  const TASKS = findModule('tasks')!.bundle.definition.module;
  const WATCHLISTS = CANONICAL_STOCKS_PROTOCOL_URI;
  let readErr: Error | undefined;
  const fakeReceipts = [
    {
      id: 'rcpt-write-id',
      module: BRIAND_PROTOCOL_URI,
      path: 'receipt',
      data: {
        schemaVersion: 1,
        operationId: 'op-write-1',
        module: TASKS,
        path: 'task',
        recordId: 'task-rec-1',
        operation: 'create',
        after: { title: 'Pay rent', state: 'todo' },
        createdAt: '2026-12-01T00:00:00Z',
        evidence: { source: 'site', sourceId: 's1', excerpt: 'Pay rent' },
      },
      dataCid: 'cid-rw',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    },
    {
      id: 'rcpt-del-id',
      module: BRIAND_PROTOCOL_URI,
      path: 'receipt',
      data: {
        schemaVersion: 1,
        operationId: 'op-del-1',
        module: TASKS,
        path: 'task',
        recordId: 'task-rec-2',
        operation: 'delete',
        before: { title: 'Old task', state: 'todo' },
        createdAt: '2026-12-01T00:00:00Z',
        evidence: { source: 'site', sourceId: 's2', excerpt: 'Delete old task' },
      },
      dataCid: 'cid-rd',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    },
  ] satisfies BackgroundDataRecord[];

  const owner = 'did:dht:capture-p2-owner';
  const captureForReceipts = new CaptureService({
    data: async (_owner, op) => {
      if (op.operation === 'query' && op.module === BRIAND_PROTOCOL_URI && op.path === 'receipt') {
        return { records: fakeReceipts };
      }
      if (op.operation === 'read-record' && readErr) {
        throw readErr;
      }
      return { records: [] };
    },
  });

  // 1a. DWN_UNAVAILABLE on write receipt -> unavailable: true, canUndo: false (NOT masked as deleted!)
  readErr = Object.assign(new Error('DWN unreachable'), { code: 'DWN_UNAVAILABLE', status: 503 });
  const writeUnavail = await captureForReceipts.receiptDetail(owner, 'op-write-1');
  assert.ok(writeUnavail);
  assert.equal(writeUnavail.live.unavailable, true);
  assert.equal(writeUnavail.live.existsNow, false);
  assert.equal(writeUnavail.live.changedSinceSave, false);
  assert.equal(writeUnavail.live.canUndo, false);
  assert.match(writeUnavail.live.reason ?? '', /Unable to reach your DWN/i);

  // 1b. 403 / BACKGROUND_PERMISSION_REQUIRED on delete receipt -> unavailable: true, canUndo: false (NOT false canUndo: true!)
  readErr = Object.assign(new Error('Forbidden'), { code: 'BACKGROUND_PERMISSION_REQUIRED', status: 403 });
  const delPerm = await captureForReceipts.receiptDetail(owner, 'op-del-1');
  assert.ok(delPerm);
  assert.equal(delPerm.live.unavailable, true);
  assert.equal(delPerm.live.canUndo, false);
  assert.match(delPerm.live.reason ?? '', /Wallet access/i);

  // 2. Unified review-policy evaluation: precheckBatchSafety skips safety classifier when candidates have requireReview or uncertainFields,
  //    AND stagePendingChildReview preserves original.requireReview when staging child behind pending parent!
  const env = await createWorkspaceTestEnv({ prefix: 'capture-p2-policy', approveModules: ['tasks'] });
  const dwn = env.dwn!;
  let safetyCalls = 0;
  const captureWithSafety = new CaptureService({
    data: async (_owner, op, context) => dwn.execute(op, context?.assertActive),
    safety: {
      check: async () => {
        safetyCalls += 1;
        return {
          allowed: true,
          categories: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          model: 'guard',
          version: 'test',
          durationMs: 1,
        };
      },
    } as never,
  });
  env.runner.register('capture.records', (input, context) =>
    captureWithSafety.run(input, context, { directRequest: true }),
  );
  try {
    env.runner.start();
    // Batch with requireReview / uncertainFields should stage review with 0 wasted safety classifier calls!
    const jBatch = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'capture.records',
      title: 'Uncertain tasks',
      idempotencyKey: 'p2-skip-safety-1',
      input: {
        source: 'site',
        sourceId: 'p2-skip-safety',
        text: 'Save blurry tasks.',
        candidates: [
          {
            module: TASKS,
            path: 'task',
            data: { title: 'Blurry task A', state: 'todo' },
            excerpt: 'Save blurry tasks.',
            confidence: 0.99,
            requireReview: true,
          },
          {
            module: TASKS,
            path: 'task',
            data: { title: 'Blurry task B', state: 'todo' },
            excerpt: 'Save blurry tasks.',
            confidence: 0.99,
            uncertainFields: [{ field: 'title', reason: 'blurry handwriting' }],
          },
        ],
      },
    });
    env.runner.tick();
    await until(() => env.ledger.get(env.owner, jBatch.id).status === 'waiting_review');
    assert.equal(
      safetyCalls,
      0,
      'precheckBatchSafety must not waste classifier calls on requireReview/uncertainFields',
    );

    // Pending parent + child with original.requireReview=true: staged child review MUST keep requireReview & review reason!
    const jChild = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'capture.records',
      title: 'Pending parent + child',
      idempotencyKey: 'p2-child-rev-1',
      input: {
        source: 'site',
        sourceId: 'p2-child-rev',
        text: 'Create Growth watchlist with NVDA.',
        candidates: [
          {
            key: 'wl-growth',
            module: WATCHLISTS,
            path: 'watchlist',
            data: { name: 'Growth' },
            excerpt: 'Create Growth watchlist with NVDA.',
            confidence: 0.99,
            requireReview: true,
          },
          {
            parentKey: 'wl-growth',
            module: WATCHLISTS,
            path: 'watchlist/stock',
            data: { symbol: 'NVDA', state: 'watching' },
            excerpt: 'Create Growth watchlist with NVDA.',
            confidence: 0.99,
            requireReview: true,
          },
        ],
      },
    });
    env.runner.tick();
    await until(() => env.ledger.get(env.owner, jChild.id).status === 'waiting_review');
    const childReview = (await captureWithSafety.reviews(env.owner)).find(
      r => r.jobId === jChild.id && r.candidate.path === 'watchlist/stock',
    );
    assert.ok(childReview, 'child review must be staged behind pending parent');
    assert.equal(
      childReview.candidate.requireReview,
      true,
      'stagePendingChildReview must preserve original.requireReview',
    );
    assert.match(childReview.reason, /Confirm this edit/i);
  } finally {
    await env.cleanup();
  }
});

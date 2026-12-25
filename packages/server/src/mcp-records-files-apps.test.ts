import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { connectorLineageGeneration } from '@briand/shared/capability-contract';
import { FILES_PROTOCOL_URI, isSafeInlineImageMime, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { JobExecutionError, JobWaitError } from './background-job-runner.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { MemoryMcpServer } from './mcp/server/index.js';
import { until } from './test-support/background-workspace-harness.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { createMcpBackgroundHarness } from './test-support/mcp-http-harness.js';

const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
const STOCKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'stock-watchlists')!.definition.module;
const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;
const BILLS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bills')!;
const BILLS_URI = BILLS_BUNDLE.definition.module;
const FILES_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'files')!;

const waitJob = (
  ledger: BackgroundJobLedger,
  owner: string,
  id: string,
  match: string | ((job: ReturnType<BackgroundJobLedger['get']>) => boolean),
) =>
  until(
    () => {
      const j = ledger.get(owner, id);
      return typeof match === 'string' ? j.status === match : match(j);
    },
    () => JSON.stringify(ledger.get(owner, id)),
  );

function findFileReferenceField(bundle: typeof BILLS_BUNDLE, pathName: string): string {
  const schema = Object.values(bundle.schemas).find(
    s => typeof s === 'object' && s && '$id' in s && typeof s.$id === 'string' && s.$id.endsWith(`/${pathName}`),
  ) as Record<string, unknown> | undefined;
  const props = (schema?.properties ?? {}) as Record<string, unknown>;
  for (const field of Object.keys(props)) {
    if (schemaAllowsFileReference(schema, field).allowed) return field;
  }
  throw new Error(`No file reference field found on ${bundle.id}/${pathName}`);
}

test('Plan 14 & 15 + parity: guarded record edits, removeFields, atomic parent creation, timeZone repair, Notebook guard, conflict during review, and exact undo receipts', async () => {
  const versionSecret = 'durable-gateway-version-secret-32-bytes';
  const h = await createMcpBackgroundHarness({
    prefix: 'p3b',
    clientId: 'p3b-client',
    displayName: 'Phase 3b Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    versionSecret,
  });
  const { f, owner, dwn, ledger, issuer, workspace, entry } = h;
  const grants = issuer.connectController;
  const makeMcp = () =>
    new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
      versionSecret,
    });
  let mcp = h.mcp;
  const prep = (idempotencyKey: string, sourceText: string, items: unknown[], extra: Record<string, unknown> = {}) =>
    mcp.callTool('record_prepare', { idempotencyKey, sourceText, items, ...extra });
  const readTask = (recordId: string) =>
    mcp.callTool('record_search', { protocol: TASKS_URI, recordId }) as Promise<{
      record: { expectedVersion: string; dataCid?: string; data: { title: string; state: string; notes?: string } };
    }>;

  try {
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!, 'delete');
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'notebook')!);
    await f.approveModule(f.stockBundle);
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'events')!);
    grants.approveConnectorModules(
      owner,
      entry.spiffeId,
      entry.grantGeneration,
      [TASKS_URI, NOTEBOOK_PROTOCOL_URI, STOCKS_URI, EVENTS_URI],
      'write',
    );

    // 1. Create a task and verify receipt projection (Plan 14: no before/after leak)
    const createRes = (await prep('p15-create-1', 'Add a task to buy espresso beans.', [
      { protocol: TASKS_URI, path: 'task', data: { title: 'Buy espresso beans', state: 'todo', notes: 'Light roast' } },
    ])) as { jobId: string };
    await waitJob(ledger, owner, createRes.jobId, 'succeeded');
    const createStatus = (await mcp.callTool('job_status', { jobId: createRes.jobId })) as {
      saved: number;
      job?: unknown;
      records: Array<{
        recordId: string;
        operationId?: string;
        operation?: string;
        receiptUrl?: string;
        before?: unknown;
        after?: unknown;
      }>;
    };
    assert.deepEqual([createStatus.job, createStatus.saved], [undefined, 1]);
    const taskId = createStatus.records[0]!.recordId;
    const createOpId = createStatus.records[0]!.operationId!;
    assert.equal(createStatus.records[0]!.operation, 'create');
    assert.equal(
      createStatus.records[0]!.receiptUrl,
      `https://briand.example/?view=activity&receipt=${encodeURIComponent(createOpId)}`,
    );
    assert.deepEqual([createStatus.records[0]!.before, createStatus.records[0]!.after], [undefined, undefined]);

    // Unguarded edit without expectedVersion pauses for owner review; cancel cleans up
    const unguardedJob = (await prep('p15-unguarded', 'Mark espresso task done.', [
      { protocol: TASKS_URI, path: 'task', recordId: taskId, data: { state: 'done' } },
    ])) as { jobId: string };
    await waitJob(ledger, owner, unguardedJob.jobId, 'waiting_review');
    const cancelledUnguarded = await mcp.callTool('job_respond', { jobId: unguardedJob.jobId, action: 'cancel' });
    assert.deepEqual([cancelledUnguarded.status, cancelledUnguarded.job], ['cancelled', undefined]);

    // 2. record_search exposes opaque rv1_ expectedVersion (never raw dataCid)
    const read1 = await readTask(taskId);
    const v1 = read1.record.expectedVersion;
    assert.ok(v1.startsWith('rv1_'));
    assert.equal(read1.record.dataCid, undefined);

    // 3. Guarded edit infers 'update', supports removeFields, and rejects operation:'create' + recordId
    await assert.rejects(
      () =>
        prep('bad-create-with-id', 'Mark task done.', [
          {
            protocol: TASKS_URI,
            path: 'task',
            operation: 'create',
            recordId: taskId,
            data: { title: 'x', state: 'done' },
          },
        ]),
      /cannot combine operation "create" with recordId/,
    );
    const edit1Item = [
      { protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v1, data: { notes: 'Medium roast' } },
    ];
    const edit1 = (await prep('p15-edit-1', 'Update espresso task notes to Medium roast.', edit1Item)) as {
      jobId: string;
      headline?: string;
    };
    assert.equal(edit1.headline, 'Update a task in Tasks');
    await waitJob(ledger, owner, edit1.jobId, 'succeeded');
    const edit1Status = (await mcp.callTool('job_status', { jobId: edit1.jobId })) as {
      records: Array<{ operationId?: string; operation?: string; receiptUrl?: string }>;
    };
    const edit1OpId = edit1Status.records[0]!.operationId!;
    assert.equal(edit1Status.records[0]!.operation, 'update');

    const afterEdit1 = await readTask(taskId);
    assert.deepEqual(
      [afterEdit1.record.data.title, afterEdit1.record.data.notes],
      ['Buy espresso beans', 'Medium roast'],
    );
    const v2 = afterEdit1.record.expectedVersion;
    assert.notEqual(v2, v1);

    // 4. Stale v1 rejected 409; settled key replay returns receipt with no second write; survives server restart
    await assert.rejects(
      () =>
        prep('p15-stale-before-submit', 'Update espresso task to Dark roast.', [
          { protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v1, data: { notes: 'Dark roast' } },
        ]),
      (e: { code?: string; status?: number }) => e.code === 'STALE_RECORD_VERSION' && e.status === 409,
    );
    const replayEdit1 = (await prep('p15-edit-1', 'Update espresso task notes to Medium roast.', edit1Item)) as {
      jobId: string;
      records?: Array<{ operationId?: string }>;
    };
    assert.deepEqual([replayEdit1.jobId, replayEdit1.records?.[0]?.operationId], [edit1.jobId, edit1OpId]);

    mcp = makeMcp();
    await assert.rejects(
      () =>
        prep('p15-stale-after-restart', 'Try old version after restart.', [
          { protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v1, data: { notes: 'Old' } },
        ]),
      (e: { code?: string }) => e.code === 'STALE_RECORD_VERSION',
    );
    const edit2 = (await prep('p15-edit-2', 'Mark espresso task done and clear notes.', [
      {
        protocol: TASKS_URI,
        path: 'task',
        recordId: taskId,
        expectedVersion: v2,
        data: { state: 'done' },
        removeFields: ['notes'],
      },
    ])) as { jobId: string };
    await waitJob(ledger, owner, edit2.jobId, 'succeeded');
    const edit2Status = (await mcp.callTool('job_status', { jobId: edit2.jobId })) as {
      records: Array<{ operationId?: string; receiptUrl?: string }>;
    };
    assert.notEqual(edit2Status.records[0]!.operationId, edit1OpId);
    assert.notEqual(edit2Status.records[0]!.receiptUrl, edit1Status.records[0]!.receiptUrl);
    const afterEdit2 = await readTask(taskId);
    assert.deepEqual(
      [afterEdit2.record.data.title, afterEdit2.record.data.state, afterEdit2.record.data.notes],
      ['Buy espresso beans', 'done', undefined],
    );

    // 5. Mixed batch (one saved + one duplicate): only saved offers undo receipt locator
    const mixed = (await prep('p14-mixed-batch', 'Add tasks: Buy espresso beans (done) and Buy oat milk.', [
      { protocol: TASKS_URI, path: 'task', data: { title: 'Buy espresso beans', state: 'done' } },
      { protocol: TASKS_URI, path: 'task', data: { title: 'Buy oat milk', state: 'todo' } },
    ])) as { jobId: string };
    await waitJob(ledger, owner, mixed.jobId, 'succeeded');
    const mixedStatus = (await mcp.callTool('job_status', { jobId: mixed.jobId })) as {
      saved: number;
      duplicate: number;
      records: Array<{ status: string; operationId?: string; receiptUrl?: string }>;
    };
    assert.deepEqual([mixedStatus.saved, mixedStatus.duplicate], [1, 1]);
    const dupRow = mixedStatus.records.find(r => r.status === 'duplicate')!;
    const savedRow = mixedStatus.records.find(r => r.status === 'saved')!;
    assert.equal(dupRow.operationId, undefined);
    assert.ok(savedRow.operationId && savedRow.receiptUrl);

    // 6. Concurrent edit DURING review blocks commit after approval and refreshes reviewedDataCid
    await workspace.capture.setPolicy(owner, TASKS_URI, 'review', 'policy-tasks-review');
    const reviewEdit = (await prep('p15-edit-during-review', 'Rename espresso task to Buy decaf.', [
      {
        protocol: TASKS_URI,
        path: 'task',
        recordId: taskId,
        expectedVersion: afterEdit2.record.expectedVersion,
        data: { title: 'Buy decaf' },
      },
    ])) as { jobId: string };
    await waitJob(ledger, owner, reviewEdit.jobId, 'waiting_review');
    const pendingReview = (await workspace.capture.reviews(owner)).find(r => r.jobId === reviewEdit.jobId)!;
    assert.ok(pendingReview.reviewedDataCid);

    const liveTaskRow = (await dwn.execute({ operation: 'query', module: TASKS_URI, path: 'task', recordId: taskId }))
      .records![0]!;
    await dwn.execute({
      operation: 'commit',
      module: TASKS_URI,
      path: 'task',
      operationId: 'concurrent-external-edit',
      recordId: taskId,
      expectedDataCid: liveTaskRow.dataCid,
      data: { ...liveTaskRow.data, notes: 'Edited in another tab' },
    });
    await workspace.decideReviews(
      owner,
      [{ reviewId: pendingReview.reviewId, verdict: 'approved' }],
      'approve-stale-review',
    );
    await waitJob(
      ledger,
      owner,
      reviewEdit.jobId,
      j => j.status === 'waiting_review' && j.error?.code === 'CAPTURE_RECORD_CONFLICT',
    );
    const refreshedReview = (await workspace.capture.reviews(owner)).find(r => r.reviewId === pendingReview.reviewId)!;
    assert.equal(refreshedReview.status, 'pending');
    assert.notEqual(refreshedReview.reviewedDataCid, pendingReview.reviewedDataCid);
    assert.equal((refreshedReview.before as { notes?: string })?.notes, 'Edited in another tab');

    // 7. Notebook guard blocks /delta queries & body overwrites
    await assert.rejects(
      () => mcp.callTool('record_search', { protocol: NOTEBOOK_PROTOCOL_URI, path: 'notebook/page/delta' }),
      /Choose a supported record path/i,
    );
    await assert.rejects(
      () =>
        prep('p15-notebook-body-block', 'Replace my Weekly Notes body text.', [
          {
            protocol: NOTEBOOK_PROTOCOL_URI,
            path: 'notebook/page',
            recordId: 'nb-page-1',
            data: { title: 'Weekly Notes', body: 'Overwritten' },
          },
        ]),
      (e: { code?: string }) => e.code === 'SPECIALIZED_MODULE_REQUIRED',
    );

    // 8. Atomic parent deduplication across 2 children & timeZone wall-clock completion + job_respond answer scope guard
    const atomicJob = (await prep('atomic-watchlist-1', 'Create an Energy watchlist and add XOM and CVX to it.', [
      {
        protocol: STOCKS_URI,
        path: 'watchlist/stock',
        parent: { path: 'watchlist', data: { name: 'Energy' } },
        data: { symbol: 'XOM', state: 'watching' },
      },
      {
        protocol: STOCKS_URI,
        path: 'watchlist/stock',
        parent: { path: 'watchlist', data: { name: 'Energy' } },
        data: { symbol: 'CVX', state: 'watching' },
      },
    ])) as { jobId: string };
    await waitJob(ledger, owner, atomicJob.jobId, 'succeeded');
    const watchlists = (await mcp.callTool('record_search', { protocol: STOCKS_URI, path: 'watchlist' })) as {
      records: Array<{ contextId: string }>;
    };
    assert.equal(watchlists.records.length, 1);
    const stocks = (await mcp.callTool('record_search', {
      protocol: STOCKS_URI,
      path: 'watchlist/stock',
      parentContextId: watchlists.records[0]!.contextId,
    })) as {
      records: Array<{ data: { symbol: string } }>;
    };
    assert.deepEqual(stocks.records.map(r => r.data.symbol).sort(), ['CVX', 'XOM']);

    const eventJob = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'tz-event-1',
      timeZone: 'America/Los_Angeles',
      sourceText: 'Save dentist appointment on 2026-12-10 at 9am Pacific.',
      items: [
        {
          protocol: EVENTS_URI,
          path: 'event',
          data: { title: 'Dentist appointment', startsAt: '2026-12-10T09:00', endsAt: '2026-12-10T10:00' },
        },
      ],
    })) as { jobId: string };
    const queuedEvent = ledger.input(owner, eventJob.jobId) as {
      timeZone?: string;
      candidates: Array<{ data: { startsAt: string; endsAt: string; timeZone?: string } }>;
    };
    assert.equal(queuedEvent.timeZone, 'America/Los_Angeles');
    assert.equal(queuedEvent.candidates[0]!.data.startsAt, '2026-12-10T09:00:00-08:00');
    assert.equal(queuedEvent.candidates[0]!.data.endsAt, '2026-12-10T10:00:00-08:00');
    assert.equal(queuedEvent.candidates[0]!.data.timeZone, 'America/Los_Angeles');
    await mcp.callTool('job_respond', { jobId: eventJob.jobId, action: 'cancel' });
    await assert.rejects(
      () =>
        mcp.callTool(
          'job_respond',
          { jobId: eventJob.jobId, action: 'answer', answer: 'Use calendar view' },
          { grantedScopes: ['module:prepare'] },
        ),
      /scope/i,
    );

    // 9. Exact receiptDetail live comparison + undo + repeat idempotency
    const staleDetail = await workspace.receiptDetail(owner, edit1OpId);
    assert.equal(staleDetail?.live.changedSinceSave, true);
    assert.equal(staleDetail?.live.canUndo, false);

    const freshDetail = await workspace.receiptDetail(owner, savedRow.operationId!);
    assert.equal(freshDetail?.live.changedSinceSave, false);
    assert.equal(freshDetail?.live.canUndo, true);
    assert.equal((freshDetail?.live.currentData as { title?: string })?.title, 'Buy oat milk');

    const undoJob = workspace.submit(
      owner,
      'capture.undo',
      { operationId: savedRow.operationId! },
      `undo:${savedRow.operationId!}`,
    );
    await waitJob(ledger, owner, undoJob.id, 'succeeded');
    const afterUndo = await workspace.receiptDetail(owner, savedRow.operationId!);
    assert.ok(afterUndo?.receipt.undoneAt);
    assert.equal(afterUndo?.live.canUndo, false);
    assert.equal(afterUndo?.live.existsNow, false);
    assert.equal(
      workspace.submit(owner, 'capture.undo', { operationId: savedRow.operationId! }, `undo:${savedRow.operationId!}`)
        .id,
      undoJob.id,
    );
  } finally {
    await h.close();
  }
});

test('Plan 13: transactional job_respond retry (single budget, replay rejection on later failure, waiting guard, isolation, event-driven wait)', async () => {
  const h = await createMcpBackgroundHarness({
    prefix: 'p13',
    clientId: 'p13-client-a',
    displayName: 'Client A',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    grantedScopes: ['module:prepare', 'module:read'],
    startWorkspace: false,
    pollMs: 50,
  });
  const { owner, ledger, runner, issuer, workspace, entry: entryA, mcp: mcpA } = h;
  const grants = issuer.connectController;

  try {
    const entryB = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'p13-client-b',
      displayName: 'Client B',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['module:prepare', 'module:read'],
    });
    const mcpB = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entryB.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
    });

    let releaseSuccess!: () => void;
    const successGate = new Promise<void>(resolve => {
      releaseSuccess = resolve;
    });
    let failCount = 0;
    let mode: 'retryable_fail' | 'permanent_fail' | 'wait_owner' | 'succeed' = 'retryable_fail';
    runner.register('capture.records', async (_input, context) => {
      failCount += 1;
      context.checkpoint('step', { preservedCheckpoints: failCount });
      if (mode === 'succeed') await successGate;
      if (mode === 'retryable_fail')
        throw new JobExecutionError('TRANSIENT_UPSTREAM', 'Temporary upstream outage.', true);
      if (mode === 'permanent_fail') throw new JobExecutionError('BAD_INPUT', 'Permanent invalid request.', false);
      if (mode === 'wait_owner')
        throw new JobWaitError('waiting_review', 'CAPTURE_REVIEW_REQUIRED', 'Owner must review.', {
          reviewIds: ['rev-1'],
        });
      return {
        result: { saved: 1, records: [{ module: TASKS_URI, status: 'saved', recordId: 'rec-1', operationId: 'op-1' }] },
      };
    });

    const enqueue = (idempotencyKey: string, title: string) =>
      ledger.enqueue({
        ownerDid: owner,
        kind: 'capture.records',
        title,
        input: { source: 'mcp', candidates: [] },
        idempotencyKey,
        maxAttempts: 1,
        origin: {
          channel: 'mcp',
          actorId: entryA.spiffeId,
          grantGeneration: entryA.grantGeneration,
          grantedScopes: ['module:prepare'],
        },
      });

    const job = enqueue('p13-job-1', 'Save task');
    const retry = (
      jobId: string,
      expectedAttempt: number,
      idempotencyKey: string,
      extra: Record<string, unknown> = { userConfirmed: true },
    ) => mcpA.callTool('job_respond', { jobId, action: 'retry', expectedAttempt, idempotencyKey, ...extra });
    runner.tick();
    await waitJob(ledger, owner, job.id, 'failed');

    const failedStatus = (await mcpA.callTool('job_status', { jobId: job.id })) as {
      status: string;
      attempts: number;
      retryable: boolean;
    };
    assert.deepEqual([failedStatus.status, failedStatus.attempts, failedStatus.retryable], ['failed', 1, true]);

    // Registration isolation, originating scope enforcement, and userConfirmed requirement
    await assert.rejects(
      () => mcpB.callTool('job_status', { jobId: job.id }),
      (e: { code?: string; status?: number }) => e.code === 'NOT_FOUND' && e.status === 404,
    );
    await assert.rejects(
      () => mcpA.callTool('job_status', { jobId: job.id }, { grantedScopes: ['module:read'] }),
      (e: { code?: string; status?: number }) => e.code === 'INSUFFICIENT_SCOPE' && e.status === 403,
    );
    await assert.rejects(
      () => retry(job.id, 1, 'rk-no-confirm', {}),
      (e: { status?: number }) => e.status === 400,
    );

    // Simultaneous retries with same key allocate ONE budget + ONE replay
    const [r1, r2] = await Promise.all([retry(job.id, 1, 'rk-1'), retry(job.id, 1, 'rk-1')]);
    assert.equal([r1.retried === true, r2.retried === true].filter(Boolean).length, 1);
    assert.equal([r1.replayed === true, r2.replayed === true].filter(Boolean).length, 1);

    await waitJob(ledger, owner, job.id, cur => cur.status === 'failed' && cur.attempts === 2);

    // Replaying rk-1 rejected on later failure (both attempt 1 and 2)
    for (const expectedAttempt of [1, 2]) {
      await assert.rejects(
        () => retry(job.id, expectedAttempt, 'rk-1'),
        (e: { code?: string }) => e.code === 'RETRY_KEY_ALREADY_USED',
      );
    }

    // New key rk-2 retries and succeeds; event-driven waitSeconds wakes promptly
    mode = 'succeed';
    const startWait = Date.now();
    await retry(job.id, 2, 'rk-2');
    const waiting = mcpA.callTool('job_status', { jobId: job.id, waitSeconds: 10 });
    setTimeout(releaseSuccess, 120);
    const done = (await waiting) as {
      status: string;
      committed: boolean;
    };
    assert.deepEqual([done.status, done.committed], ['succeeded', true]);
    assert.ok(Date.now() - startWait < 2000);

    // Waiting owner review & permanent failure both reject retry with JOB_NOT_RETRYABLE; AbortSignal releases waitForJob
    mode = 'wait_owner';
    const waitJ = enqueue('p13-job-wait', 'Waiting job');
    runner.tick();
    await waitJob(ledger, owner, waitJ.id, 'waiting_review');
    await assert.rejects(
      () => retry(waitJ.id, 1, 'rk-bypass'),
      (e: { code?: string }) => e.code === 'JOB_NOT_RETRYABLE',
    );

    mode = 'permanent_fail';
    const permJob = enqueue('p13-job-perm', 'Permanent failure');
    runner.tick();
    await waitJob(ledger, owner, permJob.id, 'failed');
    assert.equal(
      ((await mcpA.callTool('job_status', { jobId: permJob.id })) as { retryable: boolean }).retryable,
      false,
    );
    await assert.rejects(
      () => retry(permJob.id, 1, 'rk-perm'),
      (e: { code?: string }) => e.code === 'JOB_NOT_RETRYABLE',
    );

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    assert.equal(
      (
        (await mcpA.callTool('job_status', { jobId: waitJ.id, waitSeconds: 10 }, { signal: ac.signal })) as {
          status: string;
        }
      ).status,
      'waiting_review',
    );
    assert.equal(ac.signal.aborted, true, 'wait must not return the waiting state before abort');
  } finally {
    await h.close();
  }
});

test('Plan 17 & Item 10: raw file bytes rejected, MIME safety, field-only save retains no files, and fileRequests owner attach commits RecordReference', async () => {
  const h = await createMcpBackgroundHarness({
    prefix: 'p17',
    clientId: 'p17-client',
    displayName: 'Files Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    grantedScopes: ['module:prepare', 'module:read', 'memory:read'],
    siteOrigin: 'https://briand.app',
  });
  const { f, owner, dwn, ledger, issuer, workspace, entry, mcp } = h;
  const grants = issuer.connectController;

  try {
    await f.approveModule(BILLS_BUNDLE, 'write');
    await f.approveModule(FILES_BUNDLE, 'write');
    grants.approveConnectorModules(
      owner,
      entry.spiffeId,
      connectorLineageGeneration(entry),
      [BILLS_URI, FILES_PROTOCOL_URI],
      'write',
    );

    assert.equal(isSafeInlineImageMime('image/png'), true);
    assert.equal(isSafeInlineImageMime('image/jpeg'), true);
    assert.equal(isSafeInlineImageMime('image/svg+xml'), false);
    assert.equal(isSafeInlineImageMime('application/pdf'), false);

    // 1. Raw binary fields rejected with fileRequests guidance; non-file field in fileRequests rejected
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p17-raw-bytes-reject',
          sourceText: 'Save electric bill with receipt.',
          items: [{ protocol: BILLS_URI, path: 'bill', data: { name: 'Electric', base64: 'AAAA' } }],
        }),
      (e: { code?: string; message?: string }) =>
        e.code === 'RAW_FILE_BYTES_FORBIDDEN' && /fileRequests/.test(e.message ?? ''),
    );
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'item10-bad-field',
          sourceText: 'Save Solar Co bill.',
          items: [
            {
              protocol: BILLS_URI,
              path: 'bill',
              data: { payee: 'Solar Co', state: 'due', amount: { amount: '95', currency: 'USD' } },
              fileRequests: [{ field: 'payee', label: 'Not a file field' }],
            },
          ],
        }),
      (e: { code?: string }) => e.code === 'INVALID_FILE_LINK_FIELD',
    );

    // 2. Field-only save retains ZERO Files records
    const plainBill = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p17-plain-bill',
      sourceText: 'Add a bill for Water Utility due on 2026-12-28.',
      items: [
        {
          protocol: BILLS_URI,
          path: 'bill',
          data: {
            payee: 'Water Utility',
            state: 'due',
            amount: { amount: '45.00', currency: 'USD' },
            dueOn: '2026-12-28',
          },
        },
      ],
    })) as { jobId: string };
    await waitJob(ledger, owner, plainBill.jobId, j => ['succeeded', 'waiting_review', 'failed'].includes(j.status));
    if (ledger.get(owner, plainBill.jobId).status === 'waiting_review') {
      const revs = (await workspace.capture.reviews(owner)).filter(
        r => r.jobId === plainBill.jobId && r.status === 'pending',
      );
      await workspace.decideReviews(
        owner,
        revs.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const })),
        `approve-${plainBill.jobId}`,
      );
      await waitJob(ledger, owner, plainBill.jobId, 'succeeded');
    }
    assert.equal(ledger.get(owner, plainBill.jobId).status, 'succeeded');
    assert.equal(
      (await dwn.execute({ operation: 'query', module: FILES_PROTOCOL_URI, path: 'file' })).records?.length ?? 0,
      0,
    );

    // 3. fileRequests pauses with approvalUrl, owner attaches wallet file (zero MCP bytes), job commits valid RecordReference
    const refField = findFileReferenceField(BILLS_BUNDLE, 'bill');
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const writtenAtt = await dwn.execute({
      operation: 'write-attachment',
      operationId: 'item10-owner-upload',
      filename: 'solar-bill-receipt.png',
      mimeType: 'image/png',
      data: pngBytes.toString('base64'),
    });
    assert.ok(writtenAtt.recordId);

    const prepared = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'item10-bill-with-file-req',
      sourceText: 'Save my Solar Co bill for $95 and let me attach the receipt.',
      items: [
        {
          protocol: BILLS_URI,
          path: 'bill',
          data: { payee: 'Solar Co', state: 'due', amount: { amount: '95', currency: 'USD' } },
          fileRequests: [{ field: refField, label: 'Solar bill receipt', accept: ['image/png', 'application/pdf'] }],
        },
      ],
    })) as { jobId: string };
    await waitJob(ledger, owner, prepared.jobId, 'waiting_review');
    const waiting = (await mcp.callTool('job_status', { jobId: prepared.jobId })) as {
      status: string;
      approvalUrl?: string;
    };
    assert.equal(waiting.status, 'waiting_review');
    assert.ok(waiting.approvalUrl?.includes(prepared.jobId));

    const pendingReviews = (await workspace.capture.reviews(owner)).filter(
      r => r.jobId === prepared.jobId && r.status === 'pending',
    );
    assert.equal(pendingReviews[0]!.candidate.fileRequests?.[0]?.field, refField);
    await workspace.decideReviews(
      owner,
      [
        {
          reviewId: pendingReviews[0]!.reviewId,
          verdict: 'approved',
          fileLinks: [{ field: refField, kind: 'attachment', recordId: writtenAtt.recordId }],
        },
      ],
      'owner-attach-solar-receipt',
    );
    await waitJob(ledger, owner, prepared.jobId, 'succeeded');
    assert.equal(
      ((await mcp.callTool('job_status', { jobId: prepared.jobId })) as { committed: boolean }).committed,
      true,
    );

    const solarBill = (await dwn.execute({ operation: 'query', module: BILLS_URI, path: 'bill' })).records?.find(
      r => r.data.payee === 'Solar Co',
    );
    assert.ok(solarBill);
    const fieldVal = solarBill.data[refField];
    const refObj = Array.isArray(fieldVal) ? fieldVal[0] : fieldVal;
    assert.equal((refObj as { moduleUri?: string })?.moduleUri, FILES_PROTOCOL_URI);
    assert.ok(
      typeof (refObj as { recordId?: string })?.recordId === 'string' &&
        (refObj as { recordId: string }).recordId.length > 0,
    );
  } finally {
    await h.close();
  }
});

test('Plan 18 & 20: single-query app_list (zero N+1), schemaUpdates, degraded version history, stale expectedPublishedVersion, and schedule coalescing', async () => {
  let appVersionQueries = 0;
  let failVersionQuery = false;
  const h = await createMcpBackgroundHarness({
    prefix: 'p18',
    clientId: 'p18-client',
    displayName: 'Apps Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    grantedScopes: ['apps:manage', 'apps:publish', 'module:read'],
    publisher: {
      configured: true,
      publish: async (_owner, artifact) => ({
        url: 'https://maple-brook.on.briand.app',
        deploymentId: `dep-${artifact.versionId.slice(0, 8)}`,
        publishedAt: new Date().toISOString(),
        generation: 1,
      }),
    },
    executeBackgroundDataWrapper: async (req, next) => {
      if (req.operation === 'query' && req.module === APPS_PROTOCOL_URI && req.path === 'appVersion') {
        appVersionQueries += 1;
        if (failVersionQuery) throw new Error('Simulated DWN timeout on appVersion');
      }
      return next();
    },
  });
  const { f, owner, ledger, workspace, entry, mcp } = h;

  try {
    const baseCustomUri = 'https://private.enbox.id/modules/custom-tracker/v1';
    const baseSchemaUri = 'https://private.enbox.id/schemas/custom-tracker-item/v1';
    const baseBundle = {
      id: 'custom-tracker',
      label: 'Custom Tracker',
      description: 'Personal tracker',
      source: 'imported' as const,
      definition: {
        module: baseCustomUri,
        published: false,
        types: { item: { schema: baseSchemaUri, dataFormats: ['application/json'], encryptionRequired: true } },
        structure: { item: {} },
      },
      schemas: {
        [baseSchemaUri]: {
          type: 'object',
          properties: { title: { type: 'string' }, count: { type: 'number' } },
          required: ['title'],
        },
      },
    };
    await workspace.capture.upsertModule(
      owner,
      BRIAND_PROTOCOL_URI,
      'catalog',
      'custom-tracker',
      {
        key: 'custom-tracker',
        value: {
          ...baseBundle,
          schemas: {
            [baseSchemaUri]: {
              type: 'object',
              properties: { title: { type: 'string' }, count: { type: 'number' }, notes: { type: 'string' } },
              required: ['title'],
            },
          },
        },
        updatedAt: new Date().toISOString(),
      },
      'seed-custom-additive',
    );

    const v1 = `v-${'a'.repeat(40)}`;
    const v2 = `v-${'b'.repeat(40)}`;
    const mkApp = (
      appId: string,
      name: string,
      bindingModule: string,
      fp: string,
      extra: Partial<PersonalApp> = {},
    ): PersonalApp => ({
      schemaVersion: 1,
      appId,
      name,
      description: name,
      status: 'preview',
      currentVersion: v1,
      manifest: {
        schemaVersion: 1,
        appId,
        name,
        description: name,
        runtimeVersion: 1,
        bindings: [{ module: bindingModule, fingerprint: fp, paths: ['item'], permissions: ['read'] }],
        dataSources: [],
      },
      createdAt: '2026-12-17T10:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
      createdByActor: entry.spiffeId,
      createdByGeneration: entry.grantGeneration,
      ...extra,
    });

    const appAlpha = mkApp(
      'app-alpha-123456',
      'Alpha Tracker',
      baseCustomUri,
      createHash('sha256')
        .update(moduleFingerprintSource(baseBundle as never))
        .digest('hex'),
      {
        status: 'published',
        currentVersion: v2,
        publishedVersion: v1,
        publishedUrl: 'https://alpha-demo.on.briand.app',
        verification: {
          status: 'verified',
          structuralPassed: true,
          requiredViews: [
            { id: 'desktop', completed: true },
            { id: 'mobile', completed: true },
          ],
          timedOut: false,
        },
      },
    );
    const appBeta = mkApp('app-beta-1234567', 'Beta Quotes', baseCustomUri, 'older-breaking-fp');
    const appGamma = mkApp(
      'app-gamma-123456',
      'Gamma Missing Mod',
      'https://private.enbox.id/modules/removed-module/v1',
      'removed-fp',
    );
    const appOther = {
      ...appAlpha,
      appId: 'app-other-123456',
      name: 'Other Connector App',
      createdByActor: 'spiffe://enbox.id/owner/other/connector/other',
    };

    const upsertApp = (path: string, key: string, rec: unknown) =>
      workspace.capture.upsertModule(
        owner,
        APPS_PROTOCOL_URI,
        path,
        key,
        rec as Record<string, unknown>,
        `seed-${key}`,
      );
    for (const app of [appAlpha, appBeta, appGamma, appOther]) await upsertApp('app', app.appId, app);
    for (const [versionId, createdAt, artifactDigest] of [
      [v1, '2026-12-17T10:00:00.000Z', 'dig1'],
      [v2, '2026-12-18T10:00:00.000Z', 'dig2'],
    ] as const) {
      const ver: PersonalAppVersion = {
        schemaVersion: 1,
        appId: appAlpha.appId,
        versionId,
        manifest: appAlpha.manifest,
        createdAt,
        artifactDigest,
        source: { tsx: '', css: '' },
      };
      await upsertApp('appVersion', `${appAlpha.appId}:${versionId}`, ver);
    }

    // 1. Single full version listing (zero N+1), hides other actor, reports additive/breaking/unavailable schemaUpdates
    appVersionQueries = 0;
    const listed = (await mcp.callTool('app_list', {})) as {
      versionHistoryStatus: string;
      apps: Array<{
        appId: string;
        schemaUpdates?: Array<{ currentFingerprint: string; summary: string }>;
        verification?: { status: string };
        versionsUrl: string;
        rebuildUrl: string;
        versions?: Array<{ versionId: string }>;
      }>;
    };
    assert.deepEqual([appVersionQueries, listed.versionHistoryStatus, listed.apps.length], [1, 'ok', 3]);

    const a = listed.apps.find(x => x.appId === appAlpha.appId)!;
    const b = listed.apps.find(x => x.appId === appBeta.appId)!;
    const g = listed.apps.find(x => x.appId === appGamma.appId)!;
    assert.deepEqual(
      [a.schemaUpdates?.[0]?.summary, b.schemaUpdates?.[0]?.summary, a.verification?.status],
      ['Schema changed — rebuild app', 'Schema changed — rebuild app', 'verified'],
    );
    assert.ok(
      a.schemaUpdates?.[0]?.currentFingerprint &&
        a.versionsUrl.includes(appAlpha.appId) &&
        a.rebuildUrl.includes('action=rebuild'),
    );
    assert.deepEqual(
      a.versions?.map(v => v.versionId),
      [v2, v1],
    );
    assert.equal(g.schemaUpdates?.[0]?.currentFingerprint, '');
    assert.match(g.schemaUpdates?.[0]?.summary ?? '', /unavailable/i);

    // 2. Failed version history lookup is distinguished from empty history
    failVersionQuery = true;
    const degraded = (await mcp.callTool('app_list', {})) as {
      versionHistoryStatus: string;
      apps: Array<{ versionHistoryStatus: string; versions?: unknown[] }>;
    };
    failVersionQuery = false;
    assert.deepEqual(
      [degraded.versionHistoryStatus, degraded.apps[0]!.versionHistoryStatus, degraded.apps[0]!.versions],
      ['unavailable', 'unavailable', undefined],
    );

    // 3. Stale expectedPublishedVersion fails safely
    const stalePub = (await mcp.callTool('app_publish', {
      appId: appAlpha.appId,
      versionId: v2,
      expectedPublishedVersion: `v-${'9'.repeat(40)}`,
      idempotencyKey: 'pub-stale-1',
    })) as { jobId: string };
    await waitJob(ledger, owner, stalePub.jobId, 'failed');
    const staleErr = ledger.get(owner, stalePub.jobId).error;
    assert.deepEqual([staleErr?.code, staleErr?.retryable], ['STALE_PUBLISHED_VERSION', false]);

    // 4. Missed wake / repeated tick yields ONE due schedule execution
    let schedNow = Date.now();
    const dueLedger = new BackgroundJobLedger({
      path: join(f.dir, 'p20-sched.sqlite'),
      secret: 'p20-sched-secret-32-bytes-long-abc',
      now: () => schedNow,
    });
    try {
      dueLedger.upsertSchedule({
        ownerDid: owner,
        id: 'dream-coalesce-1',
        kind: 'memory.dream',
        title: 'Consolidate memories',
        input: {},
        intervalMs: 5 * 60_000,
        enabled: true,
      });
      schedNow += 2 * 60 * 60_000;
      assert.equal(dueLedger.enqueueDueSchedules(), 1);
      assert.equal(dueLedger.enqueueDueSchedules(), 0);
    } finally {
      dueLedger.close();
    }
  } finally {
    await h.close();
  }
});

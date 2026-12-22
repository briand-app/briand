import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { computeMemoryRevisionFingerprint, type MemoryRecord } from '@briand/shared/memory';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { MemoryMcpServer, createDefaultLocalConnectorEntry, type MemoryMcpDataStore } from './mcp/server/index.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { createStubBackgroundWorkspace } from './test-support/mcp-http-harness.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner, JobExecutionError, JobWaitError } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { MemoryDreamService } from './dream/index.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { until } from './test-support/background-workspace-harness.js';

const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;

test('Plan 15 & Plan 14: guarded record edits (before submission, during review, after restart), Notebook guard, replay idempotency, and exact undo receipts', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'p3b-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'p3b-jobs.sqlite'),
    secret: 'p3b-ledger-secret-32-bytes-long-abc',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(req, options?.assertActive),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'p3b-issuer-secret-at-least-32-bytes-long' });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'p3b-client',
    displayName: 'Phase 3b Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
  });
  const versionSecret = 'durable-gateway-version-secret-32-bytes';
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess: grants });
  const makeMcp = () =>
    new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
      versionSecret,
    });
  let mcp = makeMcp();

  try {
    workspace.start();
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!, 'delete');
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'notebook')!);
    grants.approveConnectorModules(
      owner,
      entry.spiffeId,
      entry.grantGeneration,
      [TASKS_URI, NOTEBOOK_PROTOCOL_URI],
      'write',
    );

    // 1. Create a task and verify receipt projection (Plan 14)
    const createRes = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p15-create-1',
      sourceText: 'Add a task to buy espresso beans.',
      items: [
        {
          protocol: TASKS_URI,
          path: 'task',
          data: { title: 'Buy espresso beans', state: 'todo', notes: 'Light roast' },
        },
      ],
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, createRes.jobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, createRes.jobId)),
    );
    const createStatus = (await mcp.callTool('job_status', { jobId: createRes.jobId })) as {
      saved: number;
      duplicate: number;
      skipped: number;
      records: Array<{
        recordId: string;
        status: string;
        operationId?: string;
        operation?: string;
        label?: string;
        receiptUrl?: string;
        before?: unknown;
        after?: unknown;
      }>;
    };
    assert.equal(createStatus.saved, 1);
    const taskId = createStatus.records[0].recordId;
    const createOpId = createStatus.records[0].operationId;
    assert.ok(createOpId);
    assert.equal(createStatus.records[0].operation, 'create');
    assert.equal(
      createStatus.records[0].receiptUrl,
      `https://briand.example/?view=activity&receipt=${encodeURIComponent(createOpId)}`,
    );
    assert.equal(createStatus.records[0].before, undefined, 'never leaks before values to connector');
    assert.equal(createStatus.records[0].after, undefined, 'never leaks after values to connector');

    // 2. Read via record_search -> opaque rv1_ expectedVersion (never raw dataCid)
    const read1 = (await mcp.callTool('record_search', { protocol: TASKS_URI, recordId: taskId })) as {
      record: { id: string; expectedVersion?: string; dataCid?: string; data: Record<string, unknown> };
    };
    assert.ok(read1.record.expectedVersion?.startsWith('rv1_'));
    assert.equal(read1.record.dataCid, undefined, 'raw dataCid is never exposed');
    const v1 = read1.record.expectedVersion!;

    // 3. Edit 1 using v1 succeeds and produces receipt #1
    const edit1 = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p15-edit-1',
      sourceText: 'Update espresso task notes to Medium roast.',
      items: [
        { protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v1, data: { notes: 'Medium roast' } },
      ],
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, edit1.jobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, edit1.jobId)),
    );
    const edit1Status = (await mcp.callTool('job_status', { jobId: edit1.jobId })) as {
      records: Array<{ operationId?: string; operation?: string; receiptUrl?: string }>;
    };
    const edit1OpId = edit1Status.records[0].operationId!;
    assert.ok(edit1OpId);
    assert.equal(edit1Status.records[0].operation, 'update');

    // Verify decrypted structured record after edit 1
    const afterEdit1 = (await mcp.callTool('record_search', { protocol: TASKS_URI, recordId: taskId })) as {
      record: { expectedVersion: string; data: { title: string; notes: string; state: string } };
    };
    assert.equal(afterEdit1.record.data.title, 'Buy espresso beans');
    assert.equal(afterEdit1.record.data.notes, 'Medium roast');
    const v2 = afterEdit1.record.expectedVersion;
    assert.notEqual(v2, v1);

    // 4. Concurrent edit BEFORE submission: stale v1 is rejected with 409 STALE_RECORD_VERSION
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p15-stale-before-submit',
          sourceText: 'Update espresso task to Dark roast.',
          items: [
            { protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v1, data: { notes: 'Dark roast' } },
          ],
        }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'STALE_RECORD_VERSION' &&
        (err as { status?: number }).status === 409,
    );

    // 5. Replaying settled key `p15-edit-1` (even though record is now at v2!) returns its receipt with no second write
    const replayEdit1 = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p15-edit-1',
      sourceText: 'Update espresso task notes to Medium roast.',
      items: [
        { protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v1, data: { notes: 'Medium roast' } },
      ],
    })) as { jobId: string; records?: Array<{ operationId?: string }> };
    assert.equal(replayEdit1.jobId, edit1.jobId);
    assert.equal(replayEdit1.records?.[0]?.operationId, edit1OpId);

    // 6. Restart MemoryMcpServer with same durable versionSecret: v2 still works, v1 still rejected!
    mcp = makeMcp();
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p15-stale-after-restart',
          sourceText: 'Try old version after restart.',
          items: [{ protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v1, data: { notes: 'Old' } }],
        }),
      (err: unknown) => (err as { code?: string }).code === 'STALE_RECORD_VERSION',
    );
    const edit2 = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p15-edit-2',
      sourceText: 'Mark espresso task done.',
      items: [{ protocol: TASKS_URI, path: 'task', recordId: taskId, expectedVersion: v2, data: { state: 'done' } }],
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, edit2.jobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, edit2.jobId)),
    );
    const edit2Status = (await mcp.callTool('job_status', { jobId: edit2.jobId })) as {
      records: Array<{ operationId?: string; receiptUrl?: string }>;
    };
    const edit2OpId = edit2Status.records[0].operationId!;
    assert.ok(edit2OpId);
    assert.notEqual(edit2OpId, edit1OpId, 'Two edits to the same record yield different operation links');
    assert.notEqual(edit2Status.records[0].receiptUrl, edit1Status.records[0].receiptUrl);

    // 7. Mixed batch (one saved + one duplicate): only saved offers undo receipt locator
    const mixed = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p14-mixed-batch',
      sourceText: 'Add tasks: Buy espresso beans (done, Medium roast) and Buy oat milk.',
      items: [
        {
          protocol: TASKS_URI,
          path: 'task',
          data: { title: 'Buy espresso beans', state: 'done', notes: 'Medium roast' },
        },
        { protocol: TASKS_URI, path: 'task', data: { title: 'Buy oat milk', state: 'todo' } },
      ],
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, mixed.jobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, mixed.jobId)),
    );
    const mixedStatus = (await mcp.callTool('job_status', { jobId: mixed.jobId })) as {
      saved: number;
      duplicate: number;
      records: Array<{ status: string; operationId?: string; receiptUrl?: string }>;
    };
    assert.equal(mixedStatus.saved, 1);
    assert.equal(mixedStatus.duplicate, 1);
    const dupRow = mixedStatus.records.find(r => r.status === 'duplicate')!;
    const savedRow = mixedStatus.records.find(r => r.status === 'saved')!;
    assert.equal(dupRow.operationId, undefined, 'duplicate item offers no undo link');
    assert.equal(dupRow.receiptUrl, undefined);
    assert.ok(savedRow.operationId && savedRow.receiptUrl, 'saved item offers exact undo receipt link');

    // 8. Concurrent edit DURING review blocks commit after approval (Plan 15)
    // Enable review policy on Tasks so a guarded update enters waiting_review first
    await workspace.capture.setPolicy(owner, TASKS_URI, 'review', 'policy-tasks-review');
    const preReviewRead = (await mcp.callTool('record_search', { protocol: TASKS_URI, recordId: taskId })) as {
      record: { expectedVersion: string };
    };
    const reviewEdit = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p15-edit-during-review',
      sourceText: 'Rename espresso task to Buy decaf.',
      items: [
        {
          protocol: TASKS_URI,
          path: 'task',
          recordId: taskId,
          expectedVersion: preReviewRead.record.expectedVersion,
          data: { title: 'Buy decaf' },
        },
      ],
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, reviewEdit.jobId).status === 'waiting_review',
      () => JSON.stringify(ledger.get(owner, reviewEdit.jobId)),
    );
    const pendingReview = (await workspace.capture.reviews(owner)).find(r => r.jobId === reviewEdit.jobId)!;
    assert.ok(pendingReview.reviewedDataCid, 'review captures authoritative reviewedDataCid');

    // Concurrently mutate the record directly in DWN before owner approves the stale review!
    const liveTaskRow = (await dwn.execute({ operation: 'query', module: TASKS_URI, path: 'task', recordId: taskId }))
      .records![0];
    await dwn.execute({
      operation: 'commit',
      module: TASKS_URI,
      path: 'task',
      operationId: 'concurrent-external-edit',
      recordId: taskId,
      expectedDataCid: liveTaskRow.dataCid,
      data: { ...liveTaskRow.data, notes: 'Edited in another tab' },
    });

    // Owner approves the review created BEFORE the concurrent edit -> job MUST detect conflict and re-pause in waiting_review!
    await workspace.decideReviews(
      owner,
      [{ reviewId: pendingReview.reviewId, verdict: 'approved' }],
      'approve-stale-review',
    );
    await until(
      () => {
        const j = ledger.get(owner, reviewEdit.jobId);
        return j.status === 'waiting_review' && j.error?.code === 'CAPTURE_RECORD_CONFLICT';
      },
      () => JSON.stringify(ledger.get(owner, reviewEdit.jobId)),
    );
    const refreshedReview = (await workspace.capture.reviews(owner)).find(r => r.reviewId === pendingReview.reviewId)!;
    assert.equal(refreshedReview.status, 'pending', 'review reopened against latest version');
    assert.notEqual(
      refreshedReview.reviewedDataCid,
      pendingReview.reviewedDataCid,
      'reviewedDataCid updated to new version',
    );
    assert.equal((refreshedReview.before as { notes?: string })?.notes, 'Edited in another tab');

    // 9. Notebook guard: collaborative Notebook text/deltas cannot be edited via record_prepare or queried via /delta
    await assert.rejects(
      () => mcp.callTool('record_search', { protocol: NOTEBOOK_PROTOCOL_URI, path: 'notebook/page/delta' }),
      /Choose a supported record path/i,
    );
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p15-notebook-body-block',
          sourceText: 'Replace my Weekly Notes body text.',
          items: [
            {
              protocol: NOTEBOOK_PROTOCOL_URI,
              path: 'notebook/page',
              recordId: 'nb-page-1',
              data: { title: 'Weekly Notes', body: 'Overwritten collaborative text' },
            },
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === 'SPECIALIZED_MODULE_REQUIRED',
    );

    // 10. Plan 14 exact receipt detail + live comparison + CID guard + undo + repeat idempotency
    // edit1OpId was superseded by edit2 AND concurrent-external-edit -> changedSinceSave: true, canUndo: false
    const staleDetail = await workspace.receiptDetail(owner, edit1OpId);
    assert.ok(staleDetail);
    assert.equal(staleDetail.live.changedSinceSave, true);
    assert.equal(staleDetail.live.canUndo, false);

    // savedRow (Buy oat milk) is unchanged -> live comparison shows canUndo: true
    const freshDetail = await workspace.receiptDetail(owner, savedRow.operationId!);
    assert.ok(freshDetail);
    assert.equal(freshDetail.live.changedSinceSave, false);
    assert.equal(freshDetail.live.canUndo, true);
    assert.equal((freshDetail.live.currentData as { title?: string })?.title, 'Buy oat milk');

    // Undo Buy oat milk using capture.undo with stable key `undo:<opId>`
    const undoJob = workspace.submit(
      owner,
      'capture.undo',
      { operationId: savedRow.operationId! },
      `undo:${savedRow.operationId!}`,
    );
    await until(
      () => ledger.get(owner, undoJob.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, undoJob.id)),
    );
    const afterUndoDetail = await workspace.receiptDetail(owner, savedRow.operationId!);
    assert.ok(afterUndoDetail?.receipt.undoneAt, 'receipt marked undone');
    assert.equal(afterUndoDetail?.live.canUndo, false);
    assert.equal(afterUndoDetail?.live.existsNow, false, 'created record removed by undo');
    // Repeating same undo key returns settled job without duplicate write
    const repeatUndo = workspace.submit(
      owner,
      'capture.undo',
      { operationId: savedRow.operationId! },
      `undo:${savedRow.operationId!}`,
    );
    assert.equal(repeatUndo.id, undoJob.id);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Plan 16: memory_recall expectedVersion, Dream merge & restore invalidation, atomic batch rejection, and Forget honoring independent corrections', async () => {
  const ownerDid = 'did:jwk:plan16-owner';
  const entry = await createDefaultLocalConnectorEntry({ ownerDid, clientId: 'p16-client' });

  let memories: MemoryRecord[] = [
    {
      id: 'mem-a',
      content: 'User prefers dark roast espresso in the morning.',
      category: 'preference',
      kind: 'preference',
      slotKey: 'coffee-roast',
      status: 'confirmed',
      originClass: 'user',
      evidence: [{ conversationId: 'conv-old-1' }],
      sourceConversationId: 'conv-old-1',
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 'mem-b',
      content: 'User brews espresso with an Aeropress on travel days.',
      category: 'preference',
      kind: 'preference',
      status: 'confirmed',
      originClass: 'user',
      evidence: [{ conversationId: 'conv-old-2' }],
      sourceConversationId: 'conv-old-2',
      updatedAt: '2026-12-01T10:05:00.000Z',
    },
  ];
  let memComplete = true;
  let purgeComplete = true;
  let dataAuthorized = true;
  const purged = new Set<string>();
  const staged: MemoryRecord[] = [];

  const store: MemoryMcpDataStore = {
    listMemories: async () => structuredClone(memories),
    listMemoriesWithCoverage: async () => ({ memories: structuredClone(memories), complete: memComplete }),
    listPurgedDigests: async () => new Set(purged),
    listPurgedDigestsWithCoverage: async () => ({ digests: new Set(purged), complete: purgeComplete, dataAuthorized }),
  };

  const bg = createStubBackgroundWorkspace({
    onSubmit: (_job, input, deduplicated) => {
      if (deduplicated) return;
      const record = (input as { memory: Omit<MemoryRecord, 'id'> }).memory;
      const created: MemoryRecord = { ...record, id: `staged-${staged.length + 1}` };
      staged.push(created);
      memories.push(created);
    },
  });

  const mcp = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    background: bg.workspace,
    store,
    siteOrigin: 'https://briand.example',
    versionSecret: 'p16-version-secret-32-bytes-long',
  });
  try {
    // 1. Complete coverage -> memory_recall returns mv1_ expectedVersion
    const recall1 = (await mcp.callTool('memory_recall', { query: 'espresso' })) as {
      coverage: string;
      memories: Array<{ id: string; expectedVersion?: string }>;
    };
    assert.equal(recall1.coverage, 'complete');
    const recalledA = recall1.memories.find(m => m.id === 'mem-a')!;
    assert.ok(
      recalledA.expectedVersion?.startsWith('mv1_'),
      'issues opaque mv1_ expectedVersion when coverage is complete',
    );
    const vA1 = recalledA.expectedVersion!;

    // 2. Partial coverage / unauthorized Data permission -> withholds expectedVersion & reports partial
    dataAuthorized = false;
    const partialRecall = (await mcp.callTool('memory_recall', { query: 'espresso' })) as {
      coverage: string;
      memories: Array<{ id: string; expectedVersion?: string }>;
    };
    assert.equal(partialRecall.coverage, 'partial');
    assert.equal(
      partialRecall.memories.find(m => m.id === 'mem-a')?.expectedVersion,
      undefined,
      'withholds handle when suppression coverage is unauthorized',
    );
    dataAuthorized = true;
    memComplete = false;
    const partialMemRecall = (await mcp.callTool('memory_recall', { query: 'espresso' })) as {
      coverage: string;
      memories: Array<{ id: string; expectedVersion?: string }>;
    };
    assert.equal(partialMemRecall.coverage, 'partial');
    assert.equal(partialMemRecall.memories[0]?.expectedVersion, undefined);
    memComplete = true;

    // 3. Dream merge after recall invalidates stale handle even if old text is unchanged!
    const beforeMergeFp = await computeMemoryRevisionFingerprint('mem-a', memories);
    assert.ok(beforeMergeFp?.bounded);
    memories = [
      ...memories,
      {
        id: 'mem-merged',
        content: 'User prefers dark roast espresso in the morning and uses Aeropress on travel days.',
        category: 'preference',
        kind: 'preference',
        slotKey: 'coffee-roast',
        status: 'confirmed',
        originClass: 'user',
        supersedesId: 'mem-a',
        mergedFromIds: ['mem-a', 'mem-b'],
        evidence: [{ conversationId: 'conv-old-1' }, { conversationId: 'conv-old-2' }],
        updatedAt: '2026-12-02T10:00:00.000Z',
      },
    ];
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          idempotencyKey: 'p16-stale-after-merge',
          content: 'User switched to medium roast espresso.',
          kind: 'preference',
          slotKey: 'coffee-roast',
          supersedesId: 'mem-a',
          expectedVersion: vA1,
        }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'STALE_MEMORY_VERSION' &&
        (err as { status?: number }).status === 409,
    );
    assert.equal(staged.length, 0, 'stale correction was not staged');

    // 4. Restore after recall: restoring mem-a (adding a restoration edge / timestamp bump) ALSO invalidates vA1 even if text matches!
    memories = [
      {
        ...memories[0],
        updatedAt: '2026-12-03T10:00:00.000Z', // restored!
      },
      memories[1],
    ];
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          idempotencyKey: 'p16-stale-after-restore',
          content: 'User switched to light roast espresso.',
          kind: 'preference',
          slotKey: 'coffee-roast',
          supersedesId: 'mem-a',
          expectedVersion: vA1,
        }),
      (err: unknown) => (err as { code?: string }).code === 'STALE_MEMORY_VERSION',
    );

    // 5. Batch memory_propose: a stale item prevents ANY partial staging of its batch
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          idempotencyKey: 'p16-batch-atomic',
          items: [
            { content: 'Fresh unrelated fact that must NOT partially stage.', kind: 'fact' },
            {
              content: 'Stale correction in item 2.',
              kind: 'preference',
              slotKey: 'coffee-roast',
              supersedesId: 'mem-a',
              expectedVersion: vA1,
            },
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === 'STALE_MEMORY_VERSION',
    );
    assert.equal(staged.length, 0, 'stale item in batch prevented partial staging');

    // 6. Fresh recall gets new valid handle -> proposal succeeds and stores durable reviewedPredecessorVersion
    const recall2 = (await mcp.callTool('memory_recall', { query: 'espresso' })) as {
      memories: Array<{ id: string; expectedVersion: string }>;
    };
    const vA2 = recall2.memories.find(m => m.id === 'mem-a')!.expectedVersion;
    await mcp.callTool('memory_propose', {
      idempotencyKey: 'p16-valid-correction',
      content: 'User now prefers light roast espresso.',
      kind: 'preference',
      slotKey: 'coffee-roast',
      supersedesId: 'mem-a',
      expectedVersion: vA2,
      evidence: [{ conversationId: 'conv-new-correction' }],
    });
    const proposedMemory = staged[staged.length - 1]!;
    assert.ok(proposedMemory.reviewedPredecessorVersion, 'persists durable reviewedPredecessorVersion');

    // 7. Forget: forgetting mem-a / conv-old-1 removes mem-a from recall while preserving independently supported correction!
    // Confirm the independently supported correction first
    const storedCorrection = memories.find(m => m.id === proposedMemory.id)!;
    storedCorrection.status = 'confirmed';
    purged.add(await purgeTargetDigest('conversation', 'conv-old-1'));
    purged.add(await purgeTargetDigest('memory', 'mem-a'));

    const recallAfterForget = (await mcp.callTool('memory_recall', { query: 'espresso', mode: 'history' })) as {
      memories: Array<{ id: string; content: string }>;
    };
    assert.equal(
      recallAfterForget.memories.some(m => m.id === 'mem-a'),
      false,
      'forgotten memory disappears from recall',
    );
    assert.equal(
      recallAfterForget.memories.some(m => m.id === proposedMemory.id),
      true,
      'independently supported correction remains',
    );

    // Verify Dream Journal filtering hides actions matching either memoryId OR supersededMemoryIds
    const dreamLedger = new BackgroundJobLedger({ path: ':memory:', secret: 'p16-dream-secret-32-bytes-long-abc' });
    const journalRow = {
      id: 'journal-1',
      module: BRIAND_PROTOCOL_URI,
      path: 'trace',
      dataCid: 'cid-j1',
      createdAt: '2026-12-03T11:00:00.000Z',
      updatedAt: '2026-12-03T11:00:00.000Z',
      data: {
        kind: 'memory.dream',
        traceId: 'dream-1',
        createdAt: '2026-12-03T11:00:00.000Z',
        trigger: 'manual',
        conversationsScanned: 1,
        memoriesScanned: 2,
        recordsScanned: 0,
        probesRun: 0,
        summary: 'Consolidated coffee preferences.',
        actions: [
          {
            type: 'merged',
            applied: true,
            memoryId: 'mem-other',
            supersededMemoryIds: ['mem-a'],
            reason: 'Merged old note',
          },
          { type: 'archived', applied: true, memoryId: 'mem-a', reason: 'Archived forgotten note' },
          {
            type: 'added',
            applied: true,
            memoryId: proposedMemory.id,
            content: 'Light roast',
            reason: 'Kept independent note',
          },
        ],
      },
    };
    const dreamService = new MemoryDreamService({
      coordinator: { jobs: dreamLedger },
      data: async () => ({ records: [] }),
      capture: {
        records: async (_owner: string, mod: string, p: string) => {
          if (mod === BRIAND_PROTOCOL_URI && p === 'trace') return [journalRow];
          if (mod === BRIAND_PROTOCOL_URI && p === 'memory') {
            return [
              {
                id: 'mem-other',
                module: BRIAND_PROTOCOL_URI,
                path: 'memory',
                dataCid: 'cid-o',
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
                data: { status: 'confirmed', content: 'Other' },
              },
              {
                id: proposedMemory.id,
                module: BRIAND_PROTOCOL_URI,
                path: 'memory',
                dataCid: 'cid-p',
                createdAt: '2026-12-03T00:00:00Z',
                updatedAt: '2026-12-03T00:00:00Z',
                data: { status: 'confirmed', content: proposedMemory.content },
              },
            ];
          }
          return [];
        },
      },
    } as unknown as BackgroundWorkspace);
    dreamLedger.forgetSources(ownerDid, ['mem-a']);
    const overview = await dreamService.getOverview(ownerDid);
    dreamLedger.close();
    assert.equal(overview.journals.length, 1);
    assert.deepEqual(
      overview.journals[0].actions.map(a => a.memoryId),
      [proposedMemory.id],
      'Dream journal filters both memoryId and supersededMemoryIds',
    );
  } finally {
    bg.close();
  }
});

test('Plan 13: transactional job_respond retry (single budget, replay rejection on later failure, waiting guard, scope/registration isolation, event-driven wait)', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'p13-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'p13-jobs.sqlite'),
    secret: 'p13-ledger-secret-32-bytes-long-xyz',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 50 });

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(req, options?.assertActive),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'p13-issuer-secret-at-least-32-bytes-long' });
  const grants = issuer.connectController;
  const entryA = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'p13-client-a',
    displayName: 'Client A',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['module:prepare', 'module:read'],
  });
  const entryB = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'p13-client-b',
    displayName: 'Client B',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['module:prepare', 'module:read'],
  });
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess: grants });
  let failCount = 0;
  let mode: 'retryable_fail' | 'permanent_fail' | 'wait_owner' | 'succeed' = 'retryable_fail';
  // Register after BackgroundWorkspace so our deterministic fault injector handles capture.records
  runner.register('capture.records', async (_input, context) => {
    failCount += 1;
    context.checkpoint('step', { preservedCheckpoints: failCount });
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
  const mcpA = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entryA.entryId),
    background: workspace,
    store: new InMemoryMcpStore(),
    siteOrigin: 'https://briand.example',
  });
  const mcpB = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entryB.entryId),
    background: workspace,
    store: new InMemoryMcpStore(),
    siteOrigin: 'https://briand.example',
  });

  try {
    // Enqueue job for Client A with maxAttempts=1 so first failure is terminal & retryable
    const job = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Save task',
      input: { source: 'mcp', candidates: [] },
      idempotencyKey: 'p13-job-1',
      maxAttempts: 1,
      origin: {
        channel: 'mcp',
        actorId: entryA.spiffeId,
        grantGeneration: entryA.grantGeneration,
        grantedScopes: ['module:prepare'],
      },
    });
    runner.tick();
    await until(
      () => ledger.get(owner, job.id).status === 'failed',
      () => JSON.stringify(ledger.get(owner, job.id)),
    );

    const failedStatus = (await mcpA.callTool('job_status', { jobId: job.id })) as {
      status: string;
      attempts: number;
      retryable: boolean;
      error: { code: string; retryable: boolean };
    };
    assert.equal(failedStatus.status, 'failed');
    assert.equal(failedStatus.attempts, 1);
    assert.equal(failedStatus.retryable, true);

    // Different registration CANNOT read status or retry
    await assert.rejects(
      () => mcpB.callTool('job_status', { jobId: job.id }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'NOT_FOUND' && (err as { status?: number }).status === 404,
    );
    // Missing originating scope (`module:prepare`) CANNOT read status or retry
    await assert.rejects(
      () => mcpA.callTool('job_status', { jobId: job.id }, { grantedScopes: ['module:read'] }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'INSUFFICIENT_SCOPE' &&
        (err as { status?: number }).status === 403,
    );
    // Retry without userConfirmed: true is rejected
    await assert.rejects(
      () =>
        mcpA.callTool('job_respond', {
          jobId: job.id,
          action: 'retry',
          expectedAttempt: 1,
          idempotencyKey: 'rk-no-confirm',
        }),
      (err: unknown) => (err as { status?: number }).status === 400,
    );

    // Two simultaneous retry calls with same key allocate ONLY ONE retry budget
    const [r1, r2] = await Promise.all([
      mcpA.callTool('job_respond', {
        jobId: job.id,
        action: 'retry',
        expectedAttempt: 1,
        idempotencyKey: 'rk-1',
        userConfirmed: true,
      }),
      mcpA.callTool('job_respond', {
        jobId: job.id,
        action: 'retry',
        expectedAttempt: 1,
        idempotencyKey: 'rk-1',
        userConfirmed: true,
      }),
    ]);
    assert.equal(
      [r1.retried === true, r2.retried === true].filter(Boolean).length,
      1,
      'exactly one call allocates retry budget',
    );
    assert.equal(
      [r1.replayed === true, r2.replayed === true].filter(Boolean).length,
      1,
      'second simultaneous call replays cleanly',
    );

    // Attempt 2 runs and fails again (attempts === 2)
    await until(
      () => {
        const cur = ledger.get(owner, job.id);
        return cur.status === 'failed' && cur.attempts === 2;
      },
      () => JSON.stringify(ledger.get(owner, job.id)),
    );

    // Replaying `rk-1` CANNOT retry the later failure (neither with expectedAttempt 1 nor 2)
    await assert.rejects(
      () =>
        mcpA.callTool('job_respond', {
          jobId: job.id,
          action: 'retry',
          expectedAttempt: 1,
          idempotencyKey: 'rk-1',
          userConfirmed: true,
        }),
      (err: unknown) => (err as { code?: string }).code === 'RETRY_KEY_ALREADY_USED',
    );
    await assert.rejects(
      () =>
        mcpA.callTool('job_respond', {
          jobId: job.id,
          action: 'retry',
          expectedAttempt: 2,
          idempotencyKey: 'rk-1',
          userConfirmed: true,
        }),
      (err: unknown) => (err as { code?: string }).code === 'RETRY_KEY_ALREADY_USED',
    );

    // New key `rk-2` with expectedAttempt: 2 retries and now succeeds; event-driven waitForJob wakes immediately (<500ms)
    mode = 'succeed';
    const startWait = Date.now();
    await mcpA.callTool('job_respond', {
      jobId: job.id,
      action: 'retry',
      expectedAttempt: 2,
      idempotencyKey: 'rk-2',
      userConfirmed: true,
    });
    const done = (await mcpA.callTool('job_status', { jobId: job.id, waitSeconds: 10 })) as {
      status: string;
      committed: boolean;
    };
    assert.equal(done.status, 'succeeded');
    assert.equal(done.committed, true);
    assert.ok(Date.now() - startWait < 2000, 'event-driven wait woke promptly on ledger transition');

    // Owner decision (waiting_review) CANNOT be bypassed with retry
    mode = 'wait_owner';
    const waitJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Waiting job',
      input: { source: 'mcp', candidates: [] },
      idempotencyKey: 'p13-job-wait',
      maxAttempts: 1,
      origin: {
        channel: 'mcp',
        actorId: entryA.spiffeId,
        grantGeneration: entryA.grantGeneration,
        grantedScopes: ['module:prepare'],
      },
    });
    runner.tick();
    await until(
      () => ledger.get(owner, waitJob.id).status === 'waiting_review',
      () => JSON.stringify(ledger.get(owner, waitJob.id)),
    );
    await assert.rejects(
      () =>
        mcpA.callTool('job_respond', {
          jobId: waitJob.id,
          action: 'retry',
          expectedAttempt: 1,
          idempotencyKey: 'rk-bypass',
          userConfirmed: true,
        }),
      (err: unknown) => (err as { code?: string }).code === 'JOB_NOT_RETRYABLE',
    );

    // Non-retryable terminal failure CANNOT be retried
    mode = 'permanent_fail';
    const permJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Permanent failure job',
      input: { source: 'mcp', candidates: [] },
      idempotencyKey: 'p13-job-perm',
      maxAttempts: 1,
      origin: {
        channel: 'mcp',
        actorId: entryA.spiffeId,
        grantGeneration: entryA.grantGeneration,
        grantedScopes: ['module:prepare'],
      },
    });
    runner.tick();
    await until(
      () => ledger.get(owner, permJob.id).status === 'failed',
      () => JSON.stringify(ledger.get(owner, permJob.id)),
    );
    const permStatus = (await mcpA.callTool('job_status', { jobId: permJob.id })) as { retryable: boolean };
    assert.equal(permStatus.retryable, false);
    await assert.rejects(
      () =>
        mcpA.callTool('job_respond', {
          jobId: permJob.id,
          action: 'retry',
          expectedAttempt: 1,
          idempotencyKey: 'rk-perm',
          userConfirmed: true,
        }),
      (err: unknown) => (err as { code?: string }).code === 'JOB_NOT_RETRYABLE',
    );

    // waitForJob releases listener cleanly when AbortSignal fires
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const abortedRes = (await mcpA.callTool(
      'job_status',
      { jobId: waitJob.id, waitSeconds: 10 },
      { signal: ac.signal },
    )) as { status: string };
    assert.equal(abortedRes.status, 'waiting_review');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('pre-PR-#38 legacy memory_propose jobs lacking mcpPayloadDigest deduplicate across restart, reject content/lineage conflicts, and match regrouped batch items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-legacy-mcp-mem-'));
  const dbPath = join(dir, 'jobs.sqlite');
  const secret = 'legacy-mcp-mem-ledger-secret-32bytes!';
  const versionSecret = 'legacy-mcp-version-secret-32bytes!!';
  const owner = 'did:jwk:legacy-mcp-owner';
  const issuer = new OAuthIssuer({ masterKey: 'legacy-mcp-issuer-secret-at-least-32-bytes' });
  const grants = issuer.connectController;

  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'legacy-mcp-client',
    displayName: 'Legacy MCP Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read', 'memory:propose'],
  });
  const bgKey = (entryId: string, lineage: number, key: string) =>
    createHash('sha256').update(`${entryId}\0${lineage}\0${key}`).digest('hex');

  const legacyProvenance = {
    spiffeId: entry.spiffeId,
    workloadKind: 'connector',
    originClass: 'agent',
    parentSpiffeId: entry.parentSpiffeId,
    registrationEntryId: entry.entryId,
    clientId: entry.clientId,
    displayName: entry.displayName,
    taintLabels: ['untrusted-external'],
    jevOfflineQuarantined: true,
  };

  let ledger: BackgroundJobLedger | undefined;
  let workspace: BackgroundWorkspace | undefined;
  try {
    // Seed pre-PR-#38 legacy jobs (exact main payload format: `{ memory: ... }` with NO `mcpPayloadDigest`).
    ledger = new BackgroundJobLedger({ path: dbPath, secret });
    const legacySingle = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Save memory proposal',
      input: {
        memory: {
          content: 'Prefers pour-over coffee.',
          category: 'preference',
          kind: 'preference',
          slotKey: 'coffee:style',
          status: 'unreviewed',
          originClass: 'agent',
          evidence: [{ conversationId: 'conv-legacy-1' }],
          provenance: legacyProvenance,
        },
      },
      idempotencyKey: `memory.propose:${bgKey(entry.entryId, 1, 'legacy-single-key')}`,
      origin: {
        channel: 'mcp',
        actorId: entry.spiffeId,
        grantGeneration: 1,
        lineageGeneration: 1,
        grantedScopes: ['memory:read', 'memory:propose'],
      },
    });

    const legacyBatchItem = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Save memory proposal',
      input: {
        memory: {
          content: 'Lives in Lisbon.',
          category: 'fact',
          kind: 'fact',
          status: 'unreviewed',
          originClass: 'agent',
          evidence: [{ conversationId: 'conv-batch-1' }],
          provenance: legacyProvenance,
        },
      },
      idempotencyKey: `memory.propose:${bgKey(entry.entryId, 1, 'legacy-item-b')}`,
      origin: {
        channel: 'mcp',
        actorId: entry.spiffeId,
        grantGeneration: 1,
        lineageGeneration: 1,
        grantedScopes: ['memory:read', 'memory:propose'],
      },
    });

    // Legacy job seeded with a different origin lineage on the looked-up key (lineage 99 != 1).
    ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Save memory proposal',
      input: {
        memory: {
          content: 'Same text wrong lineage.',
          category: 'fact',
          kind: 'fact',
          status: 'unreviewed',
          originClass: 'agent',
          evidence: [],
          provenance: legacyProvenance,
        },
      },
      idempotencyKey: `memory.propose:${bgKey(entry.entryId, 1, 'legacy-wrong-lineage')}`,
      origin: {
        channel: 'mcp',
        actorId: entry.spiffeId,
        grantGeneration: 99,
        lineageGeneration: 99,
      },
    });

    // Legacy job missing lineage on origin altogether must NOT be reused.
    ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Save memory proposal',
      input: {
        memory: {
          content: 'Same text missing lineage.',
          category: 'fact',
          kind: 'fact',
          status: 'unreviewed',
          originClass: 'agent',
          evidence: [],
          provenance: legacyProvenance,
        },
      },
      idempotencyKey: `memory.propose:${bgKey(entry.entryId, 1, 'legacy-no-lineage')}`,
      origin: {
        channel: 'mcp',
        actorId: entry.spiffeId,
      },
    });

    // Close and reopen the SQLite ledger to simulate deployment restart.
    ledger.close();
    ledger = new BackgroundJobLedger({ path: dbPath, secret });
    const runner = new BackgroundJobRunner(ledger, { pollMs: 60_000 });
    const coordinator = {
      jobs: ledger,
      jobRunner: runner,
      executeBackgroundData: async () => ({ ready: true }),
    } as unknown as CloudCoordinator;
    workspace = new BackgroundWorkspace(coordinator, { connectorAccess: grants });
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
      versionSecret,
    });

    // (a) Exact matching retry across deployment restart reuses legacy job cleanly.
    const retryExact = (await mcp.callTool('memory_propose', {
      idempotencyKey: 'legacy-single-key',
      content: 'Prefers pour-over coffee.',
      category: 'preference',
      kind: 'preference',
      slotKey: 'coffee:style',
      conversationExternalId: 'conv-legacy-1',
    })) as { jobId: string; deduplicated?: boolean };
    assert.equal(retryExact.jobId, legacySingle.id);
    assert.equal(retryExact.deduplicated, true);
    assert.equal(ledger.list(owner).length, 4, 'matching retry must not create a duplicate job');

    // Scope upgrade preserving lineage (grantGeneration 1 -> 2, lineageGeneration still 1) still reuses legacy job.
    await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'legacy-mcp-client',
      displayName: 'Legacy MCP Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI, TASKS_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose', 'module:read'],
      mode: 'upgrade',
    });
    const retryAfterScopeUpgrade = (await mcp.callTool('memory_propose', {
      idempotencyKey: 'legacy-single-key',
      content: 'Prefers pour-over coffee.',
      category: 'preference',
      kind: 'preference',
      slotKey: 'coffee:style',
      conversationExternalId: 'conv-legacy-1',
    })) as { jobId: string; deduplicated?: boolean };
    assert.equal(retryAfterScopeUpgrade.jobId, legacySingle.id);
    assert.equal(retryAfterScopeUpgrade.deduplicated, true);

    // (b) Changed content, slotKey, or conversationExternalId returns 409 IDEMPOTENCY_CONFLICT.
    for (const mutated of [
      {
        idempotencyKey: 'legacy-single-key',
        content: 'Prefers espresso instead.',
        category: 'preference',
        kind: 'preference',
        slotKey: 'coffee:style',
        conversationExternalId: 'conv-legacy-1',
      },
      {
        idempotencyKey: 'legacy-single-key',
        content: 'Prefers pour-over coffee.',
        category: 'preference',
        kind: 'preference',
        slotKey: 'coffee:other',
        conversationExternalId: 'conv-legacy-1',
      },
      {
        idempotencyKey: 'legacy-single-key',
        content: 'Prefers pour-over coffee.',
        category: 'preference',
        kind: 'preference',
        slotKey: 'coffee:style',
        conversationExternalId: 'conv-legacy-2',
      },
    ]) {
      await assert.rejects(
        () => mcp.callTool('memory_propose', mutated),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
      );
    }

    // (c) Changed or missing lineage on legacy job returns 409 IDEMPOTENCY_CONFLICT.
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          idempotencyKey: 'legacy-wrong-lineage',
          content: 'Same text wrong lineage.',
          category: 'fact',
          kind: 'fact',
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 409 &&
        (err as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
    );
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          idempotencyKey: 'legacy-no-lineage',
          content: 'Same text missing lineage.',
          category: 'fact',
          kind: 'fact',
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 409 &&
        (err as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
    );

    // (d) Regrouped batch containing a pre-deploy legacy item plus a brand-new item reuses the legacy job cleanly.
    const regrouped = (await mcp.callTool('memory_propose', {
      idempotencyKey: 'post-deploy-regrouped-batch',
      conversationExternalId: 'conv-batch-1',
      items: [
        {
          idempotencyKey: 'legacy-item-b',
          content: 'Lives in Lisbon.',
          category: 'fact',
          kind: 'fact',
        },
        {
          idempotencyKey: 'new-item-c',
          content: 'Speaks Portuguese.',
          category: 'fact',
          kind: 'fact',
        },
      ],
    })) as { stagedCount: number; results: Array<{ jobId: string; deduplicated?: boolean }> };
    assert.equal(regrouped.stagedCount, 2);
    assert.equal(regrouped.results[0]?.jobId, legacyBatchItem.id);
    assert.equal(regrouped.results[0]?.deduplicated, true);
    assert.notEqual(regrouped.results[1]?.jobId, legacyBatchItem.id);
    assert.equal(ledger.list(owner).length, 5, 'regrouped batch reuses legacy item and stages only the new item');

    await runner.close();
  } finally {
    ledger?.close();
    issuer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

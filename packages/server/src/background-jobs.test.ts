import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BackgroundJobLedger, JobLeaseLostError, type EnqueueJob } from './background-jobs.js';
import { BackgroundJobRunner, JobWaitError } from './background-job-runner.js';
import { until } from './test-support/background-workspace-harness.js';

const secret = 'background-job-test-secret-at-least-32-bytes';
const alice = 'did:jwk:alice-background';
const bob = 'did:jwk:bob-background';
const request = (key: string, ownerDid = alice): EnqueueJob => ({
  ownerDid,
  kind: 'capture.records',
  title: 'Private capture title',
  input: { message: 'PRIVATE-PAYLOAD-728341', records: [{ symbol: 'EXAMPLE' }] },
  idempotencyKey: key,
});
async function fixture(now?: () => number) {
  const dir = await mkdtemp(join(tmpdir(), 'enbox-background-test-'));
  const path = join(dir, 'jobs.sqlite');
  const ledger = new BackgroundJobLedger({ path, secret, now });
  return {
    dir,
    path,
    ledger,
    close: async () => {
      ledger.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('accepted jobs survive reopening, keep private content encrypted, and isolate owners and idempotency keys', async () => {
  const f = await fixture();
  let reopened: BackgroundJobLedger | undefined;
  try {
    const job = f.ledger.enqueue(request('source-message-1'));
    const duplicate = f.ledger.enqueue({ ...request('source-message-1'), title: 'A different display title' });
    assert.equal(duplicate.id, job.id);
    assert.throws(
      () => f.ledger.enqueue({ ...request('source-message-1'), input: { changed: true } }),
      /different work/,
    );
    const other = f.ledger.enqueue(request('source-message-1', bob));
    assert.notEqual(other.id, job.id);
    assert.throws(() => f.ledger.get(bob, job.id), /not found/);
    assert.throws(() => f.ledger.cancel(bob, job.id), /not found/);
    assert.equal(f.ledger.list(bob).length, 1);
    assert.equal(
      f.ledger.events(bob).every(event => event.jobId === other.id),
      true,
    );
    f.ledger.close();
    const stored = (await readFile(f.path)).toString('utf8');
    assert.equal(stored.includes('PRIVATE-PAYLOAD-728341'), false);
    assert.equal(stored.includes('Private capture title'), false);
    reopened = new BackgroundJobLedger({ path: f.path, secret });
    assert.equal(reopened.get(alice, job.id).status, 'queued');
    const lease = reopened.claim(5000)!;
    assert.deepEqual(lease.input, request('ignored').input);
  } finally {
    reopened?.close();
    await f.close();
  }
});

test('expired claims are recovered across processes and fenced from committing, while same-owner execution is serialized', async () => {
  let now = 100_000;
  const f = await fixture(() => now);
  const second = new BackgroundJobLedger({ path: f.path, secret, now: () => now });
  try {
    const first = f.ledger.enqueue(request('one'));
    const queued = f.ledger.enqueue(request('two'));
    f.ledger.enqueue(request('three', bob));
    const stale = f.ledger.claim(1000)!;
    assert.equal(stale.ownerDid, alice);
    f.ledger.checkpoint(stale, 'validated', { candidates: ['kept-after-crash'] });
    const otherOwner = second.claim(1000)!;
    assert.equal(otherOwner.ownerDid, bob);
    assert.equal(second.claim(1000), undefined);
    now += 1001;
    const recovered = second.claim(1000)!;
    assert.equal(recovered.job.id, stale.job.id);
    assert.equal(recovered.generation, stale.generation + 1);
    assert.deepEqual(recovered.checkpoint, { candidates: ['kept-after-crash'] });
    assert.throws(() => f.ledger.complete(stale, { bad: true }), JobLeaseLostError);
    assert.throws(() => f.ledger.checkpoint(stale, 'invalid', {}), JobLeaseLostError);
    assert.throws(() => f.ledger.heartbeat(stale, 1000), JobLeaseLostError);
    second.complete(recovered, { recordId: 'actual-dwn-receipt' });
    assert.deepEqual(f.ledger.get(alice, recovered.job.id).result, { recordId: 'actual-dwn-receipt' });
    assert.equal(f.ledger.list(alice).filter(job => job.status === 'succeeded').length, 1);
    assert.equal([first.id, queued.id].includes(recovered.job.id), true);
  } finally {
    second.close();
    await f.close();
  }
});

test('cancel invalidates running effects immediately; waits and errors persist and resume only for their owner', async () => {
  const f = await fixture();
  try {
    const job = f.ledger.enqueue(request('permission'));
    const lease = f.ledger.claim(5000)!;
    f.ledger.checkpoint(lease, 'prepared', { operation: 'stable-write-key' });
    f.ledger.wait(lease, 'waiting_permission', {
      code: 'GRANT_REQUIRED',
      message: 'Connect your wallet to allow capture.',
    });
    assert.equal(f.ledger.claim(5000), undefined);
    assert.throws(() => f.ledger.resume(bob, job.id), /not found/);
    assert.equal(f.ledger.resume(alice, job.id).status, 'queued');
    const resumed = f.ledger.claim(5000)!;
    assert.deepEqual(resumed.checkpoint, { operation: 'stable-write-key' });
    f.ledger.cancel(alice, job.id);
    assert.throws(() => f.ledger.complete(resumed, {}), JobLeaseLostError);
    assert.equal(f.ledger.get(alice, job.id).status, 'cancelled');
    assert.throws(() => f.ledger.resume(alice, job.id), /cannot be resumed/);
    const events = f.ledger.events(alice, 0, job.id);
    assert.deepEqual(
      events.map(event => event.status),
      ['queued', 'running', 'running', 'waiting_permission', 'queued', 'running', 'cancelled'],
    );
    assert.equal(f.ledger.events(alice, events.at(-1)!.sequence).length, 0);
  } finally {
    await f.close();
  }
});

test('completion and downstream work commit atomically, and conflicting follow-ups roll back completion without emitting change events', async () => {
  const f = await fixture();
  try {
    const first = f.ledger.enqueue(request('capture'));
    const lease = f.ledger.claim(5000)!;
    const { ownerDid: _, ...followup } = request('capture');
    const emitted: Array<{ owner: string; id?: string; statusSeen: string }> = [];
    const unsubscribe = f.ledger.changes.add((owner, id) => {
      emitted.push({ owner, id, statusSeen: id ? f.ledger.get(owner, id).status : 'none' });
    });
    try {
      assert.throws(
        () => f.ledger.complete(lease, { saved: true }, [{ ...followup, kind: 'memory.propose' }]),
        /different work/,
      );
      assert.equal(f.ledger.get(alice, first.id).status, 'running');
      assert.equal(emitted.length, 0, 'rolled-back transaction must discard buffered change notifications');

      f.ledger.complete(lease, { saved: true }, [
        { ...followup, idempotencyKey: 'after-capture', kind: 'memory.propose' },
      ]);
      assert.equal(f.ledger.get(alice, first.id).status, 'succeeded');
      assert.ok(emitted.length >= 2, 'committed transaction emits buffered change notifications');
      assert.equal(
        emitted.find(entry => entry.id === first.id)?.statusSeen,
        'succeeded',
        'listeners only observe committed state after COMMIT',
      );
      const next = f.ledger.claim(5000)!;
      assert.equal(next.job.kind, 'memory.propose');
      assert.equal(f.ledger.list(alice).length, 2);
    } finally {
      unsubscribe();
    }
  } finally {
    await f.close();
  }
});

test('recurring jobs are enqueued exactly once per occurrence across queue connections and coalesce downtime', async () => {
  let now = 100_000;
  const f = await fixture(() => now);
  const other = new BackgroundJobLedger({ path: f.path, secret, now: () => now });
  try {
    f.ledger.upsertSchedule({
      ownerDid: alice,
      id: 'watchlist-refresh',
      kind: 'routine.run',
      title: 'Refresh watchlist',
      input: { appId: 'watchlist' },
      intervalMs: 60_000,
      enabled: true,
    });
    assert.throws(
      () =>
        other.upsertSchedule({
          ownerDid: bob,
          id: 'watchlist-refresh',
          kind: 'routine.run',
          title: 'Steal schedule',
          input: {},
          intervalMs: 60_000,
          enabled: true,
        }),
      /not found/,
    );
    assert.equal(f.ledger.enqueueDueSchedules(), 0);
    now += 3 * 60_000;
    assert.equal(other.enqueueDueSchedules(), 1);
    assert.equal(f.ledger.enqueueDueSchedules(), 0);
    assert.equal(f.ledger.list(alice).length, 1);
    assert.equal(Date.parse(f.ledger.listSchedules(alice)[0].nextRunAt), 340_000);
    now += 60_000;
    assert.equal(f.ledger.enqueueDueSchedules(), 1);
    assert.equal(other.enqueueDueSchedules(), 0);
    assert.equal(f.ledger.list(alice).length, 2);
  } finally {
    other.close();
    await f.close();
  }
});

test('bounded retries end interrupted executions and explicit retry retains checkpoint/history', async () => {
  let now = 100_000;
  const f = await fixture(() => now);
  try {
    const job = f.ledger.enqueue({ ...request('crashes'), maxAttempts: 2 });
    const first = f.ledger.claim(1000)!;
    f.ledger.checkpoint(first, 'source_saved', { source: 'artifact-reference' });
    now += 1001;
    assert.equal(f.ledger.claim(1000)!.job.attempts, 2);
    now += 1001;
    assert.equal(f.ledger.claim(1000), undefined);
    assert.equal(f.ledger.get(alice, job.id).status, 'failed');
    f.ledger.resume(alice, job.id);
    const third = f.ledger.claim(1000)!;
    assert.equal(third.job.attempts, 3);
    assert.deepEqual(third.checkpoint, { source: 'artifact-reference' });
    f.ledger.complete(third, { recovered: true });
  } finally {
    await f.close();
  }
});

test('generic runner continues independently of submitters and persists permission waits', async () => {
  const f = await fixture();
  const runner = new BackgroundJobRunner(f.ledger, { pollMs: 10 });
  let release!: () => void;
  const work = new Promise<void>(resolve => {
    release = resolve;
  });
  let started = false;
  runner.register('capture.records', async (_input, context) => {
    started = true;
    context.checkpoint('validated', { durable: true });
    await work;
    context.assertActive();
    return { result: { recordId: 'confirmed-record' } };
  });
  runner.register('apps.build', async () => {
    throw new JobWaitError('waiting_permission', 'APP_GRANT', 'Authorize this app module.');
  });
  try {
    const job = f.ledger.enqueue(request('submitted-and-left'));
    runner.start();
    await until(() => started);
    assert.equal(f.ledger.get(alice, job.id).status, 'running');
    // The submitting client has no live handle participating in execution.
    release();
    await until(() => f.ledger.get(alice, job.id).status === 'succeeded');
    assert.deepEqual(f.ledger.get(alice, job.id).result, { recordId: 'confirmed-record' });
    const needsGrant = f.ledger.enqueue({ ...request('build'), kind: 'apps.build' });
    await until(() => f.ledger.get(alice, needsGrant.id).status === 'waiting_permission');
    assert.equal(f.ledger.get(alice, needsGrant.id).error?.code, 'APP_GRANT');
  } finally {
    release();
    await runner.close();
    await f.close();
  }
});

test("a long app build never blocks the same owner's chat, while chat turns stay in order", async () => {
  const f = await fixture();
  const runner = new BackgroundJobRunner(f.ledger, { pollMs: 10 });
  let finishBuild!: () => void;
  const build = new Promise<void>(resolve => {
    finishBuild = resolve;
  });
  let releaseFirstTurn!: () => void;
  const firstTurn = new Promise<void>(resolve => {
    releaseFirstTurn = resolve;
  });
  const turnsStarted: string[] = [];
  runner.register('apps.build', async () => {
    await build;
    return { result: {} };
  });
  runner.register('assistant.turn', async input => {
    const key = (input as { key: string }).key;
    turnsStarted.push(key);
    if (key === 'first') await firstTurn;
    return { result: {} };
  });
  try {
    const app = f.ledger.enqueue({ ...request('build'), kind: 'apps.build' });
    const first = f.ledger.enqueue({ ...request('turn-1'), kind: 'assistant.turn', input: { key: 'first' } });
    const second = f.ledger.enqueue({ ...request('turn-2'), kind: 'assistant.turn', input: { key: 'second' } });
    runner.start();
    await until(() => turnsStarted.includes('first'));
    assert.equal(f.ledger.get(alice, app.id).status, 'running');
    // Turns of one conversation are serialized: the second waits for the first.
    assert.equal(f.ledger.get(alice, second.id).status, 'queued');
    releaseFirstTurn();
    await until(() => f.ledger.get(alice, second.id).status === 'succeeded');
    assert.equal(f.ledger.get(alice, first.id).status, 'succeeded');
    assert.equal(f.ledger.get(alice, app.id).status, 'running');
  } finally {
    releaseFirstTurn();
    finishBuild();
    await runner.close();
    await f.close();
  }
});

test('forgetting a source redacts its jobs and descendants, fences running work, and suppresses transcript replay for only its owner', async () => {
  const f = await fixture();
  try {
    const root = f.ledger.enqueue({
      ...request('sync-source'),
      kind: 'conversation.sync',
      input: {
        session: {
          externalId: 'external-thread-1',
          messages: [{ id: 'external-message-1', content: 'PRIVATE TRANSCRIPT' }],
        },
      },
    });
    const lease = f.ledger.claim(5000)!;
    f.ledger.checkpoint(lease, 'saved', { conversationId: 'dwn-conversation-1' });
    f.ledger.complete(lease, { conversationId: 'dwn-conversation-1' }, [
      {
        kind: 'capture.records',
        title: 'Private child title',
        input: { conversationId: 'dwn-conversation-1', text: 'PRIVATE CHILD' },
        idempotencyKey: 'derived',
      },
    ]);
    const child = f.ledger.claim(5000)!;
    const forgotten = f.ledger.forgetSources(alice, ['dwn-conversation-1']);
    assert.deepEqual(new Set(forgotten), new Set([root.id, child.job.id]));
    assert.throws(() => f.ledger.checkpoint(child, 'too_late', {}), JobLeaseLostError);
    assert.equal(f.ledger.get(alice, root.id).title, 'Forgotten work');
    assert.equal(f.ledger.get(alice, root.id).result, undefined);
    assert.throws(() => f.ledger.resume(alice, root.id), /cannot be resumed/);
    assert.throws(
      () =>
        f.ledger.enqueue({
          ...request('replayed-source'),
          input: { session: { externalId: 'external-thread-1', messages: ['Even edited text'] } },
        }),
      /forgotten/,
    );
    assert.equal(
      f.ledger.enqueue({ ...request('other-owner', bob), input: { conversationId: 'dwn-conversation-1' } }).status,
      'queued',
    );
  } finally {
    await f.close();
  }
});

test('dependent work enqueues directly on parent completion bypassing the external account queue cap', async () => {
  const f = await fixture();
  try {
    const root = f.ledger.enqueue(request('parent'));
    const lease = f.ledger.claim(5000)!;
    for (let index = 0; index < 99; index++) f.ledger.enqueue(request(`full-${index}`));
    assert.throws(() => f.ledger.enqueue(request('over-quota')), /Too much work/);
    f.ledger.complete(
      lease,
      { saved: true },
      [1, 2].map(index => ({
        kind: 'memory.propose' as const,
        title: 'Propose memory',
        input: { modules: [] },
        idempotencyKey: `child-${index}`,
        origin: { channel: 'mcp' as const, actorId: 'connector-to-revoke' },
      })),
    );
    assert.equal(f.ledger.get(alice, root.id).status, 'succeeded');
    assert.equal(f.ledger.actorJobs(alice, 'connector-to-revoke').length, 2);
  } finally {
    await f.close();
  }
});

test('failed assistant.turn exposes fallback conversation and userMessage unless forgotten', async () => {
  const f = await fixture();
  try {
    const failedJob = f.ledger.enqueue({
      ownerDid: alice,
      kind: 'assistant.turn',
      title: 'Continue conversation',
      input: { conversationId: 'conv-123', text: 'Failed follow-up prompt', conversationKey: 'ck-1' },
      idempotencyKey: 'turn-failed-fallback',
      maxAttempts: 1,
    });
    const lease = f.ledger.claim(5000)!;
    f.ledger.fail(
      lease,
      { code: 'INSUFFICIENT_CREDITS', message: 'Not enough credits to run inference.' },
      { retryable: false },
    );

    const view = f.ledger.get(alice, failedJob.id);
    assert.equal(view.status, 'failed');
    assert.deepEqual(view.progress?.conversation, { id: 'conv-123' });
    assert.equal(view.progress?.userMessage?.role, 'user');
    assert.equal(view.progress?.userMessage?.content, 'Failed follow-up prompt');
    assert.equal(view.progress?.userMessage?.logicalId, `${failedJob.id}-user`);

    // Forgotten turns must redact payload input and omit fallback progress.
    f.ledger.forgetSources(alice, ['conv-123']);
    const forgottenView = f.ledger.get(alice, failedJob.id);
    assert.equal(forgottenView.progress, undefined);
  } finally {
    await f.close();
  }
});

test('apps.build checkpoints expose only numeric repair progress and never leak source or diagnostics', async () => {
  const f = await fixture();
  try {
    const buildJob = f.ledger.enqueue({
      ownerDid: alice,
      kind: 'apps.build',
      title: 'Build your app',
      input: { modules: ['https://enbox.id/modules/tasks/v1'], request: '' },
      idempotencyKey: 'app-build-progress-leak-check',
    });
    const lease = f.ledger.claim(5000)!;
    f.ledger.checkpoint(lease, 'repairing_source', {
      sourceRepairs: 2,
      formatRepairs: 1,
      repairSource: { tsx: 'SECRET_SOURCE_CODE', css: '' },
      repairDiagnostics: 'SECRET_DIAGNOSTICS',
    });
    const view = f.ledger.get(alice, buildJob.id);
    assert.equal(view.stage, 'repairing_source');
    assert.deepEqual(view.progress, {
      repairs: 2,
      maxRepairs: 3,
      formatRepairs: 1,
      maxFormatRepairs: 2,
    });
    assert.equal(JSON.stringify(view).includes('SECRET_SOURCE_CODE'), false);
    assert.equal(JSON.stringify(view).includes('SECRET_DIAGNOSTICS'), false);
  } finally {
    await f.close();
  }
});

test("passive background jobs never block the same owner's interactive assistant.turn", async () => {
  const f = await fixture();
  const runner = new BackgroundJobRunner(f.ledger, { pollMs: 10 });
  let releasePassive!: () => void;
  const passiveWork = new Promise<void>(resolve => {
    releasePassive = resolve;
  });
  let passiveStarted = false;
  runner.register('capture.records', async () => {
    passiveStarted = true;
    await passiveWork;
    return { result: { captured: true } };
  });
  runner.register('assistant.turn', async () => ({ result: { ok: true } }));
  try {
    const passive = f.ledger.enqueue({ ...request('passive-capture'), kind: 'capture.records' });
    runner.start();
    await until(() => passiveStarted);
    assert.equal(f.ledger.get(alice, passive.id).status, 'running');

    const interactive = f.ledger.enqueue({ ...request('turn-during-passive'), kind: 'assistant.turn' });
    await until(() => f.ledger.get(alice, interactive.id).status === 'succeeded');
    assert.equal(f.ledger.get(alice, passive.id).status, 'running');

    releasePassive();
    await until(() => f.ledger.get(alice, passive.id).status === 'succeeded');
  } finally {
    releasePassive();
    await runner.close();
    await f.close();
  }
});

test('runner persists a valid outcome even if the execution deadline fires right before the handler returns', async () => {
  const f = await fixture();
  const runner = new BackgroundJobRunner(f.ledger, {
    pollMs: 10,
    kindTimeoutMs: { 'capture.records': 25 },
  });
  runner.register('capture.records', async (_input, context) => {
    // Wait until the runner execution deadline has definitely aborted context.signal, then return a valid outcome.
    await new Promise<void>(resolve => {
      if (context.signal.aborted) resolve();
      else context.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    assert.equal(context.deadlineExceeded?.(), true);
    return { result: { completedRightAtDeadline: true } };
  });
  try {
    const job = f.ledger.enqueue(request('deadline-on-return'));
    runner.start();
    await until(() => f.ledger.get(alice, job.id).status === 'succeeded');
    assert.deepEqual(f.ledger.get(alice, job.id).result, { completedRightAtDeadline: true });
  } finally {
    await runner.close();
    await f.close();
  }
});

test('poison schedules are isolated/disabled and runner shutdown requeues interrupted jobs without burning attempts', async () => {
  let now = 100_000;
  const f = await fixture(() => now);
  const rawDb = new DatabaseSync(f.path);
  const runner = new BackgroundJobRunner(f.ledger, { pollMs: 5000 });
  try {
    f.ledger.upsertSchedule({
      ownerDid: 'did:dht:poison',
      id: 'poison-sched',
      kind: 'routine.run',
      title: 'Poison',
      input: {},
      intervalMs: 60_000,
      enabled: true,
    });
    f.ledger.upsertSchedule({
      ownerDid: 'did:dht:healthy',
      id: 'good-sched',
      kind: 'routine.run',
      title: 'Good',
      input: {},
      intervalMs: 60_000,
      enabled: true,
    });
    rawDb.prepare(`UPDATE background_schedules SET payload = 'corrupt-ciphertext' WHERE id = 'poison-sched'`).run();
    now += 60_000;
    assert.equal(f.ledger.enqueueDueSchedules(), 1);
    assert.equal(f.ledger.list('did:dht:healthy').length, 1);
    const poisonRow = rawDb.prepare(`SELECT enabled FROM background_schedules WHERE id = 'poison-sched'`).get() as {
      enabled: number;
    };
    assert.equal(poisonRow.enabled, 0);
    const healthyLease = f.ledger.claim(5000)!;
    assert.equal(healthyLease.ownerDid, 'did:dht:healthy');
    f.ledger.complete(healthyLease, {});

    const job = f.ledger.enqueue({
      ownerDid: 'did:dht:requeue',
      kind: 'memory.propose',
      title: 'Interrupted job',
      input: {},
      idempotencyKey: 'req-1',
      maxAttempts: 1,
    });
    let startedResolve!: () => void;
    const started = new Promise<void>(r => {
      startedResolve = r;
    });
    runner.register('memory.propose', async (_input, ctx) => {
      startedResolve();
      await new Promise<void>((_, reject) =>
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      );
      return { result: {} };
    });
    runner.tick();
    await started;
    await runner.close();
    const afterClose = f.ledger.get('did:dht:requeue', job.id);
    assert.equal(afterClose.status, 'queued');
    assert.equal(afterClose.attempts, 0);
  } finally {
    rawDb.close();
    await f.close();
  }
});

test('operations reports queue pressure without owner identifiers, job ids or payloads', async () => {
  const f = await fixture();
  try {
    const job = f.ledger.enqueue(request('private-job'));
    const report = f.ledger.operations(Date.now() + 360_000);
    assert.equal(report.groups[0]?.overdue, 1);
    assert.equal(report.groups[0]?.kind, 'capture.records');
    for (const sensitive of [alice, job.id, 'PRIVATE-PAYLOAD', 'private-job', 'Private capture'])
      assert.ok(!JSON.stringify(report).includes(sensitive));
  } finally {
    await f.close();
  }
});

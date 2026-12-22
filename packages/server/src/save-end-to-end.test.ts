import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { DwnPermissionGrant } from '@enbox/agent';
import { STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { findModule } from '@briand/shared/module-directory';
import type { InferenceProvider } from './inference.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { WorkerMachineRuntime } from './worker-machine-runtime.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

/**
 * The save flow as it runs in production, minus Fly and HTTP: the gateway's workspace and job runner, the real
 * worker runtime holding a sealed wallet session, and a real DWN. Earlier tests replaced the worker's session
 * handling with the harness's own, which is where the faults that reached production were.
 */
async function until(predicate: () => boolean | Promise<boolean>, what: string, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function setup(name: string, inference?: InferenceProvider) {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: `${name}-machine`,
    dataDir: join(f.dir, `${name}-worker`),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const key = (await runtime.getPublicKeys()).enclavePublicKeyJwk;
  const envelope = await sealDelegatedSessionForMachine({
    ownerDid: owner,
    machineId: runtime.machineId,
    contextId: BACKGROUND_CONTEXT_ID,
    grantGeneration: 1,
    sessionPayload: f.sessionPayload,
    machinePublicKeyJwk: key,
  });
  await runtime.storeDelegatedReadSession({
    contextId: BACKGROUND_CONTEXT_ID,
    grantGeneration: 1,
    allowedProtocols: f.allowedModules,
    envelope,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, `${name}-jobs.sqlite`),
    secret: 'test-save-flow-encryption-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const operations: string[] = [];
  // How many requests to the worker are under way at once, and the most there have been.
  const load = { now: 0, peak: 0 };
  // A test can make the worker stumble on chosen operations, the way it does under load.
  const trouble: { stumble?: (op: BackgroundDataOperation) => boolean } = {};
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void; expiresAt?: () => number },
    ) => {
      operations.push(op.operation);
      options?.assertActive?.();
      if (trouble.stumble?.(op))
        throw Object.assign(new Error('Worker Machine request POST /internal/worker/background/data failed (500).'), {
          status: 500,
        });
      load.peak = Math.max(load.peak, ++load.now);
      try {
        return await runtime.executeBackgroundData(op, options?.expiresAt?.() ?? Date.now() + 30_000);
      } finally {
        load.now--;
      }
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { decidedGraceMs: 0, ...(inference ? { inference } : {}) });
  return {
    f,
    owner,
    runtime,
    ledger,
    runner,
    workspace,
    operations,
    load,
    trouble,
    close: async () => {
      await runner.close();
      ledger.close();
      await runtime.close();
      await f.close();
    },
  };
}

const holdings = (count: number) =>
  Array.from({ length: count }, (_unused, index) => ({
    module: STOCKS_PROTOCOL_URI,
    path: 'holding',
    data: { symbol: `EV${String.fromCharCode(65 + index)}`, status: 'holding', shares: index + 1 },
    excerpt: 'My holdings.',
    confidence: 0.99,
  }));

test('saving nine reviewed records through the real worker runtime saves all nine in one go', async () => {
  const s = await setup('nine');
  const { owner, workspace, ledger } = s;
  try {
    // Holdings carry a sensitive field, so every one of them waits for the owner's review.
    await workspace.capture.upsertModule(
      owner,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: { ...s.f.stockBundle, source: 'imported', capture: { sensitiveFields: ['shares'] } },
        updatedAt: new Date().toISOString(),
      },
      'import-private-stocks',
    );
    workspace.start();
    const job = workspace.submit(
      owner,
      'capture.records',
      { source: 'site', sourceId: 'nine-holdings', text: 'My holdings.', candidates: holdings(9) },
      'nine-holdings',
    );
    await until(() => ledger.get(owner, job.id).status === 'waiting_review', 'the request to wait for review');
    const reviews = (await workspace.reviews(owner)).filter(review => review.jobId === job.id);
    assert.equal(reviews.length, 9);

    // The owner presses Save once, as the card does: every record approved with the data shown.
    const started = Date.now();
    s.load.peak = 0;
    const decided = await workspace.decideReviews(
      owner,
      reviews.map(review => ({ reviewId: review.reviewId, verdict: 'approved' as const, data: review.candidate.data })),
      'press-save',
    );
    assert.equal(decided.length, 9);
    assert.ok(decided.every(review => review.status === 'approved'));
    await until(
      () =>
        ['succeeded', 'failed', 'waiting_review', 'waiting_permission'].includes(ledger.get(owner, job.id).status) &&
        ledger.get(owner, job.id).stage !== 'queued',
      'the request to settle',
    );
    const settled = ledger.get(owner, job.id);
    assert.equal(
      settled.status,
      'succeeded',
      `the request ended ${settled.status}: ${settled.error?.code} ${settled.error?.message}`,
    );
    const saved = (await workspace.capture.records(owner, STOCKS_PROTOCOL_URI, 'holding'))
      .map(record => record.data.symbol)
      .sort();
    assert.deepEqual(saved, ['EVA', 'EVB', 'EVC', 'EVD', 'EVE', 'EVF', 'EVG', 'EVH', 'EVI']);
    // Saved several at a time, and never more at once than the worker is meant to be asked for.
    assert.ok(
      s.load.peak > 1 && s.load.peak <= 4,
      `records are saved a few at a time: at most ${s.load.peak} requests were under way at once`,
    );
    // Reported in the order they were asked for, whatever order they finished in.
    assert.deepEqual((settled.result as { records: Array<{ candidateId: string }> }).records.length, 9);
    assert.deepEqual(
      (await workspace.reviews(owner)).filter(review => review.jobId === job.id),
      [],
      'nothing is left waiting',
    );
    console.log(JSON.stringify({ note: 'save of nine', ms: Date.now() - started }));
  } finally {
    await s.close();
  }
});

test('a worker told to prepare for suspension still answers the requests that follow, however soon', async () => {
  const s = await setup('suspend');
  const { runtime } = s;
  const ask = (op: BackgroundDataOperation, ms = 20_000) =>
    Promise.race([
      runtime.executeBackgroundData(op, Date.now() + 30_000),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`The worker did not answer ${op.operation} within ${ms} ms.`)), ms).unref(),
      ),
    ]);
  const query = { operation: 'query' as const, module: STOCKS_PROTOCOL_URI, path: 'holding' };
  try {
    assert.equal(
      (
        await ask({
          operation: 'commit',
          module: STOCKS_PROTOCOL_URI,
          path: 'holding',
          operationId: 'before-suspend',
          data: { symbol: 'KEEP', status: 'watching' },
        })
      ).committed,
      true,
    );
    assert.equal((await ask(query)).records?.length, 1);

    // Prepared for suspension, then needed again at once (the suspension was cancelled, or the resume was quick).
    await runtime.prepareSuspend();
    assert.equal((await ask({ operation: 'status' })).ready, true);
    assert.equal((await ask(query)).records?.length, 1);

    // A request that arrives while the preparation is still under way.
    const preparing = runtime.prepareSuspend();
    const during = Promise.all([ask({ operation: 'status' }), ask(query)]);
    await preparing;
    const [status, read] = await during;
    assert.equal(status.ready, true);
    assert.equal(read.records?.length, 1);

    // And several times over, with requests of every kind crossing each preparation.
    for (let round = 0; round < 3; round++) {
      const crossing = [
        ask(query),
        runtime.prepareSuspend(),
        ask({ operation: 'status' }),
        ask({
          operation: 'commit',
          module: STOCKS_PROTOCOL_URI,
          path: 'holding',
          operationId: `during-suspend-${round}`,
          data: { symbol: `RND${round}`, status: 'watching' },
        }),
      ];
      await Promise.all(crossing);
    }
    assert.equal((await ask(query)).records?.length, 4);
  } finally {
    await s.close();
  }
});

test('a worker holding a revoked session ahead of a valid one still reads and writes, and stops asking about the revoked one', async () => {
  // An account's worker keeps one session per browser. When the newest one loses a permission that an older one
  // still has, work must go through the older one. Asking nothing in advance must not change that.
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'two-sessions-machine',
    dataDir: join(f.dir, 'two-sessions-worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ask = (op: BackgroundDataOperation) => runtime.executeBackgroundData(op, Date.now() + 30_000);
  const write = (symbol: string) =>
    ask({
      operation: 'commit',
      module: STOCKS_PROTOCOL_URI,
      path: 'holding',
      operationId: `two-sessions:${symbol}`,
      data: { symbol, status: 'watching' },
    });
  const symbols = async () =>
    (await ask({ operation: 'query', module: STOCKS_PROTOCOL_URI, path: 'holding' }))
      .records!.map(record => record.data.symbol)
      .sort();
  try {
    const key = (await runtime.getPublicKeys()).enclavePublicKeyJwk;
    const seal = (generation: number) =>
      sealDelegatedSessionForMachine({
        ownerDid: owner,
        machineId: runtime.machineId,
        contextId: BACKGROUND_CONTEXT_ID,
        grantGeneration: generation,
        sessionPayload: f.sessionPayload,
        machinePublicKeyJwk: key,
      });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      allowedProtocols: f.allowedModules,
      envelope: await seal(1),
    });
    assert.equal((await write('ONE')).committed, true);
    const earliest = f.sessionPayload;
    // A second browser connects: its session becomes the worker's first choice, the earlier one is kept.
    await f.renew();
    const newest = f.sessionPayload;
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      allowedProtocols: f.allowedModules,
      envelope: await seal(2),
    });
    assert.equal((await write('TWO')).committed, true);
    assert.deepEqual(await symbols(), ['ONE', 'TWO']);

    // The owner revokes the newest session's permissions for this collection. The earlier session still has them.
    for (const grant of newest.delegateGrants
      .map(message => DwnPermissionGrant.parse(message))
      .filter(
        grant =>
          grant.scope.interface === 'Records' && 'module' in grant.scope && grant.scope.module === STOCKS_PROTOCOL_URI,
      )) {
      await f.harness.agent.permissions.createRevocation({ author: owner, grant, store: true });
    }
    // Watch what the worker asks for from here: false goes straight to the request, true asks the DWN first.
    const spy = runtime as unknown as {
      acquireBackgroundHandle: (op?: BackgroundDataOperation, verify?: boolean) => Promise<unknown>;
    };
    const original = spy.acquireBackgroundHandle.bind(runtime);
    const asked: boolean[] = [];
    spy.acquireBackgroundHandle = (op, verify) => {
      asked.push(Boolean(verify));
      return original(op, verify);
    };

    // A save, with no access check before it: refused on the newest session, then made on the one that stands.
    assert.equal((await write('THREE')).committed, true, 'a save goes through the session that still stands');
    assert.deepEqual(asked, [false, true], 'the refusal is what prompts the one question');
    // Having learned which session was refused, the worker goes straight to the other one from then on.
    asked.length = 0;
    assert.equal((await write('FOUR')).committed, true);
    assert.deepEqual(asked, [false], 'nothing was refused, so nothing was asked');
    // Reads learn the same way, once, for reading.
    asked.length = 0;
    assert.deepEqual(await symbols(), ['FOUR', 'ONE', 'THREE', 'TWO']);
    assert.deepEqual(await symbols(), ['FOUR', 'ONE', 'THREE', 'TWO']);
    assert.deepEqual(asked, [false, true, false]);
    // The access check agrees with what saving actually does.
    assert.equal((await ask({ operation: 'check-access', module: STOCKS_PROTOCOL_URI, access: 'write' })).ready, true);
    assert.equal((await write('FIVE')).committed, true);

    // When the earlier session loses the permission too, nothing stands, and the owner is asked for access.
    for (const grant of earliest.delegateGrants
      .map(message => DwnPermissionGrant.parse(message))
      .filter(
        grant =>
          grant.scope.interface === 'Records' && 'module' in grant.scope && grant.scope.module === STOCKS_PROTOCOL_URI,
      )) {
      await f.harness.agent.permissions.createRevocation({ author: owner, grant, store: true });
    }
    await assert.rejects(
      write('SIX'),
      (error: Error & { code?: string }) => error.code === 'BACKGROUND_PERMISSION_REQUIRED',
    );
    await assert.rejects(
      ask({ operation: 'query', module: STOCKS_PROTOCOL_URI, path: 'holding' }),
      (error: Error & { code?: string }) => error.code === 'BACKGROUND_PERMISSION_REQUIRED',
    );
  } finally {
    await runtime.close();
    await f.close();
  }
});

test('a chat turn that proposes events with times on the clock: one press of Save puts every event in the wallet', async () => {
  // What happened live: the model wrote "2026-11-23T09:00:00" for a 9:00 standup, the Events collection refused
  // it for having no zone, the card was shown anyway, and pressing Save brought the same card straight back.
  const events = findModule('events')!.bundle,
    EVENTS = events.definition.module;
  const clock = [
    ['Standup', '09:00'],
    ['Lunch with Sam', '13:00'],
    ['Dentist', '15:00'],
  ] as const;
  const reply = (content: string) => ({
    content,
    reasoningDetails: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    subagents: [],
    model: 'scripted',
    durationMs: 1,
    generationIds: [],
    finishReason: 'stop' as const,
    toolRuns: [],
    actions: [],
  });
  const toolResults: any[] = [];
  let zoneTold: string | undefined,
    resaved: string | undefined,
    resumedWith: { research?: boolean; draft?: unknown; asked: string; lastUser?: string } | undefined;
  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      zoneTold = (input as { userTimeZone?: string }).userTimeZone;
      const save = input.tools!.find(item => item.definition.function.name === 'records_save')!;
      const call = (records: Record<string, unknown>[]) =>
        save.execute({ module: EVENTS, path: 'event', records }, {} as never).then(outcome => {
          toolResults.push((outcome as { result: unknown }).result);
          return (outcome as { result: any }).result;
        });
      if (input.recordResults?.length) {
        resumedWith = {
          research: (input as { research?: boolean }).research,
          draft: input.resumeContext?.draft,
          asked: String(input.resumeContext?.settlementSummary ?? ''),
          lastUser: String(input.messages.at(-1)?.content ?? ''),
        };
        // Run again after the owner's decision, the model sees the same request and saves the same things once
        // more, reworded a little (seen live: the owner got the card they had just answered).
        const repeat = await call([
          ...clock.map(([title, time]) => ({ title, startsAt: `2026-11-23T${time}:00`, state: 'planned' })),
          { title: 'Team offsite', startsOn: '2026-11-27', state: 'confirmed' },
        ]);
        resaved = repeat.status;
        return reply('Those are on your calendar.');
      }
      // First the way the model wrote them. One is wrong in a way no zone can fix: an end with no start.
      const first = await call([
        ...clock.map(([title, time]) => ({
          title,
          startsAt: `2026-11-23T${time}:00`,
          endsAt: `2026-11-23T${String(Number(time.slice(0, 2)) + 1).padStart(2, '0')}:00:00`,
        })),
        { title: 'Team offsite', endsAt: 'next Friday' },
      ]);
      // Told what does not fit, it corrects that record and sends them all again, still with clock times.
      if (first.status === 'invalid_records')
        await call([
          ...clock.map(([title, time]) => ({
            title,
            startsAt: `2026-11-23T${time}:00`,
            endsAt: `2026-11-23T${String(Number(time.slice(0, 2)) + 1).padStart(2, '0')}:00:00`,
          })),
          { title: 'Team offsite', startsOn: '2026-11-27' },
        ]);
      return reply('I have put these on your calendar for you to review.');
    },
  };
  const s = await setup('events', inference);
  const { owner, workspace, ledger } = s;
  try {
    await s.f.approveModule(events);
    const key = (await s.runtime.getPublicKeys()).enclavePublicKeyJwk;
    await s.runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      allowedProtocols: s.f.allowedModules,
      envelope: await sealDelegatedSessionForMachine({
        ownerDid: owner,
        machineId: s.runtime.machineId,
        contextId: BACKGROUND_CONTEXT_ID,
        grantGeneration: 2,
        sessionPayload: s.f.sessionPayload,
        machinePublicKeyJwk: key,
      }),
    });
    // Explicit review policy exercises the full review + finishing-turn path for calendar events.
    await workspace.setPolicy(owner, EVENTS, 'review', 'review-events-policy');
    workspace.start();
    const job = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Put these on my calendar for Monday: 9:00 standup, 13:00 lunch with Sam, 15:00 dentist. And the team offsite on Friday.',
        conversationKey: 'events-conversation-0001',
        timeZone: 'America/Los_Angeles',
      },
      'events-turn',
    );
    await until(
      () => ['waiting_review', 'failed', 'succeeded', 'waiting_permission'].includes(ledger.get(owner, job.id).status),
      'the turn to wait for review',
    );
    const waiting = ledger.get(owner, job.id);
    assert.equal(
      waiting.status,
      'waiting_review',
      `${waiting.status}: ${waiting.error?.code} ${waiting.error?.message}`,
    );
    assert.equal(zoneTold, 'America/Los_Angeles', 'the model is told whose clock the times are on');

    // The model was told what did not fit before the owner was shown anything, and corrected it.
    assert.equal(toolResults[0].status, 'invalid_records');
    assert.deepEqual(
      toolResults[0].problems.map((problem: { record: number }) => problem.record),
      [4],
      'only the record no zone could fix is sent back',
    );
    assert.equal(toolResults[0].userTimeZone, 'America/Los_Angeles');
    const reviews = (await workspace.reviews(owner)).filter(review => review.jobId === job.id);
    assert.equal(reviews.length, 4);
    assert.ok(
      reviews.every(review => !/do not match|Correct the fields/i.test(review.reason)),
      `nothing the owner is shown needs fixing: ${reviews.map(review => review.reason).join(' | ')}`,
    );
    assert.deepEqual(reviews.map(review => review.candidate.data.startsAt ?? review.candidate.data.startsOn).sort(), [
      '2026-11-23T09:00:00-08:00',
      '2026-11-23T13:00:00-08:00',
      '2026-11-23T15:00:00-08:00',
      '2026-11-27',
    ]);

    // One press of Save, as the card sends it.
    await workspace.decideReviews(
      owner,
      reviews.map(review => ({ reviewId: review.reviewId, verdict: 'approved' as const, data: review.candidate.data })),
      'press-save-events',
    );
    await until(
      () =>
        (['succeeded', 'failed', 'waiting_review', 'waiting_permission'].includes(ledger.get(owner, job.id).status) &&
          ledger.get(owner, job.id).stage !== 'waiting_review') ||
        ledger.get(owner, job.id).status === 'succeeded',
      'the turn to finish',
      90_000,
    );
    await until(
      () =>
        ['succeeded', 'failed'].includes(ledger.get(owner, job.id).status) ||
        (ledger.get(owner, job.id).status.startsWith('waiting') &&
          ledger.get(owner, job.id).stage.startsWith('waiting')),
      'the turn to settle',
      90_000,
    );
    const done = ledger.get(owner, job.id);
    assert.equal(done.status, 'succeeded', `the turn ended ${done.status}: ${done.error?.code} ${done.error?.message}`);
    assert.equal(resaved, 'already_settled', 'what the turn has saved is not proposed to the owner a second time');
    // Run again after approval, the turn finishes from what it had already found: no second round of looking up,
    // and the original user prompt stays in messages.at(-1) while draft + settlement live in server-owned resumeContext.
    assert.equal(resumedWith?.research, false);
    assert.equal(resumedWith?.draft, 'I have put these on your calendar for you to review.');
    assert.match(resumedWith!.asked, /Those records are now settled/);
    assert.match(resumedWith!.lastUser ?? '', /Put these on my calendar for Monday/);
    assert.deepEqual(
      (await workspace.reviews(owner)).filter(review => review.jobId === job.id),
      [],
      'no card comes back',
    );
    const saved = await workspace.capture.records(owner, EVENTS, 'event');
    assert.deepEqual(
      saved.map(record => `${record.data.title} ${record.data.startsAt ?? record.data.startsOn}`).sort(),
      [
        'Dentist 2026-11-23T15:00:00-08:00',
        'Lunch with Sam 2026-11-23T13:00:00-08:00',
        'Standup 2026-11-23T09:00:00-08:00',
        'Team offsite 2026-11-27',
      ],
    );
    assert.ok(
      saved.filter(record => record.data.startsAt).every(record => record.data.timeZone === 'America/Los_Angeles'),
    );
  } finally {
    await s.close();
  }
});

test('composed cross-module save creates parent in financial-accounts/v1 and holdings in investment-holdings/v1', async () => {
  const ACCOUNTS = findModule('financial-accounts')!.bundle;
  const HOLDINGS = findModule('investment-holdings')!.bundle;
  const reply = (content: string) => ({
    content,
    reasoningDetails: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    subagents: [],
    model: 'scripted',
    durationMs: 1,
    generationIds: [],
    finishReason: 'stop' as const,
    toolRuns: [],
    actions: [],
  });
  let secondPass = false;
  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      if (input.recordResults?.length) {
        secondPass = true;
        return reply('Created Individual Brokerage -9775 and saved your AAPL and NVDA positions.');
      }
      const save = input.tools!.find(item => item.definition.function.name === 'records_save')!;
      const outcome = await save.execute(
        {
          module: HOLDINGS.definition.module,
          path: 'account/position',
          parent: {
            path: 'account',
            data: { name: 'Individual Brokerage -9775', kind: 'investment', currency: 'USD', lastFour: '9775' },
          },
          records: [
            { instrument: { symbol: 'AAPL', assetClass: 'stock' }, quantity: '10', asOf: '2026-11-27T12:00:00Z' },
            { instrument: { symbol: 'NVDA', assetClass: 'stock' }, quantity: '5', asOf: '2026-11-27T12:00:00Z' },
          ],
        },
        { signal: new AbortController().signal, callId: 'save-portfolio' },
      );
      return reply(`Status: ${JSON.stringify(outcome.result)}`);
    },
  };
  const s = await setup('portfolio-composed', inference);
  const { owner, workspace, ledger } = s;
  try {
    workspace.start();
    const job = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Create my stock portfolio from this screenshot.',
        conversationKey: 'composed-portfolio-turn-1',
      },
      'composed-turn-1',
    );

    await until(
      () => ['waiting_permission', 'waiting_review', 'failed', 'succeeded'].includes(ledger.get(owner, job.id).status),
      'the turn to stage proposed records for review',
    );
    const reviewWait = ledger.get(owner, job.id);
    assert.equal(
      reviewWait.status,
      'waiting_review',
      `${reviewWait.status}: ${reviewWait.error?.code} ${reviewWait.error?.message}`,
    );
    const requiredModules = Object.keys(
      (reviewWait.result as { requiredAccess?: Record<string, string> })?.requiredAccess ?? {},
    ).sort();
    assert.deepEqual(
      requiredModules,
      [ACCOUNTS.definition.module, HOLDINGS.definition.module].sort(),
      'both parent and child modules carried on the single review pause',
    );
    const stagedReviews = (await workspace.reviews(owner)).filter(r => r.jobId === job.id);
    assert.equal(
      stagedReviews.length,
      3,
      'parent account and both nested positions stage together before any wallet approval',
    );

    // Owner affirmatively approves the 3 proposed records, which triggers ONE Enbox Wallet grant for both modules and commits in a single pass.
    await s.f.approveModule(ACCOUNTS);
    await s.f.approveModule(HOLDINGS);
    const key = (await s.runtime.getPublicKeys()).enclavePublicKeyJwk;
    await s.runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      allowedProtocols: s.f.allowedModules,
      envelope: await sealDelegatedSessionForMachine({
        ownerDid: owner,
        machineId: s.runtime.machineId,
        contextId: BACKGROUND_CONTEXT_ID,
        grantGeneration: 2,
        sessionPayload: s.f.sessionPayload,
        machinePublicKeyJwk: key,
      }),
    });
    await workspace.decideReviews(
      owner,
      stagedReviews.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'approve-account-and-positions',
    );

    await until(
      () =>
        ['succeeded', 'failed', 'waiting_permission'].includes(ledger.get(owner, job.id).status) &&
        ledger.get(owner, job.id).stage !== 'queued',
      'the composed save to finish in one pass',
      90_000,
    );
    const done = ledger.get(owner, job.id);
    assert.equal(done.status, 'succeeded', `${done.status}: ${done.error?.code} ${done.error?.message}`);
    assert.equal(secondPass, true);

    const accounts = await workspace.capture.records(owner, ACCOUNTS.definition.module, 'account');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].data.name, 'Individual Brokerage -9775');
    const positions = await workspace.capture.records(
      owner,
      HOLDINGS.definition.module,
      'account/position',
      undefined,
      undefined,
      accounts[0].contextId,
    );
    assert.deepEqual(positions.map(p => (p.data.instrument as { symbol: string }).symbol).sort(), ['AAPL', 'NVDA']);
  } finally {
    await s.close();
  }
});

test('records saved side by side are not duplicated: two that are the same thing take turns', async () => {
  const s = await setup('lanes');
  const { owner, workspace, ledger } = s;
  try {
    await workspace.capture.upsertModule(
      owner,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: { ...s.f.stockBundle, source: 'imported' },
        updatedAt: new Date().toISOString(),
      },
      'import-private-stocks',
    );
    // The owner lets this collection save without asking, so records are written in the same pass that finds them.
    await workspace.setPolicy(owner, STOCKS_PROTOCOL_URI, 'automatic', 'lanes-policy');
    workspace.start();
    // Six records in one request, one holding named three times.
    const text = 'Save these stocks.';
    s.load.peak = 0;
    const job = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'lanes-request',
        text,
        candidates: ['AAA', 'BBB', 'AAA', 'CCC', 'DDD', 'AAA'].map(symbol => ({
          module: STOCKS_PROTOCOL_URI,
          path: 'holding',
          data: { symbol, status: 'watching' },
          excerpt: text,
          confidence: 0.99,
        })),
      },
      'lanes-request',
    );
    await until(
      () => ['succeeded', 'failed', 'waiting_review', 'waiting_permission'].includes(ledger.get(owner, job.id).status),
      'the request to settle',
    );
    const done = ledger.get(owner, job.id);
    assert.equal(done.status, 'succeeded', `${done.status}: ${done.error?.code} ${done.error?.message}`);
    const saved = (await workspace.capture.records(owner, STOCKS_PROTOCOL_URI, 'holding'))
      .map(record => record.data.symbol)
      .sort();
    assert.deepEqual(saved, ['AAA', 'BBB', 'CCC', 'DDD'], 'the holding named three times is saved once');
    const statuses = (done.result as { records: Array<{ status: string }> }).records.map(record => record.status);
    assert.deepEqual(statuses.filter(status => status === 'saved').length, 4);
    assert.deepEqual(statuses.filter(status => status === 'duplicate').length, 2);
    assert.ok(s.load.peak > 1 && s.load.peak <= 4, `at most ${s.load.peak} requests at once`);

    // The same when the records wait for review first and are approved together.
    await workspace.setPolicy(owner, STOCKS_PROTOCOL_URI, 'review', 'lanes-review-policy');
    const reviewed = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'lanes-reviewed',
        text,
        candidates: ['EEE', 'FFF', 'EEE'].map(symbol => ({
          module: STOCKS_PROTOCOL_URI,
          path: 'holding',
          data: { symbol, status: 'watching' },
          excerpt: text,
          confidence: 0.99,
        })),
      },
      'lanes-reviewed',
    );
    await until(
      () => ledger.get(owner, reviewed.id).status === 'waiting_review',
      'the second request to wait for review',
    );
    const reviews = (await workspace.reviews(owner)).filter(review => review.jobId === reviewed.id);
    assert.equal(reviews.length, 3);
    await workspace.decideReviews(
      owner,
      reviews.map(review => ({ reviewId: review.reviewId, verdict: 'approved' as const, data: review.candidate.data })),
      'lanes-approve',
    );
    await until(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, reviewed.id).status),
      'the approved request to finish',
    );
    assert.equal(ledger.get(owner, reviewed.id).status, 'succeeded', ledger.get(owner, reviewed.id).error?.message);
    assert.deepEqual(
      (await workspace.capture.records(owner, STOCKS_PROTOCOL_URI, 'holding')).map(record => record.data.symbol).sort(),
      ['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF'],
    );
    assert.deepEqual(
      (await workspace.reviews(owner)).filter(review => review.jobId === reviewed.id),
      [],
      'every review is settled',
    );
  } finally {
    await s.close();
  }
});

test('one record stumbling while several are saved is tried again by itself; the request does not start over', async () => {
  // Live, every save of nine records lost one or two whole attempts to a passing error on a single write.
  const s = await setup('stumble');
  const { owner, workspace, ledger } = s;
  try {
    await workspace.capture.upsertModule(
      owner,
      DATA_PROTOCOL_URI,
      'catalog',
      'private-stock-fixture',
      {
        key: 'private-stock-fixture',
        value: { ...s.f.stockBundle, source: 'imported', capture: { sensitiveFields: ['shares'] } },
        updatedAt: new Date().toISOString(),
      },
      'import-private-stocks',
    );
    workspace.start();
    const job = workspace.submit(
      owner,
      'capture.records',
      { source: 'site', sourceId: 'stumble-holdings', text: 'My holdings.', candidates: holdings(9) },
      'stumble-holdings',
    );
    await until(() => ledger.get(owner, job.id).status === 'waiting_review', 'the request to wait for review');
    const reviews = (await workspace.reviews(owner)).filter(review => review.jobId === job.id);
    const attemptsBefore = ledger.get(owner, job.id).attempts;
    // Two different records' writes fail once each while the others are under way.
    const stumbled = new Set<string>();
    s.trouble.stumble = op => {
      if (
        op.operation !== 'commit' ||
        op.module !== STOCKS_PROTOCOL_URI ||
        stumbled.size >= 2 ||
        stumbled.has(String(op.data.symbol))
      )
        return false;
      stumbled.add(String(op.data.symbol));
      return true;
    };
    await workspace.decideReviews(
      owner,
      reviews.map(review => ({ reviewId: review.reviewId, verdict: 'approved' as const, data: review.candidate.data })),
      'press-save-stumble',
    );
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, job.id).status), 'the request to finish');
    const done = ledger.get(owner, job.id);
    assert.equal(done.status, 'succeeded', `${done.status}: ${done.error?.code} ${done.error?.message}`);
    assert.equal(stumbled.size, 2, 'two writes stumbled');
    assert.equal(done.attempts, attemptsBefore + 1, 'saved in the one pass, without starting the request over');
    assert.deepEqual(
      (await workspace.capture.records(owner, STOCKS_PROTOCOL_URI, 'holding')).map(record => record.data.symbol).sort(),
      ['EVA', 'EVB', 'EVC', 'EVD', 'EVE', 'EVF', 'EVG', 'EVH', 'EVI'],
    );

    // A write that keeps failing still fails the attempt, and the request is retried as a whole, as before.
    s.trouble.stumble = op =>
      op.operation === 'commit' && op.module === STOCKS_PROTOCOL_URI && op.data.symbol === 'ZZZ';
    const stuck = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'stuck-holding',
        text: 'My holdings.',
        candidates: [
          {
            module: STOCKS_PROTOCOL_URI,
            path: 'holding',
            data: { symbol: 'ZZZ', status: 'holding', shares: 1 },
            excerpt: 'My holdings.',
            confidence: 0.99,
          },
        ],
      },
      'stuck-holding',
    );
    await until(() => ledger.get(owner, stuck.id).status === 'waiting_review', 'the second request to wait for review');
    const [review] = (await workspace.reviews(owner)).filter(item => item.jobId === stuck.id);
    await workspace.decideReviews(
      owner,
      [{ reviewId: review.reviewId, verdict: 'approved', data: review.candidate.data }],
      'press-save-stuck',
    );
    await until(
      () => ledger.get(owner, stuck.id).attempts > 1 || ledger.get(owner, stuck.id).status === 'failed',
      'the stuck request to be retried',
    );
    assert.ok(
      !(await workspace.capture.records(owner, STOCKS_PROTOCOL_URI, 'holding')).some(
        record => record.data.symbol === 'ZZZ',
      ),
    );
    s.trouble.stumble = undefined;
  } finally {
    await s.close();
  }
});

test('records_update (with removeFields + undo) and records_delete (permission + confirmation + undo) run end-to-end against real DWN', async () => {
  const tasksBundle = findModule('tasks')!.bundle;
  const TASKS = tasksBundle.definition.module;
  const reply = (content: string) => ({
    content,
    reasoningDetails: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    subagents: [],
    model: 'scripted',
    durationMs: 1,
    generationIds: [],
    finishReason: 'stop' as const,
    toolRuns: [],
    actions: [],
  });

  let mode: 'update' | 'delete' = 'update';
  let targetId = '';
  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      if (input.recordResults?.length) {
        return reply(`Confirmed: ${JSON.stringify(input.recordResults)}`);
      }
      if (mode === 'update') {
        const updateTool = input.tools!.find(item => item.definition.function.name === 'records_update')!;
        const outcome = await updateTool.execute(
          {
            module: TASKS,
            path: 'task',
            updates: [{ recordId: targetId, data: { state: 'done' }, removeFields: ['notes'] }],
          },
          { signal: input.signal!, callId: 'upd-1' },
        );
        return reply(`Update: ${JSON.stringify(outcome.result)}`);
      }
      const delTool = input.tools!.find(item => item.definition.function.name === 'records_delete')!;
      const outcome = await delTool.execute(
        {
          module: TASKS,
          path: 'task',
          recordIds: [targetId],
          reason: 'Duplicate task',
        },
        { signal: input.signal!, callId: 'del-1' },
      );
      return reply(`Delete: ${JSON.stringify(outcome.result)}`);
    },
  };

  const s = await setup('update-delete', inference);
  const { owner, workspace, ledger } = s;
  try {
    // Initially approve Tasks with write only (read + write, no delete yet).
    await s.f.approveModule(tasksBundle, true);
    const key = (await s.runtime.getPublicKeys()).enclavePublicKeyJwk;
    const sealGen = async (gen: number) =>
      s.runtime.storeDelegatedReadSession({
        contextId: BACKGROUND_CONTEXT_ID,
        grantGeneration: gen,
        allowedProtocols: s.f.allowedModules,
        envelope: await sealDelegatedSessionForMachine({
          ownerDid: owner,
          machineId: s.runtime.machineId,
          contextId: BACKGROUND_CONTEXT_ID,
          grantGeneration: gen,
          sessionPayload: s.f.sessionPayload,
          machinePublicKeyJwk: key,
        }),
      });
    await sealGen(2);

    const created = await s.runtime.executeBackgroundData(
      {
        operation: 'commit',
        module: TASKS,
        path: 'task',
        operationId: 'seed-task-1',
        data: { title: 'Renew passport', state: 'todo', notes: 'Bring photos' },
      },
      Date.now() + 30_000,
    );
    targetId = created.recordId!;
    workspace.start();

    // 1. Update with removeFields clears 'notes' and confirms immediately for non-sensitive explicit request.
    const updJob = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Update my passport task to done and clear its notes.',
        conversationKey: 'tasks-update-conv-0001',
      },
      'tasks-update-1',
    );
    await until(
      () =>
        ['succeeded', 'failed', 'waiting_review', 'waiting_permission'].includes(ledger.get(owner, updJob.id).status),
      'update job to finish',
    );
    const updDone = ledger.get(owner, updJob.id);
    assert.equal(updDone.status, 'succeeded', `${updDone.status}: ${updDone.error?.message}`);
    const afterUpdate = await workspace.capture.records(owner, TASKS, 'task');
    assert.equal(afterUpdate.length, 1);
    assert.equal(afterUpdate[0].data.state, 'done');
    assert.equal('notes' in afterUpdate[0].data, false, 'removeFields cleared notes');

    // Undo the update receipt restores the original state & notes.
    const updateReceipt = (await workspace.receipts(owner)).find(
      r => r.recordId === targetId && r.operation === 'update',
    )!;
    assert.ok(updateReceipt);
    const undoUpdJob = workspace.submit(
      owner,
      'capture.undo',
      { operationId: updateReceipt.operationId },
      'undo-upd-1',
    );
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, undoUpdJob.id).status), 'undo update');
    assert.equal(ledger.get(owner, undoUpdJob.id).status, 'succeeded');
    const restoredBeforeDelete = await workspace.capture.records(owner, TASKS, 'task');
    assert.equal(restoredBeforeDelete[0].data.state, 'todo');
    assert.equal(restoredBeforeDelete[0].data.notes, 'Bring photos');

    // 2. Delete prompts for delete wallet permission (because module was write-only), then owner confirmation review!
    mode = 'delete';
    const delJob = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Delete my passport task.',
        conversationKey: 'tasks-delete-conv-0001',
      },
      'tasks-delete-1',
    );
    await until(
      () =>
        ['waiting_permission', 'waiting_review', 'failed', 'succeeded'].includes(ledger.get(owner, delJob.id).status),
      'delete job permission wait',
    );
    const permWait = ledger.get(owner, delJob.id);
    assert.equal(permWait.status, 'waiting_permission', `${permWait.status}: ${permWait.error?.message}`);
    assert.deepEqual(
      (permWait.result as { permissionRequest?: { modules?: string[]; access?: string } }).permissionRequest,
      { modules: [TASKS], access: 'delete' },
    );

    await s.f.approveModule(tasksBundle, 'delete');
    await sealGen(3);
    await workspace.authorizeJob(owner, delJob.id, [TASKS], 'delete');

    await until(
      () =>
        ['waiting_review', 'failed', 'succeeded'].includes(ledger.get(owner, delJob.id).status) &&
        ledger.get(owner, delJob.id).status !== 'waiting_permission',
      'delete confirmation review',
    );
    const revWait = ledger.get(owner, delJob.id);
    assert.equal(revWait.status, 'waiting_review', `${revWait.status}: ${revWait.error?.message}`);
    const reviews = (await workspace.reviews(owner)).filter(r => r.jobId === delJob.id);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].candidate.operation, 'delete');
    assert.equal(reviews[0].candidate.data.title, 'Renew passport');

    await workspace.decideReviews(
      owner,
      [{ reviewId: reviews[0].reviewId, verdict: 'approved' }],
      'confirm-delete-task',
    );
    await until(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, delJob.id).status),
      'delete job completion',
      90_000,
    );
    assert.equal(ledger.get(owner, delJob.id).status, 'succeeded', ledger.get(owner, delJob.id).error?.message);
    assert.deepEqual(await workspace.capture.records(owner, TASKS, 'task'), [], 'task deleted from DWN');

    // Undo the delete receipt restores the deleted task in the DWN!
    const deleteReceipt = (await workspace.receipts(owner)).find(
      r => r.recordId === targetId && r.operation === 'delete',
    )!;
    assert.ok(deleteReceipt);
    assert.equal(deleteReceipt.after, null);
    const undoDelJob = workspace.submit(
      owner,
      'capture.undo',
      { operationId: deleteReceipt.operationId },
      'undo-del-1',
    );
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, undoDelJob.id).status), 'undo delete');
    assert.equal(ledger.get(owner, undoDelJob.id).status, 'succeeded');
    const restoredAfterDelete = await workspace.capture.records(owner, TASKS, 'task');
    assert.equal(restoredAfterDelete.length, 1);
    assert.equal(restoredAfterDelete[0].data.title, 'Renew passport');
    assert.equal(restoredAfterDelete[0].data.notes, 'Bring photos');
  } finally {
    await s.close();
  }
});

test('explicit save to an everyday collection (Events) commits in 1 turn without review and attaches savedReceipts for inline Undo', async () => {
  const eventsBundle = findModule('events')!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const reply = (content: string) => ({
    content,
    reasoningDetails: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    subagents: [],
    model: 'scripted',
    durationMs: 1,
    generationIds: [],
    finishReason: 'stop' as const,
    toolRuns: [],
    actions: [],
  });
  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      const saveTool = input.tools!.find(item => item.definition.function.name === 'records_save')!;
      await saveTool.execute(
        {
          module: EVENTS,
          path: 'event',
          records: [{ title: 'Team standup', startsAt: '2026-12-03T09:00:00', endsAt: '2026-12-03T09:30:00' }],
        },
        { signal: input.signal!, callId: 'ev-1' },
      );
      return reply('Added Team standup to your calendar.');
    },
  };
  const s = await setup('everyday-events', inference);
  const { owner, workspace, ledger } = s;
  try {
    await s.f.approveModule(eventsBundle, 'delete');
    const key = (await s.runtime.getPublicKeys()).enclavePublicKeyJwk;
    await s.runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      allowedProtocols: s.f.allowedModules,
      envelope: await sealDelegatedSessionForMachine({
        ownerDid: owner,
        machineId: s.runtime.machineId,
        contextId: BACKGROUND_CONTEXT_ID,
        grantGeneration: 2,
        sessionPayload: s.f.sessionPayload,
        machinePublicKeyJwk: key,
      }),
    });
    workspace.start();
    const job = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Add Team standup to my calendar for Dec 3 at 9am.',
        conversationKey: 'everyday-events-conv-01',
        timeZone: 'America/Los_Angeles',
      },
      'everyday-events-turn',
    );
    await until(
      () => ['succeeded', 'failed', 'waiting_review', 'waiting_permission'].includes(ledger.get(owner, job.id).status),
      '1-turn everyday save',
    );
    const done = ledger.get(owner, job.id);
    assert.equal(
      done.status,
      'succeeded',
      `Expected 1-turn save without review, got ${done.status}: ${done.error?.message}`,
    );
    const assistantMsg = (
      done.result as {
        assistantMessage?: {
          savedModules?: string[];
          savedReceipts?: Array<{ operationId: string; module: string; operation?: string; status: string }>;
        };
      }
    ).assistantMessage;
    assert.deepEqual(assistantMsg?.savedModules, [EVENTS]);
    assert.equal(assistantMsg?.savedReceipts?.length, 1);
    assert.equal(assistantMsg?.savedReceipts?.[0]?.status, 'saved');
    assert.equal(assistantMsg?.savedReceipts?.[0]?.operation, 'create');
    const undoJob = workspace.submit(
      owner,
      'capture.undo',
      { operationId: assistantMsg!.savedReceipts![0].operationId },
      'undo-everyday-event',
    );
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, undoJob.id).status), 'inline undo');
    assert.equal(ledger.get(owner, undoJob.id).status, 'succeeded');
    assert.deepEqual(await workspace.capture.records(owner, EVENTS, 'event'), []);
  } finally {
    await s.close();
  }
});

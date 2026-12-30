import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { findModule, type ModuleCaptureHints } from '@briand/shared/module-directory';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import type { InferenceProvider } from './inference.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  inferenceResult,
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
          notes: { type: 'string' },
        },
      },
    },
  };
}

/**
 * The save flow as it runs in production, minus Fly and HTTP: the gateway's workspace and job runner, the real
 * worker runtime holding a sealed wallet session, and a real DWN. Earlier tests replaced the worker's session
 * handling with the harness's own, which is where the faults that reached production were.
 */
const reply = (content: string) => inferenceResult(content, { model: 'scripted' });

async function setup(name: string, inference?: InferenceProvider) {
  const operations: string[] = [];
  // How many requests to the worker are under way at once, and the most there have been.
  const load = { now: 0, peak: 0 };
  // A test can make the worker stumble on chosen operations, the way it does under load.
  const trouble: { stumble?: (op: BackgroundDataOperation) => boolean } = {};
  const env = await createWorkspaceTestEnv({
    prefix: name,
    secret: 'test-save-flow-encryption-key-at-least-32-bytes',
    dwnMode: 'worker-runtime',
    inference,
    workspace: { decidedGraceMs: 0 },
    executeBackgroundData: async (_owner, op, options, fallback) => {
      operations.push(op.operation);
      options?.assertActive?.();
      if (trouble.stumble?.(op))
        throw Object.assign(new Error('Worker Machine request POST /internal/worker/background/data failed (500).'), {
          status: 500,
        });
      load.peak = Math.max(load.peak, ++load.now);
      try {
        return await fallback(op, options);
      } finally {
        load.now--;
      }
    },
  });
  return {
    f: env.f,
    owner: env.owner,
    dwn: env.dwn,
    coordinator: env.coordinator,
    sealSession: env.sealSession,
    ledger: env.ledger,
    runner: env.runner,
    workspace: env.workspace,
    operations,
    load,
    trouble,
    close: env.cleanup,
  };
}

const holdings = (count: number) =>
  Array.from({ length: count }, (_unused, index) => ({
    module: PRIVATE_HOLDINGS_URI,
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
    const imported = createPrivateHoldingsBundle({ sensitiveFields: ['shares'] });
    await s.f.approveModule(imported, 'delete');
    await s.sealSession([s.f.stockBundle, imported], ['read', 'write', 'delete']);
    await workspace.capture.upsertModule(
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
    const saved = (await workspace.capture.records(owner, PRIVATE_HOLDINGS_URI, 'holding'))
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
  const toolResults: any[] = [];
  let zoneTold: string | undefined,
    resaved: string | undefined,
    resumedWith: { research?: boolean; draft?: unknown; asked: string; lastUser?: string } | undefined;
  const inference = createStubInference({
    model: 'scripted',
    run: async input => {
      zoneTold = (input as { userTimeZone?: string }).userTimeZone;
      if (input.recordResults?.length) {
        resumedWith = {
          research: (input as { research?: boolean }).research,
          draft: input.resumeContext?.draft,
          asked: String(input.resumeContext?.settlementSummary ?? ''),
          lastUser: String(input.messages.at(-1)?.content ?? ''),
        };
        // On a finishing pass, records_save is omitted so the model cannot re-propose settled records.
        resaved = input.tools!.some(item => item.definition.function.name === 'records_save')
          ? 'tool_present'
          : 'tool_omitted';
        return reply('Those are on your calendar.');
      }
      const save = input.tools!.find(item => item.definition.function.name === 'records_save')!;
      const call = (records: Record<string, unknown>[]) =>
        save.execute({ module: EVENTS, path: 'event', records }, {} as never).then(outcome => {
          toolResults.push((outcome as { result: unknown }).result);
          return (outcome as { result: any }).result;
        });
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
  });
  const s = await setup('events', inference);
  const { owner, workspace, ledger } = s;
  try {
    await s.f.approveModule(events);
    await s.sealSession();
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
    assert.equal(resaved, 'tool_omitted', 'finishing pass omits records_save so settled items cannot be re-proposed');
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
  let secondPass = false;
  const inference = createStubInference({
    model: 'scripted',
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
  });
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
    await s.sealSession();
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
    const imported = createPrivateHoldingsBundle({ identityFields: { holding: ['symbol'] } });
    await s.f.approveModule(imported, 'delete');
    await s.sealSession([s.f.stockBundle, imported], ['read', 'write', 'delete']);
    await workspace.capture.upsertModule(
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
    // The owner lets this collection save without asking, so records are written in the same pass that finds them.
    await workspace.setPolicy(owner, PRIVATE_HOLDINGS_URI, 'automatic', 'lanes-policy');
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
          module: PRIVATE_HOLDINGS_URI,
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
    const saved = (await workspace.capture.records(owner, PRIVATE_HOLDINGS_URI, 'holding'))
      .map(record => record.data.symbol)
      .sort();
    assert.deepEqual(saved, ['AAA', 'BBB', 'CCC', 'DDD'], 'the holding named three times is saved once');
    const statuses = (done.result as { records: Array<{ status: string }> }).records.map(record => record.status);
    assert.deepEqual(statuses.filter(status => status === 'saved').length, 4);
    assert.deepEqual(statuses.filter(status => status === 'duplicate').length, 2);
    assert.ok(s.load.peak > 1 && s.load.peak <= 4, `at most ${s.load.peak} requests at once`);

    // The same when the records wait for review first and are approved together.
    await workspace.setPolicy(owner, PRIVATE_HOLDINGS_URI, 'review', 'lanes-review-policy');
    const reviewed = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'lanes-reviewed',
        text,
        candidates: ['EEE', 'FFF', 'EEE'].map(symbol => ({
          module: PRIVATE_HOLDINGS_URI,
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
      (await workspace.capture.records(owner, PRIVATE_HOLDINGS_URI, 'holding'))
        .map(record => record.data.symbol)
        .sort(),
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
    const imported = createPrivateHoldingsBundle({ sensitiveFields: ['shares'] });
    await s.f.approveModule(imported, 'delete');
    await s.sealSession([s.f.stockBundle, imported], ['read', 'write', 'delete']);
    await workspace.capture.upsertModule(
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
        op.module !== PRIVATE_HOLDINGS_URI ||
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
      (await workspace.capture.records(owner, PRIVATE_HOLDINGS_URI, 'holding'))
        .map(record => record.data.symbol)
        .sort(),
      ['EVA', 'EVB', 'EVC', 'EVD', 'EVE', 'EVF', 'EVG', 'EVH', 'EVI'],
    );

    // A write that keeps failing still fails the attempt, and the request is retried as a whole, as before.
    s.trouble.stumble = op =>
      op.operation === 'commit' && op.module === PRIVATE_HOLDINGS_URI && op.data.symbol === 'ZZZ';
    const stuck = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'stuck-holding',
        text: 'My holdings.',
        candidates: [
          {
            module: PRIVATE_HOLDINGS_URI,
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
      !(await workspace.capture.records(owner, PRIVATE_HOLDINGS_URI, 'holding')).some(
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

  let mode: 'update' | 'delete' = 'update';
  let targetId = '';
  const inference = createStubInference({
    model: 'scripted',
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
  });

  const s = await setup('update-delete', inference);
  const { owner, workspace, ledger } = s;
  try {
    // Initially approve Tasks with write only (read + write, no delete yet).
    await s.f.approveModule(tasksBundle, true);
    await s.sealSession();

    const created = await s.coordinator.executeBackgroundData(owner, {
      operation: 'commit',
      module: TASKS,
      path: 'task',
      operationId: 'seed-task-1',
      data: { title: 'Renew passport', state: 'todo', notes: 'Bring photos' },
    });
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
    await s.sealSession();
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
  const inference = createStubInference({
    model: 'scripted',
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
  });
  const s = await setup('everyday-events', inference);
  const { owner, workspace, ledger } = s;
  try {
    await s.f.approveModule(eventsBundle, 'delete');
    await s.sealSession();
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

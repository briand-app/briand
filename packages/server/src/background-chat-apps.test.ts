import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { findModule } from '@briand/shared/module-directory';
import { APP_BUILD_CONFIRM_WAIT_CODE } from '@briand/shared/personal-apps';
import { requestedAppChange } from './chat/index.js';
import { buildResumeContext } from './chat/resume.js';
import { requiresSaveBeforeBuild } from './chat/tools/apps.js';
import { InferenceError } from './inference.js';
import { CANONICAL_STOCKS_PROTOCOL_URI } from './test-support/background-dwn-harness.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  execTool,
  generateResult,
  inferenceResult,
  moduleAccessGate,
} from './test-support/background-workspace-harness.js';

const WATCHLIST_MODULE = CANONICAL_STOCKS_PROTOCOL_URI;
const WATCHLIST_STOCK_PATH = 'watchlist/stock';

test('explicit non-prefix saves pass directRequest and app_build falls back to confirmed conversation receipts', async () => {
  const BOOKMARKS_URI = 'https://enbox.id/modules/bookmarks/v1';
  let passiveConversationId = '';
  let turn = 0;
  const directFlags: boolean[] = [];
  const appBuildResults: Array<Record<string, unknown>> = [];
  const env = await createWorkspaceTestEnv({
    prefix: 'e2e-handoff',
    inference: createStubInference({
      model: 'handoff-test',
      generate: async input =>
        generateResult(
          input.system.startsWith('Match') ? JSON.stringify({ modules: [] }) : JSON.stringify({ records: [] }),
        ),
      run: async input => {
        turn++;
        if (turn === 1) {
          const res = await execTool(
            input,
            'records_save',
            {
              module: WATCHLIST_MODULE,
              path: WATCHLIST_STOCK_PATH,
              parent: { path: 'watchlist', data: { name: 'Tech' } },
              records: [{ symbol: 'AAPL', state: 'watching' }],
            },
            'save-1',
          );
          return inferenceResult(`Save status: ${JSON.stringify(res.result)}`, {
            model: 'handoff-test',
            durationMs: 2,
          });
        }
        if (turn === 2) {
          return inferenceResult('Noted for your bookmarks.', { model: 'handoff-test', durationMs: 2 });
        }
        const res = await execTool(input, 'app_build', {}, 'app-1');
        appBuildResults.push(res.result as Record<string, unknown>);
        return inferenceResult('Building an app from your bookmarks.', { model: 'handoff-test', durationMs: 2 });
      },
    }),
  });
  const origCaptureRun = env.workspace.capture.run.bind(env.workspace.capture);
  (env.workspace.capture as unknown as { run: typeof origCaptureRun }).run = async (capInput, capContext, options) => {
    directFlags.push(!!options?.directRequest);
    return origCaptureRun(capInput, capContext, options);
  };
  const origReceipts = env.workspace.capture.receipts.bind(env.workspace.capture);
  (env.workspace.capture as unknown as { receipts: typeof origReceipts }).receipts = async owner => {
    const existing = await origReceipts(owner);
    if (!passiveConversationId) return existing;
    return [
      ...existing,
      {
        id: 'passive-receipt-1',
        schemaVersion: 1,
        operationId: 'op-passive-1',
        module: BOOKMARKS_URI,
        path: 'bookmark',
        recordId: 'bm-1',
        after: { title: 'Docs', url: 'https://example.com' },
        createdAt: new Date().toISOString(),
        evidence: {
          source: 'site',
          sourceId: 'src-passive-1',
          conversationId: passiveConversationId,
          excerpt: 'Great docs at https://example.com',
        },
      },
    ];
  };
  try {
    env.workspace.start();
    await env.runTurn(
      { text: 'Find AI leaders and add those to my watchlist.', conversationKey: 'handoff-conv-direct' },
      'handoff-1',
      'succeeded',
      10_000,
    );
    assert.deepEqual(directFlags, [true]);

    const passiveDone = await env.runTurn(
      { text: 'Great docs at https://example.com', conversationKey: 'handoff-conv-passive' },
      'handoff-2',
      'succeeded',
      10_000,
    );
    passiveConversationId =
      typeof passiveDone.progress?.conversation?.id === 'string' ? passiveDone.progress.conversation.id : '';
    assert.ok(passiveConversationId);

    const buildTurn = await env.runTurn(
      { text: 'Make one for this', conversationKey: 'handoff-conv-passive' },
      'handoff-3',
      'succeeded',
      10_000,
    );
    assert.equal(appBuildResults.length, 1);
    assert.ok(
      typeof appBuildResults[0].jobId === 'string',
      `Expected app_build to queue using confirmed conversation receipt, got ${JSON.stringify(appBuildResults[0])}`,
    );
    const buildJob = env.ledger.get(env.owner, String(appBuildResults[0].jobId));
    assert.equal(buildJob.kind, 'apps.build');
    assert.equal(buildJob.appContext?.module, BOOKMARKS_URI);

    const traces =
      (await env.dwn!.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace', limit: 50 })).records ??
      [];
    const buildTurnTrace = traces.find(r => r.data.traceId === buildTurn.id)?.data as any;
    assert.ok(buildTurnTrace, 'AssistantTurnTrace written to Briand DWN trace store');
    assert.equal(buildTurnTrace.kind, 'assistant.turn');
    assert.equal(buildTurnTrace.status, 'completed');
    assert.ok(Array.isArray(buildTurnTrace.passes) && buildTurnTrace.passes.length >= 1);
  } finally {
    await env.cleanup();
  }
});

test('Phase 1 save-to-build handoff: survives approval, duplicates, timeout-without-draft, app-before-save, dismissal, partial approval, unrelated read wait, and crash-retry idempotency', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const PLACES = findModule('places')!.bundle.definition.module;
  const BOOKMARKS = findModule('bookmarks')!.bundle.definition.module;
  let eventsAllowed = false;
  let placesAllowed = false;
  let bookmarksAllowed = false;

  type Scenario =
    | 'approve'
    | 'dismiss_with_other_saved'
    | 'partial_missing'
    | 'timeout_no_draft'
    | 'app_before_save'
    | 'unrelated_read_wait';
  let scenario: Scenario = 'approve';
  const observedResumes: Array<{ research?: boolean; lastUserMsg: string; settlement?: string; toolNames: string[] }> =
    [];
  const observedUnrelatedBuild: Array<unknown> = [];

  const reply = (content: string) =>
    inferenceResult(content, {
      model: 'phase1-handoff-model',
      usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
      durationMs: 2,
    });

  const env = await createWorkspaceTestEnv({
    prefix: 'phase1-handoff',
    approveModules: ['events', 'places', 'bookmarks'],
    inference: createStubInference({
      model: 'phase1-handoff-model',
      run: async input => {
        if (input.resumeContext) {
          observedResumes.push({
            research: input.research,
            lastUserMsg: input.messages.at(-1)?.content ?? '',
            settlement: input.resumeContext.settlementSummary,
            toolNames: (input.tools ?? []).map(t => t.definition.function.name),
          });
          return reply('Settled records and app status confirmed.');
        }

        if (scenario === 'approve' || scenario === 'timeout_no_draft') {
          await execTool(
            input,
            'records_save',
            {
              module: EVENTS,
              path: 'event',
              records: [
                { title: 'Existing Conf', startsAt: '2027-05-01T09:00:00-07:00', location: 'SF, CA' },
                { title: 'New Conf', startsAt: '2027-05-02T10:00:00-07:00', location: 'SF, CA' },
              ],
            },
            's1',
          );
          const buildRes = await execTool(
            input,
            'app_build',
            { modules: [EVENTS], request: 'Build an interactive event app.', publish: true },
            'a1',
          );
          assert.equal((buildRes.result as { status: string }).status, 'deferred_until_saved');
          if (scenario === 'timeout_no_draft') {
            throw new InferenceError('Timed out after tool calls.', 408, 'INFERENCE_TIMEOUT');
          }
          return reply('Found Existing Conf and New Conf.');
        }

        if (scenario === 'app_before_save') {
          const buildRes = await execTool(input, 'app_build', { modules: [EVENTS], request: 'Events app.' }, 'a-first');
          assert.equal((buildRes.result as { status: string }).status, 'deferred_until_saved');
          await execTool(
            input,
            'records_save',
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Ordered Conf', startsAt: '2027-06-01T09:00:00-07:00', location: 'NYC' }],
            },
            's-second',
          );
          return reply('Found Ordered Conf.');
        }

        if (scenario === 'dismiss_with_other_saved') {
          await execTool(
            input,
            'records_save',
            {
              module: BOOKMARKS,
              path: 'bookmark',
              records: [{ title: 'Conference Guide', url: 'https://conf.example.com' }],
            },
            's-bm',
          );
          await execTool(
            input,
            'records_save',
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Dismissed Conf', startsAt: '2027-07-01T09:00:00-07:00', location: 'Austin' }],
            },
            's-ev',
          );
          await execTool(input, 'app_build', { modules: [EVENTS], request: 'Events app.' }, 'a-ev');
          return reply('Proposed bookmark and event.');
        }

        if (scenario === 'partial_missing') {
          await execTool(
            input,
            'records_save',
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Partial Conf', startsAt: '2027-08-01T09:00:00-07:00', location: 'Miami' }],
            },
            's-ev2',
          );
          await execTool(
            input,
            'records_save',
            { module: PLACES, path: 'place', records: [{ name: 'Miami Venue', category: 'venue' }] },
            's-pl2',
          );
          await execTool(
            input,
            'app_build',
            { modules: [EVENTS, PLACES], request: 'Events + Places map app.' },
            'a-both',
          );
          return reply('Proposed event and venue.');
        }

        await execTool(input, 'module_records', { module: BOOKMARKS, path: 'bookmark' }, 'r-unauth');
        const buildRes = await execTool(
          input,
          'app_build',
          { modules: [EVENTS], request: 'Events dashboard app.' },
          'a-direct',
        );
        observedUnrelatedBuild.push(buildRes.result);
        return reply('Started Events app; allow Bookmarks access to read bookmarks.');
      },
    }),
    executeBackgroundData: moduleAccessGate({
      [EVENTS]: { allowed: () => eventsAllowed, access: 'write', label: 'Events' },
      [PLACES]: { allowed: () => placesAllowed, access: 'write', label: 'Places' },
      [BOOKMARKS]: { allowed: () => bookmarksAllowed, access: 'read', label: 'Bookmarks' },
    }),
  });

  const capturedBuildInputs = new Map<string, Record<string, unknown>>();
  const appJobsForParent = (parentJobId: string) =>
    (
      (env.ledger as unknown as { db: { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] } } }).db
        .prepare(
          "SELECT id, kind, idempotency_key FROM background_jobs WHERE owner_did = ? AND parent_job_id = ? AND kind IN ('apps.build', 'apps.publish')",
        )
        .all(env.owner, parentJobId) as Array<{ id: string; kind: string; idempotency_key: string | null }>
    ).map(row => ({
      id: row.id,
      kind: row.kind,
      idempotencyKey: row.idempotency_key ?? undefined,
      input: capturedBuildInputs.get(row.id) ?? {},
      job: env.ledger.get(env.owner, row.id),
    }));

  const submitAndDecide = async (
    nextScenario: Scenario,
    text: string,
    key: string,
    beforeDecide: () => void,
    verdict: Parameters<typeof env.decideJobReviews>[1] = 'approved',
  ) => {
    scenario = nextScenario;
    const waiting = await env.runTurn({ text, conversationKey: `phase1-${key}-conv` }, key, 'waiting_review');
    assert.equal(appJobsForParent(waiting.id).length, 0, `${key}: no build before review decision`);
    beforeDecide();
    const reviews = await env.decideJobReviews(waiting.id, verdict, `${key}-dec`);
    const done = await env.untilJob(waiting.id, 'succeeded', 20_000);
    return { done, reviews };
  };

  try {
    // Seed 1 pre-existing event so approval yields 1 saved + 1 duplicate.
    await env.dwn!.execute({
      operation: 'commit',
      module: EVENTS,
      path: 'event',
      operationId: 'pre-existing-conf',
      data: { title: 'Existing Conf', startsAt: '2027-05-01T09:00:00-07:00', location: 'SF, CA' },
    });
    env.workspace.start();
    env.runner.register('apps.build', async (rawInput, ctx) => {
      capturedBuildInputs.set(ctx.lease.job.id, rawInput as Record<string, unknown>);
      return { result: { ok: true } };
    });

    // 1) Approved (1 saved + 1 duplicate): 1 build, 0 publish, finishing Pass-2 tools verified, original intent preserved!
    const userPrompt = 'Find conferences, save them, and build an interactive event app.';
    const { done: done1, reviews: r1 } = await submitAndDecide('approve', userPrompt, 'p1-approve', () => {
      eventsAllowed = true;
    });
    assert.equal(r1.length, 2);
    const children1 = appJobsForParent(done1.id);
    assert.equal(children1.filter(c => c.kind === 'apps.build').length, 1, 'exactly 1 build queued on save approval');
    assert.equal(
      children1.filter(c => c.kind === 'apps.publish').length,
      0,
      'no publication job when preview requested',
    );
    assert.equal(children1[0].job.status, 'waiting_review', 'chat app build waits for owner confirmation');
    assert.equal(children1[0].job.error?.code, APP_BUILD_CONFIRM_WAIT_CODE);
    assert.equal(children1[0].job.attempts, 0, 'zero build attempts before confirmation');
    env.ledger.confirmAppBuild(env.owner, children1[0].id);
    env.runner.tick();
    await env.untilJob(children1[0].id, 'succeeded', 20_000);
    assert.equal((capturedBuildInputs.get(children1[0].id) as { publish?: boolean } | undefined)?.publish, undefined);
    assert.equal(observedResumes[0].research, false);
    assert.equal(observedResumes[0].lastUserMsg, userPrompt, 'original user prompt preserved as last message');
    assert.equal(observedResumes[0].toolNames.includes('app_build'), false, 'Pass 2 omits app_build when build queued');
    assert.equal(observedResumes[0].toolNames.includes('records_save'), false, 'Pass 2 omits records_save');
    assert.equal(observedResumes[0].toolNames.includes('routine_save'), true, 'Pass 2 keeps routine_save');
    assert.equal(observedResumes[0].toolNames.includes('routine_delete'), true, 'Pass 2 keeps routine_delete');
    assert.equal(observedResumes[0].toolNames.includes('routines_list'), true, 'Pass 2 keeps routines_list');
    assert.equal(
      (done1.result as { assistantMessage: { appBuildJobIds?: string[] } }).assistantMessage.appBuildJobIds?.length,
      1,
    );

    // 2) Crash after submission, then retry: same idempotencyKey returns exact same jobId!
    const existingBuild = children1[0];
    const retried = env.workspace.submit(
      env.owner,
      'apps.build',
      { ...capturedBuildInputs.get(existingBuild.id)!, requireConfirmation: true },
      existingBuild.idempotencyKey!.replace(/^apps\.build:/, ''),
      undefined,
      done1.id,
    );
    assert.equal(retried.id, existingBuild.id, 'crash-retry with deterministic idempotencyKey returns same job ID');
    assert.equal(appJobsForParent(done1.id).filter(c => c.kind === 'apps.build').length, 1);

    // 3) Timeout after tool calls (empty draft): still resumes with research:false and queues 1 build!
    eventsAllowed = false;
    observedResumes.length = 0;
    const { done: done2 } = await submitAndDecide('timeout_no_draft', userPrompt, 'p1-timeout', () => {
      eventsAllowed = true;
    });
    assert.equal(observedResumes[0].research, false, 'empty-draft timeout resume still disables research');
    assert.equal(appJobsForParent(done2.id).filter(c => c.kind === 'apps.build').length, 1);

    // 4) app_build called BEFORE records_save: deferred until approval, then queued once!
    eventsAllowed = false;
    const { done: done3 } = await submitAndDecide(
      'app_before_save',
      'Find Ordered Conf, save it, and build an app.',
      'p1-order',
      () => {
        eventsAllowed = true;
      },
    );
    assert.equal(appJobsForParent(done3.id).filter(c => c.kind === 'apps.build').length, 1);

    // 5) Relevant save dismissed even though another collection (Bookmarks) was saved: 0 builds!
    eventsAllowed = false;
    bookmarksAllowed = false;
    const { done: done4 } = await submitAndDecide(
      'dismiss_with_other_saved',
      'Save this bookmark and event, and build an Events app.',
      'p1-dismiss',
      () => {
        bookmarksAllowed = true;
      },
      r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === BOOKMARKS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === BOOKMARKS ? { data: r.candidate.data } : {}),
      }),
    );
    assert.equal(appJobsForParent(done4.id).length, 0, 'no build when relevant collection (Events) was dismissed');

    // 6) Partial approval (Events approved, Places dismissed when app needs [Events, Places]): 0 builds + explains gap!
    eventsAllowed = false;
    placesAllowed = false;
    observedResumes.length = 0;
    const { done: done5 } = await submitAndDecide(
      'partial_missing',
      'Save the event and venue and build a map app.',
      'p1-partial',
      () => {
        eventsAllowed = true;
      },
      r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === EVENTS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === EVENTS ? { data: r.candidate.data } : {}),
      }),
    );
    assert.equal(appJobsForParent(done5.id).length, 0, 'no build when required Places collection was dismissed');
    assert.match(observedResumes[0].settlement ?? '', /Places/i, 'settlement explains missing collection');

    // 7) Unrelated read permission pending does NOT falsely block app_build as "waiting for save"!
    scenario = 'unrelated_read_wait';
    bookmarksAllowed = false;
    eventsAllowed = true;
    await env.runTurn(
      { text: 'Check my bookmarks and build an Events dashboard app.', conversationKey: 'phase1-readwait-conv' },
      'p1-readwait',
      'waiting_permission',
    );
    assert.ok(
      typeof (observedUnrelatedBuild[0] as { jobId?: string })?.jobId === 'string',
      'app_build submits cleanly despite unrelated read wait',
    );
  } finally {
    await env.cleanup();
  }
});

test('app_build queues UI-feature revisions ("Add a pie chart.") and new-app feature requests ("Build a task dashboard and add a progress bar.") immediately without waiting for records_save', async () => {
  const makeResume = (text: string, hasAppContext: boolean, conversationKey: string) =>
    buildResumeContext({
      workspace: { coordinator: { jobs: { get: () => undefined } } } as never,
      owner: 'did:dht:test',
      input: { text, conversationKey },
      state: {
        resumedFromWait: true,
        saves: {
          k1: {
            input: { source: 'site', sourceId: 's1', text: '' },
            outcome: { result: { records: [{ status: 'saved' }] } },
          },
        },
      },
      freshSaved: [{ status: 'saved' }],
      hasAppContext,
    });

  for (const text of [
    'Add a pie chart.',
    'Add a map view.',
    'Add a map view to it.',
    'Add filters by category.',
    'Add sorting by date.',
    'Add a countdown timer.',
    'Add a dark mode toggle to my Events app.',
    'Add a pie chart to my expenses',
    'Add a search bar to my bookmarks',
    'Add a calendar grid to my events',
    'Add a map view to my places',
    'Add a weekly view to my calendar',
    'Update my budget app and create an expense breakdown',
    'Create a task filter for my app',
    'Update my budget app and remember my last selected filter',
  ]) {
    assert.equal(requiresSaveBeforeBuild(text, true), false, `revision should not require save: ${text}`);
  }
  for (const text of [
    'Add AAPL to my watchlist and update the dashboard.',
    'Save these events and add a pie chart.',
    'Log $40 for lunch and add a pie chart.',
    'Bookmark https://example.com and update the app.',
    'Save my lunch $15 expense and update my budget app',
    'Log my 5k run and update my running dashboard',
    'Add a new expense for lunch $15 and update my budget app',
    'Add AAPL and NVDA and update the stock tracker',
    'First save this lasagna recipe and update my recipe app',
    "Let's save this lasagna recipe and update my recipe app",
  ]) {
    assert.equal(requiresSaveBeforeBuild(text, true), true, `revision with data save should require save: ${text}`);
    assert.equal(
      requestedAppChange(text, true, true),
      true,
      `compound revision should match requestedAppChange: ${text}`,
    );
  }
  for (const text of [
    'Save my lunch $15 expense and update my budget app',
    'Log my 5k run and update my running dashboard',
    'Bookmark https://example.com and update the app.',
    'Add a new expense for lunch $15 and update my budget app',
    'Add AAPL to my watchlist and update the dashboard.',
  ]) {
    assert.equal(requestedAppChange(text, false, false), true, `explicit app target with revising=false: ${text}`);
  }
  for (const text of [
    'Save these events and add a pie chart.',
    'Log $40 for lunch and add a pie chart.',
    'Save my lunch $15 expense and update my budget app',
    'Save these events and show a summary chart',
    'Style the header blue',
  ]) {
    assert.equal(requestedAppChange(text, true, false), true, `revising=true per-clause match: ${text}`);
  }
  for (const text of [
    'Save these events without updating the app.',
    'Save my lunch $15 expense.',
    'Log my 5k run and update my calendar.',
  ]) {
    assert.equal(requestedAppChange(text, false, true), false, `non-app turn should not match: ${text}`);
  }
  // Record-only turns must NOT trigger app rebuild even when prior conversation history has app builds (revising=true).
  for (const text of [
    'Add a task to buy milk.',
    'Update the due date on my task to Friday.',
    'Save my task and show me what is left.',
    'Add milk to my grocery list.',
    'Add a task to my to-do list.',
    'Update my shopping list with eggs.',
    'Save these tasks and show me the list.',
    'Show me my completed tasks.',
    'Add an item to this list.',
    'Add a note to this task.',
    'Save these tasks and show me a summary.',
  ]) {
    assert.equal(requestedAppChange(text, true, true), false, `record-only turn must not request app change: ${text}`);
    assert.doesNotMatch(
      makeResume(text, true, 'resume-no-app-01').resumeContext?.settlementSummary ?? '',
      /Call app_build now/i,
      `record-only turn must not get app_build resume instruction: ${text}`,
    );
  }
  for (const text of [
    'Add a pie chart.',
    'Add a map view to it.',
    'Save these events and add a pie chart.',
    'Update my budget app.',
  ]) {
    assert.equal(requestedAppChange(text, true, true), true, `UI/app revision must request app change: ${text}`);
  }
  for (const text of [
    'Build a task dashboard and add a progress bar.',
    'Create a budget tracker and track spending by category.',
    'Build a dashboard for my existing events and add a map.',
    'Add a pie chart to my expenses',
    'Create a task filter for my app',
  ]) {
    assert.equal(requiresSaveBeforeBuild(text, false), false, `new app UI clause should not require save: ${text}`);
  }
  for (const text of [
    'Find conferences, save them, and build an interactive event app.',
    'Add a conference to my calendar and build a dashboard.',
    'Build a dashboard and add a map to my bookmarks.',
    'Track these stocks: AAPL, GOOG and build a watchlist app.',
    'Add a new expense for lunch $15 and build a budget tracker',
    'Add AAPL and NVDA and build a stock tracker',
    'First save this lasagna recipe and build a recipe app',
    "Let's save this lasagna recipe and build a recipe app",
    'We should save this lasagna recipe and build a recipe app',
  ]) {
    assert.equal(requiresSaveBeforeBuild(text, false), true, `new app with explicit save should require save: ${text}`);
  }

  // Verify buildResumeContext passes hasAppContext revision detection so Pass 2 reminds the model to revise.
  const resumeWithAppCtx = makeResume('Save these events and add a pie chart.', true, 'resume-rev-ctx-01');
  assert.equal(resumeWithAppCtx.finishing, true);
  assert.match(resumeWithAppCtx.resumeContext?.settlementSummary ?? '', /Call app_build now/i);
  assert.match(
    makeResume('Save my lunch $15 expense and update my budget app', false, 'resume-rev-ctx-02').resumeContext
      ?.settlementSummary ?? '',
    /Call app_build now/i,
  );

  const EVENTS = findModule('events')!.bundle.definition.module;
  const TASKS = findModule('tasks')!.bundle.definition.module;
  const buildResults: Array<Record<string, unknown>> = [];
  let mode: 'revise' | 'new_app' = 'revise';
  const env = await createWorkspaceTestEnv({
    prefix: 'app-feature-add',
    approveModules: ['events', 'tasks'],
    inference: createStubInference({
      model: 'app-feature-add-model',
      run: async input => {
        const args =
          mode === 'revise'
            ? { appId: 'app-existing-1', modules: [EVENTS], request: 'Add a pie chart.' }
            : { modules: [TASKS], request: 'Build a task dashboard with a progress bar.' };
        const res = await execTool(input, 'app_build', args, `build-${mode}`);
        buildResults.push(res.result as Record<string, unknown>);
        return inferenceResult('Queued the app build.', { model: 'app-feature-add-model', durationMs: 2 });
      },
    }),
  });
  try {
    env.workspace.start();
    env.runner.register('apps.build', async () => ({ result: { ok: true } }));

    mode = 'revise';
    await env.runTurn(
      { text: 'Add a pie chart.', conversationKey: 'app-feature-rev-conv' },
      'app-feat-rev',
      'succeeded',
      15_000,
    );
    assert.equal(
      buildResults[0]?.status,
      'awaiting_confirmation',
      `Expected revision build confirmation staged, got ${JSON.stringify(buildResults[0])}`,
    );

    mode = 'new_app';
    await env.runTurn(
      { text: 'Build a task dashboard and add a progress bar.', conversationKey: 'app-feature-new-conv' },
      'app-feat-new',
      'succeeded',
      15_000,
    );
    assert.equal(
      buildResults[1]?.status,
      'awaiting_confirmation',
      `Expected new-app build confirmation staged, got ${JSON.stringify(buildResults[1])}`,
    );
    assert.equal(env.ledger.list(env.owner, { kind: 'apps.build' }).length, 2);
  } finally {
    await env.cleanup();
  }
});

test('Option A inline app confirmation: any natural phrasing stages a zero-compute card, edits + permissions apply on confirm, dismiss cancels cleanly, and explicit negation declines', async () => {
  const PLACES = findModule('places')!.bundle.definition.module;
  const capturedInputs = new Map<string, Record<string, unknown>>();
  const toolResults: Record<string, Record<string, unknown>> = {};
  let activeCase = '';

  const env = await createWorkspaceTestEnv({
    prefix: 'app-confirm-card',
    approveModules: ['places'],
    inference: createStubInference({
      model: 'app-confirm-model',
      run: async input => {
        const args =
          activeCase === 'write-only-args'
            ? { writeModules: [PLACES], request: 'Dining guide app with exact street address.' }
            : activeCase === 'revise-cards'
              ? { appId: 'app-dining-1', modules: [PLACES], request: 'Make the cards bigger and show exact address.' }
              : {
                  modules: [PLACES],
                  writeModules: [PLACES],
                  request: 'Dining guide app to track and rank restaurants.',
                };
        const res = await execTool(input, 'app_build', args, `call-${activeCase}`);
        toolResults[activeCase] = res.result as Record<string, unknown>;
        return inferenceResult('Review the app card below and click Build when ready.', {
          model: 'app-confirm-model',
          durationMs: 2,
        });
      },
    }),
  });

  try {
    env.workspace.start();
    env.runner.register('apps.build', async (rawInput, ctx) => {
      capturedInputs.set(ctx.lease.job.id, rawInput as Record<string, unknown>);
      return { result: { ok: true } };
    });

    // 1. Exact diagnostic Turn 2 prompt with planPreview:'auto' skips TurnPlanCard and stages confirmation card directly.
    activeCase = 'help-me-create';
    await env.runTurn(
      {
        text: "Help me create a dining guide app where I can keep track of restaurants I'd like to visit and rank them.",
        conversationKey: 'confirm-dining-guide-1',
        planPreview: 'auto',
      },
      'confirm-t1',
      'succeeded',
      15_000,
    );
    assert.equal(toolResults['help-me-create']?.status, 'awaiting_confirmation');
    const job1Id = String(toolResults['help-me-create']?.jobId);
    const staged1 = env.ledger.get(env.owner, job1Id);
    assert.equal(staged1.status, 'waiting_review');
    assert.equal(staged1.error?.code, APP_BUILD_CONFIRM_WAIT_CODE);
    assert.equal(staged1.attempts, 0, 'no build compute spent before owner confirms');
    assert.equal(capturedInputs.has(job1Id), false);

    // Owner edits spec to add exact address and toggles read-only before confirming -> builds with updated input.
    assert.throws(
      () =>
        env.ledger.confirmAppBuild(env.owner, job1Id, {
          request: 'Use sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456',
        }),
      /credentials/i,
    );
    assert.throws(
      () => env.ledger.confirmAppBuild(env.owner, job1Id, { writeModules: ['https://enbox.id/modules/events/v1'] }),
      /Editable modules/i,
    );
    const confirmed1 = env.ledger.confirmAppBuild(env.owner, job1Id, {
      request: 'Dining guide app with a required exact street address field and drag-to-rank list.',
      writeModules: [],
    });
    assert.equal(confirmed1.status, 'queued');
    env.runner.tick();
    await env.untilJob(job1Id, 'succeeded', 15_000);
    assert.equal(
      capturedInputs.get(job1Id)?.request,
      'Dining guide app with a required exact street address field and drag-to-rank list.',
    );
    assert.deepEqual(capturedInputs.get(job1Id)?.writeModules, []);
    assert.equal(capturedInputs.get(job1Id)?.requireConfirmation, undefined);

    // 2. Natural follow-ups, revisions, and non-English prompts all stage confirmation cards (never blocked by regexes).
    for (const [key, prompt] of [
      ['natural-followup', 'Yeah, make sure to include exact address and tasting menu notes.'],
      ['revise-cards', 'Make the cards bigger and put the address right under the name.'],
      ['write-only-args', 'Turn this into a dining guide'],
      ['non-english', 'Crea una app de restaurantes con menú degustación'],
    ] as const) {
      activeCase = key;
      await env.runTurn(
        { text: prompt, conversationKey: `confirm-case-${key}-conv` },
        `case-${key}`,
        'succeeded',
        15_000,
      );
      assert.equal(toolResults[key]?.status, 'awaiting_confirmation', `expected confirmation card for: ${prompt}`);
      const id = String(toolResults[key]?.jobId);
      const job = env.ledger.get(env.owner, id);
      assert.equal(job.status, 'waiting_review');
      assert.equal(job.error?.code, APP_BUILD_CONFIRM_WAIT_CODE);
      assert.equal(job.attempts, 0);
      // Dismissing cancels cleanly without running the build handler.
      const cancelled = env.ledger.cancel(env.owner, id);
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(capturedInputs.has(id), false);
    }

    // 3. Explicit negation declines immediately without even staging a card.
    activeCase = 'negated';
    await env.runTurn(
      { text: "Save these restaurants, don't build an app yet.", conversationKey: 'confirm-negated-conv-1' },
      'confirm-neg',
      'succeeded',
      15_000,
    );
    assert.equal(toolResults.negated?.status, 'app_declined');
  } finally {
    await env.cleanup();
  }
});

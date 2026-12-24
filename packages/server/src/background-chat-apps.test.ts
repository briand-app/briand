import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { findModule } from '@briand/shared/module-directory';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { JobWaitError } from './background-job-runner.js';
import { requestedAppChange } from './chat/index.js';
import { buildResumeContext } from './chat/resume.js';
import { requiresSaveBeforeBuild } from './chat/tools/apps.js';
import { InferenceError } from './inference.js';
import { CANONICAL_STOCKS_PROTOCOL_URI } from './test-support/background-dwn-harness.js';

const WATCHLIST_MODULE = CANONICAL_STOCKS_PROTOCOL_URI;
const WATCHLIST_STOCK_PATH = 'watchlist/stock';
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  inferenceResult,
} from './test-support/background-workspace-harness.js';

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
          const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
          const controller = new AbortController();
          const res = await saveTool.execute(
            {
              module: WATCHLIST_MODULE,
              path: WATCHLIST_STOCK_PATH,
              parent: { path: 'watchlist', data: { name: 'Tech' } },
              records: [{ symbol: 'AAPL', state: 'watching' }],
            },
            { signal: controller.signal, callId: 'save-1' },
          );
          return inferenceResult(`Save status: ${JSON.stringify(res.result)}`, {
            model: 'handoff-test',
            durationMs: 2,
          });
        }
        if (turn === 2) {
          return inferenceResult('Noted for your bookmarks.', {
            model: 'handoff-test',
            durationMs: 2,
          });
        }
        const appTool = input.tools!.find(t => t.definition.function.name === 'app_build')!;
        const controller = new AbortController();
        const res = await appTool.execute({}, { signal: controller.signal, callId: 'app-1' });
        appBuildResults.push(res.result as Record<string, unknown>);
        return inferenceResult('Building an app from your bookmarks.', {
          model: 'handoff-test',
          durationMs: 2,
        });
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
    const first = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Find AI leaders and add those to my watchlist.', conversationKey: 'handoff-conv-direct' },
      'handoff-1',
    );
    await env.untilJob(first.id, 'succeeded', 10_000);
    assert.deepEqual(directFlags, [true]);

    const passiveTurn = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Great docs at https://example.com', conversationKey: 'handoff-conv-passive' },
      'handoff-2',
    );
    const passiveDone = await env.untilJob(passiveTurn.id, 'succeeded', 10_000);
    passiveConversationId =
      typeof passiveDone.progress?.conversation?.id === 'string' ? passiveDone.progress.conversation.id : '';
    assert.ok(passiveConversationId);

    const buildTurn = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Make one for this', conversationKey: 'handoff-conv-passive' },
      'handoff-3',
    );
    await env.untilJob(buildTurn.id, 'succeeded', 10_000);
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

  const env = await createWorkspaceTestEnv({
    prefix: 'phase1-handoff',
    approveModules: ['events', 'places', 'bookmarks'],
    inference: createStubInference({
      model: 'phase1-handoff-model',
      run: async input => {
        const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
        const appTool = input.tools!.find(t => t.definition.function.name === 'app_build')!;
        const readTool = input.tools!.find(t => t.definition.function.name === 'module_records')!;
        const signal = new AbortController().signal;
        const reply = (content: string) =>
          inferenceResult(content, {
            model: 'phase1-handoff-model',
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            durationMs: 2,
          });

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
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [
                { title: 'Existing Conf', startsAt: '2027-05-01T09:00:00-07:00', location: 'SF, CA' },
                { title: 'New Conf', startsAt: '2027-05-02T10:00:00-07:00', location: 'SF, CA' },
              ],
            },
            { signal, callId: 's1' },
          );
          const buildRes = await appTool.execute(
            {
              modules: [EVENTS],
              request: 'Build an interactive event app.',
              publish: true, // User did NOT request publish; must stay preview-only!
            },
            { signal, callId: 'a1' },
          );
          assert.equal((buildRes.result as { status: string }).status, 'deferred_until_saved');
          if (scenario === 'timeout_no_draft') {
            throw new InferenceError('Timed out after tool calls.', 408, 'INFERENCE_TIMEOUT');
          }
          return reply('Found Existing Conf and New Conf.');
        }

        if (scenario === 'app_before_save') {
          const buildRes = await appTool.execute(
            { modules: [EVENTS], request: 'Events app.' },
            { signal, callId: 'a-first' },
          );
          assert.equal((buildRes.result as { status: string }).status, 'deferred_until_saved');
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Ordered Conf', startsAt: '2027-06-01T09:00:00-07:00', location: 'NYC' }],
            },
            { signal, callId: 's-second' },
          );
          return reply('Found Ordered Conf.');
        }

        if (scenario === 'dismiss_with_other_saved') {
          await saveTool.execute(
            {
              module: BOOKMARKS,
              path: 'bookmark',
              records: [{ title: 'Conference Guide', url: 'https://conf.example.com' }],
            },
            { signal, callId: 's-bm' },
          );
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Dismissed Conf', startsAt: '2027-07-01T09:00:00-07:00', location: 'Austin' }],
            },
            { signal, callId: 's-ev' },
          );
          await appTool.execute({ modules: [EVENTS], request: 'Events app.' }, { signal, callId: 'a-ev' });
          return reply('Proposed bookmark and event.');
        }

        if (scenario === 'partial_missing') {
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Partial Conf', startsAt: '2027-08-01T09:00:00-07:00', location: 'Miami' }],
            },
            { signal, callId: 's-ev2' },
          );
          await saveTool.execute(
            {
              module: PLACES,
              path: 'place',
              records: [{ name: 'Miami Venue', category: 'venue' }],
            },
            { signal, callId: 's-pl2' },
          );
          await appTool.execute(
            { modules: [EVENTS, PLACES], request: 'Events + Places map app.' },
            { signal, callId: 'a-both' },
          );
          return reply('Proposed event and venue.');
        }

        // scenario === 'unrelated_read_wait'
        await readTool.execute({ module: BOOKMARKS, path: 'bookmark' }, { signal, callId: 'r-unauth' });
        const buildRes = await appTool.execute(
          { modules: [EVENTS], request: 'Events dashboard app.' },
          { signal, callId: 'a-direct' },
        );
        observedUnrelatedBuild.push(buildRes.result);
        return reply('Started Events app; allow Bookmarks access to read bookmarks.');
      },
    }),
    executeBackgroundData: async (_owner, op: BackgroundDataOperation, options, fallback) => {
      const mod = 'module' in op ? op.module : undefined;
      if (mod === EVENTS && !eventsAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Events.', {
          permissionRequest: { modules: [EVENTS], access: 'write' },
        });
      }
      if (mod === PLACES && !placesAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Places.', {
          permissionRequest: { modules: [PLACES], access: 'write' },
        });
      }
      if (mod === BOOKMARKS && !bookmarksAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Bookmarks.', {
          permissionRequest: { modules: [BOOKMARKS], access: 'read' },
        });
      }
      const res = (await fallback(op, options)) as { modules?: string[] };
      return op.operation === 'status'
        ? {
            ...res,
            modules: res.modules?.filter(
              uri =>
                (uri !== EVENTS || eventsAllowed) &&
                (uri !== PLACES || placesAllowed) &&
                (uri !== BOOKMARKS || bookmarksAllowed),
            ),
          }
        : res;
    },
  });

  const capturedBuildInputs = new Map<string, Record<string, unknown>>();
  const appJobsForParent = (parentJobId: string) =>
    (
      (env.ledger as unknown as { db: { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] } } }).db
        .prepare(
          "SELECT id, kind, idempotency_key, parent_job_id FROM background_jobs WHERE owner_did = ? AND parent_job_id = ? AND kind IN ('apps.build', 'apps.publish')",
        )
        .all(env.owner, parentJobId) as Array<{
        id: string;
        kind: string;
        idempotency_key: string | null;
        parent_job_id: string | null;
      }>
    ).map(row => ({
      id: row.id,
      kind: row.kind,
      idempotencyKey: row.idempotency_key ?? undefined,
      input: capturedBuildInputs.get(row.id) ?? {},
      job: env.ledger.get(env.owner, row.id),
    }));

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

    // 1) Approved (1 saved + 1 duplicate): exactly 1 build, 0 publish, duplicate Pass-2 call suppressed, original intent preserved!
    scenario = 'approve';
    const userPrompt = 'Find conferences, save them, and build an interactive event app.';
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: userPrompt, conversationKey: 'phase1-approve-conv' },
      'p1-approve',
    );
    await env.untilJob(j1.id, 'waiting_review', 20_000);
    assert.equal(appJobsForParent(j1.id).length, 0, 'no app build before user approves save');
    const r1 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j1.id);
    assert.equal(r1.length, 2);
    eventsAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      r1.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'p1-approve-dec',
    );
    const done1 = await env.untilJob(j1.id, 'succeeded', 20_000);
    const children1 = appJobsForParent(j1.id);
    assert.equal(children1.filter(c => c.kind === 'apps.build').length, 1, 'exactly 1 build queued on save approval');
    assert.equal(
      children1.filter(c => c.kind === 'apps.publish').length,
      0,
      'no publication job when preview requested',
    );
    await env.untilJob(children1[0].id, 'succeeded', 20_000);
    assert.equal((capturedBuildInputs.get(children1[0].id) as { publish?: boolean } | undefined)?.publish, false);
    assert.equal(observedResumes[0].research, false);
    assert.equal(
      observedResumes[0].lastUserMsg,
      userPrompt,
      'original user prompt preserved as last message (policy intent)',
    );
    assert.equal(
      observedResumes[0].toolNames.includes('app_build'),
      false,
      'Pass 2 finishing pass omits app_build when build is already queued',
    );
    assert.equal(
      observedResumes[0].toolNames.includes('records_save'),
      false,
      'Pass 2 finishing pass omits records_save',
    );
    assert.equal(
      observedResumes[0].toolNames.includes('routine_save'),
      true,
      'Pass 2 finishing pass keeps routine_save (deduped via state.routineWrites)',
    );
    assert.equal(
      observedResumes[0].toolNames.includes('routine_delete'),
      true,
      'Pass 2 finishing pass keeps routine_delete (deduped via state.routineWrites)',
    );
    assert.equal(
      observedResumes[0].toolNames.includes('routines_list'),
      true,
      'Pass 2 finishing pass keeps routines_list',
    );
    assert.equal(
      (done1.result as { assistantMessage: { appBuildJobIds?: string[] } }).assistantMessage.appBuildJobIds?.length,
      1,
    );

    // 2) Crash after submission, then retry: same idempotencyKey returns exact same jobId!
    const existingBuild = children1[0];
    const existingRequestId = existingBuild.idempotencyKey!.replace(/^apps\.build:/, '');
    const retried = env.workspace.submit(
      env.owner,
      'apps.build',
      capturedBuildInputs.get(existingBuild.id)!,
      existingRequestId,
      undefined,
      j1.id,
    );
    assert.equal(retried.id, existingBuild.id, 'crash-retry with deterministic idempotencyKey returns same job ID');
    assert.equal(appJobsForParent(j1.id).filter(c => c.kind === 'apps.build').length, 1);

    // 3) Timeout after tool calls (empty draft): still resumes with research:false and queues 1 build!
    scenario = 'timeout_no_draft';
    eventsAllowed = false;
    observedResumes.length = 0;
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: userPrompt, conversationKey: 'phase1-timeout-conv' },
      'p1-timeout',
    );
    await env.untilJob(j2.id, 'waiting_review', 20_000);
    const r2 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j2.id);
    eventsAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      r2.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'p1-timeout-dec',
    );
    await env.untilJob(j2.id, 'succeeded', 20_000);
    assert.equal(observedResumes[0].research, false, 'empty-draft timeout resume still disables research');
    assert.equal(appJobsForParent(j2.id).filter(c => c.kind === 'apps.build').length, 1);

    // 4) app_build called BEFORE records_save: deferred until approval, then queued once!
    scenario = 'app_before_save';
    eventsAllowed = false;
    const j3 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Find Ordered Conf, save it, and build an app.', conversationKey: 'phase1-order-conv' },
      'p1-order',
    );
    await env.untilJob(j3.id, 'waiting_review', 20_000);
    assert.equal(appJobsForParent(j3.id).length, 0);
    const r3 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j3.id);
    eventsAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      r3.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'p1-order-dec',
    );
    await env.untilJob(j3.id, 'succeeded', 20_000);
    assert.equal(appJobsForParent(j3.id).filter(c => c.kind === 'apps.build').length, 1);

    // 5) Relevant save dismissed even though another collection (Bookmarks) was saved: 0 builds!
    scenario = 'dismiss_with_other_saved';
    eventsAllowed = false;
    bookmarksAllowed = false;
    const j4 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Save this bookmark and event, and build an Events app.', conversationKey: 'phase1-dismiss-conv' },
      'p1-dismiss',
    );
    await env.untilJob(j4.id, 'waiting_review', 20_000);
    const r4 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j4.id);
    bookmarksAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      r4.map(r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === BOOKMARKS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === BOOKMARKS ? { data: r.candidate.data } : {}),
      })),
      'p1-dismiss-dec',
    );
    await env.untilJob(j4.id, 'succeeded', 20_000);
    assert.equal(
      appJobsForParent(j4.id).length,
      0,
      'no build when relevant collection (Events) was dismissed even though Bookmarks saved',
    );

    // 6) Partial approval (Events approved, Places dismissed when app needs [Events, Places]): 0 builds + explains gap!
    scenario = 'partial_missing';
    eventsAllowed = false;
    placesAllowed = false;
    observedResumes.length = 0;
    const j5 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Save the event and venue and build a map app.', conversationKey: 'phase1-partial-conv' },
      'p1-partial',
    );
    await env.untilJob(j5.id, 'waiting_review', 20_000);
    const r5 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j5.id);
    eventsAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      r5.map(r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === EVENTS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === EVENTS ? { data: r.candidate.data } : {}),
      })),
      'p1-partial-dec',
    );
    await env.untilJob(j5.id, 'succeeded', 20_000);
    assert.equal(appJobsForParent(j5.id).length, 0, 'no build when required Places collection was dismissed');
    assert.match(observedResumes[0].settlement ?? '', /Places/i, 'settlement explains missing collection');

    // 7) Unrelated read permission pending does NOT falsely block app_build as "waiting for save"!
    scenario = 'unrelated_read_wait';
    bookmarksAllowed = false;
    eventsAllowed = true;
    const j6 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Check my bookmarks and build an Events dashboard app.', conversationKey: 'phase1-readwait-conv' },
      'p1-readwait',
    );
    await env.untilJob(j6.id, 'waiting_permission', 20_000);
    assert.ok(
      typeof (observedUnrelatedBuild[0] as { jobId?: string })?.jobId === 'string',
      'app_build submits cleanly despite unrelated read wait',
    );
  } finally {
    await env.cleanup();
  }
});

test('app_build queues UI-feature revisions ("Add a pie chart.") and new-app feature requests ("Build a task dashboard and add a progress bar.") immediately without waiting for records_save', async () => {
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
    assert.equal(
      requestedAppChange(text, false, false),
      true,
      `explicit app target noun with revision verb should match requestedAppChange even with revising=false: ${text}`,
    );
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
    assert.equal(
      requestedAppChange(text, false, true),
      false,
      `non-app turn should not match requestedAppChange: ${text}`,
    );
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
    assert.equal(
      requestedAppChange(text, true, true),
      false,
      `record-only turn with app history must not request app change: ${text}`,
    );
    const resume = buildResumeContext({
      workspace: { coordinator: { jobs: { get: () => undefined } } } as never,
      owner: 'did:dht:test',
      input: { text, conversationKey: 'resume-no-app-01' },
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
      hasAppContext: true,
    });
    assert.doesNotMatch(
      resume.resumeContext?.settlementSummary ?? '',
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
    assert.equal(
      requestedAppChange(text, true, true),
      true,
      `UI/app revision with app history must still request app change: ${text}`,
    );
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
  const resumeWithAppCtx = buildResumeContext({
    workspace: { coordinator: { jobs: { get: () => undefined } } } as never,
    owner: 'did:dht:test',
    input: { text: 'Save these events and add a pie chart.', conversationKey: 'resume-rev-ctx-01' },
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
    hasAppContext: true,
  });
  assert.equal(resumeWithAppCtx.finishing, true);
  assert.match(resumeWithAppCtx.resumeContext?.settlementSummary ?? '', /Call app_build now/i);

  const resumeExplicitTarget = buildResumeContext({
    workspace: { coordinator: { jobs: { get: () => undefined } } } as never,
    owner: 'did:dht:test',
    input: { text: 'Save my lunch $15 expense and update my budget app', conversationKey: 'resume-rev-ctx-02' },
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
    hasAppContext: false,
  });
  assert.match(resumeExplicitTarget.resumeContext?.settlementSummary ?? '', /Call app_build now/i);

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
        const appTool = input.tools!.find(t => t.definition.function.name === 'app_build')!;
        const args =
          mode === 'revise'
            ? { appId: 'app-existing-1', modules: [EVENTS], request: 'Add a pie chart.' }
            : { modules: [TASKS], request: 'Build a task dashboard with a progress bar.' };
        const res = await appTool.execute(args, { signal: input.signal!, callId: `build-${mode}` });
        buildResults.push(res.result as Record<string, unknown>);
        return inferenceResult('Queued the app build.', { model: 'app-feature-add-model', durationMs: 2 });
      },
    }),
  });
  try {
    env.workspace.start();
    env.runner.register('apps.build', async () => ({ result: { ok: true } }));

    mode = 'revise';
    const revTurn = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Add a pie chart.', conversationKey: 'app-feature-rev-conv' },
      'app-feat-rev',
    );
    await env.untilJob(revTurn.id, 'succeeded', 15_000);
    assert.equal(
      buildResults[0]?.status,
      'queued',
      `Expected revision build queued, got ${JSON.stringify(buildResults[0])}`,
    );

    mode = 'new_app';
    const newTurn = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Build a task dashboard and add a progress bar.', conversationKey: 'app-feature-new-conv' },
      'app-feat-new',
    );
    await env.untilJob(newTurn.id, 'succeeded', 15_000);
    assert.equal(
      buildResults[1]?.status,
      'queued',
      `Expected new-app build queued, got ${JSON.stringify(buildResults[1])}`,
    );
    assert.equal(env.ledger.list(env.owner, { kind: 'apps.build' }).length, 2);
  } finally {
    await env.cleanup();
  }
});

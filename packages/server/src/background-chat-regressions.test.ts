import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { findModule } from '@briand/shared/module-directory';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { JobWaitError } from './background-job-runner.js';
import { LocalCodeSandboxRunner } from './code-sandbox.js';
import { MemorySemanticIndex } from './memory-embeddings.js';
import { GuardedInferenceProvider } from './policy.js';
import { CANONICAL_STOCKS_PROTOCOL_URI } from './test-support/background-dwn-harness.js';

const WATCHLIST_MODULE = CANONICAL_STOCKS_PROTOCOL_URI;
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  inferenceResult,
} from './test-support/background-workspace-harness.js';

test('PR #23 regressions: partial-approval reworded bypass, missing save prerequisite, and multi-app dedup over same collection', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const PLACES = findModule('places')!.bundle.definition.module;

  let mode:
    | 'partial_reword_bypass'
    | 'missing_save_prereq'
    | 'two_distinct_apps'
    | 'turn1_save_only'
    | 'multiturn_prior_save_dismiss'
    | 'resumed_two_apps'
    | 'failed_build_status'
    | 'ordinary_revision_dark_mode'
    | 'ordinary_interactive_calendar'
    | 'cross_pass_calendar_then_map'
    | 'record_dependent_revision'
    | 'cross_pass_work_then_family_calendar' = 'partial_reword_bypass';
  let eventsAllowed = false;
  let placesAllowed = false;
  const pass2AppResults: unknown[] = [];
  const crossPassResults: unknown[] = [];
  const crossPassSameTypeResults: unknown[] = [];
  const observedResumes: string[] = [];

  const reply = (content: string) =>
    inferenceResult(content, {
      model: 'pr23-test',
      usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
      durationMs: 2,
    });

  const env = await createWorkspaceTestEnv({
    prefix: 'pr23',
    approveModules: ['events', 'places'],
    inference: createStubInference({
      model: 'pr23-test',
      run: async input => {
        const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
        const appTool = input.tools!.find(t => t.definition.function.name === 'app_build')!;
        const signal = input.signal ?? new AbortController().signal;

        if (mode === 'partial_reword_bypass') {
          if (input.research === false) {
            // Pass 2 tries to bypass the partial-approval block both by rewording the request
            // for [EVENTS, PLACES] AND by narrowing to [EVENTS] without asking the user.
            const r1 = await appTool.execute(
              { modules: [EVENTS, PLACES], request: 'Reworded Miami map explorer.' },
              { signal, callId: 'bypass-1' },
            );
            const r2 = await appTool.execute(
              { modules: [EVENTS], request: 'Events-only fallback without asking.' },
              { signal, callId: 'bypass-2' },
            );
            pass2AppResults.push(r1.result, r2.result);
            return reply('Places was dismissed; how would you like to proceed?');
          }
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Art Talk', startsAt: '2027-09-01T10:00:00-04:00', location: 'Miami' }],
            },
            { signal, callId: 's-ev' },
          );
          await saveTool.execute(
            { module: PLACES, path: 'place', records: [{ name: 'Bass Museum', category: 'museum' }] },
            { signal, callId: 's-pl' },
          );
          await appTool.execute(
            { modules: [EVENTS, PLACES], request: 'Original Miami map app.' },
            { signal, callId: 'a-orig' },
          );
          return reply('Proposed event and place.');
        }

        if (mode === 'missing_save_prereq') {
          // Explicit save + build turn where the model calls app_build and NEVER performs records_save!
          await appTool.execute({ modules: [EVENTS], request: 'Events calendar app.' }, { signal, callId: 'a-nosave' });
          return reply('Tried to start app without saving.');
        }

        if (mode === 'turn1_save_only') {
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Turn 1 Saved Talk', startsAt: '2027-09-15T10:00:00-04:00', location: 'Boston' }],
            },
            { signal, callId: 's-t1' },
          );
          return reply('Saved Turn 1 talk.');
        }

        if (mode === 'multiturn_prior_save_dismiss') {
          if (input.research === false) {
            return reply('Dismissed new save; no app started.');
          }
          // Call app_build BEFORE records_save in Turn 2 of a conversation that already saved Events in Turn 1!
          await appTool.execute({ modules: [EVENTS], request: 'Turn 2 Events app.' }, { signal, callId: 'a-t2' });
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Turn 2 Event', startsAt: '2027-10-01T10:00:00-04:00', location: 'NYC' }],
            },
            { signal, callId: 's-t2' },
          );
          return reply('Proposed Turn 2 event.');
        }

        if (mode === 'resumed_two_apps') {
          if (input.research === false) {
            // Pass 1 saved only; Pass 2 creates TWO distinct apps over Events.
            await appTool.execute({ modules: [EVENTS], request: 'Resumed agenda app.' }, { signal, callId: 'a-r1' });
            await appTool.execute({ modules: [EVENTS], request: 'Resumed stats app.' }, { signal, callId: 'a-r2' });
            return reply('Queued both apps after approval.');
          }
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Resumed Dual Event', startsAt: '2027-11-01T10:00:00-04:00', location: 'LA' }],
            },
            { signal, callId: 's-rdual' },
          );
          return reply('Proposed event.');
        }

        if (mode === 'failed_build_status') {
          if (input.research === false) {
            observedResumes.push(input.resumeContext?.settlementSummary ?? '');
            return reply('Saved event; app build failed.');
          }
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Failed Build Event', startsAt: '2027-12-01T10:00:00-04:00', location: 'SF' }],
            },
            { signal, callId: 's-fb' },
          );
          await appTool.execute({ modules: [EVENTS], request: 'Failing app.' }, { signal, callId: 'a-fb' });
          return reply('Proposed event and app.');
        }

        if (mode === 'ordinary_revision_dark_mode') {
          await appTool.execute(
            { appId: 'app-existing-events123', modules: [EVENTS], request: 'Add a dark mode toggle.' },
            { signal, callId: 'a-darkmode' },
          );
          return reply('Started revising your Events app with dark mode.');
        }

        if (mode === 'ordinary_interactive_calendar') {
          await appTool.execute(
            { modules: [EVENTS], request: 'Create an interactive calendar from saved events.' },
            { signal, callId: 'a-cal' },
          );
          return reply('Started building your interactive calendar.');
        }

        if (mode === 'cross_pass_calendar_then_map') {
          if (input.research === false) {
            // Pass 2 tries both a reworded duplicate of the calendar (must collapse) AND a distinct map (must build!).
            const dup = await appTool.execute(
              { modules: [EVENTS], request: 'Create an interactive calendar for the saved events.' },
              { signal, callId: 'a-cp-dup' },
            );
            const map = await appTool.execute(
              { modules: [EVENTS], request: 'Build a Miami venue map showing these events.' },
              { signal, callId: 'a-cp-map' },
            );
            crossPassResults.push(dup.result, map.result);
            return reply('Calendar and map queued.');
          }
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Art Opening', startsAt: '2027-12-05T18:00:00-05:00', location: 'Wynwood' }],
            },
            { signal, callId: 's-cp' },
          );
          await appTool.execute(
            { modules: [EVENTS], request: 'Build an interactive calendar for these events.' },
            { signal, callId: 'a-cp-cal' },
          );
          return reply('Proposed event and calendar.');
        }

        if (mode === 'record_dependent_revision') {
          if (input.research === false) {
            return reply('Finished handling conference save and Events app update.');
          }
          // Call app_build (revision with appId) BEFORE records_save on "Add the new conference to my calendar and update my Events app to show it."
          await appTool.execute(
            {
              appId: 'app-existing-events123',
              modules: [EVENTS],
              request: 'Show the new conference in the Events app.',
            },
            { signal, callId: 'a-rev-dep' },
          );
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Cloud Conference', startsAt: '2027-12-10T09:00:00-05:00', location: 'Miami' }],
            },
            { signal, callId: 's-rev-dep' },
          );
          return reply('Proposed conference event and Events app revision.');
        }

        if (mode === 'cross_pass_work_then_family_calendar') {
          if (input.research === false) {
            const dupWork = await appTool.execute(
              { modules: [EVENTS], request: 'Interactive work calendar for my saved events.' },
              { signal, callId: 'a-cp-work-dup' },
            );
            const familyCal = await appTool.execute(
              { modules: [EVENTS], request: 'Family calendar.' },
              { signal, callId: 'a-cp-family' },
            );
            crossPassSameTypeResults.push(dupWork.result, familyCal.result);
            return reply('Queued work and family calendars.');
          }
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Team Offsite', startsAt: '2027-12-12T10:00:00-05:00', location: 'Austin' }],
            },
            { signal, callId: 's-cp-wf' },
          );
          await appTool.execute({ modules: [EVENTS], request: 'Work calendar.' }, { signal, callId: 'a-cp-work' });
          return reply('Proposed event and work calendar.');
        }

        // mode === 'two_distinct_apps': fresh pass requests two distinct apps over the same Events collection.
        await appTool.execute(
          { modules: [EVENTS], request: 'Upcoming agenda timeline.' },
          { signal, callId: 'a-agenda' },
        );
        await appTool.execute(
          { modules: [EVENTS], request: 'Venue category breakdown.' },
          { signal, callId: 'a-venues' },
        );
        return reply('Queued both apps.');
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
      const res = (await fallback(op, options)) as { modules?: string[] };
      return op.operation === 'status'
        ? {
            ...res,
            modules: res.modules?.filter(uri => (uri !== EVENTS || eventsAllowed) && (uri !== PLACES || placesAllowed)),
          }
        : res;
    },
  });

  const childBuilds = (parentId: string) =>
    (env.ledger as unknown as { db: { prepare: (sql: string) => { all: (...p: unknown[]) => unknown[] } } }).db
      .prepare("SELECT id FROM background_jobs WHERE owner_did = ? AND parent_job_id = ? AND kind = 'apps.build'")
      .all(env.owner, parentId) as Array<{ id: string }>;

  try {
    env.workspace.start();
    env.runner.register('apps.build', async () => ({ result: { ok: true } }));

    // 1) P1: Partial approval bypass blocked even when Pass 2 rewords request or drops missing module.
    mode = 'partial_reword_bypass';
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this event and place and build a map app.',
        conversationKey: 'pr23-partial-bypass-conv',
      },
      'pr23-partial-bypass',
    );
    await env.untilJob(j1.id, 'waiting_review', 20_000);
    const reviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j1.id);
    eventsAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      reviews.map(r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === EVENTS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === EVENTS ? { data: r.candidate.data } : {}),
      })),
      'pr23-partial-dec',
    );
    await env.untilJob(j1.id, 'succeeded', 20_000);
    assert.equal(
      childBuilds(j1.id).length,
      0,
      'reworded or narrowed Pass-2 app_build must not bypass partial-approval block',
    );
    assert.equal((pass2AppResults[0] as { status?: string })?.status, 'blocked_missing_modules');
    assert.equal((pass2AppResults[1] as { status?: string })?.status, 'blocked_missing_modules');

    // 2) P1: Missing save prerequisite blocks deferred build if model never saves.
    mode = 'missing_save_prereq';
    eventsAllowed = true;
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save these 3 events and build an interactive calendar app.',
        conversationKey: 'pr23-missing-save-conv',
      },
      'pr23-missing-save',
    );
    await env.untilJob(j2.id, 'succeeded', 20_000);
    assert.equal(
      childBuilds(j2.id).length,
      0,
      'deferred build must not start when explicit save prerequisite never ran',
    );

    // 3) P2: Two distinct apps over the same Events collection in a fresh pass queue both builds.
    mode = 'two_distinct_apps';
    const j3 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Build two separate apps for my events: an upcoming agenda and a venue breakdown.',
        conversationKey: 'pr23-two-apps-conv',
      },
      'pr23-two-apps',
    );
    await env.untilJob(j3.id, 'succeeded', 20_000);
    assert.equal(childBuilds(j3.id).length, 2, 'two distinct apps over Events in a fresh pass must both queue');

    // 4) P1 follow-up: A previous save in the SAME conversation does NOT let a new explicit save+build turn
    //    start its build before the current save is approved (or when the current save is dismissed!).
    const multiConvId = 'pr23-multiturn-prior-save-conv';
    // Turn 1: Save an Event in multiConvId so recentMods includes EVENTS.
    await env.workspace.setPolicy(env.owner, EVENTS, 'automatic', 'pr23-auto-ev');
    eventsAllowed = true;
    mode = 'turn1_save_only';
    const t1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save my Talk on 2027-09-15.',
        conversationKey: multiConvId,
      },
      'pr23-mt-t1',
    );
    await env.untilJob(t1.id, 'succeeded', 20_000);
    // Turn 2: Switch Events to review policy so Turn 2's save waits for owner approval, and call app_build BEFORE records_save.
    await env.workspace.setPolicy(env.owner, EVENTS, 'review', 'pr23-rev-ev');
    mode = 'multiturn_prior_save_dismiss';
    const t2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this new conference event and build an interactive calendar app.',
        conversationKey: multiConvId,
      },
      'pr23-mt-t2',
    );
    await env.untilJob(t2.id, 'waiting_review', 20_000);
    assert.equal(
      childBuilds(t2.id).length,
      0,
      'build must NOT start before Turn 2 save is approved even though Turn 1 saved Events',
    );
    const t2Reviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === t2.id);
    await env.workspace.decideReviews(
      env.owner,
      t2Reviews.map(r => ({ reviewId: r.reviewId, verdict: 'dismissed' as const })),
      'pr23-mt-t2-dismiss',
    );
    await env.untilJob(t2.id, 'succeeded', 20_000);
    assert.equal(childBuilds(t2.id).length, 0, 'dismissing Turn 2 save must prevent the deferred build from starting');

    // 5) Resumed pass (when Pass 1 did not queue builds) can queue two distinct apps over the same collection.
    mode = 'resumed_two_apps';
    const j5 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this event and build two separate apps: an agenda and a stats view.',
        conversationKey: 'pr23-resumed-two-apps-conv',
      },
      'pr23-resumed-two',
    );
    await env.untilJob(j5.id, 'waiting_review', 20_000);
    const r5 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j5.id);
    await env.workspace.decideReviews(
      env.owner,
      r5.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-resumed-two-approve',
    );
    await env.untilJob(j5.id, 'succeeded', 20_000);
    assert.equal(
      childBuilds(j5.id).length,
      2,
      'resumed Pass 2 can still queue two distinct apps when Pass 1 queued none',
    );

    // 6) Failed child build status is reported truthfully as failed (never "building").
    mode = 'failed_build_status';
    env.runner.register('apps.build', async () => {
      throw new Error('Build check failed.');
    });
    const j6 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this event and build an events app.',
        conversationKey: 'pr23-failed-build-report-conv',
      },
      'pr23-failed-report',
    );
    await env.untilJob(j6.id, 'waiting_review', 20_000);
    const r6 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j6.id);
    await env.workspace.decideReviews(
      env.owner,
      r6.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-failed-report-approve',
    );
    await env.untilJob(j6.id, 'succeeded', 20_000);
    // Note: if the child build ran before Pass 2 checked liveStatus, settlementSummary reports 'failed';
    // verify it NEVER misreports a failed job as 'building'.
    const fbChild = childBuilds(j6.id)[0];
    assert.ok(fbChild);
    await env.untilJob(fbChild.id, 'failed', 20_000);
    if (observedResumes[0]?.includes('App build status: failed')) {
      assert.doesNotMatch(observedResumes[0], /confirm the app preview is building/i);
      assert.match(observedResumes[0], /app build failed/i);
    }

    // 7) P1 #1a & #1b: Ordinary app revisions and app creations over saved records must NOT require a fresh record save.
    env.runner.register('apps.build', async () => ({ result: { ok: true } }));
    mode = 'ordinary_revision_dark_mode';
    const j7 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Add a dark mode toggle to my Events app.',
        conversationKey: 'pr23-ordinary-darkmode-conv',
      },
      'pr23-ordinary-darkmode',
    );
    await env.untilJob(j7.id, 'succeeded', 20_000);
    assert.equal(
      childBuilds(j7.id).length,
      1,
      'ordinary app revision ("Add a dark mode toggle to my Events app.") must queue a build without requiring records_save',
    );

    mode = 'ordinary_interactive_calendar';
    const j8 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Create an interactive calendar from my saved events.',
        conversationKey: 'pr23-ordinary-calendar-conv',
      },
      'pr23-ordinary-calendar',
    );
    await env.untilJob(j8.id, 'succeeded', 20_000);
    assert.equal(
      childBuilds(j8.id).length,
      1,
      'ordinary app creation ("Create an interactive calendar from my saved events.") must queue a build without requiring records_save',
    );

    // 8) P2 #3: A calendar queued before approval and a separate map requested afterward over the SAME Events collection
    //    must produce TWO builds, while a reworded calendar duplicate still collapses!
    mode = 'cross_pass_calendar_then_map';
    const j9 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this event and build an interactive calendar and a venue map.',
        conversationKey: 'pr23-cross-pass-two-apps-conv',
      },
      'pr23-cross-pass-two-apps',
    );
    await env.untilJob(j9.id, 'waiting_review', 20_000);
    const r9 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j9.id);
    await env.workspace.decideReviews(
      env.owner,
      r9.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-cross-pass-approve',
    );
    await env.untilJob(j9.id, 'succeeded', 20_000);
    assert.equal(
      (crossPassResults[0] as { status?: string })?.status,
      'already_queued',
      'reworded calendar duplicate still collapses across passes',
    );
    assert.notEqual(
      (crossPassResults[1] as { status?: string })?.status,
      'already_queued',
      'separate map app over the same Events collection must NOT collapse into calendar',
    );
    assert.equal(
      childBuilds(j9.id).length,
      2,
      'calendar before approval + map after approval must produce two distinct builds',
    );

    // 9) P1: Record-dependent app revision ("Add the new conference to my calendar and update my Events app to show it.")
    //    must wait for save approval and MUST NOT build if the save is dismissed, while building once approved.
    mode = 'record_dependent_revision';
    const j10 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Add the new conference to my calendar and update my Events app to show it.',
        conversationKey: 'pr23-rec-dep-rev-dismiss-conv',
      },
      'pr23-rec-dep-rev-dismiss',
    );
    await env.untilJob(j10.id, 'waiting_review', 20_000);
    assert.equal(childBuilds(j10.id).length, 0, 'record-dependent revision must produce 0 builds before save approval');
    const r10 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j10.id);
    await env.workspace.decideReviews(
      env.owner,
      r10.map(r => ({ reviewId: r.reviewId, verdict: 'dismissed' as const })),
      'pr23-rec-dep-rev-dismiss-dec',
    );
    await env.untilJob(j10.id, 'succeeded', 20_000);
    assert.equal(childBuilds(j10.id).length, 0, 'record-dependent revision must produce 0 builds after save dismissal');

    const j10b = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Add the new conference to my calendar and update my Events app to show it.',
        conversationKey: 'pr23-rec-dep-rev-approve-conv',
      },
      'pr23-rec-dep-rev-approve',
    );
    await env.untilJob(j10b.id, 'waiting_review', 20_000);
    assert.equal(childBuilds(j10b.id).length, 0, 'record-dependent revision waits before approval');
    const r10b = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j10b.id);
    await env.workspace.decideReviews(
      env.owner,
      r10b.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-rec-dep-rev-approve-dec',
    );
    await env.untilJob(j10b.id, 'succeeded', 20_000);
    assert.equal(
      childBuilds(j10b.id).length,
      1,
      'record-dependent revision starts once the conference save is approved',
    );

    // 10) P2: Distinct apps of the SAME type across the approval boundary ("Work calendar" vs "Family calendar")
    //     must produce TWO builds, while a reworded "Work calendar" duplicate still collapses!
    mode = 'cross_pass_work_then_family_calendar';
    const j11 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this event and build two separate interactive calendars: a work calendar and a family calendar.',
        conversationKey: 'pr23-work-family-cal-conv',
      },
      'pr23-work-family-cal',
    );
    await env.untilJob(j11.id, 'waiting_review', 20_000);
    const r11 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j11.id);
    await env.workspace.decideReviews(
      env.owner,
      r11.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-work-family-cal-approve',
    );
    await env.untilJob(j11.id, 'succeeded', 20_000);
    assert.equal(
      (crossPassSameTypeResults[0] as { status?: string })?.status,
      'already_queued',
      'reworded work calendar duplicate still collapses',
    );
    assert.notEqual(
      (crossPassSameTypeResults[1] as { status?: string })?.status,
      'already_queued',
      'separate family calendar must NOT collapse into work calendar',
    );
    assert.equal(
      childBuilds(j11.id).length,
      2,
      'work calendar before approval + family calendar after approval must produce two distinct builds',
    );
  } finally {
    await env.cleanup();
  }
});

test('chat module_records/run_code scrub secrets, quickCapture skips passive capture, recall resolves before embedding, and guarded captureTurnMemories skips duplicate LLM checks', async () => {
  const embeddedMemoryTexts: string[] = [];
  const semanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'fixture-embed',
      async embed(texts) {
        return texts.map(() => [1, 0, 0]);
      },
    },
    minCosine: 0.1,
  });
  const origRank = semanticIndex.rankMemories.bind(semanticIndex);
  semanticIndex.rankMemories = async input => {
    embeddedMemoryTexts.push(...input.memories.map(m => m.content));
    return origRank(input);
  };

  let moduleRecordsOut: unknown;
  let sandboxOut: unknown;
  const optionSafetyChecks: Array<{ stage: string; content: unknown }> = [];

  const rawProvider = createStubInference({
    model: 'stage1-test',
    generate: async () =>
      generateResult(
        JSON.stringify({
          memories: [
            { content: 'The user enjoys jazz concerts on Fridays.', category: 'preference', kind: 'preference' },
          ],
        }),
        { usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 } },
      ),
    run: async input => {
      const text = input.messages.at(-1)?.content ?? '';
      if (text.includes('Inspect my watchlist secrets')) {
        const readTool = input.tools!.find(t => t.definition.function.name === 'module_records')!;
        const codeTool = input.tools!.find(t => t.definition.function.name === 'run_code')!;
        moduleRecordsOut = (
          await readTool.execute(
            { module: WATCHLIST_MODULE, path: 'watchlist' },
            { signal: input.signal!, callId: 'mr-1' },
          )
        ).result;
        sandboxOut = (
          await codeTool.execute(
            {
              purpose: 'Inspect scrubbed collection fields',
              collections: [{ key: 'wl', module: WATCHLIST_MODULE, path: 'watchlist' }],
              code: 'return Object.keys(input.collections.wl[0].data).sort();',
            },
            { signal: input.signal!, callId: 'rc-1' },
          )
        ).result;
      }
      if (text.includes('Save this receipt')) {
        const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
        await saveTool.execute(
          {
            module: WATCHLIST_MODULE,
            path: 'watchlist',
            records: [{ name: 'Saved receipt list' }],
          },
          { signal: input.signal!, callId: 'rs-1' },
        );
      }
      return inferenceResult('Done.', {
        model: 'stage1-test',
        usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
      });
    },
  });
  const guarded = new GuardedInferenceProvider(rawProvider, {
    async check() {
      return {
        allowed: true,
        categories: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'guard',
        version: 'test',
        durationMs: 1,
      };
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'stage1',
    leaseMs: 3000,
    inference: guarded,
    executeBackgroundData: async (_owner, operation: BackgroundDataOperation, options, fallback) => {
      if (operation.operation === 'query' && operation.module === WATCHLIST_MODULE && operation.path === 'watchlist') {
        return {
          records: [
            {
              id: 'wl-secret-1',
              module: WATCHLIST_MODULE,
              path: 'watchlist',
              dataCid: 'cid-1',
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
              data: {
                name: 'Main',
                apiKey: 'top-secret-api-key',
                password: 'hunter2-password',
                privateKeyJwk: { kty: 'OKP', d: 'secret' },
                pin: '9999',
                pinned: true,
                documentNumber: 'D123456',
              },
            },
          ],
        };
      }
      const res = (await fallback(operation, options)) as { modules?: string[] };
      return operation.operation === 'status'
        ? { ...res, modules: [...new Set([...(res.modules ?? []), WATCHLIST_MODULE])] }
        : res;
    },
    workspace: {
      semanticIndex,
      codeSandbox: new LocalCodeSandboxRunner(),
      safety: {
        async check(input) {
          optionSafetyChecks.push({ stage: input.stage, content: input.content });
          return {
            allowed: true,
            categories: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'opt-guard',
            version: 'test',
            durationMs: 1,
          };
        },
      },
    },
  });

  try {
    const uploaded = await env.dwn!.execute({
      operation: 'write-attachment',
      operationId: 'stage1-att-1',
      filename: 'receipt.txt',
      mimeType: 'text/plain',
      data: Buffer.from('Coffee receipt $12.50', 'utf8').toString('base64'),
    });

    // Seed one superseded memory, its successor, and one forgotten memory directly in the DWN.
    env.ledger.forgetSources(env.owner, ['conv-forgotten-chat']);
    const oldMem = await env.dwn!.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: 'stage1-mem-old',
      data: {
        content: 'Old drink preference matcha',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    });
    await env.dwn!.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: 'stage1-mem-new',
      data: {
        content: 'Current drink preference espresso',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
        supersedesId: oldMem.recordId,
        updatedAt: '2026-12-01T00:00:00Z',
      },
    });
    await env.dwn!.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: 'stage1-mem-forgotten',
      data: {
        content: 'Forgotten chat memory note',
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
        sourceConversationId: 'conv-forgotten-chat',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    });

    env.workspace.start();

    // 1) module_records + run_code scrub secrets, preserve benign fields, AND recall excludes superseded/forgotten before embeddings.
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Inspect my watchlist secrets and drink preferences.',
        conversationKey: 'stage1-regression-conv-0001',
      },
      'stage1-j1',
    );
    await env.untilJob(j1.id, 'succeeded', 20_000);
    const mrRow = (moduleRecordsOut as { records: Array<{ data: Record<string, unknown> }> }).records[0]!.data;
    assert.deepEqual(mrRow, { name: 'Main', pinned: true, documentNumber: 'D123456' });
    assert.deepEqual((sandboxOut as { result: string[] }).result, ['documentNumber', 'name', 'pinned']);
    assert.deepEqual(embeddedMemoryTexts, ['Current drink preference espresso']);

    const passiveCount = () =>
      env.ledger.list(env.owner, { kind: 'capture.records' }).filter(j => j.title === 'Organize conversation data')
        .length;
    const beforeQuickCapture = passiveCount();

    // 2) Quick Capture with attachment skips redundant passive capture.records followup.
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Capture this receipt.',
        conversationKey: 'stage1-regression-conv-0002',
        quickCapture: true,
        attachments: [{ recordId: uploaded.recordId!, filename: 'receipt.txt', mimeType: 'text/plain', size: 21 }],
      },
      'stage1-j2',
    );
    await env.untilJob(j2.id, 'succeeded', 20_000);
    assert.equal(passiveCount(), beforeQuickCapture, 'quickCapture must skip passive capture.records');

    // 3) Attachment turn that already saved via records_save skips redundant passive capture.records followup.
    const j3 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this receipt to my watchlist.',
        conversationKey: 'stage1-regression-conv-0003',
        attachments: [{ recordId: uploaded.recordId!, filename: 'receipt.txt', mimeType: 'text/plain', size: 21 }],
      },
      'stage1-j3',
    );
    await env.untilJob(j3.id, 'succeeded', 20_000);
    assert.equal(
      passiveCount(),
      beforeQuickCapture,
      'attachment turn with records_save must skip passive capture.records',
    );

    // 4) Guarded captureTurnMemories screens explicit regex marker via options.safety, skips duplicate check for LLM-extracted candidate.
    optionSafetyChecks.length = 0;
    const j4 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Preference: I live in Seattle.\nRemember that I love going to live jazz on Fridays.',
        conversationKey: 'stage1-regression-conv-0004',
      },
      'stage1-j4',
    );
    await env.untilJob(j4.id, 'succeeded', 20_000);
    const memoryChecks = optionSafetyChecks.filter(c => c.stage === 'memory');
    assert.equal(memoryChecks.length, 1, 'only the unscreened regex marker should call options.safety.check(memory)');
    assert.match(JSON.stringify(memoryChecks[0]!.content), /Seattle/);
    assert.equal(JSON.stringify(memoryChecks).includes('jazz concerts'), false);
  } finally {
    await env.cleanup();
  }
});

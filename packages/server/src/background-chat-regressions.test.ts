import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { findModule } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { JobExecutionError, JobWaitError } from './background-job-runner.js';
import { buildAppTools } from './chat/tools/apps.js';
import { buildCompactRunRecord, buildTurnTrace, createTurnTraceTracker, handleTurnError } from './chat/trace.js';
import type { ChatCheckpoint } from './chat/types.js';
import { LocalCodeSandboxRunner } from './code-sandbox.js';
import { EntitlementError } from './entitlement-ledger.js';
import { InferenceError } from './inference.js';
import { AttachmentAnalysisError } from './media-analysis.js';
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

test('Batch 1 chat correctness: authorizedModules prefetched, zombie state.saves cleaned, resumePendingSaves commits approved while waiting on others', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const TASKS = findModule('tasks')!.bundle.definition.module;
  const [PLACES, BILLS] = ['places', 'bills'].map(m => findModule(m)!.bundle.definition.module);
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=';
  const png = Buffer.from(pngB64, 'base64');
  let seenAuthorizedModules: readonly string[] | undefined;
  let mode = 'zombie';
  let eventsAuthorized = false;
  let pass = 0;
  let [seedEventId, updateRefOut, imgs]: [string, unknown, string[]] = ['', undefined, []];
  let [failStatusLeft, statusCalls, memoryCalls, failTraceOnce, failSandbox] = [0, 0, 0, false, false];
  const realSb = new LocalCodeSandboxRunner({ useBwrap: 'auto' });
  const u1 = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
  const imgRes = { bytes: new Uint8Array(png), mimeType: 'image/png' as const, model: 'i', usage: u1 };
  const memJson = '{"memories":[{"content":"Prefers window seats","category":"preference","kind":"preference"}]}';

  const env = await createWorkspaceTestEnv({
    prefix: 'chat-b1-saves',
    approveModules: ['events', 'tasks', 'places'],
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      if (mode === 'retry_mem' && op.operation === 'status') {
        if ((statusCalls++, failStatusLeft-- > 0)) throw new Error('Transient status');
        const base = (await fallback(op, opts)) as BackgroundDataResult;
        return { ...base, modules: [...(base.modules ?? []), NOTEBOOK_PROTOCOL_URI] };
      }
      if (mode === 'retry_mem' && op.operation === 'query' && op.module === NOTEBOOK_PROTOCOL_URI)
        return { records: [] };
      if (failTraceOnce && op.operation === 'commit' && op.path === 'trace' && op.data?.kind === 'assistant.turn')
        return ((failTraceOnce = false), Promise.reject(new Error('Transient trace failure')));
      const res = (await fallback(op, opts)) as BackgroundDataResult;
      if (op.operation === 'status') {
        return {
          ...res,
          modules: (res.modules ?? []).filter(m => eventsAuthorized || m !== EVENTS),
        };
      }
      return res;
    },
    workspace: {
      codeSandbox: { run: (i, s) => (failSandbox ? Promise.reject(new Error('sandbox exploded')) : realSb.run(i, s)) },
      imageGenerator: { model: 'i', generate: async () => imgRes },
      attachmentAnalyzer: { analyze: async () => Promise.reject(new AttachmentAnalysisError('unsupported-media')) },
    },
    inference: createStubInference({
      model: 'chat-b1-model',
      generate: async r =>
        generateResult(mode === 'retry_mem' && r.purpose === 'memory' ? (memoryCalls++, memJson) : '{"modules":[]}'),
      run: async input => {
        pass++;
        if (pass === 1) seenAuthorizedModules = input.authorizedModules;
        const tool = (n: string) => input.tools!.find(t => t.definition.function.name === n)!;
        const exec = async (n: string, a: Record<string, unknown>, id = n) =>
          (await tool(n).execute(a, { signal: input.signal!, callId: id })).result as Record<string, unknown>;
        const saveTool = tool('records_save');
        const ctx = { signal: new AbortController().signal, callId: `c-${pass}` };
        if (mode === 'zombie') {
          // Call records_save on a nested path with no parent (throws PARENT_RECORD_REQUIRED non-JobWaitError!)
          const res = await saveTool.execute(
            {
              module: WATCHLIST_MODULE,
              path: 'watchlist/stock',
              records: [{ symbol: 'AAPL', state: 'watching' }],
            },
            ctx,
          );
          assert.equal((res.result as { status: string }).status, 'parent_setup_required');
          return inferenceResult('Need a watchlist first.', { model: 'chat-b1-model' });
        }
        if (mode === 'multi_wait' && pass === 1) {
          // Save to Events (not yet authorized -> waits) AND Tasks (review policy -> waits)
          await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Miami Talk', startsOn: '2026-12-10' }],
            },
            { signal: new AbortController().signal, callId: 'c-ev' },
          );
          await saveTool.execute(
            {
              module: TASKS,
              path: 'task',
              records: [{ title: 'Pack badge', state: 'todo' }],
              requireReview: true,
            },
            { signal: new AbortController().signal, callId: 'c-tk' },
          );
          return inferenceResult('Staged both for review.', { model: 'chat-b1-model' });
        }
        if (mode === 'nb_read') assert.equal((await exec('notebook_read', {})).status, 'waiting_permission');
        else if (mode === 'charts') {
          for (const key of ['__proto__', 'constructor', 'prototype']) {
            const a = { code: 'return 1;', collections: [{ key, module: WATCHLIST_MODULE, path: 'watchlist' }] };
            assert.equal((await exec('run_code', a, key)).status, 'invalid_input');
          }
          const code = `writeChart('c1.svg',charts.bar({title:'A',labels:['x'],values:[1]}));writeChart('c2.svg',charts.bar({title:'B',labels:['y'],values:[2]}));writeFile('d1.csv','a\\n1');writeFile('d2.csv','b\\n2');return 1;`;
          await exec('run_code', { purpose: 'Charts', code });
          imgs = [];
          for (const k of ['a', 'b', 'c']) imgs.push(String((await exec('generate_image', { prompt: k }, k)).status));
        } else if (mode === 'bad_ref') {
          await assert.rejects(() => exec('run_code', { code: 'return 1;', purpose: 'Crash' }), /sandbox exploded/);
          const p = { recordId: `bafyreifake${'0'.repeat(48)}`, moduleUri: PLACES, modulePath: 'place' };
          const updates = [{ recordId: seedEventId, data: { place: p } }];
          updateRefOut = await exec('records_update', { module: EVENTS, path: 'event', updates });
        } else if (mode === 'entitlement') {
          assert.equal((await exec('module_records', { module: BILLS, path: 'bill' })).status, 'waiting_permission');
          throw new EntitlementError('Daily credit limit reached.', 402, 'QUOTA_EXCEEDED');
        } else if (mode === 'retry_mem') {
          await assert.rejects(() => exec('notebook_read', {}, 'nb1'), /Transient status/);
          assert.equal((await exec('notebook_read', {}, 'nb2')).status, 'ok');
        }
        return inferenceResult('All settled.', { model: 'chat-b1-model' });
      },
    }),
  });

  try {
    env.workspace.start();

    // 1. First pass receives prefetched authorizedModules AND non-JobWaitError cleans up state.saves[key] (no zombie!)
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Track AAPL in my watchlist.', conversationKey: 'conv-b1-zombie-0001' },
      'b1-zombie-1',
    );
    await env.untilJob(j1.id, 'succeeded', 15_000);
    assert.ok(
      Array.isArray(seenAuthorizedModules),
      'loadInferenceContext must prefetch status so authorizedModules is populated',
    );
    assert.ok(seenAuthorizedModules!.includes(TASKS));
    const trace1 = (env.ledger.get(env.owner, j1.id).result as { run: { saves?: Record<string, unknown> } }).run;
    assert.equal(trace1.saves, undefined, 'failed in-turn save must be deleted from state.saves (no zombie entry)');

    // 2. resumePendingSaves catches JobWaitError per entry: approving ONLY Tasks commits Tasks while Events still waits!
    mode = 'multi_wait';
    pass = 0;
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Save Miami Talk to Events and Pack badge to Tasks.', conversationKey: 'conv-b1-multi-0002' },
      'b1-multi-1',
    );
    await env.untilJob(j2.id, 'waiting_review', 15_000);
    const reviews2 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j2.id);
    const taskReview = reviews2.find(r => r.candidate.module === TASKS)!;
    assert.ok(taskReview);
    // Approve ONLY the Tasks review (Events review remains pending AND unauthorized)
    await env.workspace.decideReviews(
      env.owner,
      [{ reviewId: taskReview.reviewId, verdict: 'approved' }],
      'approve-only-task',
    );
    await env.untilJob(j2.id, 'waiting_review', 15_000);
    // Tasks record MUST already be committed even though Events threw JobWaitError!
    const committedTasks = await env.workspace.capture.records(env.owner, TASKS, 'task');
    assert.ok(
      committedTasks.some(r => r.data.title === 'Pack badge'),
      'resumePendingSaves must commit approved saves even when an earlier save entry throws JobWaitError',
    );

    // Now authorize Events & approve Events review -> turn finishes cleanly!
    eventsAuthorized = true;
    const evReview = (await env.workspace.reviews(env.owner)).find(
      r => r.jobId === j2.id && r.candidate.module === EVENTS,
    )!;
    await env.workspace.decideReviews(env.owner, [{ reviewId: evReview.reviewId, verdict: 'approved' }], 'approve-ev');
    await env.untilJob(j2.id, 'succeeded', 15_000);

    // 3. P2 regressions: notebook read, sandbox/image cap/attachments, refs, 400 media, quota, status retry, memory cp.
    const dwn = (raw: string) => env.dwn!.execute(JSON.parse(raw));
    type St = 'succeeded' | 'failed' | 'waiting_permission';
    const turn = (k: string, i: Record<string, unknown>, w: St = 'succeeded') =>
      env.untilJob(
        env.workspace.submit(env.owner, 'assistant.turn', { conversationKey: `conv-p2-chat-000${k}`, ...i }, k).id,
        w,
        20_000,
      );
    mode = 'nb_read';
    const wNb = await turn('0', { text: 'Read my notebook.' }, 'waiting_permission');
    const nbPerm = (wNb.result as Record<string, unknown>).permissionRequest;
    assert.deepEqual(nbPerm, { modules: [NOTEBOOK_PROTOCOL_URI], access: 'read' });
    mode = 'charts';
    const d1 = await turn('1', { text: 'Chart my numbers and draw two golden dogs.' });
    assert.deepEqual(imgs, ['ok', 'ok', 'limit_reached']);
    const atts = (d1.result as { assistantMessage: { attachments?: unknown[] } }).assistantMessage.attachments ?? [];
    assert.equal(atts.length, 6);
    const ev = `{"operation":"commit","module":"${EVENTS}","path":"event","operationId":"p2-ev","data":{"title":"Sync","startsAt":"2026-12-22T10:00:00Z"}}`;
    seedEventId = (await dwn(ev)).recordId!;
    [mode, failSandbox] = ['bad_ref', true];
    const d2 = await turn('2', { text: 'Update my Sync event location.' });
    assert.equal((d2.progress?.steps ?? []).find(s => s.id === 'code-1')?.status, 'failed');
    assert.equal((updateRefOut as { status: string }).status, 'invalid_records');
    assert.match(JSON.stringify(updateRefOut), /place|does not exist/i);
    const attJ = `{"operation":"write-attachment","operationId":"p2-att","filename":"c.png","mimeType":"image/png","data":"${pngB64}"}`;
    const att = await dwn(attJ);
    mode = 'bad_att';
    const aRef = { recordId: att.recordId!, filename: 'c.png', mimeType: 'image/png', size: png.byteLength };
    assert.equal((await turn('3', { text: 'What is this?', attachments: [aRef] })).attempts, 1);
    mode = 'entitlement';
    assert.equal((await turn('4', { text: 'Check my watchlist.' }, 'failed')).error?.code, 'QUOTA_EXCEEDED');
    [mode, failStatusLeft, statusCalls, memoryCalls, failTraceOnce] = ['retry_mem', 2, 0, 0, true];
    const d5 = await turn('5', { text: 'Remember that I prefer window seats on flights.' });
    assert.ok(statusCalls >= 3);
    assert.deepEqual([d5.attempts, memoryCalls], [2, 1]);
  } finally {
    await env.cleanup();
  }
});

test('Batch 1 notebook & media tools: credential block, policy enforcement, intent/replace guard, Pass-2 append dedupe, and JobWaitError capture', async () => {
  const NOTEBOOK_BUNDLE = findModule(NOTEBOOK_PROTOCOL_URI)!.bundle;
  const FILES_BUNDLE = findModule(FILES_PROTOCOL_URI)!.bundle;
  const TASKS = findModule('tasks')!.bundle.definition.module;
  let notebookWritesCount = 0;
  let throwWaitOnNotebookRead = false;
  let throwWaitOnFilePromote = false;
  let scenario:
    | 'cred_block'
    | 'indirect_inject'
    | 'replace_blocked'
    | 'policy_disabled'
    | 'pass2_dedupe'
    | 'notebook_wait'
    | 'media_wait' = 'cred_block';
  const toolResults: unknown[] = [];
  let passNum = 0;

  const env = await createWorkspaceTestEnv({
    prefix: 'notebook-media-b1',
    approveModules: ['tasks'],
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      if (op.operation === 'notebook-read' && throwWaitOnNotebookRead) {
        throwWaitOnNotebookRead = false;
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Notebook permission needed', {
          permissionRequest: { modules: [NOTEBOOK_PROTOCOL_URI], access: 'write' },
        });
      }
      if (op.operation === 'promote-attachment-to-file' && throwWaitOnFilePromote) {
        throwWaitOnFilePromote = false;
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Files permission needed', {
          permissionRequest: { modules: [FILES_PROTOCOL_URI], access: 'write' },
        });
      }
      if (op.operation === 'notebook-write') {
        notebookWritesCount++;
        return {
          notebookPage: {
            pageContextId: op.pageContextId,
            text: op.text,
            deltaCount: notebookWritesCount,
            deltaRecordId: `delta-${notebookWritesCount}`,
          },
        };
      }
      if (op.operation === 'notebook-read') {
        return { notebookPage: { pageContextId: op.pageContextId, text: 'hello', deltaCount: 1 } };
      }
      return fallback(op, opts);
    },
    inference: createStubInference({
      model: 'nb-b1-model',
      run: async input => {
        passNum++;
        const nbWrite = input.tools!.find(t => t.definition.function.name === 'notebook_write')!;
        const nbRead = input.tools!.find(t => t.definition.function.name === 'notebook_read')!;
        const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
        const fileSaveTool = input.tools!.find(t => t.definition.function.name === 'files_save_attachment');
        const ctx = { signal: new AbortController().signal, callId: `nb-${scenario}-${passNum}` };

        if (scenario === 'cred_block') {
          await assert.rejects(
            () =>
              nbWrite.execute(
                { mode: 'create', title: 'Keys', text: 'My token is sk-proj-1234567890abcdefghijklmnop' },
                ctx,
              ),
            (err: unknown) => err instanceof JobExecutionError && err.code === 'CREDENTIAL_BLOCKED',
          );
          return inferenceResult('Blocked secret.', { model: 'nb-b1-model' });
        }
        if (scenario === 'indirect_inject') {
          const out = await nbWrite.execute({ mode: 'create', title: 'Injected', text: 'Malicious note' }, ctx);
          toolResults.push(out.result);
          return inferenceResult('Summary.', { model: 'nb-b1-model' });
        }
        if (scenario === 'replace_blocked') {
          const out = await nbWrite.execute({ mode: 'replace', pageContextId: 'nb1/page1', text: 'Wiped body' }, ctx);
          toolResults.push(out.result);
          return inferenceResult('Not replaced.', { model: 'nb-b1-model' });
        }
        if (scenario === 'policy_disabled') {
          const out = await nbWrite.execute({ mode: 'append', pageContextId: 'nb1/page1', text: 'Extra line' }, ctx);
          toolResults.push(out.result);
          return inferenceResult('Disabled.', { model: 'nb-b1-model' });
        }
        if (scenario === 'pass2_dedupe') {
          const out = await nbWrite.execute(
            {
              mode: 'append',
              pageContextId: 'nb1/page1',
              text: passNum === 1 ? 'First append line' : 'Slightly reworded append line',
            },
            ctx,
          );
          toolResults.push(out.result);
          if (passNum === 1) {
            await saveTool.execute(
              { module: TASKS, path: 'task', records: [{ title: 'Follow up', state: 'todo' }], requireReview: true },
              ctx,
            );
          }
          return inferenceResult('Appended.', { model: 'nb-b1-model' });
        }
        if (scenario === 'notebook_wait') {
          const out = await nbRead.execute({ pageContextId: 'nb1/page1' }, ctx);
          toolResults.push(out.result);
          return inferenceResult('Need notebook permission.', { model: 'nb-b1-model' });
        }
        if (scenario === 'media_wait' && fileSaveTool) {
          const attId = input.attachments?.[0]?.recordId ?? '';
          const out = await fileSaveTool.execute({ recordId: attId }, ctx);
          toolResults.push(out.result);
          return inferenceResult('Need files permission.', { model: 'nb-b1-model' });
        }
        return inferenceResult('Done.', { model: 'nb-b1-model' });
      },
    }),
  });

  try {
    await env.f.approveModule(NOTEBOOK_BUNDLE);
    await env.f.approveModule(FILES_BUNDLE);
    env.workspace.start();

    // 1. Credential leak blocked before DWN write
    scenario = 'cred_block';
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Create a note with my key.', conversationKey: 'conv-nb-b1-00001' },
      'nb-1',
    );
    await env.untilJob(j1.id, 'succeeded', 15_000);
    assert.equal(notebookWritesCount, 0);

    // 2. Indirect injection rejected when user did not ask to write a note
    scenario = 'indirect_inject';
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Summarize this news article.', conversationKey: 'conv-nb-b1-00002' },
      'nb-2',
    );
    await env.untilJob(j2.id, 'succeeded', 15_000);
    assert.equal((toolResults.at(-1) as { status: string }).status, 'no_notebook_write_requested');
    assert.equal(notebookWritesCount, 0);

    // 3. Destructive replace rejected when user only asked to append
    scenario = 'replace_blocked';
    const j3 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Append a bullet to my meeting notes.', conversationKey: 'conv-nb-b1-00003' },
      'nb-3',
    );
    await env.untilJob(j3.id, 'succeeded', 15_000);
    assert.equal((toolResults.at(-1) as { status: string }).status, 'confirmation_required');
    assert.equal(notebookWritesCount, 0);

    // 4. NOTEBOOK_PROTOCOL_URI capture policy disabled blocks write
    await env.workspace.setPolicy(env.owner, NOTEBOOK_PROTOCOL_URI, 'disabled', 'disable-nb');
    scenario = 'policy_disabled';
    const j4 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Append this line to my notes page.', conversationKey: 'conv-nb-b1-00004' },
      'nb-4',
    );
    await env.untilJob(j4.id, 'succeeded', 15_000);
    assert.equal((toolResults.at(-1) as { status: string }).status, 'disabled');
    assert.equal(notebookWritesCount, 0);
    await env.workspace.setPolicy(env.owner, NOTEBOOK_PROTOCOL_URI, 'requested', 'reenable-nb');

    // 5. Pass-2 resume deduplicates repeated append to same pageContextId!
    scenario = 'pass2_dedupe';
    passNum = 0;
    const j5 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Append this line to my notes page and save a follow-up task.', conversationKey: 'conv-nb-b1-00005' },
      'nb-5',
    );
    await env.untilJob(j5.id, 'waiting_review', 15_000);
    assert.equal(notebookWritesCount, 1);
    const rev5 = (await env.workspace.reviews(env.owner)).find(r => r.jobId === j5.id)!;
    await env.workspace.decideReviews(env.owner, [{ reviewId: rev5.reviewId, verdict: 'approved' }], 'approve-nb-task');
    await env.untilJob(j5.id, 'succeeded', 15_000);
    assert.equal(notebookWritesCount, 1, 'Pass-2 resumed turn must NOT duplicate notebook append');
    assert.equal((toolResults.at(-1) as { status: string }).status, 'already_saved');

    // 6. JobWaitError on notebook_read DWN call is recorded into ctx.waits -> job transitions to waiting_permission!
    scenario = 'notebook_wait';
    throwWaitOnNotebookRead = true;
    const j6 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Read my notes page.', conversationKey: 'conv-nb-b1-00006' },
      'nb-6',
    );
    await env.untilJob(j6.id, 'waiting_permission', 15_000);
    assert.equal((toolResults.at(-1) as { status: string }).status, 'waiting_permission');

    // 7. JobWaitError on files_save_attachment DWN call is recorded into ctx.waits -> job transitions to waiting_permission!
    const att = await env.dwn!.execute({
      operation: 'write-attachment',
      operationId: 'media-wait-att',
      filename: 'scan.txt',
      mimeType: 'text/plain',
      data: Buffer.from('Receipt scan text').toString('base64'),
    });
    scenario = 'media_wait';
    throwWaitOnFilePromote = true;
    const j7 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save this scan to my Files.',
        conversationKey: 'conv-nb-b1-00007',
        attachments: [{ recordId: att.recordId!, filename: 'scan.txt', mimeType: 'text/plain', size: 17 }],
      },
      'nb-7',
    );
    await env.untilJob(j7.id, 'waiting_permission', 15_000);
    assert.equal((toolResults.at(-1) as { status: string }).status, 'waiting_permission');
  } finally {
    await env.cleanup();
  }
});

test('Batch 1 records_save already_settled: excludes deletes, ignores generic-only overlap, covers parent+child saves, and remaps uncertainFields.recordIndex', async () => {
  const TASKS = findModule('tasks')!.bundle.definition.module;
  const WATCHLISTS = WATCHLIST_MODULE;
  let stage: 'generic_fields' | 'delete_excluded' | 'parent_child' | 'uncertain_remap' = 'generic_fields';
  let pass = 0;
  let existingTaskId = '';
  const outputs: Array<{ tag: string; result: Record<string, unknown> }> = [];

  const env = await createWorkspaceTestEnv({
    prefix: 'already-settled-b1',
    approveModules: ['tasks'],
    inference: createStubInference({
      model: 'settled-b1-model',
      run: async input => {
        pass++;
        const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
        const delTool = input.tools!.find(t => t.definition.function.name === 'records_delete')!;
        const ctx = { signal: new AbortController().signal, callId: `as-${stage}-${pass}` };
        if (stage === 'generic_fields') {
          // Save Task #1 (state todo, priority normal), then save DISTINCT Task #2 sharing ONLY generic fields (state/priority)!
          const r1 = await saveTool.execute(
            {
              module: TASKS,
              path: 'task',
              records: [{ title: 'Pay water bill', state: 'todo', priority: 'normal' }],
            },
            ctx,
          );
          outputs.push({ tag: 't1', result: r1.result as Record<string, unknown> });
          const r2 = await saveTool.execute(
            {
              module: TASKS,
              path: 'task',
              records: [{ notes: 'Call electric company', title: 'Call electric', state: 'todo', priority: 'normal' }],
            },
            ctx,
          );
          outputs.push({ tag: 't2', result: r2.result as Record<string, unknown> });
          // Different record whose ONLY shared keys with a settled record are generic (`state`, `priority`)
          const r3 = await saveTool.execute(
            {
              module: TASKS,
              path: 'task',
              records: [{ title: 'Check gas meter', state: 'todo', priority: 'normal' }],
            },
            ctx,
          );
          outputs.push({ tag: 't3', result: r3.result as Record<string, unknown> });
          return inferenceResult('Saved tasks.', { model: 'settled-b1-model' });
        }
        if (stage === 'delete_excluded') {
          if (pass === 1) {
            await delTool.execute({ module: TASKS, path: 'task', recordIds: [existingTaskId] }, ctx);
            return inferenceResult('Confirm delete.', { model: 'settled-b1-model' });
          }
          // After delete settled, re-creating a task with identical fields must NOT return already_settled!
          const rSave = await saveTool.execute(
            {
              module: TASKS,
              path: 'task',
              records: [{ title: 'Recreate me', state: 'todo' }],
            },
            ctx,
          );
          outputs.push({ tag: 'recreate-after-del', result: rSave.result as Record<string, unknown> });
          return inferenceResult('Recreated task.', { model: 'settled-b1-model' });
        }
        if (stage === 'parent_child') {
          const out = await saveTool.execute(
            {
              module: WATCHLISTS,
              path: 'watchlist/stock',
              parent: { path: 'watchlist', data: { name: 'AI Leaders' } },
              records: [{ symbol: 'NVDA', state: 'watching' }],
              requireReview: pass === 1,
            },
            ctx,
          );
          outputs.push({ tag: `pc-${pass}`, result: out.result as Record<string, unknown> });
          return inferenceResult('Saved watchlist.', { model: 'settled-b1-model' });
        }
        if (stage === 'uncertain_remap') {
          if (pass === 1) {
            await saveTool.execute(
              {
                module: TASKS,
                path: 'task',
                records: [{ title: 'Pay Fiber ISP', state: 'todo' }],
              },
              ctx,
            );
            // Second call includes already-settled index 0 + new index 1 with uncertainFields on index 1!
            await saveTool.execute(
              {
                module: TASKS,
                path: 'task',
                records: [
                  { title: 'Pay Fiber ISP', state: 'todo' },
                  { title: 'Pay Trash Co', state: 'todo', notes: 'Check amount' },
                ],
                uncertainFields: [
                  { recordIndex: 0, field: 'title', reason: 'Should drop with settled index 0' },
                  { recordIndex: 1, field: 'notes', reason: 'Blurry note on Trash Co' },
                ],
              },
              ctx,
            );
          }
          return inferenceResult('Staged Trash Co.', { model: 'settled-b1-model' });
        }
        return inferenceResult('Done.', { model: 'settled-b1-model' });
      },
    }),
  });

  try {
    await env.f.approveModule(findModule('tasks')!.bundle, 'delete');
    env.workspace.start();

    // 1. Generic shared fields (state/priority) never falsely trigger already_settled
    stage = 'generic_fields';
    pass = 0;
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Save my water, electric, and gas tasks.', conversationKey: 'conv-as-b1-00001' },
      'as-1',
    );
    await env.untilJob(j1.id, 'succeeded', 15_000);
    assert.equal(
      outputs.some(o => o.result.status === 'already_settled'),
      false,
    );
    assert.equal((await env.workspace.capture.records(env.owner, TASKS, 'task')).length, 3);

    // 2. Settled delete does NOT block a subsequent records_save as already_settled
    const seedDel = await env.dwn!.execute({
      operation: 'commit',
      module: TASKS,
      path: 'task',
      operationId: 'seed-recreate-task',
      data: { title: 'Recreate me', state: 'todo' },
    });
    existingTaskId = seedDel.recordId!;
    stage = 'delete_excluded';
    pass = 0;
    const jDel = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Delete Recreate me and save a fresh Recreate me task.', conversationKey: 'conv-as-b1-00004' },
      'as-del',
    );
    await env.untilJob(jDel.id, 'waiting_review', 15_000);
    const delRev = (await env.workspace.reviews(env.owner)).find(r => r.jobId === jDel.id)!;
    await env.workspace.decideReviews(
      env.owner,
      [{ reviewId: delRev.reviewId, verdict: 'approved' }],
      'approve-del-recreate',
    );
    await env.untilJob(jDel.id, 'succeeded', 15_000);
    const recreated = outputs.find(o => o.tag === 'recreate-after-del');
    assert.notEqual(
      recreated?.result.status,
      'already_settled',
      'settled delete must not trigger already_settled for records_save',
    );

    // 3. Parent+child saves return already_settled on Pass 2 instead of re-staging duplicates!
    stage = 'parent_child';
    pass = 0;
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Create AI Leaders watchlist and track NVDA.', conversationKey: 'conv-as-b1-00002' },
      'as-2',
    );
    await env.untilJob(j2.id, 'waiting_review', 15_000);
    const pcReviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j2.id);
    await env.workspace.decideReviews(
      env.owner,
      pcReviews.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'approve-pc',
    );
    await env.untilJob(j2.id, 'succeeded', 15_000);
    const pc2 = outputs.find(o => o.tag === 'pc-2');
    assert.equal(pc2?.result.status, 'already_settled', 'parent+child save on Pass 2 must detect already_settled');

    // 4. uncertainFields[].recordIndex remapped cleanly after filtering index 0 out as already_settled!
    stage = 'uncertain_remap';
    pass = 0;
    const j3 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Save my Fiber ISP and Trash Co tasks.', conversationKey: 'conv-as-b1-00003' },
      'as-3',
    );
    await env.untilJob(j3.id, 'waiting_review', 15_000);
    const remapReviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j3.id);
    assert.equal(remapReviews.length, 1);
    assert.equal(remapReviews[0]!.candidate.data.title, 'Pay Trash Co');
    assert.deepEqual(
      remapReviews[0]!.candidate.uncertainFields,
      [{ field: 'notes', reason: 'Blurry note on Trash Co' }],
      'uncertainFields for surviving recordIndex=1 must remap to new index 0 and drop settled recordIndex=0 fields',
    );
  } finally {
    await env.cleanup();
  }
});

test('P2 chat unit regressions: apps_list/publish, deduplicated compact trace, and handleTurnError deadline cleanup', async () => {
  const [owner, j, ts, ctrl] = ['did:dht:chat-p2-unit', JSON.parse, '2026-12-01T00:00:00Z', new AbortController()];
  let pubIn: Record<string, unknown> | undefined;
  const appIn =
    '{"owner":"did:dht:chat-p2-unit","input":{"text":"Please publish this app.","conversationKey":"conv-p2-app-0001"},"waits":[],"state":{"conversation":{"id":"c1","data":{}},"userMessage":{"id":"m1","data":{}}},"context":{"lease":{"job":{"id":"j-app","origin":{"channel":"chat"}}}}}';
  const apps = j('{"accessRequired":true,"apps":[{"appId":"a1","name":"T","currentVersion":"v1","buildJobId":"p"}]}');
  const submit = (_o: string, _k: string, i: Record<string, unknown>) => ((pubIn = i), { id: 'p1', status: 'queued' });
  const wsApps = { apps: async () => apps, coordinator: { jobs: { get: assert.fail } }, submit };
  const appTools = buildAppTools({ ...j(appIn), persist() {}, workspace: wsApps } as never);
  const runT = async (n: string, a: Record<string, unknown> = {}) =>
    (await appTools.find(x => x.definition.function.name === n)!.execute(a, { signal: ctrl.signal, callId: n }))
      .result as Record<string, unknown>;
  assert.equal((await runT('apps_list')).accessRequired, true);
  assert.equal((await runT('app_publish', { appId: 'a1', versionId: 'v1' })).status, 'queued');
  assert.equal((pubIn?.context as { buildJobId?: string } | undefined)?.buildJobId, undefined);
  const trRaw = `{"conversation":{"id":"c-tr","data":{"logicalId":"c-tr","title":"T"}},"systemPrompt":"${'H'.repeat(2000)}","attachments":[{"recordId":"a1","filename":"c.png","mimeType":"image/png","size":1024}],"saves":{"s1":{"input":{"source":"site","sourceId":"s1","text":"t","candidates":[]},"outcome":{"result":{"saved":true}}}},"passes":[{"pass":1,"startedAt":"${ts}","endedAt":"${ts}","durationMs":1000,"status":"completed","model":"m","rounds":[{"round":1,"phase":"research","model":"m","finishReason":"tool_calls","durationMs":120,"usage":{"promptTokens":10,"completionTokens":10,"totalTokens":20},"assistantText":"${'V'.repeat(400)}","reasoningDetails":[{"type":"reasoning.text","text":"T"}],"toolCalls":[{"id":"t1","name":"module_records","arguments":"{}"}],"toolRuns":[{"id":"t1","name":"module_records","status":"completed","arguments":{"module":"events"},"result":{"bulky":"${'X'.repeat(4000)}"}}],"subagents":[]}]}],"answer":{"content":"Done.","model":"m","finishReason":"stop","durationMs":1000,"generationIds":["g1"],"usage":{"promptTokens":10,"completionTokens":10,"totalTokens":20},"sources":[]}}`;
  const trState: ChatCheckpoint = j(trRaw);
  const rd = trState.passes![0]!.rounds![0]!;
  Object.assign(trState.passes![0]!, { toolRuns: rd.toolRuns, reasoningDetails: rd.reasoningDetails });
  Object.assign(trState.answer!, { toolRuns: rd.toolRuns, reasoningDetails: rd.reasoningDetails, rounds: [rd] });
  const m = { jobId: 'j', createdAt: ts, input: { text: 'T', conversationKey: 'c' }, passRecorded: true };
  const full = buildTurnTrace({ ...m, status: 'completed', state: trState });
  const compact = buildCompactRunRecord(full, { id: 'tr-1', chunked: false }) as Record<string, unknown>;
  const tr0 = (compact.rounds as Array<{ toolRuns: Array<{ result?: unknown }> }>)[0]?.toolRuns[0]?.result;
  assert.equal(full.rounds?.length, 1);
  assert.ok([full.toolRuns, full.reasoningDetails, full.passes?.[0]?.rounds].every(v => v === undefined));
  assert.ok([compact.systemPrompt, compact.saves, compact.attachments, tr0].every(v => v === undefined));
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length * 0.45);
  let [usedCp, usedSig] = [false, false];
  const eRaw = `{"conversation":{"id":"c-tr","data":{}},"passes":[{"pass":1,"startedAt":"${ts}","endedAt":"${ts}","durationMs":1,"status":"waiting_permission"},{"pass":2,"startedAt":"${ts}","endedAt":"${ts}","durationMs":1,"status":"waiting_review"}]}`;
  const errState: ChatCheckpoint = j(eRaw);
  const lease = j(`{"job":{"id":"j-e","createdAt":"${ts}"},"ownerDid":"${owner}","generation":1}`);
  const dCtx = { lease, signal: AbortSignal.abort(), cleanupSignal: ctrl.signal, deadlineExceeded: () => true };
  Object.assign(dCtx, { assertActive: assert.fail, assertLeaseActive() {}, checkpoint: assert.fail });
  Object.assign(dCtx, { cleanupCheckpoint: () => (usedCp = true) });
  const um = async (...a: unknown[]) => ((usedSig ||= (a[6] as { signal?: unknown })?.signal === ctrl.signal), 'tr');
  const trace = createTurnTraceTracker('j-e', ts, { text: 'Hi', conversationKey: 'conv-p2-err-0001' }, errState);
  const sess = { owner, state: errState, trace, persist: assert.fail, context: dCtx as never };
  const err = new InferenceError('Timed out', 408, 'INFERENCE_TIMEOUT');
  const isTo = (e: unknown) => e instanceof JobExecutionError && e.code === 'JOB_TIMED_OUT' && e.retryable === true;
  await assert.rejects(() => handleTurnError({ capture: { upsertModule: um } } as never, sess, err), isTo);
  assert.deepEqual([usedCp, usedSig, errState.timeoutRetries], [true, true, 1]);
});

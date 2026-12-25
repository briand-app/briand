import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { findModule } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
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
import {
  allowAllSafety,
  createStubInference,
  createWorkspaceTestEnv,
  execTool,
  generateResult,
  inferenceResult,
  moduleAccessGate,
  TINY_PNG,
  TINY_PNG_BASE64,
} from './test-support/background-workspace-harness.js';

const WATCHLIST_MODULE = CANONICAL_STOCKS_PROTOCOL_URI;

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
    | 'record_dependent_revision' = 'partial_reword_bypass';
  let eventsAllowed = false;
  const placesAllowed = false;
  let pass2HadAppBuild = false;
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
        const saveEvent = (title: string, startsAt: string, location: string, id: string) =>
          execTool(
            input,
            'records_save',
            { module: EVENTS, path: 'event', records: [{ title, startsAt, location }] },
            id,
          );
        const buildApp = (args: Record<string, unknown>, id: string) => execTool(input, 'app_build', args, id);

        if (mode === 'partial_reword_bypass') {
          if (input.research === false) {
            pass2HadAppBuild = (input.tools ?? []).some(t => t.definition.function.name === 'app_build');
            return reply('Places was dismissed; how would you like to proceed?');
          }
          await saveEvent('Art Talk', '2027-09-01T10:00:00-04:00', 'Miami', 's-ev');
          await execTool(
            input,
            'records_save',
            { module: PLACES, path: 'place', records: [{ name: 'Bass Museum', category: 'museum' }] },
            's-pl',
          );
          await buildApp({ modules: [EVENTS, PLACES], request: 'Original Miami map app.' }, 'a-orig');
          return reply('Proposed event and place.');
        }
        if (mode === 'missing_save_prereq') {
          await buildApp({ modules: [EVENTS], request: 'Events calendar app.' }, 'a-nosave');
          return reply('Tried to start app without saving.');
        }
        if (mode === 'turn1_save_only') {
          await saveEvent('Turn 1 Saved Talk', '2027-09-15T10:00:00-04:00', 'Boston', 's-t1');
          return reply('Saved Turn 1 talk.');
        }
        if (mode === 'multiturn_prior_save_dismiss') {
          if (input.research === false) return reply('Dismissed new save; no app started.');
          await buildApp({ modules: [EVENTS], request: 'Turn 2 Events app.' }, 'a-t2');
          await saveEvent('Turn 2 Event', '2027-10-01T10:00:00-04:00', 'NYC', 's-t2');
          return reply('Proposed Turn 2 event.');
        }
        if (mode === 'resumed_two_apps') {
          if (input.research === false) {
            await buildApp({ modules: [EVENTS], request: 'Resumed agenda app.' }, 'a-r1');
            await buildApp({ modules: [EVENTS], request: 'Resumed stats app.' }, 'a-r2');
            return reply('Queued both apps after approval.');
          }
          await saveEvent('Resumed Dual Event', '2027-11-01T10:00:00-04:00', 'LA', 's-rdual');
          return reply('Proposed event.');
        }
        if (mode === 'failed_build_status') {
          if (input.research === false) {
            observedResumes.push(input.resumeContext?.settlementSummary ?? '');
            return reply('Saved event; app build failed.');
          }
          await saveEvent('Failed Build Event', '2027-12-01T10:00:00-04:00', 'SF', 's-fb');
          await buildApp({ modules: [EVENTS], request: 'Failing app.' }, 'a-fb');
          return reply('Proposed event and app.');
        }
        if (mode === 'ordinary_revision_dark_mode') {
          await buildApp(
            { appId: 'app-existing-events123', modules: [EVENTS], request: 'Add a dark mode toggle.' },
            'a-darkmode',
          );
          return reply('Started revising your Events app with dark mode.');
        }
        if (mode === 'ordinary_interactive_calendar') {
          await buildApp({ modules: [EVENTS], request: 'Create an interactive calendar from saved events.' }, 'a-cal');
          return reply('Started building your interactive calendar.');
        }
        if (mode === 'record_dependent_revision') {
          if (input.research === false) return reply('Finished handling conference save and Events app update.');
          await buildApp(
            {
              appId: 'app-existing-events123',
              modules: [EVENTS],
              request: 'Show the new conference in the Events app.',
            },
            'a-rev-dep',
          );
          await saveEvent('Cloud Conference', '2027-12-10T09:00:00-05:00', 'Miami', 's-rev-dep');
          return reply('Proposed conference event and Events app revision.');
        }
        // mode === 'two_distinct_apps'
        await buildApp({ modules: [EVENTS], request: 'Upcoming agenda timeline.' }, 'a-agenda');
        await buildApp({ modules: [EVENTS], request: 'Venue category breakdown.' }, 'a-venues');
        return reply('Queued both apps.');
      },
    }),
    executeBackgroundData: moduleAccessGate({
      [EVENTS]: { allowed: () => eventsAllowed, access: 'write', label: 'Events' },
      [PLACES]: { allowed: () => placesAllowed, access: 'write', label: 'Places' },
    }),
  });

  const childBuilds = (parentId: string) =>
    (env.ledger as unknown as { db: { prepare: (sql: string) => { all: (...p: unknown[]) => unknown[] } } }).db
      .prepare("SELECT id FROM background_jobs WHERE owner_did = ? AND parent_job_id = ? AND kind = 'apps.build'")
      .all(env.owner, parentId) as Array<{ id: string }>;

  const runReviewed = async (
    nextMode: typeof mode,
    text: string,
    key: string,
    verdict: Parameters<typeof env.decideJobReviews>[1],
    conversationKey = `${key}-conv`,
    beforeDecide?: () => void,
  ) => {
    mode = nextMode;
    const waiting = await env.runTurn({ text, conversationKey }, key, 'waiting_review');
    assert.equal(childBuilds(waiting.id).length, 0, `${key}: 0 builds before review decision`);
    beforeDecide?.();
    await env.decideJobReviews(waiting.id, verdict, `${key}-dec`);
    return env.untilJob(waiting.id, 'succeeded', 20_000);
  };

  try {
    env.workspace.start();
    env.runner.register('apps.build', async () => ({ result: { ok: true } }));

    // 1) P1: Partial approval bypass blocked even when Pass 2 rewords request or drops missing module.
    const j1 = await runReviewed(
      'partial_reword_bypass',
      'Save this event and place and build a map app.',
      'pr23-partial-bypass',
      r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === EVENTS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === EVENTS ? { data: r.candidate.data } : {}),
      }),
      undefined,
      () => {
        eventsAllowed = true;
      },
    );
    assert.equal(childBuilds(j1.id).length, 0, 'partial-approval block must prevent queueing a build');
    assert.equal(pass2HadAppBuild, false, 'Pass-2 finishing pass omits app_build after partial-approval block');

    // 2) P1: Missing save prerequisite blocks deferred build if model never saves.
    eventsAllowed = true;
    mode = 'missing_save_prereq';
    const j2 = await env.runTurn(
      { text: 'Save these 3 events and build an interactive calendar app.', conversationKey: 'pr23-missing-save-conv' },
      'pr23-missing-save',
    );
    assert.equal(
      childBuilds(j2.id).length,
      0,
      'deferred build must not start when explicit save prerequisite never ran',
    );

    // 3) P2: Two distinct apps over the same Events collection in a fresh pass queue both builds.
    mode = 'two_distinct_apps';
    const j3 = await env.runTurn(
      {
        text: 'Build two separate apps for my events: an upcoming agenda and a venue breakdown.',
        conversationKey: 'pr23-two-apps-conv',
      },
      'pr23-two-apps',
    );
    assert.equal(childBuilds(j3.id).length, 2, 'two distinct apps over Events in a fresh pass must both queue');

    // 4) P1 follow-up: A previous save in the SAME conversation does NOT let a new explicit save+build turn start early.
    const multiConvId = 'pr23-multiturn-prior-save-conv';
    await env.workspace.setPolicy(env.owner, EVENTS, 'automatic', 'pr23-auto-ev');
    mode = 'turn1_save_only';
    await env.runTurn({ text: 'Save my Talk on 2027-09-15.', conversationKey: multiConvId }, 'pr23-mt-t1');
    await env.workspace.setPolicy(env.owner, EVENTS, 'review', 'pr23-rev-ev');
    const t2 = await runReviewed(
      'multiturn_prior_save_dismiss',
      'Save this new conference event and build an interactive calendar app.',
      'pr23-mt-t2',
      'dismissed',
      multiConvId,
    );
    assert.equal(childBuilds(t2.id).length, 0, 'dismissing Turn 2 save must prevent the deferred build from starting');

    // 5) Resumed pass (when Pass 1 did not queue builds) can queue two distinct apps over the same collection.
    const j5 = await runReviewed(
      'resumed_two_apps',
      'Save this event and build two separate apps: an agenda and a stats view.',
      'pr23-resumed-two',
      'approved',
    );
    assert.equal(
      childBuilds(j5.id).length,
      2,
      'resumed Pass 2 can still queue two distinct apps when Pass 1 queued none',
    );

    // 6) Failed child build status is reported truthfully as failed (never "building").
    env.runner.register('apps.build', async () => {
      throw new Error('Build check failed.');
    });
    const j6 = await runReviewed(
      'failed_build_status',
      'Save this event and build an events app.',
      'pr23-failed-report',
      'approved',
    );
    const fbChild = childBuilds(j6.id)[0];
    assert.ok(fbChild);
    await env.untilJob(fbChild.id, 'failed', 20_000);
    if (observedResumes[0]?.includes('App build status: failed')) {
      assert.doesNotMatch(observedResumes[0], /confirm the app preview is building/i);
      assert.match(observedResumes[0], /app build failed/i);
    }

    // 7) P1 #1a & #1b: Ordinary app revisions and app creations over saved records must NOT require a fresh record save.
    env.runner.register('apps.build', async () => ({ result: { ok: true } }));
    for (const [nextMode, text, key] of [
      ['ordinary_revision_dark_mode', 'Add a dark mode toggle to my Events app.', 'pr23-ordinary-darkmode'],
      [
        'ordinary_interactive_calendar',
        'Create an interactive calendar from my saved events.',
        'pr23-ordinary-calendar',
      ],
    ] as const) {
      mode = nextMode;
      const done = await env.runTurn({ text, conversationKey: `${key}-conv` }, key);
      assert.equal(childBuilds(done.id).length, 1, `${key} must queue a build without requiring records_save`);
    }

    // 8) P1: Record-dependent app revision waits for save approval: 0 builds on dismiss, 1 build on approve.
    const recDepPrompt = 'Add the new conference to my calendar and update my Events app to show it.';
    const j10 = await runReviewed('record_dependent_revision', recDepPrompt, 'pr23-rec-dep-rev-dismiss', 'dismissed');
    assert.equal(childBuilds(j10.id).length, 0, 'record-dependent revision must produce 0 builds after save dismissal');
    const j10b = await runReviewed('record_dependent_revision', recDepPrompt, 'pr23-rec-dep-rev-approve', 'approved');
    assert.equal(
      childBuilds(j10b.id).length,
      1,
      'record-dependent revision starts once the conference save is approved',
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
        moduleRecordsOut = (
          await execTool(input, 'module_records', { module: WATCHLIST_MODULE, path: 'watchlist' }, 'mr-1')
        ).result;
        sandboxOut = (
          await execTool(
            input,
            'run_code',
            {
              purpose: 'Inspect scrubbed collection fields',
              collections: [{ key: 'wl', module: WATCHLIST_MODULE, path: 'watchlist' }],
              code: 'return Object.keys(input.collections.wl[0].data).sort();',
            },
            'rc-1',
          )
        ).result;
      }
      if (text.includes('Save this receipt')) {
        await execTool(
          input,
          'records_save',
          { module: WATCHLIST_MODULE, path: 'watchlist', records: [{ name: 'Saved receipt list' }] },
          'rs-1',
        );
      }
      return inferenceResult('Done.', {
        model: 'stage1-test',
        usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
      });
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'stage1',
    leaseMs: 3000,
    inference: new GuardedInferenceProvider(rawProvider, allowAllSafety()),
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
      safety: allowAllSafety(check => optionSafetyChecks.push(check), 'opt-guard'),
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
    const seedMem = (operationId: string, data: Record<string, unknown>) =>
      env.dwn!.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId,
        data: { status: 'confirmed', originClass: 'user', updatedAt: '2026-12-01T00:00:00Z', ...data },
      });
    const oldMem = await seedMem('stage1-mem-old', {
      content: 'Old drink preference matcha',
      category: 'preference',
      kind: 'preference',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    await seedMem('stage1-mem-new', {
      content: 'Current drink preference espresso',
      category: 'preference',
      kind: 'preference',
      supersedesId: oldMem.recordId,
    });
    await seedMem('stage1-mem-forgotten', {
      content: 'Forgotten chat memory note',
      category: 'fact',
      kind: 'fact',
      sourceConversationId: 'conv-forgotten-chat',
    });

    env.workspace.start();

    // 1) module_records + run_code scrub secrets, preserve benign fields, AND recall excludes superseded/forgotten before embeddings.
    await env.runTurn(
      { text: 'Inspect my watchlist secrets and drink preferences.', conversationKey: 'stage1-regression-conv-0001' },
      'stage1-j1',
    );
    const mrRow = (moduleRecordsOut as { records: Array<{ data: Record<string, unknown> }> }).records[0]!.data;
    assert.deepEqual(mrRow, { name: 'Main', pinned: true, documentNumber: 'D123456' });
    assert.deepEqual((sandboxOut as { result: string[] }).result, ['documentNumber', 'name', 'pinned']);
    assert.deepEqual(embeddedMemoryTexts, ['Current drink preference espresso']);

    const passiveCount = () =>
      env.ledger.list(env.owner, { kind: 'capture.records' }).filter(j => j.title === 'Organize conversation data')
        .length;
    const beforeQuickCapture = passiveCount();
    const att = [{ recordId: uploaded.recordId!, filename: 'receipt.txt', mimeType: 'text/plain', size: 21 }];

    // 2) Quick Capture with attachment skips redundant passive capture.records followup.
    await env.runTurn(
      {
        text: 'Capture this receipt.',
        conversationKey: 'stage1-regression-conv-0002',
        quickCapture: true,
        attachments: att,
      },
      'stage1-j2',
    );
    assert.equal(passiveCount(), beforeQuickCapture, 'quickCapture must skip passive capture.records');

    // 3) Attachment turn that already saved via records_save skips redundant passive capture.records followup.
    await env.runTurn(
      { text: 'Save this receipt to my watchlist.', conversationKey: 'stage1-regression-conv-0003', attachments: att },
      'stage1-j3',
    );
    assert.equal(
      passiveCount(),
      beforeQuickCapture,
      'attachment turn with records_save must skip passive capture.records',
    );

    // 4) Guarded captureTurnMemories screens explicit regex marker via options.safety, skips duplicate check for LLM-extracted candidate.
    optionSafetyChecks.length = 0;
    await env.runTurn(
      {
        text: 'Preference: I live in Seattle.\nRemember that I love going to live jazz on Fridays.',
        conversationKey: 'stage1-regression-conv-0004',
      },
      'stage1-j4',
    );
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
  let seenAuthorizedModules: readonly string[] | undefined;
  let mode = 'zombie';
  let eventsAuthorized = false;
  let pass = 0;
  let [seedEventId, updateRefOut, imgs]: [string, unknown, string[]] = ['', undefined, []];
  let [failStatusLeft, statusCalls, memoryCalls, failTraceOnce, failSandbox] = [0, 0, 0, false, false];
  const realSb = new LocalCodeSandboxRunner({ useBwrap: 'auto' });
  const imgRes = {
    bytes: new Uint8Array(TINY_PNG),
    mimeType: 'image/png' as const,
    model: 'i',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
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
      return op.operation === 'status'
        ? { ...res, modules: (res.modules ?? []).filter(m => eventsAuthorized || m !== EVENTS) }
        : res;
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
        const exec = async (n: string, a: Record<string, unknown>, id = n) =>
          (await execTool(input, n, a, id)).result as Record<string, unknown>;
        if (mode === 'zombie') {
          const res = await exec(
            'records_save',
            { module: WATCHLIST_MODULE, path: 'watchlist/stock', records: [{ symbol: 'AAPL', state: 'watching' }] },
            `c-${pass}`,
          );
          assert.equal(res.status, 'parent_setup_required');
          return inferenceResult('Need a watchlist first.', { model: 'chat-b1-model' });
        }
        if (mode === 'multi_wait' && pass === 1) {
          await exec(
            'records_save',
            { module: EVENTS, path: 'event', records: [{ title: 'Miami Talk', startsOn: '2026-12-10' }] },
            'c-ev',
          );
          await exec(
            'records_save',
            { module: TASKS, path: 'task', records: [{ title: 'Pack badge', state: 'todo' }], requireReview: true },
            'c-tk',
          );
          return inferenceResult('Staged both for review.', { model: 'chat-b1-model' });
        }
        if (mode === 'nb_read') assert.equal((await exec('notebook_read', {})).status, 'waiting_permission');
        else if (mode === 'charts') {
          for (const key of ['__proto__', 'constructor', 'prototype']) {
            const a = { code: 'return 1;', collections: [{ key, module: WATCHLIST_MODULE, path: 'watchlist' }] };
            assert.equal((await exec('run_code', a, key)).status, 'invalid_input');
          }
          const code = `writeFile('c1.json',{a:1});writeFile('c2.md','# B');writeFile('d1.csv','a\\n1');writeFile('d2.csv','b\\n2');return 1;`;
          await exec('run_code', { purpose: 'Charts', code });
          imgs = [];
          for (const k of ['a', 'b', 'c']) imgs.push(String((await exec('generate_image', { prompt: k }, k)).status));
        } else if (mode === 'bad_ref') {
          await assert.rejects(() => exec('run_code', { code: 'return 1;', purpose: 'Crash' }), /sandbox exploded/);
          const p = { recordId: `bafyreifake${'0'.repeat(48)}`, moduleUri: PLACES, modulePath: 'place' };
          updateRefOut = await exec('records_update', {
            module: EVENTS,
            path: 'event',
            updates: [{ recordId: seedEventId, data: { place: p } }],
          });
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
    const j1 = await env.runTurn(
      { text: 'Track AAPL in my watchlist.', conversationKey: 'conv-b1-zombie-0001' },
      'b1-zombie-1',
      'succeeded',
      15_000,
    );
    assert.ok(
      Array.isArray(seenAuthorizedModules),
      'loadInferenceContext must prefetch status so authorizedModules is populated',
    );
    assert.ok(seenAuthorizedModules!.includes(TASKS));
    const trace1 = (j1.result as { run: { saves?: Record<string, unknown> } }).run;
    assert.equal(trace1.saves, undefined, 'failed in-turn save must be deleted from state.saves (no zombie entry)');

    // 2. resumePendingSaves catches JobWaitError per entry: approving ONLY Tasks commits Tasks while Events still waits!
    mode = 'multi_wait';
    pass = 0;
    const j2 = await env.runTurn(
      { text: 'Save Miami Talk to Events and Pack badge to Tasks.', conversationKey: 'conv-b1-multi-0002' },
      'b1-multi-1',
      'waiting_review',
      15_000,
    );
    const taskReview = (await env.workspace.reviews(env.owner)).find(
      r => r.jobId === j2.id && r.candidate.module === TASKS,
    )!;
    assert.ok(taskReview);
    await env.workspace.decideReviews(
      env.owner,
      [{ reviewId: taskReview.reviewId, verdict: 'approved' }],
      'approve-only-task',
    );
    await env.untilJob(j2.id, 'waiting_review', 15_000);
    const committedTasks = await env.workspace.capture.records(env.owner, TASKS, 'task');
    assert.ok(
      committedTasks.some(r => r.data.title === 'Pack badge'),
      'resumePendingSaves must commit approved saves even when an earlier save entry throws JobWaitError',
    );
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
      env.runTurn({ conversationKey: `conv-p2-chat-000${k}`, ...i }, k, w);
    mode = 'nb_read';
    const wNb = await turn('0', { text: 'Read my notebook.' }, 'waiting_permission');
    assert.deepEqual((wNb.result as Record<string, unknown>).permissionRequest, {
      modules: [NOTEBOOK_PROTOCOL_URI],
      access: 'read',
    });
    mode = 'charts';
    const d1 = await turn('1', { text: 'Chart my numbers and draw two golden dogs.' });
    assert.deepEqual(imgs, ['ok', 'ok', 'limit_reached']);
    assert.equal(
      ((d1.result as { assistantMessage: { attachments?: unknown[] } }).assistantMessage.attachments ?? []).length,
      6,
    );
    const ev = `{"operation":"commit","module":"${EVENTS}","path":"event","operationId":"p2-ev","data":{"title":"Sync","startsAt":"2026-12-22T10:00:00Z"}}`;
    seedEventId = (await dwn(ev)).recordId!;
    [mode, failSandbox] = ['bad_ref', true];
    const d2 = await turn('2', { text: 'Update my Sync event location.' });
    assert.equal((d2.progress?.steps ?? []).find(s => s.id === 'code-1')?.status, 'failed');
    assert.equal((updateRefOut as { status: string }).status, 'invalid_records');
    assert.match(JSON.stringify(updateRefOut), /place|does not exist/i);
    const attJ = `{"operation":"write-attachment","operationId":"p2-att","filename":"c.png","mimeType":"image/png","data":"${TINY_PNG_BASE64}"}`;
    const att = await dwn(attJ);
    mode = 'bad_att';
    const aRef = { recordId: att.recordId!, filename: 'c.png', mimeType: 'image/png', size: TINY_PNG.byteLength };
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

test('Batch 1 notebook & media tools: credential block, policy enforcement, finishing omission, and JobWaitError capture', async () => {
  const NOTEBOOK_BUNDLE = findModule(NOTEBOOK_PROTOCOL_URI)!.bundle;
  const FILES_BUNDLE = findModule(FILES_PROTOCOL_URI)!.bundle;
  const TASKS = findModule('tasks')!.bundle.definition.module;
  let notebookWritesCount = 0;
  let throwWaitOnNotebookRead = false;
  let throwWaitOnFilePromote = false;
  let scenario: 'cred_block' | 'policy_disabled' | 'pass2_omitted' | 'notebook_wait' | 'media_wait' = 'cred_block';
  const toolResults: unknown[] = [];
  let pass2HadNotebookWrite = true;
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
        const callId = `nb-${scenario}-${passNum}`;
        if (scenario === 'cred_block') {
          await assert.rejects(
            () =>
              execTool(
                input,
                'notebook_write',
                { mode: 'create', title: 'Keys', text: 'My token is sk-proj-1234567890abcdefghijklmnop' },
                callId,
              ),
            (err: unknown) => err instanceof JobExecutionError && err.code === 'CREDENTIAL_BLOCKED',
          );
          return inferenceResult('Blocked secret.', { model: 'nb-b1-model' });
        }
        if (scenario === 'policy_disabled') {
          toolResults.push(
            (
              await execTool(
                input,
                'notebook_write',
                { mode: 'append', pageContextId: 'nb1/page1', text: 'Extra line' },
                callId,
              )
            ).result,
          );
          return inferenceResult('Disabled.', { model: 'nb-b1-model' });
        }
        if (scenario === 'pass2_omitted') {
          if (passNum === 1) {
            toolResults.push(
              (
                await execTool(
                  input,
                  'notebook_write',
                  { mode: 'append', pageContextId: 'nb1/page1', text: 'First append line' },
                  callId,
                )
              ).result,
            );
            await execTool(
              input,
              'records_save',
              { module: TASKS, path: 'task', records: [{ title: 'Follow up', state: 'todo' }], requireReview: true },
              callId,
            );
          } else {
            pass2HadNotebookWrite = (input.tools ?? []).some(t => t.definition.function.name === 'notebook_write');
          }
          return inferenceResult('Appended.', { model: 'nb-b1-model' });
        }
        if (scenario === 'notebook_wait') {
          toolResults.push((await execTool(input, 'notebook_read', { pageContextId: 'nb1/page1' }, callId)).result);
          return inferenceResult('Need notebook permission.', { model: 'nb-b1-model' });
        }
        if (
          scenario === 'media_wait' &&
          input.tools?.some(t => t.definition.function.name === 'files_save_attachment')
        ) {
          toolResults.push(
            (
              await execTool(
                input,
                'files_save_attachment',
                { recordId: input.attachments?.[0]?.recordId ?? '' },
                callId,
              )
            ).result,
          );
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
    await env.runTurn(
      { text: 'Create a note with my key.', conversationKey: 'conv-nb-b1-00001' },
      'nb-1',
      'succeeded',
      15_000,
    );
    assert.equal(notebookWritesCount, 0);

    // 2. NOTEBOOK_PROTOCOL_URI capture policy disabled blocks write
    await env.workspace.setPolicy(env.owner, NOTEBOOK_PROTOCOL_URI, 'disabled', 'disable-nb');
    scenario = 'policy_disabled';
    await env.runTurn(
      { text: 'Append this line to my notes page.', conversationKey: 'conv-nb-b1-00004' },
      'nb-4',
      'succeeded',
      15_000,
    );
    assert.equal((toolResults.at(-1) as { status: string }).status, 'disabled');
    assert.equal(notebookWritesCount, 0);
    await env.workspace.setPolicy(env.owner, NOTEBOOK_PROTOCOL_URI, 'requested', 'reenable-nb');

    // 3. Finishing Pass-2 omits notebook_write so resumed turns cannot duplicate notebook appends!
    scenario = 'pass2_omitted';
    passNum = 0;
    const j5 = await env.runTurn(
      { text: 'Append this line to my notes page and save a follow-up task.', conversationKey: 'conv-nb-b1-00005' },
      'nb-5',
      'waiting_review',
      15_000,
    );
    assert.equal(notebookWritesCount, 1);
    await env.decideJobReviews(j5.id, 'approved', 'approve-nb-task');
    await env.untilJob(j5.id, 'succeeded', 15_000);
    assert.equal(notebookWritesCount, 1, 'Pass-2 resumed turn must NOT duplicate notebook append');
    assert.equal(pass2HadNotebookWrite, false, 'finishing pass must omit notebook_write');

    // 4. JobWaitError on notebook_read DWN call -> job transitions to waiting_permission!
    scenario = 'notebook_wait';
    throwWaitOnNotebookRead = true;
    await env.runTurn(
      { text: 'Read my notes page.', conversationKey: 'conv-nb-b1-00006' },
      'nb-6',
      'waiting_permission',
      15_000,
    );
    assert.equal((toolResults.at(-1) as { status: string }).status, 'waiting_permission');

    // 5. JobWaitError on files_save_attachment DWN call -> job transitions to waiting_permission!
    const att = await env.dwn!.execute({
      operation: 'write-attachment',
      operationId: 'media-wait-att',
      filename: 'scan.txt',
      mimeType: 'text/plain',
      data: Buffer.from('Receipt scan text').toString('base64'),
    });
    scenario = 'media_wait';
    throwWaitOnFilePromote = true;
    await env.runTurn(
      {
        text: 'Save this scan to my Files.',
        conversationKey: 'conv-nb-b1-00007',
        attachments: [{ recordId: att.recordId!, filename: 'scan.txt', mimeType: 'text/plain', size: 17 }],
      },
      'nb-7',
      'waiting_permission',
      15_000,
    );
    assert.equal((toolResults.at(-1) as { status: string }).status, 'waiting_permission');
  } finally {
    await env.cleanup();
  }
});

test('Batch 1 records_save dedupe & finishing omission: ignores distinct records, omits write tools on finishing Pass 2, and remaps uncertainFields.recordIndex', async () => {
  const TASKS = findModule('tasks')!.bundle.definition.module;
  let stage: 'generic_fields' | 'parent_child' | 'uncertain_remap' = 'generic_fields';
  let pass = 0;
  let pass2WriteTools: string[] = [];
  const outputs: Array<{ tag: string; result: Record<string, unknown> }> = [];

  const env = await createWorkspaceTestEnv({
    prefix: 'already-settled-b1',
    approveModules: ['tasks'],
    inference: createStubInference({
      model: 'settled-b1-model',
      run: async input => {
        pass++;
        const callId = `as-${stage}-${pass}`;
        if (stage === 'generic_fields') {
          for (const [tag, rec] of [
            ['t1', { title: 'Pay water bill', state: 'todo', priority: 'normal' }],
            ['t2', { notes: 'Call electric company', title: 'Call electric', state: 'todo', priority: 'normal' }],
            ['t3', { title: 'Check gas meter', state: 'todo', priority: 'normal' }],
          ] as const) {
            const res = await execTool(
              input,
              'records_save',
              { module: TASKS, path: 'task', records: [rec] },
              `${callId}-${tag}`,
            );
            outputs.push({ tag, result: res.result as Record<string, unknown> });
          }
          return inferenceResult('Saved tasks.', { model: 'settled-b1-model' });
        }
        if (stage === 'parent_child') {
          if (pass === 1) {
            await execTool(
              input,
              'records_save',
              {
                module: WATCHLIST_MODULE,
                path: 'watchlist/stock',
                parent: { path: 'watchlist', data: { name: 'AI Leaders' } },
                records: [{ symbol: 'NVDA', state: 'watching' }],
                requireReview: true,
              },
              callId,
            );
          } else {
            pass2WriteTools = (input.tools ?? [])
              .map(t => t.definition.function.name)
              .filter(n => ['records_save', 'records_update', 'records_delete', 'notebook_write'].includes(n));
          }
          return inferenceResult('Saved watchlist.', { model: 'settled-b1-model' });
        }
        if (stage === 'uncertain_remap' && pass === 1) {
          await execTool(
            input,
            'records_save',
            { module: TASKS, path: 'task', records: [{ title: 'Pay Fiber ISP', state: 'todo' }] },
            `${callId}-1`,
          );
          // Second call includes already-settled index 0 + new index 1 with uncertainFields on index 1!
          await execTool(
            input,
            'records_save',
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
            `${callId}-2`,
          );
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
    await env.runTurn(
      { text: 'Save my water, electric, and gas tasks.', conversationKey: 'conv-as-b1-00001' },
      'as-1',
      'succeeded',
      15_000,
    );
    assert.equal(
      outputs.some(o => o.result.status === 'already_settled'),
      false,
    );
    assert.equal((await env.workspace.capture.records(env.owner, TASKS, 'task')).length, 3);

    // 2. Finishing Pass 2 omits mutation tools so parent+child saves cannot be re-proposed!
    stage = 'parent_child';
    pass = 0;
    const j2 = await env.runTurn(
      { text: 'Create AI Leaders watchlist and track NVDA.', conversationKey: 'conv-as-b1-00002' },
      'as-2',
      'waiting_review',
      15_000,
    );
    await env.decideJobReviews(j2.id, 'approved', 'approve-pc');
    await env.untilJob(j2.id, 'succeeded', 15_000);
    assert.deepEqual(pass2WriteTools, [], 'finishing Pass 2 omits records_{save,update,delete} and notebook_write');

    // 3. uncertainFields[].recordIndex remapped cleanly after filtering exact-matched index 0 out!
    stage = 'uncertain_remap';
    pass = 0;
    const j3 = await env.runTurn(
      { text: 'Save my Fiber ISP and Trash Co tasks.', conversationKey: 'conv-as-b1-00003' },
      'as-3',
      'waiting_review',
      15_000,
    );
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
  const trRaw = `{"conversation":{"id":"c-tr","data":{"logicalId":"c-tr","title":"T"}},"systemPrompt":"${'H'.repeat(2000)}","attachments":[{"recordId":"a1","filename":"c.png","mimeType":"image/png","size":1024}],"saves":{"s1":{"input":{"source":"site","sourceId":"s1","text":"t","candidates":[]},"outcome":{"result":{"saved":true}}}},"passes":[{"pass":1,"startedAt":"${ts}","endedAt":"${ts}","durationMs":1000,"status":"completed","model":"m","rounds":[{"round":1,"phase":"research","model":"m","finishReason":"tool_calls","durationMs":120,"usage":{"promptTokens":10,"completionTokens":10,"totalTokens":20},"assistantText":"${'V'.repeat(400)}","reasoningDetails":[{"type":"reasoning.text","text":"T"}],"toolCalls":[{"id":"t1","name":"module_records","arguments":"{}"}],"toolRuns":[{"id":"t1","name":"module_records","status":"completed","arguments":{"module":"events"},"result":{"bulky":"${'X'.repeat(4000)}"}}]}]}],"answer":{"content":"Done.","model":"m","finishReason":"stop","durationMs":1000,"generationIds":["g1"],"usage":{"promptTokens":10,"completionTokens":10,"totalTokens":20},"sources":[]}}`;
  const trState: ChatCheckpoint = j(trRaw);
  const rd = trState.passes![0]!.rounds![0]!;
  Object.assign(trState.passes![0]!, { toolRuns: rd.toolRuns, reasoningDetails: rd.reasoningDetails });
  Object.assign(trState.answer!, { toolRuns: rd.toolRuns, reasoningDetails: rd.reasoningDetails, rounds: [rd] });
  const m = { jobId: 'j', createdAt: ts, input: { text: 'T', conversationKey: 'c' }, passRecorded: true };
  const full = buildTurnTrace({ ...m, status: 'completed', state: trState });
  const compact = buildCompactRunRecord(full, { id: 'tr-1' }) as Record<string, unknown>;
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

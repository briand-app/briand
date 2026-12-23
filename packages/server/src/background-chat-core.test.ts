import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { moduleDirectory } from '@briand/shared/module-directory';
import { JobWaitError } from './background-job-runner.js';
import {
  combinedWait,
  describeAppBuildStatusForResume,
  isSimpleGeneralTurn,
  matchesPriorQueuedBuildIntent,
  needsDeepReasoning,
  needsLiveWebLookup,
  requestedAppChange,
  requestedPublication,
  requiresFreshRecordSaveForBuild,
} from './chat/index.js';
import { InferenceError } from './inference.js';
import { isDirectRecordRequest, isExplicitSaveRequest } from './record-requests.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  inferenceResult,
  until,
} from './test-support/background-workspace-harness.js';
import { draftTurnPlan, isCompoundMultiStepRequest } from './turn-plan.js';

test('public release requires an affirmative instruction about the app in this turn', () => {
  for (const text of [
    'Build and publish a watchlist dashboard.',
    'Please publish it.',
    'Could you put the app online?',
    'I want you to deploy this app.',
  ])
    assert.equal(requestedPublication(text), true, text);
  for (const text of [
    'Show me how to publish.',
    'Build an app with a button to publish a post.',
    'Build a preview so I can publish it later.',
    'Make a preview; do not publish it.',
    'Make an app for this.',
    'Can I publish it?',
    'Build a UI with the label “publish it”.',
  ])
    assert.equal(requestedPublication(text), false, text);
});

test('a durable chat retries an elapsed worker deadline without review and reuses its generated reply', async () => {
  let inferenceCalls = 0;
  let interruptedReply = false;
  let env!: Awaited<ReturnType<typeof createWorkspaceTestEnv>>;
  env = await createWorkspaceTestEnv({
    prefix: 'chat',
    inference: createStubInference({
      model: 'test-background-model',
      run: async input => {
        inferenceCalls++;
        assert.equal(input.execution, 'background');
        assert.equal(input.messages.at(-1)?.content, 'Tell me how background jobs work.');
        assert.equal(
          input.tools?.some(tool => tool.definition.function.name === 'fleet_spawn_worker'),
          false,
        );
        input.onEvent?.({ type: 'delta', content: 'Your work continues after you leave.' });
        return inferenceResult('Your work continues after you leave.', {
          model: 'test-background-model',
          usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
          durationMs: 20,
        });
      },
    }),
    executeBackgroundData: async (owner, op: BackgroundDataOperation, options, fallback) => {
      assert.equal(owner, env.owner);
      if (
        !interruptedReply &&
        op.operation === 'commit' &&
        op.module === BRIAND_PROTOCOL_URI &&
        op.path === 'message' &&
        op.data.role === 'assistant'
      ) {
        interruptedReply = true;
        throw Object.assign(new Error('Simulated worker deadline after generated answer checkpoint.'), {
          status: 409,
          code: 'JOB_LEASE_LOST',
        });
      }
      return fallback(op, options);
    },
  });
  try {
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Tell me how background jobs work.', conversationKey: 'conversation-background-test' },
      'user-message-1',
    );
    const completed = await env.untilJob(job.id, 'succeeded', { timeoutMs: 20_000, failOnUnexpectedWaiting: true });
    const result = completed.result as {
      conversation: { id: string };
      userMessage: { id: string };
      assistantMessage: { id: string; content: string };
    };
    assert.equal(inferenceCalls, 1, 'Retry must use the durable generated-answer checkpoint');
    assert.equal(interruptedReply, true);
    assert.equal(result.assistantMessage.content, 'Your work continues after you leave.');
    const messages = await env.dwn!.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message' });
    assert.equal(messages.records?.length, 2);
    assert.equal(messages.records?.filter(record => record.data.role === 'assistant').length, 1);
    const user = messages.records!.find(record => record.data.role === 'user')!;
    const answer = messages.records!.find(record => record.data.role === 'assistant')!;
    assert.ok(
      String(answer.data.createdAt) > String(user.data.createdAt),
      'Reloaded history must preserve turn order without random record-ID ties.',
    );
    assert.equal(answer.data.replyTo, user.data.logicalId);
    const conversation = (
      await env.dwn!.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation' })
    ).records![0];
    assert.equal(conversation.data.updatedAt, answer.data.createdAt);
    assert.equal(
      env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Tell me how background jobs work.', conversationKey: 'conversation-background-test' },
        'user-message-1',
      ).id,
      job.id,
    );
  } finally {
    await env.cleanup();
  }
});

test('isExplicitSaveRequest and requestedAppChange distinguish explicit save commands, questions, and app requests', () => {
  assert.equal(isExplicitSaveRequest('Track these stocks and explain the risk: GOOG'), true);
  assert.equal(isExplicitSaveRequest('Add those to my watchlist'), true);
  assert.equal(isExplicitSaveRequest('Find the top 3 links and bookmark them.'), true);
  assert.equal(
    isExplicitSaveRequest('Find the Art Basel events in Miami and make me an event calendar from it.'),
    true,
  );
  assert.equal(isExplicitSaveRequest('How should I track these stocks?'), false);
  assert.equal(isExplicitSaveRequest('How should I find and track these stocks?'), false);
  assert.equal(isExplicitSaveRequest('I paid $40 for lunch today.'), false);
  assert.equal(isExplicitSaveRequest("Find them, don't save them."), false);

  assert.equal(isDirectRecordRequest('Add a dark mode toggle to my Events app.'), false);
  assert.equal(isExplicitSaveRequest('Add a dark mode toggle to my Events app.'), false);
  assert.equal(isExplicitSaveRequest('Add a search bar and dark mode toggle to my Events app.'), false);
  assert.equal(isExplicitSaveRequest('Create an interactive calendar from my saved events.'), false);
  assert.equal(isExplicitSaveRequest('Create a calendar from my saved events.'), false);

  assert.equal(requiresFreshRecordSaveForBuild('Add a dark mode toggle to my Events app.', true), false);
  assert.equal(requiresFreshRecordSaveForBuild('Add a dark mode toggle to my Events app.', false), false);
  assert.equal(requiresFreshRecordSaveForBuild('Add a dark mode toggle to my calendar app.', true), false);
  assert.equal(requiresFreshRecordSaveForBuild('Add a dark mode toggle.', true), false);
  assert.equal(requiresFreshRecordSaveForBuild('Create an interactive calendar from my saved events.', false), false);
  assert.equal(requiresFreshRecordSaveForBuild('Create a calendar from my saved events.', false), false);
  assert.equal(
    requiresFreshRecordSaveForBuild(
      'Build two separate apps for my events: an upcoming agenda and a venue breakdown.',
      false,
    ),
    false,
  );
  assert.equal(
    requiresFreshRecordSaveForBuild('Save these 3 events and build an interactive calendar app.', false),
    true,
  );
  assert.equal(requiresFreshRecordSaveForBuild('Save these 3 events into an interactive calendar app.', false), true);
  assert.equal(
    requiresFreshRecordSaveForBuild('Add AAPL and NVDA to my watchlist and build a stock tracker.', false),
    true,
  );
  assert.equal(requiresFreshRecordSaveForBuild('Add AAPL to my watchlist and update my stock app.', true), true);
  assert.equal(
    requiresFreshRecordSaveForBuild('Add the new conference to my calendar and update my Events app to show it.', true),
    true,
  );
  assert.equal(
    requiresFreshRecordSaveForBuild('Schedule a dentist appointment tomorrow and update my Events app.', true),
    true,
  );
  assert.equal(
    requiresFreshRecordSaveForBuild(
      'Add a dark mode toggle to my Events app and save my dentist appointment tomorrow at 2pm.',
      true,
    ),
    true,
  );

  assert.equal(requestedAppChange('Build an app from my watchlist', false, false), true);
  assert.equal(requestedAppChange('Build an interactive map app', false, false), true);
  assert.equal(requestedAppChange('Build me an interactive calendar for my events', false, false), true);
  assert.equal(requestedAppChange('Create an interactive calendar from my saved events.', false, false), true);
  assert.equal(requestedAppChange('Add a dark mode toggle to my Events app.', true, false), true);
  assert.equal(requestedAppChange('Would you add a dark mode toggle to my Events app?', true, false), true);
  assert.equal(requestedAppChange('Create a venue explorer for my saved places', false, false), true);
  assert.equal(requestedAppChange('Make one from my bookmarks', false, true), true);
  assert.equal(requestedAppChange('Turn these into an interactive workspace', false, true), true);
  assert.equal(
    requestedAppChange('Find the Art Basel events in Miami and make me an event calendar from it.', false, true),
    false,
  );
  assert.equal(requestedAppChange('Show me a map', false, true), false);
  assert.equal(requestedAppChange('Make a schedule for dinner', false, true), false);
  assert.equal(requestedAppChange("Don't build an interactive map", false, true), false);
  assert.equal(requestedAppChange('Show me it', false, true), false);
  assert.equal(requestedAppChange('Revise the filters', true, true), true);
});

test('feature additions in a new app request do not require new records', () => {
  for (const text of [
    'Build a dashboard for my existing events and add a map.',
    'Build a calendar app for my saved events and add search and filters.',
    'Build a calendar app from my saved events and add a weekly view.',
  ]) {
    assert.equal(isExplicitSaveRequest(text), false, text);
    assert.equal(requiresFreshRecordSaveForBuild(text, false), false, text);
  }
  for (const text of [
    'Add a conference to my calendar and build a dashboard.',
    'Save these events and build a dashboard and add a map.',
    'Build a dashboard and add a map to my bookmarks.',
  ]) {
    assert.equal(isExplicitSaveRequest(text), true, text);
    assert.equal(requiresFreshRecordSaveForBuild(text, false), true, text);
  }
});

test('matchesPriorQueuedBuildIntent distinguishes distinct apps over identical collections while collapsing reworded duplicates', () => {
  const EVENTS = 'https://enbox.id/modules/events/v1';
  const PLACES = 'https://enbox.id/modules/places/v1';
  const priorCalendar = {
    explicitModules: [EVENTS],
    resolvedModules: [EVENTS],
    request: 'Build a Miami events calendar.',
  };

  // Reworded duplicates of the same calendar collapse:
  assert.equal(
    matchesPriorQueuedBuildIntent(priorCalendar, {
      explicitModules: [EVENTS],
      request: 'Build a Miami events calendar again.',
    }),
    true,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(priorCalendar, {
      explicitModules: [EVENTS],
      request: 'Create an interactive schedule for my events.',
    }),
    true,
  );
  assert.equal(matchesPriorQueuedBuildIntent(priorCalendar, { explicitModules: [EVENTS] }), true);
  assert.equal(matchesPriorQueuedBuildIntent(priorCalendar, {}), true);

  // Distinct apps over the exact same collection do NOT collapse:
  assert.equal(
    matchesPriorQueuedBuildIntent(priorCalendar, { explicitModules: [EVENTS], request: 'Build a Miami venue map.' }),
    false,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(priorCalendar, {
      explicitModules: [EVENTS],
      request: 'Build a venue analytics breakdown chart.',
    }),
    false,
  );
  // Distinct apps of the SAME type over the same collection compare meaningful subjects first:
  assert.equal(
    matchesPriorQueuedBuildIntent(
      { explicitModules: [EVENTS], resolvedModules: [EVENTS], request: 'Work calendar' },
      { explicitModules: [EVENTS], request: 'Family calendar' },
    ),
    false,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(
      { explicitModules: [EVENTS], resolvedModules: [EVENTS], request: 'Work calendar' },
      { explicitModules: [EVENTS], request: 'Personal calendar' },
    ),
    false,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(
      { explicitModules: [EVENTS], resolvedModules: [EVENTS], request: 'Build a work calendar for upcoming events.' },
      { explicitModules: [EVENTS], request: 'Build a family calendar for upcoming events.' },
    ),
    false,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(
      { explicitModules: [EVENTS], resolvedModules: [EVENTS], request: 'Art Basel talks calendar.' },
      { explicitModules: [EVENTS], request: 'Art Basel parties calendar.' },
    ),
    false,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(
      { explicitModules: [EVENTS], resolvedModules: [EVENTS], request: 'Events calendar' },
      { explicitModules: [EVENTS], request: 'Family calendar' },
      'Build two separate calendars: one for work and one for family.',
    ),
    false,
  );
  // Same-subject reworded duplicate still collapses:
  assert.equal(
    matchesPriorQueuedBuildIntent(
      { explicitModules: [EVENTS], resolvedModules: [EVENTS], request: 'Work calendar' },
      { explicitModules: [EVENTS], request: 'Create an interactive work calendar for my saved events.' },
    ),
    true,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(
      { explicitModules: [EVENTS], resolvedModules: [EVENTS], request: 'Calendar of Art Basel talks.' },
      { explicitModules: [EVENTS], request: 'Calendar of family birthdays.' },
    ),
    false,
  );
  // Different modules or different appId never collapse:
  assert.equal(
    matchesPriorQueuedBuildIntent(priorCalendar, {
      explicitModules: [EVENTS, PLACES],
      request: 'Build a Miami events calendar.',
    }),
    false,
  );
  assert.equal(
    matchesPriorQueuedBuildIntent(priorCalendar, {
      appId: 'app-existing123',
      explicitModules: [EVENTS],
      request: 'Build a Miami events calendar.',
    }),
    false,
  );
});

test('describeAppBuildStatusForResume maps every BackgroundJobStatus exhaustively without misreporting waiting_configuration as building', () => {
  const allStatuses = [
    'queued',
    'running',
    'waiting_permission',
    'waiting_review',
    'waiting_configuration',
    'succeeded',
    'failed',
    'cancelled',
  ] as const;

  const outputs = Object.fromEntries(
    allStatuses.map(status => [
      status,
      describeAppBuildStatusForResume(
        status,
        status === 'failed' || status === 'waiting_configuration' ? 'missing key' : undefined,
      ),
    ]),
  );
  assert.match(outputs.queued, /building/i);
  assert.match(outputs.running, /building/i);
  assert.match(outputs.succeeded, /preview is ready/i);
  assert.match(outputs.waiting_permission, /waiting for a quick decision/i);
  assert.match(outputs.waiting_review, /waiting for a quick decision/i);
  assert.match(outputs.waiting_configuration, /server configuration/i);
  assert.match(outputs.waiting_configuration, /missing key/i);
  assert.doesNotMatch(outputs.waiting_configuration, /confirm the app preview is building/i);
  assert.match(outputs.failed, /failed \(missing key\)/i);
  assert.doesNotMatch(outputs.failed, /building/i);
  assert.match(outputs.cancelled, /cancelled/i);
  assert.doesNotMatch(outputs.cancelled, /building/i);
});

test('isSimpleGeneralTurn, needsLiveWebLookup, and needsDeepReasoning route fast general turns while preserving personal, live-web, and analytical paths', () => {
  for (const simple of ['What is the capital of France?', 'Tell me a quick joke', 'How many ounces in a cup?', 'Hi!']) {
    assert.equal(isSimpleGeneralTurn(simple), true, simple);
    assert.equal(needsLiveWebLookup(simple), false, simple);
    assert.equal(needsDeepReasoning(simple), false, simple);
  }
  for (const live of [
    "What's the weather going to be like today in Miami?",
    "What's the weather in Miami?",
    'Who won the Heat game?',
    'What is the latest Bitcoin price?',
    'Summarize https://example.com/news',
  ]) {
    assert.equal(needsLiveWebLookup(live), true, live);
  }
  for (const personal of [
    'What is on my schedule tomorrow?',
    'Remember that I prefer tea over coffee',
    'Add NVDA to my watchlist',
    'Check my notes from yesterday',
    'Compare Python and Rust tradeoffs in detail',
    'Build a budget tracker app',
    'What did we decide about the trip?',
  ]) {
    assert.equal(isSimpleGeneralTurn(personal), false, personal);
  }
  assert.equal(needsDeepReasoning('Analyze the pros and cons of these two architectures'), true);
  assert.equal(needsDeepReasoning('What is on my schedule tomorrow?'), false);
});

test('simple general turns skip memory/message scans on new chats, pass disableReasoning, and emit answerReady with partialText before post-writes', async () => {
  const queriedPathsBeforeInference: string[] = [];
  let inferenceStarted = false;
  const seenRequests: Array<{ disableReasoning?: boolean; memoriesLen: number }> = [];
  let sawAnswerReadyBeforeAssistantWrite = false;
  let releaseAssistantWrite!: () => void;
  const holdAssistantWrite = new Promise<void>(resolve => {
    releaseAssistantWrite = resolve;
  });
  let turnJobId = '';
  let env!: Awaited<ReturnType<typeof createWorkspaceTestEnv>>;
  env = await createWorkspaceTestEnv({
    prefix: 'fast-path',
    inference: createStubInference({
      model: 'fast-path-test',
      run: async input => {
        inferenceStarted = true;
        seenRequests.push({ disableReasoning: input.disableReasoning, memoriesLen: input.memories?.length ?? 0 });
        input.onEvent?.({ type: 'delta', content: 'Paris is the capital of France.' });
        return inferenceResult('Paris is the capital of France.', {
          model: 'fast-path-test',
          usage: { promptTokens: 5, completionTokens: 8, totalTokens: 13 },
          durationMs: 5,
          generationIds: ['gen-fast-1'],
        });
      },
    }),
    executeBackgroundData: async (_owner, op: BackgroundDataOperation, options, fallback) => {
      if (op.operation === 'query' && !inferenceStarted)
        queriedPathsBeforeInference.push(`${op.module}:${op.path ?? ''}:${op.recordId ?? ''}`);
      if (op.operation === 'commit' && op.path === 'message' && op.data?.role === 'assistant') {
        const snap = env.ledger.get(env.owner, turnJobId);
        if (
          snap.status === 'running' &&
          snap.progress?.answerReady === true &&
          snap.progress?.text === 'Paris is the capital of France.'
        ) {
          sawAnswerReadyBeforeAssistantWrite = true;
        }
        await holdAssistantWrite;
      }
      return fallback(op, options);
    },
  });
  try {
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'What is the capital of France?', conversationKey: 'fast-path-conv-1' },
      'fast-turn-1',
    );
    turnJobId = job.id;
    await until(
      () => sawAnswerReadyBeforeAssistantWrite,
      'verified answer text and answerReady before assistantMessage DWN write finishes',
      10_000,
      10,
    );
    assert.equal(
      sawAnswerReadyBeforeAssistantWrite,
      true,
      'verified answer text and answerReady should be visible before assistantMessage DWN write finishes',
    );
    releaseAssistantWrite();
    await env.untilJob(job.id, 'succeeded', 10_000);
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0].disableReasoning, true);
    assert.equal(seenRequests[0].memoriesLen, 0);
    assert.equal(
      queriedPathsBeforeInference.some(p => p.includes(':memory:')),
      false,
      'simple general turn should skip memory scan',
    );
    assert.equal(
      queriedPathsBeforeInference.some(p => p.includes(':purge:')),
      false,
      'simple general turn should skip purge scan',
    );
    assert.equal(
      queriedPathsBeforeInference.some(p => p.includes(':message:')),
      false,
      'new conversation should skip message scan',
    );
    assert.equal(
      env.ledger.list(env.owner, { kind: 'capture.records' }).length,
      0,
      'simple general turn should not enqueue passive capture.records',
    );
  } finally {
    releaseAssistantWrite();
    await env.cleanup();
  }
});

test('background chat exposes geocode_places tool and resolves public venues into places/v1 coordinates and addresses', async () => {
  const fetchCalls: string[] = [];
  const geocodeFetch: typeof fetch = async input => {
    const url = new URL(String(input));
    fetchCalls.push(url.searchParams.get('q') ?? '');
    return Response.json({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-80.1361, 25.7949] },
          properties: {
            name: 'Miami Beach Convention Center',
            housenumber: '1901',
            street: 'Convention Center Drive',
            city: 'Miami Beach',
            state: 'Florida',
            postcode: '33139',
            country: 'United States',
            countrycode: 'US',
          },
        },
      ],
    });
  };
  let toolOutput: Record<string, unknown> | undefined;
  const env = await createWorkspaceTestEnv({
    prefix: 'geocode-chat',
    inference: createStubInference({
      model: 'geocode-tool-test',
      run: async input => {
        const geocodeTool = input.tools?.find(item => item.definition.function.name === 'geocode_places');
        assert.ok(geocodeTool, 'geocode_places tool should be registered on background turns');
        input.onEvent?.({
          type: 'tool',
          tool: {
            id: 'geo-1',
            name: 'geocode_places',
            status: 'running',
            arguments: { queries: ['Miami Beach Convention Center, Miami Beach, FL'] },
          },
        });
        const { result } = await geocodeTool.execute(
          { queries: ['Miami Beach Convention Center, Miami Beach, FL'] },
          { signal: input.signal ?? new AbortController().signal, callId: 'geo-1' },
        );
        input.onEvent?.({
          type: 'tool',
          tool: { id: 'geo-1', name: 'geocode_places', status: 'completed', arguments: {} },
        });
        toolOutput = result as Record<string, unknown>;
        return inferenceResult('Located Miami Beach Convention Center.', {
          model: 'geocode-tool-test',
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          durationMs: 5,
          generationIds: ['gen-geo-1'],
        });
      },
    }),
    workspace: { geocodeFetch },
  });
  try {
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Save Miami Beach Convention Center to my places.', conversationKey: 'geocode-chat-conv-1' },
      'geocode-turn-1',
    );
    await env.untilJob(job.id, 'succeeded', 15_000);
    assert.equal(toolOutput?.status, 'ok');
    assert.equal(toolOutput?.matchedCount, 1);
    const items = toolOutput?.results as Array<{
      matched: boolean;
      coordinates?: { latitude: number; longitude: number };
      address?: { countryCode?: string };
    }>;
    assert.deepEqual(items[0]?.coordinates, { latitude: 25.7949, longitude: -80.1361 });
    assert.equal(items[0]?.address?.countryCode, 'US');
    assert.equal(fetchCalls.length, 1);
    const steps = (env.ledger.get(env.owner, job.id).progress?.steps ?? []) as Array<{ label: string }>;
    assert.ok(
      steps.some(step => step.label === 'Locating venues'),
      `Expected Locating venues step in ${JSON.stringify(steps)}`,
    );
  } finally {
    await env.cleanup();
  }
});

test('assistant.turn caps INFERENCE_TIMEOUT retries at 2 attempts and reports JOB_TIMED_OUT instead of cancelled', async () => {
  let attemptsSeen = 0;
  const env = await createWorkspaceTestEnv({
    prefix: 'timeout-cap',
    inference: createStubInference({
      model: 'timeout-cap-test',
      run: async () => {
        attemptsSeen++;
        throw new InferenceError('This request took too long to finish.', 408, 'INFERENCE_TIMEOUT');
      },
    }),
  });
  try {
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Over the next 6 months find all US AI and Identity conferences.', conversationKey: 'timeout-cap-conv' },
      'timeout-cap-1',
    );
    const failed = await env.untilJob(job.id, 'failed', 20_000);
    assert.equal(failed.error?.code, 'JOB_TIMED_OUT');
    assert.equal(attemptsSeen, 2, 'deterministic timeout retries at most once instead of 4×');
    assert.equal(failed.attempts, 2);
  } finally {
    await env.cleanup();
  }
});

test('P2 regressions: requestedAppChange negation/multi-verb handling, turn-plan word boundaries & unique IDs, and combinedWait bare renewal priority', async () => {
  // 1. requestedAppChange false-negation & first-verb stop fixes
  assert.equal(
    requestedAppChange('Build an expense tracker app without making duplicate entries.', false, false),
    true,
  );
  assert.equal(requestedAppChange("Create a budget app, don't make it cluttered.", false, false), true);
  assert.equal(requestedAppChange('Show me my events and then build me an interactive calendar.', false, false), true);
  assert.equal(requestedAppChange('Give me a quick overview and create a budget tracker.', false, false), true);
  // True negations still return false
  assert.equal(requestedAppChange('Save these without building an app.', false, false), false);
  assert.equal(requestedAppChange("Don't create an app yet.", false, false), false);

  // 2. turn-plan.ts unparenthesized \b fix ("sitemap" must not match "map"; "blog" must not match "log")
  assert.equal(isCompoundMultiStepRequest('Find sitemap details and save them to my blog.'), false);
  assert.equal(isCompoundMultiStepRequest('Find conference venues on a map and save them to my calendar.'), true);

  // 3. turn-plan.ts duplicate step-2 ID collision fix
  const stubInf = createStubInference({
    model: 'plan-dup-id',
    generate: async () =>
      generateResult(
        JSON.stringify({
          summary: 'Research and save',
          steps: [
            { id: 'step-2', title: 'Look up details' },
            { id: 'step-2', title: 'Save records' },
            { id: 'step-2', title: 'Summarize findings' },
          ],
        }),
      ),
  });
  const plan = await draftTurnPlan(stubInf, 'Find events and save them to my calendar.');
  assert.equal(plan.steps.length, 3);
  assert.equal(new Set(plan.steps.map(s => s.id)).size, 3, `step IDs must be unique: ${JSON.stringify(plan.steps)}`);

  // 4. combinedWait returns bare renewal wait (no permissionRequest) even when ordered AFTER a module wait
  const directory = moduleDirectory();
  const billsUri = directory.find(item => item.bundle.id === 'bills')!.bundle.definition.module;
  const moduleWait = new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Bills.', {
    permissionRequest: { modules: [billsUri], access: 'write' },
  });
  const bareRenewalWait = new JobWaitError(
    'waiting_permission',
    'BACKGROUND_PERMISSION_REQUIRED',
    'Reconnect wallet access.',
  );
  assert.equal(combinedWait([moduleWait, bareRenewalWait], directory), bareRenewalWait);
});

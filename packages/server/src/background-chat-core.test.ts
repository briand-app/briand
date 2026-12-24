import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { findModule, moduleDirectory } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { JobWaitError } from './background-job-runner.js';
import {
  combinedWait,
  describeAppBuildStatusForResume,
  isSimpleGeneralTurn,
  needsDeepReasoning,
  needsLiveWebLookup,
  requestedAppChange,
  requestedPublication,
} from './chat/index.js';
import { buildMediaTools } from './chat/tools/media.js';
import type { ChatTurnContext } from './chat/types.js';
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
  assert.equal(
    requestedAppChange('Build an expense tracker app without making duplicate entries.', false, false),
    true,
  );
  assert.equal(requestedAppChange("Create a budget app, don't make it cluttered.", false, false), true);
  assert.equal(requestedAppChange('Show me my events and then build me an interactive calendar.', false, false), true);
  assert.equal(requestedAppChange('Give me a quick overview and create a budget tracker.', false, false), true);
  assert.equal(requestedAppChange('Save these without building an app.', false, false), false);
  assert.equal(requestedAppChange("Don't create an app yet.", false, false), false);
});

test('feature additions in a new app request do not require new records', () => {
  for (const text of [
    'Build a dashboard for my existing events and add a map.',
    'Build a calendar app for my saved events and add search and filters.',
    'Build a calendar app from my saved events and add a weekly view.',
  ]) {
    assert.equal(isExplicitSaveRequest(text), false, text);
  }
  for (const text of [
    'Add a conference to my calendar and build a dashboard.',
    'Save these events and build a dashboard and add a map.',
    'Build a dashboard and add a map to my bookmarks.',
  ]) {
    assert.equal(isExplicitSaveRequest(text), true, text);
  }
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

test('P2 regressions: turn-plan boundaries & unique IDs and combinedWait bare renewal priority', async () => {
  assert.equal(isCompoundMultiStepRequest('Find sitemap details and save them to my blog.'), false);
  assert.equal(isCompoundMultiStepRequest('Find conference venues on a map and save them to my calendar.'), true);
  const raw =
    '{"summary":"R","steps":[{"id":"step-2","title":"A"},{"id":"step-2","title":"B"},{"id":"step-2","title":"C"}]}';
  const inf = createStubInference({ model: 'p', generate: async () => generateResult(raw) });
  const plan = await draftTurnPlan(inf, 'Find events and save them to my calendar.');
  assert.equal(new Set(plan.steps.map(s => s.id)).size, 3);
  const dir = moduleDirectory();
  const bills = dir.find(i => i.bundle.id === 'bills')!.bundle.definition.module;
  const req = { permissionRequest: { modules: [bills], access: 'write' } };
  const modW = new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Bills', req);
  const renew = new JobWaitError('waiting_permission', 'BACKGROUND_PERMISSION_REQUIRED', 'Reconnect.');
  assert.equal(combinedWait([modW, renew], dir), renew);
});

test('Pass-1 committed save + Pass-1 notebook_write permission wait keeps notebook_write available on Pass 2 after permission is granted', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const NOTEBOOK_BUNDLE = findModule(NOTEBOOK_PROTOCOL_URI)!.bundle;
  let notebookAllowed = false;
  let pass = 0;
  let pass2ToolNames: string[] = [];
  let pass2Research: boolean | undefined;
  let pass2NotebookResult: Record<string, unknown> | undefined;
  let notebookWriteCalls = 0;

  const env = await createWorkspaceTestEnv({
    prefix: 'pending-tool-wait',
    approveModules: ['events'],
    executeBackgroundData: async (_owner, op: BackgroundDataOperation, opts, fallback) => {
      if (op.operation === 'notebook-write') {
        notebookWriteCalls++;
        return {
          notebookPage: {
            pageContextId: op.pageContextId,
            text: op.text,
            deltaCount: notebookWriteCalls,
            deltaRecordId: `delta-${notebookWriteCalls}`,
          },
        };
      }
      const res = (await fallback(op, opts)) as BackgroundDataResult;
      if (op.operation === 'status') {
        return {
          ...res,
          modules: res.modules?.filter(uri => notebookAllowed || uri !== NOTEBOOK_PROTOCOL_URI),
        };
      }
      return res;
    },
    inference: createStubInference({
      model: 'pending-tool-wait-model',
      run: async input => {
        pass++;
        const toolNames = (input.tools ?? []).map(t => t.definition.function.name);
        if (pass === 1) {
          const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
          const nbWriteTool = input.tools!.find(t => t.definition.function.name === 'notebook_write')!;
          const saveRes = await saveTool.execute(
            {
              module: EVENTS,
              path: 'event',
              records: [{ title: 'Dentist appointment', startsAt: '2027-05-10T14:00:00-04:00' }],
            },
            { signal: input.signal!, callId: 'save-ev-1' },
          );
          assert.equal((saveRes.result as { records?: Array<{ status: string }> }).records?.[0]?.status, 'saved');
          const nbRes = await nbWriteTool.execute(
            { mode: 'create', title: 'Dentist prep', text: '- Bring insurance card' },
            { signal: input.signal!, callId: 'nb-write-1' },
          );
          assert.equal((nbRes.result as { status: string }).status, 'waiting_permission');
          return inferenceResult('Saved your dentist appointment; allow Notebook access to save the checklist.', {
            model: 'pending-tool-wait-model',
            durationMs: 2,
          });
        }
        pass2ToolNames = toolNames;
        pass2Research = input.research;
        const nbWriteTool = input.tools!.find(t => t.definition.function.name === 'notebook_write');
        assert.ok(nbWriteTool, 'notebook_write must remain available on Pass 2 after permission grant');
        const nbRes = await nbWriteTool.execute(
          { mode: 'create', title: 'Dentist prep', text: '- Bring insurance card' },
          { signal: input.signal!, callId: 'nb-write-2' },
        );
        pass2NotebookResult = nbRes.result as Record<string, unknown>;
        return inferenceResult('Saved both your dentist appointment and your Notebook prep checklist.', {
          model: 'pending-tool-wait-model',
          durationMs: 2,
        });
      },
    }),
  });

  try {
    await env.f.approveModule(NOTEBOOK_BUNDLE);
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Save my dentist appointment tomorrow at 2pm to Events and write a prep checklist in my Notebook.',
        conversationKey: 'pending-tool-wait-conv',
      },
      'pending-tool-wait-1',
    );
    const waiting = await env.untilJob(job.id, 'waiting_permission', 20_000);
    assert.deepEqual((waiting.result as { permissionRequest?: unknown }).permissionRequest, {
      modules: [NOTEBOOK_PROTOCOL_URI],
      access: 'write',
    });

    notebookAllowed = true;
    await env.workspace.authorizeJob(env.owner, job.id, [NOTEBOOK_PROTOCOL_URI], 'write');
    await env.untilJob(job.id, 'succeeded', 20_000);

    assert.equal(pass, 2);
    assert.notEqual(pass2Research, false, 'Pass 2 after non-save tool wait must not be forced into finishing mode');
    assert.equal(pass2ToolNames.includes('notebook_write'), true);
    assert.equal(pass2ToolNames.includes('records_save'), true);
    assert.equal(pass2NotebookResult?.status, 'saved');
    assert.equal(notebookWriteCalls, 1);
    const events = (await env.dwn!.execute({ operation: 'query', module: EVENTS, path: 'event' })).records ?? [];
    assert.equal(events.length, 1);
    assert.equal(events[0].data.title, 'Dentist appointment');
  } finally {
    await env.cleanup();
  }
});

test('media mutation waits set hasNonSaveMutationWait and suppressed module_records wait on explicit update/delete keeps mutation tools on Pass 2', async () => {
  // 1) files_save_attachment (access pre-check + catch) and generate_image (write-attachment catch) mark hasNonSaveMutationWait.
  const makeMediaCtx = (overrides?: Partial<ChatTurnContext>) => {
    const knownAttachments = new Map([
      [
        'att-1',
        {
          recordId: 'att-1',
          filename: 'receipt.png',
          mimeType: 'image/png',
          size: 16,
          sha256: 'abc',
        },
      ],
    ]);
    return {
      owner: 'did:dht:media-wait-owner',
      input: { text: 'Save this receipt to Files.', conversationKey: 'media-wait-conv-01' },
      state: {},
      context: { lease: { job: { id: 'job-media-1' } } },
      knownAttachments,
      waits: [],
      saveWaits: new WeakSet(),
      hasNonSaveMutationWait: false,
      noteStep() {},
      getAccessStatus: async () => ({ modules: [] }),
      options: {
        imageGenerator: {
          model: 'stub-img',
          generate: async () => ({
            bytes: new Uint8Array([1, 2, 3]),
            mimeType: 'image/png',
            model: 'stub-img',
          }),
        },
      },
      workspace: {
        data: async () => {
          throw new JobWaitError('waiting_permission', 'BACKGROUND_PERMISSION_REQUIRED', 'Reconnect wallet.');
        },
      },
      ...overrides,
    } as unknown as ChatTurnContext;
  };

  const ctxFilesPre = makeMediaCtx();
  const filesToolPre = buildMediaTools(ctxFilesPre).find(t => t.definition.function.name === 'files_save_attachment')!;
  const resFilesPre = await filesToolPre.execute(
    { recordId: 'att-1' },
    { signal: new AbortController().signal, callId: 'f1' },
  );
  assert.equal((resFilesPre.result as { status: string }).status, 'waiting_permission');
  assert.equal(ctxFilesPre.hasNonSaveMutationWait, true);

  const ctxFilesCatch = makeMediaCtx({ getAccessStatus: async () => ({ modules: [FILES_PROTOCOL_URI] }) });
  const filesToolCatch = buildMediaTools(ctxFilesCatch).find(
    t => t.definition.function.name === 'files_save_attachment',
  )!;
  await filesToolCatch.execute({ recordId: 'att-1' }, { signal: new AbortController().signal, callId: 'f2' });
  assert.equal(ctxFilesCatch.hasNonSaveMutationWait, true);

  const ctxImgCatch = makeMediaCtx();
  const imgTool = buildMediaTools(ctxImgCatch).find(t => t.definition.function.name === 'generate_image')!;
  await imgTool.execute({ prompt: 'A golden dog' }, { signal: new AbortController().signal, callId: 'img1' });
  assert.equal(ctxImgCatch.hasNonSaveMutationWait, true);

  // 2) Suppressed module_records wait + records_save review on unauthorized Tasks preserves pendingToolWait on explicit update turn.
  const TASKS = findModule('tasks')!.bundle.definition.module;
  let tasksAllowed = false;
  let pass = 0;
  let pass2Tools: string[] = [];
  let pass2Updated = false;
  let existingTaskId = '';

  const env = await createWorkspaceTestEnv({
    prefix: 'suppressed-update-wait',
    approveModules: ['tasks'],
    executeBackgroundData: async (_owner, op: BackgroundDataOperation, opts, fallback) => {
      const mod = 'module' in op ? op.module : undefined;
      if (mod === TASKS && !tasksAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Tasks.', {
          permissionRequest: { modules: [TASKS], access: 'read' },
        });
      }
      const res = (await fallback(op, opts)) as BackgroundDataResult;
      return op.operation === 'status'
        ? { ...res, modules: res.modules?.filter(uri => tasksAllowed || uri !== TASKS) }
        : res;
    },
    inference: createStubInference({
      model: 'suppressed-update-model',
      run: async input => {
        pass++;
        const toolNames = (input.tools ?? []).map(t => t.definition.function.name);
        if (pass === 1) {
          const readTool = input.tools!.find(t => t.definition.function.name === 'module_records')!;
          const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
          const readRes = await readTool.execute(
            { module: TASKS, path: 'task' },
            { signal: input.signal!, callId: 'r-tasks' },
          );
          assert.equal((readRes.result as { status: string }).status, 'waiting_permission');
          await saveTool.execute(
            { module: TASKS, path: 'task', records: [{ title: 'Buy milk', state: 'todo' }] },
            { signal: input.signal!, callId: 's-tasks' },
          );
          return inferenceResult('Review the new task; I will also mark Pay rent done once Tasks is unlocked.', {
            model: 'suppressed-update-model',
            durationMs: 2,
          });
        }
        pass2Tools = toolNames;
        const updateTool = input.tools!.find(t => t.definition.function.name === 'records_update');
        assert.ok(
          updateTool,
          'records_update must stay available on Pass 2 when module_records wait was suppressed on an update turn',
        );
        const updRes = await updateTool.execute(
          { module: TASKS, path: 'task', updates: [{ recordId: existingTaskId, data: { state: 'done' } }] },
          { signal: input.signal!, callId: 'u-tasks' },
        );
        pass2Updated = (updRes.result as { records?: Array<{ status: string }> }).records?.[0]?.status === 'saved';
        return inferenceResult('Saved Buy milk and marked Pay rent done.', {
          model: 'suppressed-update-model',
          durationMs: 2,
        });
      },
    }),
  });

  try {
    const seeded = await env.dwn!.execute({
      operation: 'commit',
      module: TASKS,
      path: 'task',
      operationId: 'seed-pay-rent',
      data: { title: 'Pay rent', state: 'todo' },
    });
    existingTaskId = seeded.recordId!;
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: "Save a new task 'Buy milk' and mark my existing task 'Pay rent' done",
        conversationKey: 'suppressed-update-conv-01',
      },
      'suppressed-update-1',
    );
    await env.untilJob(job.id, 'waiting_review', 20_000);
    const reviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === job.id);
    assert.equal(reviews.length, 1);
    tasksAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      reviews.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'suppressed-update-dec',
    );
    await env.untilJob(job.id, 'succeeded', 20_000);
    assert.equal(pass, 2);
    assert.equal(pass2Tools.includes('records_update'), true);
    assert.equal(pass2Updated, true);
    const allTasks = (await env.dwn!.execute({ operation: 'query', module: TASKS, path: 'task' })).records ?? [];
    assert.equal(allTasks.find(t => t.id === existingTaskId)?.data.state, 'done');
    assert.ok(allTasks.some(t => t.data.title === 'Buy milk'));
  } finally {
    await env.cleanup();
  }
});

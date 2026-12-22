import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  combinedWait,
  confirmedWatchlistAnswer,
  describeAppBuildStatusForResume,
  isSimpleGeneralTurn,
  matchesPriorQueuedBuildIntent,
  needsDeepReasoning,
  needsLiveWebLookup,
  requestedAppChange,
  requestedPublication,
  requiresFreshRecordSaveForBuild,
} from './background-chat.js';
import { moduleDirectory } from '@briand/shared/module-directory';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { join } from 'node:path';
import test from 'node:test';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { sniffImageMimeType } from '@briand/shared/attachments';
import { LocalCodeSandboxRunner } from './code-sandbox.js';
import { createWebFetchTool } from './web-fetch.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner, JobWaitError } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceError, type InferenceProvider } from './inference.js';
import { GuardedInferenceProvider } from './policy.js';
import { MemorySemanticIndex } from './memory-embeddings.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import {
  standaloneWatchlistSymbols,
  watchlistCandidates,
  isDirectRecordRequest,
  isExplicitSaveRequest,
  WATCHLIST_MODULE,
  WATCHLIST_STOCK_PATH,
} from './record-requests.js';

test('watchlist confirmations require a complete command and receipts for every literal symbol', async () => {
  assert.deepEqual(standaloneWatchlistSymbols('I want you to keep track of these stocks for me: GOOG and NVDA'), [
    'GOOG',
    'NVDA',
  ]);
  assert.deepEqual(standaloneWatchlistSymbols('Please add $GOOG to my watchlist.'), ['GOOG']);
  assert.equal(standaloneWatchlistSymbols('Track these stocks and explain the risk: GOOG'), undefined);
  assert.equal(standaloneWatchlistSymbols('Save my project and add GOOG to my watchlist.'), undefined);
  assert.equal(standaloneWatchlistSymbols('Add GOOG to my watchlist and build an app.'), undefined);
  const rows = async () => [
    { id: 'a', data: { symbol: 'GOOG' } },
    { id: 'b', data: { symbol: 'NVDA' } },
  ];
  const a = { recordId: 'a', module: WATCHLIST_MODULE, status: 'saved' };
  const b = { recordId: 'b', module: WATCHLIST_MODULE, status: 'duplicate' };
  const reply = (records: unknown[]) => confirmedWatchlistAnswer(['GOOG', 'NVDA'], { records }, rows);
  assert.equal(await reply([b, a]), 'Your watchlist now includes GOOG and NVDA.');
  assert.equal(await reply([{ ...a, status: 'duplicate' }, b]), 'GOOG and NVDA are already on your watchlist.');
  for (const receipts of [
    [a],
    [a, a],
    [a, { ...b, status: 'disabled' }],
    [a, { ...b, recordId: 'unknown' }],
    [a, { ...b, module: 'another-module' }],
  ]) {
    assert.equal(await reply(receipts), undefined);
  }
});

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
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'chat-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === f.stockBundle.definition.module ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'chat-jobs.sqlite'),
    secret: 'test-chat-encryption-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  let inferenceCalls = 0;
  let interruptedReply = false;
  const inference: InferenceProvider = {
    model: 'test-background-model',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      inferenceCalls++;
      assert.equal(input.execution, 'background');
      assert.equal(input.messages.at(-1)?.content, 'Tell me how background jobs work.');
      assert.equal(
        input.tools?.some(tool => tool.definition.function.name === 'fleet_spawn_worker'),
        false,
      );
      input.onEvent?.({ type: 'delta', content: 'Your work continues after you leave.' });
      return {
        content: 'Your work continues after you leave.',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
        subagents: [],
        model: 'test-background-model',
        durationMs: 20,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      assert.equal(owner, f.owner.did.uri);
      if (
        !interruptedReply &&
        op.operation === 'commit' &&
        op.module === ASSISTANT_PROTOCOL_URI &&
        op.path === 'message' &&
        op.data.role === 'assistant'
      ) {
        interruptedReply = true;
        throw Object.assign(new Error('Simulated worker deadline after generated answer checkpoint.'), {
          status: 409,
          code: 'JOB_LEASE_LOST',
        });
      }
      return dwn.execute(op, options?.assertActive);
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Tell me how background jobs work.', conversationKey: 'conversation-background-test' },
      'user-message-1',
    );
    const deadline = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, job.id).status !== 'succeeded') {
      const current = ledger.get(f.owner.did.uri, job.id);
      if (current.status === 'failed' || current.status.startsWith('waiting_')) assert.fail(JSON.stringify(current));
      if (Date.now() > deadline) assert.fail('Background chat did not finish.');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const result = ledger.get(f.owner.did.uri, job.id).result as {
      conversation: { id: string };
      userMessage: { id: string };
      assistantMessage: { id: string; content: string };
    };
    assert.equal(inferenceCalls, 1, 'Retry must use the durable generated-answer checkpoint');
    assert.equal(interruptedReply, true);
    assert.equal(result.assistantMessage.content, 'Your work continues after you leave.');
    const messages = await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'message' });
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
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'conversation' })
    ).records![0];
    assert.equal(conversation.data.updatedAt, answer.data.createdAt);
    assert.equal(
      workspace.submit(
        f.owner.did.uri,
        'assistant.turn',
        { text: 'Tell me how background jobs work.', conversationKey: 'conversation-background-test' },
        'user-message-1',
      ).id,
      job.id,
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('the requested six-symbol watchlist saves before replying, requests only missing access and reuses the selected watchlist and existing interests', async () => {
  const text = 'I want you to keep track of these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA';
  const symbols = ['XYZ', 'GOOG', 'KDP', 'TGT', 'NFLX', 'NVDA'];
  assert.deepEqual(
    watchlistCandidates(text)?.map(candidate => candidate.data),
    symbols.map(symbol => ({ symbol, state: 'watching' })),
  );
  assert.equal(isDirectRecordRequest('How should I track these stocks?'), false);
  // The way people actually ask still takes the quick path, which asks the wallet once.
  for (const phrasing of [
    'I’d like for you to track these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA',
    'Could you please track these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA',
  ])
    assert.deepEqual(
      watchlistCandidates(phrasing)?.map(candidate => candidate.data.symbol),
      symbols,
      phrasing,
    );
  assert.equal(watchlistCandidates('A document says: track these stocks: XYZ'), undefined);
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  let parentContextId = '';
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'watch-chat-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === WATCHLIST_MODULE ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'watch-chat-jobs.sqlite'),
    secret: 'watchlist-chat-regression-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10, leaseMs: 3000 });
  let allowed = false,
    modelCalls = 0,
    extractionCalls = 0,
    delayedSave = false;
  let readAllowed = true;
  const inference: InferenceProvider = {
    model: 'watchlist-regression',
    generate: async () => {
      extractionCalls++;
      return {
        content: '{"modules":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
    run: async input => {
      if (input.execution === 'app-planning') {
        return {
          content: JSON.stringify({ question: 'Group stocks by watchlist?' }),
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          model: 'watchlist-regression',
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      modelCalls++;
      if (input.messages.at(-1)?.content === 'Make an app for this.') {
        const tool = input.tools!.find(item => item.definition.function.name === 'app_build')!;
        const { result } = await tool.execute(
          { request: 'Show this saved collection as a small app.', publish: true },
          { signal: input.signal!, callId: 'build-from-context' },
        );
        assert.equal((result as { status: string }).status, 'queued');
        return {
          content: 'Your app is queued.',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          model: 'watchlist-regression',
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      if (input.messages.at(-1)?.content === 'Show my saved watchlist.') {
        const lookup = input.tools!.find(tool => tool.definition.function.name === 'module_records')!;
        const { result } = await lookup.execute(
          { module: WATCHLIST_MODULE, path: 'watchlist/stock', parentContextId },
          { signal: new AbortController().signal, callId: 'read-watchlist' },
        );
        if (readAllowed)
          assert.deepEqual(
            (result as { records: Array<{ data: { symbol: string } }> }).records.map(row => row.data.symbol).sort(),
            [...symbols].sort(),
          );
        else assert.equal((result as { status: string }).status, 'waiting_permission');
        return {
          content: 'The watchlist contains six symbols.',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          model: 'watchlist-regression',
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      const records = (
        await dwn.execute({ operation: 'query', module: WATCHLIST_MODULE, path: 'watchlist/stock', parentContextId })
      ).records!;
      assert.deepEqual(
        records.map(record => record.data.symbol as string).sort(),
        [...symbols].sort(),
        'Every ticker must be committed before the response is composed.',
      );
      const unsolicited = await input
        .tools!.find(tool => tool.definition.function.name === 'app_build')!
        .execute(
          { request: 'Build and publish a stock dashboard.', modules: [WATCHLIST_MODULE], publish: true },
          { signal: input.signal!, callId: 'unsolicited-build' },
        );
      assert.equal((unsolicited.result as { status: string }).status, 'no_app_requested');
      assert.ok(input.tools?.some(tool => tool.definition.function.name === 'records_save'));
      assert.equal(input.recordResults?.length, 6);
      return {
        content: 'Your watchlist now includes XYZ, GOOG, KDP, TGT, NFLX and NVDA.',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        subagents: [],
        model: 'watchlist-regression',
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      operation: BackgroundDataOperation,
      options?: { assertActive?: () => void; expiresAt?: () => number },
    ) => {
      if (!readAllowed && 'module' in operation && operation.module === WATCHLIST_MODULE)
        throw Object.assign(new Error('Wallet access expired.'), { status: 403 });
      if ('module' in operation && operation.module === WATCHLIST_MODULE && !allowed)
        assert.fail('An unapproved module must not be read repeatedly.');
      if (operation.sourceJobId && 'module' in operation && operation.module === WATCHLIST_MODULE && !delayedSave) {
        delayedSave = true;
        await new Promise(resolve => setTimeout(resolve, 3500));
      }
      if (options?.expiresAt && options.expiresAt() <= Date.now())
        throw Object.assign(new Error('Nested save sent an expired worker deadline despite parent heartbeats.'), {
          status: 409,
          code: 'JOB_LEASE_LOST',
        });
      const result = await dwn.execute(operation, options?.assertActive);
      return operation.operation === 'status'
        ? { ...result, modules: result.modules?.filter(uri => allowed || uri !== WATCHLIST_MODULE) }
        : result;
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  const waitFor = async (id: string, status: string) => {
    const end = Date.now() + 30000;
    while (ledger.get(f.owner.did.uri, id).status !== status) {
      const job = ledger.get(f.owner.did.uri, id);
      if (job.status === 'failed' || job.status.startsWith('waiting_') || Date.now() > end)
        assert.fail(`Expected ${status}, got ${job.status}: ${job.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return ledger.get(f.owner.did.uri, id);
  };
  try {
    const list = await dwn.execute({
      operation: 'commit',
      module: WATCHLIST_MODULE,
      path: 'watchlist',
      operationId: 'my-list',
      data: { name: 'My watchlist' },
    });
    parentContextId = list.recordId!;
    const existingInterest = { symbol: 'GOOG', exchange: 'NASDAQ', name: 'Alphabet', state: 'watching' };
    const old = await dwn.execute({
      operation: 'commit',
      module: WATCHLIST_MODULE,
      path: 'watchlist/stock',
      parentContextId,
      operationId: 'existing-goog',
      data: existingInterest,
    });
    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text, conversationKey: 'direct-watchlist-regression' },
      'watchlist-1',
    );
    const pending = await waitFor(job.id, 'waiting_review');
    assert.deepEqual((pending.result as { requiredAccess?: Record<string, string> }).requiredAccess, {
      [WATCHLIST_MODULE]: 'write',
    });
    const stagedStocks = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === job.id);
    assert.equal(stagedStocks.length, 6, 'all six proposed stocks appear for review before wallet access is requested');
    assert.equal(modelCalls, 0);
    // Owner approves the proposed stocks and grants Watchlists write access; deduplication runs after approval before writing.
    allowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      stagedStocks.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'approve-watchlist-1',
    );
    const completed = await waitFor(job.id, 'succeeded');
    assert.deepEqual(
      (completed.result as { assistantMessage: { savedModules: string[] } }).assistantMessage.savedModules,
      [WATCHLIST_MODULE],
    );
    assert.equal(
      (completed.result as { assistantMessage: { content: string } }).assistantMessage.content,
      'Your watchlist now includes XYZ, GOOG, KDP, TGT, NFLX, and NVDA.',
    );
    const idea = ledger.list(f.owner.did.uri, { kind: 'apps.suggest' })[0];
    await waitFor(idea.id, 'succeeded');
    const apps = await workspace.apps(f.owner.did.uri);
    assert.ok(!apps.accessRequired);
    assert.ok(
      apps.suggestions.some(suggestion => suggestion.modules.includes(WATCHLIST_MODULE)),
      'Suggestions reuse Briand core access.',
    );
    const rows = (
      await dwn.execute({ operation: 'query', module: WATCHLIST_MODULE, path: 'watchlist/stock', parentContextId })
    ).records!;
    assert.equal(rows.length, 6);
    assert.deepEqual(rows.find(record => (record.data.symbol as string) === 'GOOG')!.data, existingInterest);
    assert.equal(rows.find(record => (record.data.symbol as string) === 'GOOG')?.id, old.recordId);
    assert.ok(
      rows
        .filter(record => (record.data.symbol as string) !== 'GOOG')
        .every(record => record.data.state === 'watching'),
    );
    assert.deepEqual(
      await workspace.capture.policies(f.owner.did.uri),
      [],
      'One explicit request must not opt into future automatic capture.',
    );
    const again = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text, conversationKey: 'direct-watchlist-regression' },
      'watchlist-2',
    );
    const duplicate = await waitFor(again.id, 'succeeded');
    assert.equal(
      (duplicate.result as { assistantMessage: { content: string } }).assistantMessage.content,
      'XYZ, GOOG, KDP, TGT, NFLX, and NVDA are already on your watchlist.',
    );
    assert.equal(modelCalls, 0);
    assert.equal(
      (await dwn.execute({ operation: 'query', module: WATCHLIST_MODULE, path: 'watchlist/stock', parentContextId }))
        .records?.length,
      6,
    );
    assert.equal(extractionCalls, 0, 'Plain ticker lists need no speculative extraction or company lookup.');
    const compound = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Track these stocks and explain the risk: XYZ, GOOG, KDP, TGT, NFLX and NVDA',
        conversationKey: 'direct-watchlist-regression',
      },
      'watchlist-analysis',
    );
    await waitFor(compound.id, 'succeeded');
    assert.equal(modelCalls, 1, 'Requests with a second task still reach the chat model after verified saves.');
    assert.equal(
      ledger.list(f.owner.did.uri, { kind: 'apps.build' }).length,
      0,
      'Confirmed saves can suggest an app but cannot start a build.',
    );
    const appTurn = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Make an app for this.', conversationKey: 'direct-watchlist-regression' },
      'make-app',
    );
    const builtReply = (await waitFor(appTurn.id, 'succeeded')).result as {
      assistantMessage: { id: string; appBuildJobIds: string[] };
    };
    assert.equal(builtReply.assistantMessage.appBuildJobIds.length, 1);
    const build = await waitFor(builtReply.assistantMessage.appBuildJobIds[0], 'waiting_review');
    assert.equal(build.appContext?.module, WATCHLIST_MODULE);
    assert.ok(build.appContext?.conversationId);
    assert.ok(build.appContext?.messageId);
    assert.equal((build.result as { question?: string }).question, 'Group stocks by watchlist?');
    assert.equal(ledger.list(f.owner.did.uri, { kind: 'apps.publish' }).length, 0);
    readAllowed = false;
    const lookup = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Show my saved watchlist.', conversationKey: 'direct-watchlist-regression' },
      'read-watchlist',
    );
    const waitingRead = await waitFor(lookup.id, 'waiting_permission');
    // A lookup in Briand's own chat asks to read and save, so a save later in the turn does not ask again.
    assert.deepEqual((waitingRead.result as { permissionRequest: unknown }).permissionRequest, {
      modules: [WATCHLIST_MODULE],
      access: 'write',
    });
    readAllowed = true;
    await workspace.authorizeJob(f.owner.did.uri, lookup.id, [WATCHLIST_MODULE], 'write');
    await waitFor(lookup.id, 'succeeded');
    await workspace.capture.setPolicy(f.owner.did.uri, WATCHLIST_MODULE, 'review', 'manual-review-policy');
    const reviewed = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Track these stocks: AAPL', conversationKey: 'direct-watchlist-regression' },
      'watchlist-review',
    );
    await waitFor(reviewed.id, 'waiting_review');
    assert.equal(
      (await dwn.execute({ operation: 'query', module: WATCHLIST_MODULE, path: 'watchlist/stock', parentContextId }))
        .records?.length,
      6,
      'An explicit review policy is still enforced.',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('a turn that saves to several collections asks once: one wallet request, then one review', () => {
  const directory = moduleDirectory();
  const uri = (id: string) => directory.find(item => item.bundle.id === id)!.bundle.definition.module;
  const access = (id: string, mode = 'write') =>
    new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow access.', {
      permissionRequest: { modules: [uri(id)], access: mode },
    });
  const permission = combinedWait([access('bills'), access('budgets'), access('bills', 'read')], directory);
  assert.equal(permission.status, 'waiting_permission');
  assert.deepEqual(permission.result, {
    permissionRequest: { modules: [uri('bills'), uri('budgets')], access: 'write' },
  });
  assert.equal(permission.message, 'Allow Bills and Budgets access to save the requested records.');
  // Access comes first when not already covered by a staged review's requiredAccess.
  const review = (ids: string[], requiredAccess?: Record<string, 'read' | 'write' | 'delete'>) =>
    new JobWaitError('waiting_review', 'CAPTURE_REVIEW_REQUIRED', 'Review.', {
      reviewId: ids[0],
      reviewIds: ids,
      ...(requiredAccess ? { requiredAccess } : {}),
    });
  assert.equal(combinedWait([review(['a']), access('bills')], directory).status, 'waiting_permission');
  // When a staged review already covers the collection with >= access, prefer showing the proposed records first.
  const coveredReview = combinedWait([review(['a'], { [uri('bills')]: 'write' }), access('bills', 'read')], directory);
  assert.equal(coveredReview.status, 'waiting_review');
  assert.deepEqual((coveredReview.result as { requiredAccess?: Record<string, string> }).requiredAccess, {
    [uri('bills')]: 'write',
  });
  const reviews = combinedWait([review(['a', 'b']), review(['c'])], directory);
  assert.deepEqual(reviews.result, { reviewId: 'a', reviewIds: ['a', 'b', 'c'] });
  assert.equal(reviews.message, '3 records are waiting for your review.');
});

test('records_save creates a new parent and child stocks together and exposes safe live progress steps', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'atomic-chat-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === WATCHLIST_MODULE ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'atomic-chat-jobs.sqlite'),
    secret: 'test-chat-secret-at-least-32-bytes-long',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const inference: InferenceProvider = {
    model: 'atomic-test',
    generate: async () => ({
      content: '',
      reasoningDetails: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    }),
    run: async input => {
      const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
      const controller = new AbortController();
      input.onEvent?.({
        type: 'tool',
        tool: {
          id: 'tc-1',
          name: 'records_save',
          status: 'running',
          arguments: { module: WATCHLIST_MODULE, path: WATCHLIST_STOCK_PATH },
        },
      });
      const res = await saveTool.execute(
        {
          module: WATCHLIST_MODULE,
          path: WATCHLIST_STOCK_PATH,
          parent: { path: 'watchlist', data: { name: 'AI Stocks' } },
          records: [
            { symbol: 'NVDA', state: 'watching' },
            { symbol: 'AMD', state: 'watching' },
          ],
        },
        { signal: controller.signal, callId: 'tc-1' },
      );
      input.onEvent?.({
        type: 'tool',
        tool: {
          id: 'tc-1',
          name: 'records_save',
          status: 'completed',
          arguments: { module: WATCHLIST_MODULE, path: WATCHLIST_STOCK_PATH },
          result: res.result,
        },
      });
      input.onEvent?.({ type: 'delta', content: 'Created AI Stocks and added NVDA and AMD.' });
      return {
        content: 'Created AI Stocks and added NVDA and AMD.',
        model: 'atomic-test',
        reasoningDetails: [],
        usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
        subagents: [],
        durationMs: 5,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      operation: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(operation, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    await workspace.capture.setPolicy(f.owner.did.uri, WATCHLIST_MODULE, 'automatic', 'auto-atomic-watchlists');
    workspace.start();
    const submitted = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Make an AI Stocks watchlist with NVDA and AMD.', conversationKey: 'atomic-parent-test' },
      'atomic-1',
    );
    const seenSteps: string[] = [];
    const deadline = Date.now() + 10000;
    while (ledger.get(f.owner.did.uri, submitted.id).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, submitted.id);
      if (snap.progress?.activity && !seenSteps.includes(snap.progress.activity))
        seenSteps.push(snap.progress.activity);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Unexpected job status ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const lists = (await dwn.execute({ operation: 'query', module: WATCHLIST_MODULE, path: 'watchlist' })).records!;
    assert.equal(lists.length, 1);
    assert.equal(lists[0].data.name, 'AI Stocks');
    const stocks = (
      await dwn.execute({
        operation: 'query',
        module: WATCHLIST_MODULE,
        path: WATCHLIST_STOCK_PATH,
        parentContextId: lists[0].contextId,
      })
    ).records!;
    assert.deepEqual(stocks.map(s => s.data.symbol).sort(), ['AMD', 'NVDA']);
    assert.ok(seenSteps.length >= 1);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('anaphoric direct requests bypass pre-LLM shortcut and passive capture receives timeZone and recentContext', async () => {
  for (const phrase of [
    'Add those to my calendar.',
    'Save the first two to my bookmarks.',
    'Remember that for me.',
    'Track them on my watchlist.',
    'Keep track of those.',
  ]) {
    assert.equal(isDirectRecordRequest(phrase), false, `Expected anaphoric phrase to use full chat history: ${phrase}`);
  }
  for (const phrase of [
    'Save my dentist appointment on Friday at 2pm',
    'Add this to my calendar: Dentist Friday 2pm',
    'Track these stocks: AAPL',
  ]) {
    assert.equal(isDirectRecordRequest(phrase), true, `Expected explicit inline command to stay direct: ${phrase}`);
  }

  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'followup-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === WATCHLIST_MODULE ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'followup-jobs.sqlite'),
    secret: 'test-followup-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const captureCalls: Array<{ system: string; prompt: string }> = [];
  const EVENTS_URI = 'https://enbox.id/modules/events/v1';
  const inference: InferenceProvider = {
    model: 'followup-test',
    generate: async input => {
      captureCalls.push({ system: input.system, prompt: input.prompt });
      return {
        content: input.system.startsWith('Match')
          ? JSON.stringify({ modules: [EVENTS_URI] })
          : JSON.stringify({ records: [] }),
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
    run: async input => ({
      content: `Got it: ${input.messages.at(-1)?.content}`,
      model: 'followup-test',
      reasoningDetails: [],
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
      subagents: [],
      durationMs: 2,
      generationIds: [],
      finishReason: 'stop',
      toolRuns: [],
      actions: [],
    }),
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      operation: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(operation, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const first = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'I found two tickets: Standup and Dentist.',
        conversationKey: 'followup-conversation-01',
        timeZone: 'America/New_York',
      },
      'turn-1',
    );
    const deadline = Date.now() + 10_000;
    while (ledger.get(f.owner.did.uri, first.id).status !== 'succeeded') {
      if (Date.now() > deadline) assert.fail('First turn timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const second = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Add those to my calendar.', conversationKey: 'followup-conversation-01', timeZone: 'America/New_York' },
      'turn-2',
    );
    while (ledger.get(f.owner.did.uri, second.id).status !== 'succeeded') {
      if (Date.now() > deadline) assert.fail('Second turn timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const untilFollowupDone = async () => {
      while (Date.now() < deadline) {
        const calls = captureCalls.filter(call => JSON.parse(call.prompt).source === 'Add those to my calendar.');
        if (calls.length >= 2) return calls;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('Passive capture followup did not run both stages');
    };
    const calls = await untilFollowupDone();
    const stage1Payload = JSON.parse(calls[0].prompt);
    assert.ok(Array.isArray(stage1Payload.recentContext));
    assert.equal(
      stage1Payload.recentContext.some((m: { content: string }) => m.content.includes('Standup')),
      true,
    );
    assert.match(calls[1].system, /America\/New_York/);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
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

test('explicit non-prefix saves pass directRequest and app_build falls back to confirmed conversation receipts', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'e2e-handoff.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === WATCHLIST_MODULE ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'e2e-handoff-jobs.sqlite'),
    secret: 'test-handoff-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const BOOKMARKS_URI = 'https://enbox.id/modules/bookmarks/v1';
  let passiveConversationId = '';
  let turn = 0;
  const directFlags: boolean[] = [];
  const appBuildResults: Array<Record<string, unknown>> = [];
  const inference: InferenceProvider = {
    model: 'handoff-test',
    generate: async input => ({
      content: input.system.startsWith('Match') ? JSON.stringify({ modules: [] }) : JSON.stringify({ records: [] }),
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
        return {
          content: `Save status: ${JSON.stringify(res.result)}`,
          model: 'handoff-test',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      if (turn === 2) {
        return {
          content: 'Noted for your bookmarks.',
          model: 'handoff-test',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      const appTool = input.tools!.find(t => t.definition.function.name === 'app_build')!;
      const controller = new AbortController();
      const res = await appTool.execute({}, { signal: controller.signal, callId: 'app-1' });
      appBuildResults.push(res.result as Record<string, unknown>);
      return {
        content: 'Building an app from your bookmarks.',
        model: 'handoff-test',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        subagents: [],
        durationMs: 2,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      operation: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(operation, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  const origCaptureRun = workspace.capture.run.bind(workspace.capture);
  (workspace.capture as unknown as { run: typeof origCaptureRun }).run = async (capInput, capContext, options) => {
    directFlags.push(!!options?.directRequest);
    return origCaptureRun(capInput, capContext, options);
  };
  const origReceipts = workspace.capture.receipts.bind(workspace.capture);
  (workspace.capture as unknown as { receipts: typeof origReceipts }).receipts = async owner => {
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
  const waitSucceeded = async (jobId: string) => {
    const deadline = Date.now() + 10_000;
    while (ledger.get(f.owner.did.uri, jobId).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, jobId);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Unexpected status ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return ledger.get(f.owner.did.uri, jobId);
  };
  try {
    workspace.start();
    const first = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Find AI leaders and add those to my watchlist.', conversationKey: 'handoff-conv-direct' },
      'handoff-1',
    );
    await waitSucceeded(first.id);
    assert.deepEqual(directFlags, [true]);

    const passiveTurn = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Great docs at https://example.com', conversationKey: 'handoff-conv-passive' },
      'handoff-2',
    );
    const passiveDone = await waitSucceeded(passiveTurn.id);
    passiveConversationId =
      typeof passiveDone.progress?.conversation?.id === 'string' ? passiveDone.progress.conversation.id : '';
    assert.ok(passiveConversationId);

    const buildTurn = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Make one for this', conversationKey: 'handoff-conv-passive' },
      'handoff-3',
    );
    await waitSucceeded(buildTurn.id);
    assert.equal(appBuildResults.length, 1);
    assert.ok(
      typeof appBuildResults[0].jobId === 'string',
      `Expected app_build to queue using confirmed conversation receipt, got ${JSON.stringify(appBuildResults[0])}`,
    );
    const buildJob = ledger.get(f.owner.did.uri, String(appBuildResults[0].jobId));
    assert.equal(buildJob.kind, 'apps.build');
    assert.equal(buildJob.appContext?.module, BOOKMARKS_URI);

    const traces =
      (await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'trace', limit: 50 })).records ??
      [];
    const buildTurnTrace = traces.find(r => r.data.traceId === buildTurn.id)?.data as any;
    assert.ok(buildTurnTrace, 'AssistantTurnTrace written to Briand DWN trace store');
    assert.equal(buildTurnTrace.kind, 'assistant.turn');
    assert.equal(buildTurnTrace.status, 'completed');
    assert.ok(Array.isArray(buildTurnTrace.passes) && buildTurnTrace.passes.length >= 1);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('identity document analysis crops the holder portrait to DWN, links portable files/v1 sources on identity-documents, and attaches to the reply', async () => {
  const f = await createBackgroundDwnHarness();
  const ID_BUNDLE = moduleDirectory().find(m => m.bundle.id === 'identity-documents')!.bundle;
  const FILES_BUNDLE = moduleDirectory().find(m => m.bundle.definition.module === FILES_PROTOCOL_URI)!.bundle;
  await f.approveModule(ID_BUNDLE);
  await f.approveModule(FILES_BUNDLE);
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'id-portrait-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? moduleDirectory().find(m => m.bundle.definition.module === module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'id-portrait-jobs.sqlite'),
    secret: 'id-portrait-secret-at-least-32-bytes-long',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });

  try {
    // Synthesize a 200x120 PNG ID card image with a blue rectangle portrait region at xmin:100..400, ymin:200..800.
    const imgBuf = await sharp({
      create: { width: 200, height: 120, channels: 3, background: { r: 230, g: 230, b: 230 } },
    })
      .composite([
        {
          input: await sharp({ create: { width: 60, height: 72, channels: 3, background: { r: 25, g: 90, b: 200 } } })
            .png()
            .toBuffer(),
          left: 20,
          top: 24,
        },
      ])
      .png()
      .toBuffer();
    const uploaded = await dwn.execute({
      operation: 'write-attachment',
      operationId: 'id-source-upload-0001',
      filename: 'license.png',
      mimeType: 'image/png',
      data: imgBuf.toString('base64'),
    });
    const uploadedId = uploaded.recordId!;

    const inference: InferenceProvider = {
      model: 'id-test',
      generate: async () => ({
        content: '{"modules":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        finishReason: 'stop',
      }),
      run: async input => {
        if (!input.recordResults?.length) {
          const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
          await saveTool.execute(
            {
              module: ID_BUNDLE.definition.module,
              path: 'document',
              records: [
                {
                  label: 'Driver License',
                  documentType: 'drivers-licence',
                  reviewState: 'unreviewed',
                  fields: { holder: { fullName: 'Ada Lovelace' }, documentNumber: 'DL-1815' },
                },
              ],
            },
            { signal: new AbortController().signal, callId: 'save-id' },
          );
        }
        return {
          content: 'Saved your driver’s license and cropped the portrait photo.',
          model: 'id-test',
          reasoningDetails: [],
          usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      },
    };
    const coordinator = {
      jobs: ledger,
      jobRunner: runner,
      executeBackgroundData: async (
        _owner: string,
        op: BackgroundDataOperation,
        options?: { assertActive?: () => void },
      ) => dwn.execute(op, options?.assertActive),
    } as unknown as CloudCoordinator;
    const workspace = new BackgroundWorkspace(coordinator, {
      inference,
      attachmentAnalyzer: {
        analyze: async () => ({
          status: 'ready',
          text: 'Holder: Ada Lovelace, DL-1815',
          coverage: 'Readable text and portrait inspected.',
          model: 'vision-test',
          usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
          documentPortrait: {
            detected: true,
            documentType: 'drivers-licence',
            box: { ymin: 200, xmin: 100, ymax: 800, xmax: 400 },
          },
        }),
      },
    });

    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save my driver license.',
        conversationKey: 'id-portrait-conv-1',
        attachments: [
          { recordId: uploadedId, filename: 'license.png', mimeType: 'image/png', size: imgBuf.byteLength },
        ],
      },
      'id-turn-1',
    );

    const deadline = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, job.id).status !== 'waiting_review') {
      const snap = ledger.get(f.owner.did.uri, job.id);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Expected waiting_review, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const reviews = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === job.id);
    assert.equal(reviews.length, 1);
    const sources = (reviews[0].candidate.data.sources ?? []) as Array<{
      recordId: string;
      moduleUri?: string;
      modulePath?: string;
    }>;
    assert.equal(sources.length, 2, 'sources links both extracted portrait and source document');
    for (const sourceRef of sources) {
      assert.equal(
        sourceRef.moduleUri,
        FILES_PROTOCOL_URI,
        'identity-documents sources must link portable files/v1 records',
      );
      assert.equal(sourceRef.modulePath, 'file');
      const portableRead = await dwn.execute({ operation: 'read-file', recordId: sourceRef.recordId });
      assert.ok(
        portableRead.file?.data && portableRead.file.byteLength > 0,
        'portable files/v1 record must hold decrypted image bytes',
      );
    }

    await workspace.decideReviews(
      f.owner.did.uri,
      reviews.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'approve-id',
    );
    while (ledger.get(f.owner.did.uri, job.id).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, job.id);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Expected succeeded, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const result = ledger.get(f.owner.did.uri, job.id).result as {
      assistantMessage: { attachments?: Array<{ recordId: string; mimeType: string; filename: string }> };
    };
    assert.equal(result.assistantMessage.attachments?.length, 1);
    assert.equal(result.assistantMessage.attachments![0].mimeType, 'image/jpeg');

    const storedDoc = (await dwn.execute({ operation: 'query', module: ID_BUNDLE.definition.module, path: 'document' }))
      .records![0];
    assert.equal((storedDoc.data.sources as Array<{ recordId: string }>).length, 2);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('generate_image tool saves generated image encrypted to DWN, attaches to reply, and enforces turn limit', async () => {
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'gen-img-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'gen-img-jobs.sqlite'),
    secret: 'gen-img-secret-at-least-32-bytes-long',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=',
    'base64',
  );
  let thirdResult: unknown;

  const inference: InferenceProvider = {
    model: 'gen-img-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    }),
    run: async input => {
      const genTool = input.tools!.find(t => t.definition.function.name === 'generate_image')!;
      assert.ok(genTool, 'generate_image tool exposed');
      const r1 = await genTool.execute(
        { prompt: 'Golden dog in ink-blue glasses', aspectRatio: '1:1', filename: 'briand-mascot.png' },
        { signal: input.signal!, callId: 'img-1' },
      );
      const r2 = await genTool.execute(
        { prompt: 'Same dog reading a book' },
        { signal: input.signal!, callId: 'img-2' },
      );
      const r3 = await genTool.execute(
        { prompt: 'Third image should hit cap' },
        { signal: input.signal!, callId: 'img-3' },
      );
      thirdResult = r3.result;
      assert.equal((r1.result as { status: string }).status, 'ok');
      assert.equal((r2.result as { status: string }).status, 'ok');
      return {
        content: 'Here are the two illustrations I created for you.',
        model: 'gen-img-test',
        reasoningDetails: [],
        usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
        subagents: [],
        durationMs: 2,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    inference,
    imageGenerator: {
      model: 'google/gemini-3.1-flash-image',
      generate: async () => ({
        bytes: new Uint8Array(png),
        mimeType: 'image/png',
        model: 'google/gemini-3.1-flash-image',
        usage: { promptTokens: 5, completionTokens: 50, totalTokens: 55, cost: 0.01 },
      }),
    },
  });
  try {
    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Draw a golden dog wearing ink-blue glasses.', conversationKey: 'gen-img-conversation-01' },
      'gen-img-turn-1',
    );
    const deadline = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, job.id).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, job.id);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Expected succeeded, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal((thirdResult as { status: string }).status, 'limit_reached');
    const done = ledger.get(f.owner.did.uri, job.id).result as {
      assistantMessage: { attachments?: Array<{ recordId: string; filename: string; mimeType: string }> };
    };
    assert.equal(done.assistantMessage.attachments?.length, 2);
    assert.equal(done.assistantMessage.attachments![0].filename, 'briand-mascot.png');
    const fetched = await dwn.execute({
      operation: 'attachment',
      recordId: done.assistantMessage.attachments![0].recordId,
    });
    assert.deepEqual(Buffer.from(fetched.attachment!.data!, 'base64'), png);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('chat turn uses web_fetch provenance and run_code over full >25KB CSV attachment to attach PNG chart and CSV export', async () => {
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'tools-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === f.stockBundle.definition.module ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'tools-jobs.sqlite'),
    secret: 'test-tools-chat-encryption-key-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });

  // Upload a >25 KB CSV attachment (larger than MAX_ATTACHMENT_TEXT_CHARS=20,000) so run_code proves full reads.
  const rows = Array.from({ length: 1200 }, (_, i) => `row-${i + 1},${i < 600 ? 'Food' : 'Travel'},${(i % 10) + 1}`);
  const bigCsv = 'id,category,amount\n' + rows.join('\n') + '\n';
  const uploaded = await dwn.execute({
    operation: 'write-attachment',
    operationId: 'seed-big-csv-1',
    filename: 'expenses-2026.csv',
    mimeType: 'text/csv',
    data: Buffer.from(bigCsv, 'utf8').toString('base64'),
  });

  const webFetchTool = createWebFetchTool({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => ({
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from(
        '<html><head><title>IRS Expense Categories</title></head><body><p>Travel and Food guidance.</p></body></html>',
      ),
    }),
  });

  let codeToolOutcome: any;
  let webFetchOutcome: any;
  const inference: InferenceProvider = {
    model: 'tools-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    }),
    run: async input => {
      const fetchTool = input.tools!.find(t => t.definition.function.name === 'web_fetch')!;
      const runCodeTool = input.tools!.find(t => t.definition.function.name === 'run_code')!;
      assert.ok(fetchTool && runCodeTool);

      webFetchOutcome = await fetchTool.execute(
        { url: 'https://irs-guide.example.test/expenses' },
        { signal: input.signal!, callId: 'wf-call-1' },
      );
      codeToolOutcome = await runCodeTool.execute(
        {
          purpose: 'Analyze expenses CSV and chart categories',
          attachmentIds: [uploaded.recordId!],
          code: `
          const rows = readCsv('expenses-2026.csv');
          const totals = { Food: 0, Travel: 0 };
          for (const r of rows) totals[r.category] = (totals[r.category] || 0) + Number(r.amount);
          writeChart('category-spend.svg', charts.bar({ title: 'Spend by Category', labels: ['Food', 'Travel'], values: [totals.Food, totals.Travel], valuePrefix: '$' }));
          writeFile('category-totals.csv', csv.stringify([{ category: 'Food', total: totals.Food }, { category: 'Travel', total: totals.Travel }]));
          return { rows: rows.length, totals };
        `,
        },
        { signal: input.signal!, callId: 'code-call-1' },
      );

      return {
        content: 'Analyzed all 1,200 rows and attached your chart and CSV summary.',
        model: 'tools-test',
        reasoningDetails: [],
        usage: { promptTokens: 4, completionTokens: 8, totalTokens: 12 },
        subagents: [],
        durationMs: 2,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
        sources: (webFetchOutcome.result as any).sources,
      };
    },
  };

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    inference,
    codeSandbox: new LocalCodeSandboxRunner({ useBwrap: 'auto' }),
    webFetchTool: () => webFetchTool,
  });

  try {
    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Summarize https://irs-guide.example.test/expenses and chart my attached CSV.',
        conversationKey: 'tools-runcode-conv-0001',
        attachments: [
          {
            recordId: uploaded.recordId!,
            filename: 'expenses-2026.csv',
            mimeType: 'text/csv',
            size: uploaded.attachmentRef!.size,
            sha256: uploaded.attachmentRef!.sha256,
          },
        ],
      },
      'tools-turn-1',
    );

    const deadline = Date.now() + 25_000;
    while (ledger.get(f.owner.did.uri, job.id).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, job.id);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Expected succeeded, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }

    assert.equal(codeToolOutcome.result.status, 'ok');
    assert.deepEqual(codeToolOutcome.result.result, { rows: 1200, totals: { Food: 3300, Travel: 3300 } });
    const done = ledger.get(f.owner.did.uri, job.id).result as {
      assistantMessage: {
        attachments?: Array<{ recordId: string; filename: string; mimeType: string }>;
        sources?: Array<{ url: string }>;
      };
    };
    assert.equal(done.assistantMessage.sources?.[0]?.url, 'https://irs-guide.example.test/expenses');
    assert.equal(done.assistantMessage.attachments?.length, 2);
    const chartRef = done.assistantMessage.attachments!.find(a => a.filename === 'category-spend.png')!;
    const csvRef = done.assistantMessage.attachments!.find(a => a.filename === 'category-totals.csv')!;
    assert.ok(chartRef && csvRef);
    assert.equal(chartRef.mimeType, 'image/png');
    assert.equal(csvRef.mimeType, 'text/csv');

    const chartBytes = Buffer.from(
      (await dwn.execute({ operation: 'attachment', recordId: chartRef.recordId })).attachment!.data!,
      'base64',
    );
    assert.equal(sniffImageMimeType(chartBytes), 'image/png');
    const csvText = (await dwn.execute({ operation: 'attachment', recordId: csvRef.recordId })).attachment!.text!;
    assert.match(csvText, /category,total\nFood,3300\nTravel,3300/);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('multi-turn conversation preserves earlier attachments, full analysis (>1500 chars), attachment_inspect, and cross-turn image editing', async () => {
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'multiturn-attach-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'multiturn-attach-jobs.sqlite'),
    secret: 'multiturn-attach-key-32-bytes-minimum',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });

  const shot1Buf = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 30, g: 80, b: 180 } } })
    .png()
    .toBuffer();
  const shot2Buf = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 160, b: 40 } },
  })
    .png()
    .toBuffer();
  const editedBuf = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 24, b: 36 } } })
    .png()
    .toBuffer();

  const shot1 = await dwn.execute({
    operation: 'write-attachment',
    operationId: 'mt-shot-1',
    filename: 'shot1.png',
    mimeType: 'image/png',
    data: shot1Buf.toString('base64'),
  });
  const shot2 = await dwn.execute({
    operation: 'write-attachment',
    operationId: 'mt-shot-2',
    filename: 'shot2.png',
    mimeType: 'image/png',
    data: shot2Buf.toString('base64'),
  });

  const longAnalysis = `Portfolio rows: ${'TGT=465.792; GOOG=288.693; '.repeat(90)}XYZ qty=210 cost=50.04; BRK.B qty=50 cost=482.98.`;
  assert.ok(longAnalysis.length > 2000);

  const analyzerCalls: Array<{ filename: string; question: string; data: string }> = [];
  const imageGenCalls: Array<{ prompt: string; referenceImage?: { mimeType: string; data: string } }> = [];
  let turnNumber = 0;
  let turn2AttachmentsSeen: any[] = [];
  let turn2MemoriesSeen: any[] = [];
  let turn2HistoryMsgContent = '';
  let inspectShot2Outcome: any;
  let inspectUnknownOutcome: any;
  let editTurn1ImageOutcome: any;

  const inference: InferenceProvider = {
    model: 'multiturn-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    }),
    run: async input => {
      turnNumber += 1;
      if (turnNumber === 1) {
        assert.equal(input.attachments?.length, 2);
        assert.equal(input.attachments![0].turn, 'current');
        assert.equal(input.attachments![0].content, longAnalysis);
        return {
          content: 'Saved 7 positions from the second screenshot; XYZ and BRK.B can be added too.',
          model: 'multiturn-test',
          reasoningDetails: [],
          usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      turn2AttachmentsSeen = input.attachments ?? [];
      turn2MemoriesSeen = input.memories ?? [];
      turn2HistoryMsgContent = input.messages[0]?.content ?? '';
      const inspectTool = input.tools!.find(t => t.definition.function.name === 'attachment_inspect')!;
      const genTool = input.tools!.find(t => t.definition.function.name === 'generate_image')!;
      assert.ok(inspectTool && genTool);

      inspectShot2Outcome = await inspectTool.execute(
        { recordId: shot2.recordId!, question: 'What does the bottom footnote say?' },
        { signal: input.signal!, callId: 'inspect-shot2' },
      );
      inspectUnknownOutcome = await inspectTool.execute(
        { recordId: 'nonexistent-record-id', question: 'Check unknown file' },
        { signal: input.signal!, callId: 'inspect-missing' },
      );
      editTurn1ImageOutcome = await genTool.execute(
        {
          prompt: 'Dark-mode styled copy of the first portfolio screenshot',
          referenceAttachmentId: shot1.recordId!,
          filename: 'shot1-styled.png',
        },
        { signal: input.signal!, callId: 'edit-shot1' },
      );

      return {
        content:
          'Found XYZ and BRK.B from the earlier screenshot, checked the footnote, and generated a styled version.',
        model: 'multiturn-test',
        reasoningDetails: [],
        usage: { promptTokens: 4, completionTokens: 8, totalTokens: 12 },
        subagents: [],
        durationMs: 2,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    inference,
    attachmentAnalyzer: {
      analyze: async req => {
        analyzerCalls.push({ filename: req.filename, question: req.question, data: req.data });
        if (req.question.includes('footnote')) {
          return {
            status: 'ready',
            text: 'Footnote: Prices delayed 15 minutes as of 12:05 PM EST.',
            coverage: 'Inspected footer area.',
            model: 'vision-test',
            usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 },
          };
        }
        return {
          status: 'ready',
          text: req.filename === 'shot1.png' ? longAnalysis : 'Second screenshot account 9775.',
          coverage: 'Visible holdings transcribed.',
          model: 'vision-test',
          usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 },
        };
      },
    },
    imageGenerator: {
      model: 'image-edit-test',
      generate: async req => {
        imageGenCalls.push({ prompt: req.prompt, referenceImage: req.referenceImage });
        return {
          bytes: new Uint8Array(editedBuf),
          mimeType: 'image/png',
          model: 'image-edit-test',
          caption: 'Styled portfolio chart.',
          usage: { promptTokens: 5, completionTokens: 20, totalTokens: 25 },
        };
      },
    },
  });

  const waitDone = async (jobId: string) => {
    const deadline = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, jobId).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, jobId);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Expected succeeded, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    return ledger.get(f.owner.did.uri, jobId);
  };

  try {
    workspace.start();
    const job1 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Please keep track of my stock portfolio.',
        conversationKey: 'multi-turn-attach-conv-1',
        attachments: [
          {
            recordId: shot1.recordId!,
            filename: 'shot1.png',
            mimeType: 'image/png',
            size: shot1.attachmentRef!.size,
            sha256: shot1.attachmentRef!.sha256,
          },
          {
            recordId: shot2.recordId!,
            filename: 'shot2.png',
            mimeType: 'image/png',
            size: shot2.attachmentRef!.size,
            sha256: shot2.attachmentRef!.sha256,
          },
        ],
      },
      'mt-turn-1',
    );
    await waitDone(job1.id);

    const job2 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Also add XYZ and BRK.B from the first screenshot, check the footnote in the second screenshot, and style the first screenshot.',
        conversationKey: 'multi-turn-attach-conv-1',
      },
      'mt-turn-2',
    );
    const done2 = await waitDone(job2.id);

    assert.equal(turn2AttachmentsSeen.length, 2);
    const seen1 = turn2AttachmentsSeen.find(a => a.recordId === shot1.recordId);
    const seen2 = turn2AttachmentsSeen.find(a => a.recordId === shot2.recordId);
    assert.ok(seen1 && seen2);
    assert.equal(seen1.turn, 'earlier');
    assert.equal(seen1.filename, 'shot1.png');
    assert.equal(seen1.content, longAnalysis);
    assert.ok(seen1.content.includes('XYZ qty=210 cost=50.04; BRK.B qty=50 cost=482.98.'));
    assert.equal(seen2.turn, 'earlier');

    // Attachments live in conversation_attachments, not duplicated in recalled memories.
    assert.equal(
      turn2MemoriesSeen.some(m => m.id === shot1.recordId || m.id === shot2.recordId),
      false,
    );
    assert.match(
      turn2HistoryMsgContent,
      new RegExp(`Attached files:.*shot1\\.png.*${shot1.recordId}.*shot2\\.png.*${shot2.recordId}`),
    );

    // Re-inspection read the real encrypted image from Turn 1 and answered the Turn 2 question.
    assert.equal(inspectShot2Outcome.result.status, 'ready');
    assert.match(inspectShot2Outcome.result.text, /Footnote: Prices delayed 15 minutes/);
    assert.equal(analyzerCalls.at(-1)?.filename, 'shot2.png');
    assert.equal(analyzerCalls.at(-1)?.question, 'What does the bottom footnote say?');
    assert.equal(analyzerCalls.at(-1)?.data, shot2Buf.toString('base64'));

    // Arbitrary recordIds outside this conversation are rejected.
    assert.equal(inspectUnknownOutcome.result.status, 'attachment_not_found');

    // Cross-turn image editing loaded Turn 1's shot1 image from the wallet.
    assert.equal(editTurn1ImageOutcome.result.status, 'ok');
    assert.equal(imageGenCalls.length, 1);
    assert.deepEqual(imageGenCalls[0].referenceImage, { mimeType: 'image/png', data: shot1Buf.toString('base64') });
    const doneResult = done2.result as { assistantMessage: { attachments?: Array<{ filename: string }> } };
    assert.equal(doneResult.assistantMessage.attachments?.[0]?.filename, 'shot1-styled.png');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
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
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'fast-path-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'fast-path-jobs.sqlite'),
    secret: 'fast-path-secret-at-least-32-bytes-long',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });

  const queriedPathsBeforeInference: string[] = [];
  let inferenceStarted = false;
  const seenRequests: Array<{ disableReasoning?: boolean; memoriesLen: number }> = [];
  let sawAnswerReadyBeforeAssistantWrite = false;
  let releaseAssistantWrite!: () => void;
  const holdAssistantWrite = new Promise<void>(resolve => {
    releaseAssistantWrite = resolve;
  });

  const inference: InferenceProvider = {
    model: 'fast-path-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    }),
    run: async input => {
      inferenceStarted = true;
      seenRequests.push({ disableReasoning: input.disableReasoning, memoriesLen: input.memories?.length ?? 0 });
      input.onEvent?.({ type: 'delta', content: 'Paris is the capital of France.' });
      return {
        content: 'Paris is the capital of France.',
        model: 'fast-path-test',
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 8, totalTokens: 13 },
        subagents: [],
        durationMs: 5,
        generationIds: ['gen-fast-1'],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  let turnJobId = '';
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      if (op.operation === 'query' && !inferenceStarted)
        queriedPathsBeforeInference.push(`${op.module}:${op.path ?? ''}:${op.recordId ?? ''}`);
      if (op.operation === 'commit' && op.path === 'message' && op.data?.role === 'assistant') {
        const snap = ledger.get(f.owner.did.uri, turnJobId);
        if (
          snap.status === 'running' &&
          snap.progress?.answerReady === true &&
          snap.progress?.text === 'Paris is the capital of France.'
        ) {
          sawAnswerReadyBeforeAssistantWrite = true;
        }
        await holdAssistantWrite;
      }
      return dwn.execute(op, options?.assertActive);
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'What is the capital of France?', conversationKey: 'fast-path-conv-1' },
      'fast-turn-1',
    );
    turnJobId = job.id;
    const deadline = Date.now() + 10_000;
    while (!sawAnswerReadyBeforeAssistantWrite && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(
      sawAnswerReadyBeforeAssistantWrite,
      true,
      'verified answer text and answerReady should be visible before assistantMessage DWN write finishes',
    );
    releaseAssistantWrite();
    while (ledger.get(f.owner.did.uri, job.id).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, job.id);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Unexpected status ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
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
      ledger.list(f.owner.did.uri, { kind: 'capture.records' }).length,
      0,
      'simple general turn should not enqueue passive capture.records',
    );
  } finally {
    releaseAssistantWrite();
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('background chat exposes geocode_places tool and resolves public venues into places/v1 coordinates and addresses', async () => {
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'geocode-chat-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'geocode-chat-jobs.sqlite'),
    secret: 'geocode-chat-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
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
  const inference: InferenceProvider = {
    model: 'geocode-tool-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
      return {
        content: 'Located Miami Beach Convention Center.',
        model: 'geocode-tool-test',
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        subagents: [],
        durationMs: 5,
        generationIds: ['gen-geo-1'],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference, geocodeFetch });
  try {
    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Save Miami Beach Convention Center to my places.', conversationKey: 'geocode-chat-conv-1' },
      'geocode-turn-1',
    );
    const deadline = Date.now() + 15_000;
    while (ledger.get(f.owner.did.uri, job.id).status !== 'succeeded') {
      const snap = ledger.get(f.owner.did.uri, job.id);
      if (snap.status === 'failed' || Date.now() > deadline)
        assert.fail(`Unexpected status ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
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
    const steps = (ledger.get(f.owner.did.uri, job.id).progress?.steps ?? []) as Array<{ label: string }>;
    assert.ok(
      steps.some(step => step.label === 'Locating venues'),
      `Expected Locating venues step in ${JSON.stringify(steps)}`,
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('unauthorized collection saves show draft findings and proposed records first, never touch wallet on dismiss, and deduplicate after approval', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const eventsBundle = moduleDirectory().find(item => item.bundle.id === 'events')!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'review-first-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? (module === EVENTS ? eventsBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'review-first-jobs.sqlite'),
    secret: 'review-first-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  let eventsAllowed = false;
  let finishingSawNoResearch = false;
  const inference: InferenceProvider = {
    model: 'review-first-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      if (input.research === false) {
        finishingSawNoResearch = true;
        const anySaved = (input.recordResults ?? []).some(r => r.status === 'saved' || r.status === 'duplicate');
        return {
          content: anySaved
            ? 'Saved the new conference and kept your existing IIW entry.'
            : 'Kept the conference list above; nothing was saved to Events.',
          model: 'review-first-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 5,
          generationIds: ['gen-finish'],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      // Even if the model speculatively calls module_records on unauthorized Events before records_save,
      // the turn should still show the draft results and proposed records in waiting_review (not bare waiting_permission).
      const readTool = input.tools!.find(item => item.definition.function.name === 'module_records')!;
      await readTool.execute({ module: EVENTS, path: 'event' }, { signal: input.signal!, callId: 'spec-read' });
      const saveTool = input.tools!.find(item => item.definition.function.name === 'records_save')!;
      await saveTool.execute(
        {
          module: EVENTS,
          path: 'event',
          records: [
            {
              title: 'Internet Identity Workshop 42',
              startsAt: '2027-04-20T09:00:00-07:00',
              location: 'Mountain View, CA',
            },
            { title: 'Open Source AI Summit', startsAt: '2027-05-12T09:00:00-04:00', location: 'Boston, MA' },
          ],
        },
        { signal: input.signal!, callId: 'save-events' },
      );
      return {
        content:
          'Here are two self-sovereign AI & Identity conferences:\n1. Internet Identity Workshop 42\n2. Open Source AI Summit',
        sources: [
          {
            id: 'web-1',
            url: 'https://iiw.idcommons.net',
            title: 'IIW',
            excerpt: 'Internet Identity Workshop',
            retrievedAt: '2026-12-18T00:00:00Z',
          },
        ],
        model: 'review-first-test',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        subagents: [],
        durationMs: 5,
        generationIds: ['gen-pass-1'],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      if ('module' in op && op.module === EVENTS && !eventsAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Events access.', {
          permissionRequest: { modules: [EVENTS], access: 'write' },
        });
      }
      const res = await dwn.execute(op, options?.assertActive);
      return op.operation === 'status'
        ? { ...res, modules: res.modules?.filter(uri => eventsAllowed || uri !== EVENTS) }
        : res;
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  const waitFor = async (id: string, status: string) => {
    const end = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, id).status !== status) {
      const snap = ledger.get(f.owner.did.uri, id);
      if (snap.status === 'failed' || Date.now() > end)
        assert.fail(`Expected ${status}, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return ledger.get(f.owner.did.uri, id);
  };
  try {
    // Seed an existing IIW event in the owner's DWN (simulating a record written by another Enbox app)
    // while eventsAllowed stays false so Briand cannot see it until the owner approves saving.
    await f.approveModule(eventsBundle);
    await dwn.execute({
      operation: 'commit',
      module: EVENTS,
      path: 'event',
      operationId: 'preexisting-iiw',
      data: {
        title: 'Internet Identity Workshop 42',
        startsAt: '2027-04-20T09:00:00-07:00',
        location: 'Mountain View, CA',
      },
    });
    workspace.start();

    // 1) Dismissing proposed records finishes without ever granting Events access or re-searching.
    const dismissedJob = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Find AI and Identity conferences and save them.', conversationKey: 'review-first-dismiss' },
      'review-first-dismiss-1',
    );
    const waitingDismiss = await waitFor(dismissedJob.id, 'waiting_review');
    assert.match(waitingDismiss.progress?.draftText ?? '', /Internet Identity Workshop 42/);
    assert.equal(waitingDismiss.progress?.draftSources?.[0]?.url, 'https://iiw.idcommons.net/');
    assert.deepEqual((waitingDismiss.result as { requiredAccess?: Record<string, string> }).requiredAccess, {
      [EVENTS]: 'write',
    });
    const dismissReviews = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === dismissedJob.id);
    assert.equal(dismissReviews.length, 2);
    await workspace.decideReviews(
      f.owner.did.uri,
      dismissReviews.map(r => ({ reviewId: r.reviewId, verdict: 'dismissed' as const })),
      'dismiss-all-events',
    );
    const dismissedDone = await waitFor(dismissedJob.id, 'succeeded');
    assert.equal(eventsAllowed, false, 'dismissing must never require wallet authorization');
    assert.equal(finishingSawNoResearch, true, 'dismissing finishes cleanly without re-searching');
    assert.match(
      (dismissedDone.result as { assistantMessage: { content: string } }).assistantMessage.content,
      /nothing was saved/i,
    );

    // 2) Approving proposed records grants Events access, then deduplicates against the pre-existing IIW record before writing.
    finishingSawNoResearch = false;
    const approvedJob = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Find AI and Identity conferences and save them.', conversationKey: 'review-first-approve' },
      'review-first-approve-1',
    );
    const waitingApprove = await waitFor(approvedJob.id, 'waiting_review');
    assert.match(waitingApprove.progress?.draftText ?? '', /Open Source AI Summit/);
    const approveReviews = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === approvedJob.id);
    assert.equal(approveReviews.length, 2);
    eventsAllowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      approveReviews.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'approve-all-events',
    );
    await waitFor(approvedJob.id, 'succeeded');
    assert.equal(finishingSawNoResearch, true);
    const storedEvents = (await dwn.execute({ operation: 'query', module: EVENTS, path: 'event' })).records ?? [];
    assert.deepEqual(
      storedEvents.map(r => r.data.title).sort(),
      ['Internet Identity Workshop 42', 'Open Source AI Summit'],
      'pre-existing event is deduplicated after approval before writing',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('assistant.turn caps INFERENCE_TIMEOUT retries at 2 attempts and reports JOB_TIMED_OUT instead of cancelled', async () => {
  const f = await createBackgroundDwnHarness();
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'timeout-cap-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'timeout-cap-jobs.sqlite'),
    secret: 'timeout-cap-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  let attemptsSeen = 0;
  const inference: InferenceProvider = {
    model: 'timeout-cap-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    }),
    run: async () => {
      attemptsSeen++;
      throw new InferenceError('This request took too long to finish.', 408, 'INFERENCE_TIMEOUT');
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Over the next 6 months find all US AI and Identity conferences.', conversationKey: 'timeout-cap-conv' },
      'timeout-cap-1',
    );
    const end = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, job.id).status !== 'failed') {
      if (Date.now() > end)
        assert.fail(`Timed out waiting for job failure: ${JSON.stringify(ledger.get(f.owner.did.uri, job.id))}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const failed = ledger.get(f.owner.did.uri, job.id);
    assert.equal(failed.error?.code, 'JOB_TIMED_OUT');
    assert.equal(attemptsSeen, 2, 'deterministic timeout retries at most once instead of 4×');
    assert.equal(failed.attempts, 2);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Phase 1 save-to-build handoff: survives approval, duplicates, timeout-without-draft, app-before-save, dismissal, partial approval, unrelated read wait, and crash-retry idempotency', async () => {
  const f = await createBackgroundDwnHarness();
  const eventsBundle = moduleDirectory().find(item => item.bundle.id === 'events')!.bundle;
  const placesBundle = moduleDirectory().find(item => item.bundle.id === 'places')!.bundle;
  const bookmarksBundle = moduleDirectory().find(item => item.bundle.id === 'bookmarks')!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const PLACES = placesBundle.definition.module;
  const BOOKMARKS = bookmarksBundle.definition.module;
  let eventsAllowed = false;
  let placesAllowed = false;
  let bookmarksAllowed = false;
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'phase1-handoff-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ??
      (module === EVENTS
        ? eventsBundle
        : module === PLACES
          ? placesBundle
          : module === BOOKMARKS
            ? bookmarksBundle
            : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'phase1-handoff-jobs.sqlite'),
    secret: 'phase1-handoff-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });

  type Scenario =
    | 'approve'
    | 'dismiss_with_other_saved'
    | 'partial_missing'
    | 'timeout_no_draft'
    | 'app_before_save'
    | 'unrelated_read_wait';
  let scenario: Scenario = 'approve';
  const observedResumes: Array<{ research?: boolean; lastUserMsg: string; settlement?: string; dupResult?: unknown }> =
    [];
  const observedUnrelatedBuild: Array<unknown> = [];

  const inference: InferenceProvider = {
    model: 'phase1-handoff-model',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    }),
    run: async input => {
      const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
      const appTool = input.tools!.find(t => t.definition.function.name === 'app_build')!;
      const readTool = input.tools!.find(t => t.definition.function.name === 'module_records')!;
      const signal = new AbortController().signal;

      if (input.resumeContext) {
        let dupResult: unknown;
        if (scenario === 'approve') {
          // Simulate model trying to call app_build again on resume; must suppress duplicate.
          dupResult = (
            await appTool.execute(
              { modules: [EVENTS], request: 'Build an interactive event app.' },
              { signal, callId: 'dup-app' },
            )
          ).result;
        }
        observedResumes.push({
          research: input.research,
          lastUserMsg: input.messages.at(-1)?.content ?? '',
          settlement: input.resumeContext.settlementSummary,
          dupResult,
        });
        return {
          content: 'Settled records and app status confirmed.',
          model: 'phase1-handoff-model',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
        return {
          content: 'Found Existing Conf and New Conf.',
          model: 'phase1-handoff-model',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
        return {
          content: 'Found Ordered Conf.',
          model: 'phase1-handoff-model',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
        return {
          content: 'Proposed bookmark and event.',
          model: 'phase1-handoff-model',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
        return {
          content: 'Proposed event and venue.',
          model: 'phase1-handoff-model',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      // scenario === 'unrelated_read_wait'
      await readTool.execute({ module: BOOKMARKS, path: 'bookmark' }, { signal, callId: 'r-unauth' });
      const buildRes = await appTool.execute(
        { modules: [EVENTS], request: 'Events dashboard app.' },
        { signal, callId: 'a-direct' },
      );
      observedUnrelatedBuild.push(buildRes.result);
      return {
        content: 'Started Events app; allow Bookmarks access to read bookmarks.',
        model: 'phase1-handoff-model',
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        subagents: [],
        durationMs: 2,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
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
      const res = await dwn.execute(op, options?.assertActive);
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
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });

  const waitFor = async (id: string, status: string) => {
    const end = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, id).status !== status) {
      const snap = ledger.get(f.owner.did.uri, id);
      if (snap.status === 'failed' || Date.now() > end)
        assert.fail(`Expected ${status}, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    return ledger.get(f.owner.did.uri, id);
  };
  const capturedBuildInputs = new Map<string, Record<string, unknown>>();
  const appJobsForParent = (parentJobId: string) =>
    (
      (ledger as unknown as { db: { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] } } }).db
        .prepare(
          "SELECT id, kind, idempotency_key, parent_job_id FROM background_jobs WHERE owner_did = ? AND parent_job_id = ? AND kind IN ('apps.build', 'apps.publish')",
        )
        .all(f.owner.did.uri, parentJobId) as Array<{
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
      job: ledger.get(f.owner.did.uri, row.id),
    }));

  try {
    await f.approveModule(eventsBundle);
    await f.approveModule(placesBundle);
    await f.approveModule(bookmarksBundle);
    // Seed 1 pre-existing event so approval yields 1 saved + 1 duplicate.
    await dwn.execute({
      operation: 'commit',
      module: EVENTS,
      path: 'event',
      operationId: 'pre-existing-conf',
      data: { title: 'Existing Conf', startsAt: '2027-05-01T09:00:00-07:00', location: 'SF, CA' },
    });
    workspace.start();
    runner.register('apps.build', async (rawInput, ctx) => {
      capturedBuildInputs.set(ctx.lease.job.id, rawInput as Record<string, unknown>);
      return { result: { ok: true } };
    });

    // 1) Approved (1 saved + 1 duplicate): exactly 1 build, 0 publish, duplicate Pass-2 call suppressed, original intent preserved!
    scenario = 'approve';
    const userPrompt = 'Find conferences, save them, and build an interactive event app.';
    const j1 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: userPrompt, conversationKey: 'phase1-approve-conv' },
      'p1-approve',
    );
    await waitFor(j1.id, 'waiting_review');
    assert.equal(appJobsForParent(j1.id).length, 0, 'no app build before user approves save');
    const r1 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j1.id);
    assert.equal(r1.length, 2);
    eventsAllowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      r1.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'p1-approve-dec',
    );
    const done1 = await waitFor(j1.id, 'succeeded');
    const children1 = appJobsForParent(j1.id);
    assert.equal(children1.filter(c => c.kind === 'apps.build').length, 1, 'exactly 1 build queued on save approval');
    assert.equal(
      children1.filter(c => c.kind === 'apps.publish').length,
      0,
      'no publication job when preview requested',
    );
    await waitFor(children1[0].id, 'succeeded');
    assert.equal((capturedBuildInputs.get(children1[0].id) as { publish?: boolean } | undefined)?.publish, false);
    assert.equal(observedResumes[0].research, false);
    assert.equal(
      observedResumes[0].lastUserMsg,
      userPrompt,
      'original user prompt preserved as last message (policy intent)',
    );
    assert.equal(
      (observedResumes[0].dupResult as { status: string }).status,
      'already_queued',
      'Pass 2 duplicate app_build suppressed',
    );
    assert.equal(
      (done1.result as { assistantMessage: { appBuildJobIds?: string[] } }).assistantMessage.appBuildJobIds?.length,
      1,
    );

    // 2) Crash after submission, then retry: same idempotencyKey returns exact same jobId!
    const existingBuild = children1[0];
    const existingRequestId = existingBuild.idempotencyKey!.replace(/^apps\.build:/, '');
    const retried = workspace.submit(
      f.owner.did.uri,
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
    const j2 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: userPrompt, conversationKey: 'phase1-timeout-conv' },
      'p1-timeout',
    );
    await waitFor(j2.id, 'waiting_review');
    const r2 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j2.id);
    eventsAllowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      r2.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'p1-timeout-dec',
    );
    await waitFor(j2.id, 'succeeded');
    assert.equal(observedResumes[0].research, false, 'empty-draft timeout resume still disables research');
    assert.equal(appJobsForParent(j2.id).filter(c => c.kind === 'apps.build').length, 1);

    // 4) app_build called BEFORE records_save: deferred until approval, then queued once!
    scenario = 'app_before_save';
    eventsAllowed = false;
    const j3 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Find Ordered Conf, save it, and build an app.', conversationKey: 'phase1-order-conv' },
      'p1-order',
    );
    await waitFor(j3.id, 'waiting_review');
    assert.equal(appJobsForParent(j3.id).length, 0);
    const r3 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j3.id);
    eventsAllowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      r3.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'p1-order-dec',
    );
    await waitFor(j3.id, 'succeeded');
    assert.equal(appJobsForParent(j3.id).filter(c => c.kind === 'apps.build').length, 1);

    // 5) Relevant save dismissed even though another collection (Bookmarks) was saved: 0 builds!
    scenario = 'dismiss_with_other_saved';
    eventsAllowed = false;
    bookmarksAllowed = false;
    const j4 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Save this bookmark and event, and build an Events app.', conversationKey: 'phase1-dismiss-conv' },
      'p1-dismiss',
    );
    await waitFor(j4.id, 'waiting_review');
    const r4 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j4.id);
    bookmarksAllowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      r4.map(r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === BOOKMARKS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === BOOKMARKS ? { data: r.candidate.data } : {}),
      })),
      'p1-dismiss-dec',
    );
    await waitFor(j4.id, 'succeeded');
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
    const j5 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Save the event and venue and build a map app.', conversationKey: 'phase1-partial-conv' },
      'p1-partial',
    );
    await waitFor(j5.id, 'waiting_review');
    const r5 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j5.id);
    eventsAllowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      r5.map(r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === EVENTS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === EVENTS ? { data: r.candidate.data } : {}),
      })),
      'p1-partial-dec',
    );
    await waitFor(j5.id, 'succeeded');
    assert.equal(appJobsForParent(j5.id).length, 0, 'no build when required Places collection was dismissed');
    assert.match(observedResumes[0].settlement ?? '', /Places/i, 'settlement explains missing collection');

    // 7) Unrelated read permission pending does NOT falsely block app_build as "waiting for save"!
    scenario = 'unrelated_read_wait';
    bookmarksAllowed = false;
    eventsAllowed = true;
    const j6 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      { text: 'Check my bookmarks and build an Events dashboard app.', conversationKey: 'phase1-readwait-conv' },
      'p1-readwait',
    );
    await waitFor(j6.id, 'waiting_permission');
    assert.ok(
      typeof (observedUnrelatedBuild[0] as { jobId?: string })?.jobId === 'string',
      'app_build submits cleanly despite unrelated read wait',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('PR #23 regressions: partial-approval reworded bypass, missing save prerequisite, and multi-app dedup over same collection', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const eventsBundle = moduleDirectory().find(
    m => m.bundle.definition.module === 'https://enbox.id/modules/events/v1',
  )!.bundle;
  const placesBundle = moduleDirectory().find(
    m => m.bundle.definition.module === 'https://enbox.id/modules/places/v1',
  )!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const PLACES = placesBundle.definition.module;
  await f.approveModule(eventsBundle);
  await f.approveModule(placesBundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'pr23-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? moduleDirectory().find(m => m.bundle.definition.module === module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'pr23-jobs.sqlite'),
    secret: 'pr23-review-regression-secret-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });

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

  const inference: InferenceProvider = {
    model: 'pr23-test',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
          return {
            content: 'Places was dismissed; how would you like to proceed?',
            model: 'pr23-test',
            reasoningDetails: [],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            subagents: [],
            durationMs: 2,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
            actions: [],
          };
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
        return {
          content: 'Proposed event and place.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      if (mode === 'missing_save_prereq') {
        // Explicit save + build turn where the model calls app_build and NEVER performs records_save!
        await appTool.execute({ modules: [EVENTS], request: 'Events calendar app.' }, { signal, callId: 'a-nosave' });
        return {
          content: 'Tried to start app without saving.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
        return {
          content: 'Saved Turn 1 talk.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      if (mode === 'multiturn_prior_save_dismiss') {
        if (input.research === false) {
          return {
            content: 'Dismissed new save; no app started.',
            model: 'pr23-test',
            reasoningDetails: [],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            subagents: [],
            durationMs: 2,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
            actions: [],
          };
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
        return {
          content: 'Proposed Turn 2 event.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      if (mode === 'resumed_two_apps') {
        if (input.research === false) {
          // Pass 1 saved only; Pass 2 creates TWO distinct apps over Events.
          await appTool.execute({ modules: [EVENTS], request: 'Resumed agenda app.' }, { signal, callId: 'a-r1' });
          await appTool.execute({ modules: [EVENTS], request: 'Resumed stats app.' }, { signal, callId: 'a-r2' });
          return {
            content: 'Queued both apps after approval.',
            model: 'pr23-test',
            reasoningDetails: [],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            subagents: [],
            durationMs: 2,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
            actions: [],
          };
        }
        await saveTool.execute(
          {
            module: EVENTS,
            path: 'event',
            records: [{ title: 'Resumed Dual Event', startsAt: '2027-11-01T10:00:00-04:00', location: 'LA' }],
          },
          { signal, callId: 's-rdual' },
        );
        return {
          content: 'Proposed event.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      if (mode === 'failed_build_status') {
        if (input.research === false) {
          observedResumes.push(input.resumeContext?.settlementSummary ?? '');
          return {
            content: 'Saved event; app build failed.',
            model: 'pr23-test',
            reasoningDetails: [],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            subagents: [],
            durationMs: 2,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
            actions: [],
          };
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
        return {
          content: 'Proposed event and app.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      if (mode === 'ordinary_revision_dark_mode') {
        await appTool.execute(
          { appId: 'app-existing-events123', modules: [EVENTS], request: 'Add a dark mode toggle.' },
          { signal, callId: 'a-darkmode' },
        );
        return {
          content: 'Started revising your Events app with dark mode.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      if (mode === 'ordinary_interactive_calendar') {
        await appTool.execute(
          { modules: [EVENTS], request: 'Create an interactive calendar from saved events.' },
          { signal, callId: 'a-cal' },
        );
        return {
          content: 'Started building your interactive calendar.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
          return {
            content: 'Calendar and map queued.',
            model: 'pr23-test',
            reasoningDetails: [],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            subagents: [],
            durationMs: 2,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
            actions: [],
          };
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
        return {
          content: 'Proposed event and calendar.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }

      if (mode === 'record_dependent_revision') {
        if (input.research === false) {
          return {
            content: 'Finished handling conference save and Events app update.',
            model: 'pr23-test',
            reasoningDetails: [],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            subagents: [],
            durationMs: 2,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
            actions: [],
          };
        }
        // Call app_build (revision with appId) BEFORE records_save on "Add the new conference to my calendar and update my Events app to show it."
        await appTool.execute(
          { appId: 'app-existing-events123', modules: [EVENTS], request: 'Show the new conference in the Events app.' },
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
        return {
          content: 'Proposed conference event and Events app revision.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
          return {
            content: 'Queued work and family calendars.',
            model: 'pr23-test',
            reasoningDetails: [],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            subagents: [],
            durationMs: 2,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
            actions: [],
          };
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
        return {
          content: 'Proposed event and work calendar.',
          model: 'pr23-test',
          reasoningDetails: [],
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          subagents: [],
          durationMs: 2,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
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
      return {
        content: 'Queued both apps.',
        model: 'pr23-test',
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        subagents: [],
        durationMs: 2,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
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
      const res = await dwn.execute(op, options?.assertActive);
      return op.operation === 'status'
        ? {
            ...res,
            modules: res.modules?.filter(uri => (uri !== EVENTS || eventsAllowed) && (uri !== PLACES || placesAllowed)),
          }
        : res;
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });

  const waitFor = async (id: string, status: string) => {
    const end = Date.now() + 20_000;
    while (ledger.get(f.owner.did.uri, id).status !== status) {
      const snap = ledger.get(f.owner.did.uri, id);
      if (snap.status === 'failed' || Date.now() > end)
        assert.fail(`Expected ${status}, got ${snap.status}: ${snap.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  };
  const childBuilds = (parentId: string) =>
    (ledger as unknown as { db: { prepare: (sql: string) => { all: (...p: unknown[]) => unknown[] } } }).db
      .prepare("SELECT id FROM background_jobs WHERE owner_did = ? AND parent_job_id = ? AND kind = 'apps.build'")
      .all(f.owner.did.uri, parentId) as Array<{ id: string }>;

  try {
    workspace.start();
    runner.register('apps.build', async () => ({ result: { ok: true } }));

    // 1) P1: Partial approval bypass blocked even when Pass 2 rewords request or drops missing module.
    mode = 'partial_reword_bypass';
    const j1 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save this event and place and build a map app.',
        conversationKey: 'pr23-partial-bypass-conv',
      },
      'pr23-partial-bypass',
    );
    await waitFor(j1.id, 'waiting_review');
    const reviews = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j1.id);
    eventsAllowed = true;
    await workspace.decideReviews(
      f.owner.did.uri,
      reviews.map(r => ({
        reviewId: r.reviewId,
        verdict: r.candidate.module === EVENTS ? ('approved' as const) : ('dismissed' as const),
        ...(r.candidate.module === EVENTS ? { data: r.candidate.data } : {}),
      })),
      'pr23-partial-dec',
    );
    await waitFor(j1.id, 'succeeded');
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
    const j2 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save these 3 events and build an interactive calendar app.',
        conversationKey: 'pr23-missing-save-conv',
      },
      'pr23-missing-save',
    );
    await waitFor(j2.id, 'succeeded');
    assert.equal(
      childBuilds(j2.id).length,
      0,
      'deferred build must not start when explicit save prerequisite never ran',
    );

    // 3) P2: Two distinct apps over the same Events collection in a fresh pass queue both builds.
    mode = 'two_distinct_apps';
    const j3 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Build two separate apps for my events: an upcoming agenda and a venue breakdown.',
        conversationKey: 'pr23-two-apps-conv',
      },
      'pr23-two-apps',
    );
    await waitFor(j3.id, 'succeeded');
    assert.equal(childBuilds(j3.id).length, 2, 'two distinct apps over Events in a fresh pass must both queue');

    // 4) P1 follow-up: A previous save in the SAME conversation does NOT let a new explicit save+build turn
    //    start its build before the current save is approved (or when the current save is dismissed!).
    const multiConvId = 'pr23-multiturn-prior-save-conv';
    // Turn 1: Save an Event in multiConvId so recentMods includes EVENTS.
    await workspace.setPolicy(f.owner.did.uri, EVENTS, 'automatic', 'pr23-auto-ev');
    eventsAllowed = true;
    mode = 'turn1_save_only';
    const t1 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save my Talk on 2027-09-15.',
        conversationKey: multiConvId,
      },
      'pr23-mt-t1',
    );
    await waitFor(t1.id, 'succeeded');
    // Turn 2: Switch Events to review policy so Turn 2's save waits for owner approval, and call app_build BEFORE records_save.
    await workspace.setPolicy(f.owner.did.uri, EVENTS, 'review', 'pr23-rev-ev');
    mode = 'multiturn_prior_save_dismiss';
    const t2 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save this new conference event and build an interactive calendar app.',
        conversationKey: multiConvId,
      },
      'pr23-mt-t2',
    );
    await waitFor(t2.id, 'waiting_review');
    assert.equal(
      childBuilds(t2.id).length,
      0,
      'build must NOT start before Turn 2 save is approved even though Turn 1 saved Events',
    );
    const t2Reviews = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === t2.id);
    await workspace.decideReviews(
      f.owner.did.uri,
      t2Reviews.map(r => ({ reviewId: r.reviewId, verdict: 'dismissed' as const })),
      'pr23-mt-t2-dismiss',
    );
    await waitFor(t2.id, 'succeeded');
    assert.equal(childBuilds(t2.id).length, 0, 'dismissing Turn 2 save must prevent the deferred build from starting');

    // 5) Resumed pass (when Pass 1 did not queue builds) can queue two distinct apps over the same collection.
    mode = 'resumed_two_apps';
    const j5 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save this event and build two separate apps: an agenda and a stats view.',
        conversationKey: 'pr23-resumed-two-apps-conv',
      },
      'pr23-resumed-two',
    );
    await waitFor(j5.id, 'waiting_review');
    const r5 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j5.id);
    await workspace.decideReviews(
      f.owner.did.uri,
      r5.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-resumed-two-approve',
    );
    await waitFor(j5.id, 'succeeded');
    assert.equal(
      childBuilds(j5.id).length,
      2,
      'resumed Pass 2 can still queue two distinct apps when Pass 1 queued none',
    );

    // 6) Failed child build status is reported truthfully as failed (never "building").
    mode = 'failed_build_status';
    runner.register('apps.build', async () => {
      throw new Error('Build check failed.');
    });
    const j6 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save this event and build an events app.',
        conversationKey: 'pr23-failed-build-report-conv',
      },
      'pr23-failed-report',
    );
    await waitFor(j6.id, 'waiting_review');
    const r6 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j6.id);
    await workspace.decideReviews(
      f.owner.did.uri,
      r6.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-failed-report-approve',
    );
    await waitFor(j6.id, 'succeeded');
    // Note: if the child build ran before Pass 2 checked liveStatus, settlementSummary reports 'failed';
    // verify it NEVER misreports a failed job as 'building'.
    const fbChild = childBuilds(j6.id)[0];
    assert.ok(fbChild);
    await waitFor(fbChild.id, 'failed');
    if (observedResumes[0]?.includes('App build status: failed')) {
      assert.doesNotMatch(observedResumes[0], /confirm the app preview is building/i);
      assert.match(observedResumes[0], /app build failed/i);
    }

    // 7) P1 #1a & #1b: Ordinary app revisions and app creations over saved records must NOT require a fresh record save.
    runner.register('apps.build', async () => ({ result: { ok: true } }));
    mode = 'ordinary_revision_dark_mode';
    const j7 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Add a dark mode toggle to my Events app.',
        conversationKey: 'pr23-ordinary-darkmode-conv',
      },
      'pr23-ordinary-darkmode',
    );
    await waitFor(j7.id, 'succeeded');
    assert.equal(
      childBuilds(j7.id).length,
      1,
      'ordinary app revision ("Add a dark mode toggle to my Events app.") must queue a build without requiring records_save',
    );

    mode = 'ordinary_interactive_calendar';
    const j8 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Create an interactive calendar from my saved events.',
        conversationKey: 'pr23-ordinary-calendar-conv',
      },
      'pr23-ordinary-calendar',
    );
    await waitFor(j8.id, 'succeeded');
    assert.equal(
      childBuilds(j8.id).length,
      1,
      'ordinary app creation ("Create an interactive calendar from my saved events.") must queue a build without requiring records_save',
    );

    // 8) P2 #3: A calendar queued before approval and a separate map requested afterward over the SAME Events collection
    //    must produce TWO builds, while a reworded calendar duplicate still collapses!
    mode = 'cross_pass_calendar_then_map';
    const j9 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save this event and build an interactive calendar and a venue map.',
        conversationKey: 'pr23-cross-pass-two-apps-conv',
      },
      'pr23-cross-pass-two-apps',
    );
    await waitFor(j9.id, 'waiting_review');
    const r9 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j9.id);
    await workspace.decideReviews(
      f.owner.did.uri,
      r9.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-cross-pass-approve',
    );
    await waitFor(j9.id, 'succeeded');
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
    const j10 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Add the new conference to my calendar and update my Events app to show it.',
        conversationKey: 'pr23-rec-dep-rev-dismiss-conv',
      },
      'pr23-rec-dep-rev-dismiss',
    );
    await waitFor(j10.id, 'waiting_review');
    assert.equal(childBuilds(j10.id).length, 0, 'record-dependent revision must produce 0 builds before save approval');
    const r10 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j10.id);
    await workspace.decideReviews(
      f.owner.did.uri,
      r10.map(r => ({ reviewId: r.reviewId, verdict: 'dismissed' as const })),
      'pr23-rec-dep-rev-dismiss-dec',
    );
    await waitFor(j10.id, 'succeeded');
    assert.equal(childBuilds(j10.id).length, 0, 'record-dependent revision must produce 0 builds after save dismissal');

    const j10b = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Add the new conference to my calendar and update my Events app to show it.',
        conversationKey: 'pr23-rec-dep-rev-approve-conv',
      },
      'pr23-rec-dep-rev-approve',
    );
    await waitFor(j10b.id, 'waiting_review');
    assert.equal(childBuilds(j10b.id).length, 0, 'record-dependent revision waits before approval');
    const r10b = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j10b.id);
    await workspace.decideReviews(
      f.owner.did.uri,
      r10b.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-rec-dep-rev-approve-dec',
    );
    await waitFor(j10b.id, 'succeeded');
    assert.equal(
      childBuilds(j10b.id).length,
      1,
      'record-dependent revision starts once the conference save is approved',
    );

    // 10) P2: Distinct apps of the SAME type across the approval boundary ("Work calendar" vs "Family calendar")
    //     must produce TWO builds, while a reworded "Work calendar" duplicate still collapses!
    mode = 'cross_pass_work_then_family_calendar';
    const j11 = workspace.submit(
      f.owner.did.uri,
      'assistant.turn',
      {
        text: 'Save this event and build two separate interactive calendars: a work calendar and a family calendar.',
        conversationKey: 'pr23-work-family-cal-conv',
      },
      'pr23-work-family-cal',
    );
    await waitFor(j11.id, 'waiting_review');
    const r11 = (await workspace.reviews(f.owner.did.uri)).filter(r => r.jobId === j11.id);
    await workspace.decideReviews(
      f.owner.did.uri,
      r11.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'pr23-work-family-cal-approve',
    );
    await waitFor(j11.id, 'succeeded');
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
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('chat module_records/run_code scrub secrets, quickCapture skips passive capture, recall resolves before embedding, and guarded captureTurnMemories skips duplicate LLM checks', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'stage1-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module =>
      internalWorkspaceBundle(module) ?? (module === WATCHLIST_MODULE ? f.stockBundle : undefined),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'stage1-jobs.sqlite'),
    secret: 'stage1-regression-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10, leaseMs: 3000 });

  const uploaded = await dwn.execute({
    operation: 'write-attachment',
    operationId: 'stage1-att-1',
    filename: 'receipt.txt',
    mimeType: 'text/plain',
    data: Buffer.from('Coffee receipt $12.50', 'utf8').toString('base64'),
  });

  // Seed one superseded memory, its successor, and one forgotten memory directly in the DWN.
  ledger.forgetSources(owner, ['conv-forgotten-chat']);
  const oldMem = await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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
  await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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
  await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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

  const rawProvider: InferenceProvider = {
    model: 'stage1-test',
    generate: async () => ({
      content: JSON.stringify({
        memories: [
          { content: 'The user enjoys jazz concerts on Fridays.', category: 'preference', kind: 'preference' },
        ],
      }),
      reasoningDetails: [],
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
      finishReason: 'stop',
    }),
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
      return {
        content: 'Done.',
        reasoningDetails: [],
        usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
        subagents: [],
        model: 'stage1-test',
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };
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

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      operation: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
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
      const res = await dwn.execute(operation, options?.assertActive);
      return operation.operation === 'status'
        ? { ...res, modules: [...new Set([...(res.modules ?? []), WATCHLIST_MODULE])] }
        : res;
    },
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, {
    inference: guarded,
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
  });
  const waitFor = async (id: string, status: string) => {
    const end = Date.now() + 20_000;
    while (ledger.get(owner, id).status !== status) {
      const job = ledger.get(owner, id);
      if (job.status === 'failed' || Date.now() > end)
        assert.fail(`Expected ${status}, got ${job.status}: ${job.error?.message}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return ledger.get(owner, id);
  };

  try {
    workspace.start();

    // 1) module_records + run_code scrub secrets, preserve benign fields, AND recall excludes superseded/forgotten before embeddings.
    const j1 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Inspect my watchlist secrets and drink preferences.',
        conversationKey: 'stage1-regression-conv-0001',
      },
      'stage1-j1',
    );
    await waitFor(j1.id, 'succeeded');
    const mrRow = (moduleRecordsOut as { records: Array<{ data: Record<string, unknown> }> }).records[0]!.data;
    assert.deepEqual(mrRow, { name: 'Main', pinned: true, documentNumber: 'D123456' });
    assert.deepEqual((sandboxOut as { result: string[] }).result, ['documentNumber', 'name', 'pinned']);
    assert.deepEqual(embeddedMemoryTexts, ['Current drink preference espresso']);

    const passiveCount = () =>
      ledger.list(owner, { kind: 'capture.records' }).filter(j => j.title === 'Organize conversation data').length;
    const beforeQuickCapture = passiveCount();

    // 2) Quick Capture with attachment skips redundant passive capture.records followup.
    const j2 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Capture this receipt.',
        conversationKey: 'stage1-regression-conv-0002',
        quickCapture: true,
        attachments: [{ recordId: uploaded.recordId!, filename: 'receipt.txt', mimeType: 'text/plain', size: 21 }],
      },
      'stage1-j2',
    );
    await waitFor(j2.id, 'succeeded');
    assert.equal(passiveCount(), beforeQuickCapture, 'quickCapture must skip passive capture.records');

    // 3) Attachment turn that already saved via records_save skips redundant passive capture.records followup.
    const j3 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Save this receipt to my watchlist.',
        conversationKey: 'stage1-regression-conv-0003',
        attachments: [{ recordId: uploaded.recordId!, filename: 'receipt.txt', mimeType: 'text/plain', size: 21 }],
      },
      'stage1-j3',
    );
    await waitFor(j3.id, 'succeeded');
    assert.equal(
      passiveCount(),
      beforeQuickCapture,
      'attachment turn with records_save must skip passive capture.records',
    );

    // 4) Guarded captureTurnMemories screens explicit regex marker via options.safety, skips duplicate check for LLM-extracted candidate.
    optionSafetyChecks.length = 0;
    const j4 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Preference: I live in Seattle.\nRemember that I love going to live jazz on Fridays.',
        conversationKey: 'stage1-regression-conv-0004',
      },
      'stage1-j4',
    );
    await waitFor(j4.id, 'succeeded');
    const memoryChecks = optionSafetyChecks.filter(c => c.stage === 'memory');
    assert.equal(memoryChecks.length, 1, 'only the unscreened regex marker should call options.safety.check(memory)');
    assert.match(JSON.stringify(memoryChecks[0]!.content), /Seattle/);
    assert.equal(JSON.stringify(memoryChecks).includes('jazz concerts'), false);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

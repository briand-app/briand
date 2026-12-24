import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { findModule, moduleDirectory } from '@briand/shared/module-directory';
import { JobWaitError } from './background-job-runner.js';
import { combinedWait } from './chat/index.js';
import { LocalCodeSandboxRunner } from './code-sandbox.js';
import { isDirectRecordRequest } from './record-requests.js';
import { CANONICAL_STOCKS_PROTOCOL_URI } from './test-support/background-dwn-harness.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=',
  'base64',
);

const WATCHLIST_MODULE = CANONICAL_STOCKS_PROTOCOL_URI;
const WATCHLIST_STOCK_PATH = 'watchlist/stock';
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  inferenceResult,
  until,
} from './test-support/background-workspace-harness.js';
import { createWebFetchTool } from './web-fetch.js';

test('the requested six-symbol watchlist saves through records_save + parent, requests only missing access and reuses the selected watchlist and existing interests', async () => {
  const text = 'I want you to keep track of these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA';
  const symbols = ['XYZ', 'GOOG', 'KDP', 'TGT', 'NFLX', 'NVDA'];
  assert.equal(isDirectRecordRequest('How should I track these stocks?'), false);
  for (const phrasing of [
    'I’d like for you to track these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA',
    'Could you please track these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA',
  ])
    assert.equal(isDirectRecordRequest(phrasing), true, phrasing);

  let parentContextId = '';
  let allowed = false;
  let modelCalls = 0;
  let delayedSave = false;
  let readAllowed = true;
  let env!: Awaited<ReturnType<typeof createWorkspaceTestEnv>>;
  env = await createWorkspaceTestEnv({
    prefix: 'watch-chat',
    leaseMs: 3000,
    inference: createStubInference({
      model: 'watchlist-regression',
      generate: async () => generateResult('{"modules":[]}'),
      run: async input => {
        if (input.execution === 'app-planning') {
          return inferenceResult(JSON.stringify({ question: 'Group stocks by watchlist?' }), {
            model: 'watchlist-regression',
          });
        }
        modelCalls++;
        const lastMessage = input.messages.at(-1)?.content ?? '';
        if (lastMessage === 'Make an app for this.') {
          const tool = input.tools!.find(item => item.definition.function.name === 'app_build')!;
          const { result } = await tool.execute(
            { request: 'Show this saved collection as a small app.', publish: true },
            { signal: input.signal!, callId: 'build-from-context' },
          );
          assert.equal((result as { status: string }).status, 'queued');
          return inferenceResult('Your app is queued.', { model: 'watchlist-regression' });
        }
        if (lastMessage === 'Show my saved watchlist.') {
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
          return inferenceResult('The watchlist contains six symbols.', { model: 'watchlist-regression' });
        }
        if (lastMessage === 'Track these stocks: AAPL') {
          const saveTool = input.tools!.find(tool => tool.definition.function.name === 'records_save')!;
          await saveTool.execute(
            {
              module: WATCHLIST_MODULE,
              path: WATCHLIST_STOCK_PATH,
              parentContextId,
              records: [{ symbol: 'AAPL', state: 'watching' }],
            },
            { signal: input.signal!, callId: 'save-aapl' },
          );
          return inferenceResult('Saved AAPL.', { model: 'watchlist-regression' });
        }
        if (!input.recordResults?.length) {
          const saveTool = input.tools!.find(tool => tool.definition.function.name === 'records_save')!;
          const { result } = await saveTool.execute(
            {
              module: WATCHLIST_MODULE,
              path: WATCHLIST_STOCK_PATH,
              parent: { path: 'watchlist', data: { name: 'My watchlist' } },
              records: symbols.map(symbol => ({ symbol, state: 'watching' })),
            },
            { signal: input.signal!, callId: 'save-watchlist' },
          );
          const outcomes = (result as { records?: Array<{ status: string }> }).records ?? [];
          if (outcomes.length >= 6 && outcomes.every(item => item.status === 'duplicate')) {
            return inferenceResult('XYZ, GOOG, KDP, TGT, NFLX, and NVDA are already on your watchlist.', {
              model: 'watchlist-regression',
            });
          }
        }
        const records = (
          await env.dwn!.execute({
            operation: 'query',
            module: WATCHLIST_MODULE,
            path: 'watchlist/stock',
            parentContextId,
          })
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
        assert.equal(
          input.tools?.some(tool => tool.definition.function.name === 'records_save'),
          input.research !== false,
        );
        return inferenceResult('Your watchlist now includes XYZ, GOOG, KDP, TGT, NFLX, and NVDA.', {
          model: 'watchlist-regression',
        });
      },
    }),
    executeBackgroundData: async (_owner, operation: BackgroundDataOperation, options, fallback) => {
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
      const result = (await fallback(operation, options)) as { modules?: string[] };
      return operation.operation === 'status'
        ? { ...result, modules: result.modules?.filter(uri => allowed || uri !== WATCHLIST_MODULE) }
        : result;
    },
  });
  const waitFor = (id: string, status: string) => env.untilJob(id, status, { failOnUnexpectedWaiting: true });
  try {
    const list = await env.dwn!.execute({
      operation: 'commit',
      module: WATCHLIST_MODULE,
      path: 'watchlist',
      operationId: 'my-list',
      data: { name: 'My watchlist' },
    });
    parentContextId = list.recordId!;
    const existingInterest = { symbol: 'GOOG', state: 'watching' };
    const old = await env.dwn!.execute({
      operation: 'commit',
      module: WATCHLIST_MODULE,
      path: 'watchlist/stock',
      parentContextId,
      operationId: 'existing-goog',
      data: existingInterest,
    });
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text, conversationKey: 'direct-watchlist-regression' },
      'watchlist-1',
    );
    const pending = await waitFor(job.id, 'waiting_review');
    assert.deepEqual((pending.result as { requiredAccess?: Record<string, string> }).requiredAccess, {
      [WATCHLIST_MODULE]: 'write',
    });
    const stagedStocks = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === job.id);
    assert.equal(
      stagedStocks.filter(r => r.candidate.path === WATCHLIST_STOCK_PATH).length,
      6,
      'all six proposed stocks appear for review before wallet access is requested',
    );
    assert.equal(modelCalls, 1);
    // Owner approves the proposed stocks and grants Watchlists write access; deduplication runs after approval before writing.
    allowed = true;
    await env.workspace.decideReviews(
      env.owner,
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
    const apps = await env.workspace.apps(env.owner);
    assert.ok(!apps.accessRequired);
    const rows = (
      await env.dwn!.execute({
        operation: 'query',
        module: WATCHLIST_MODULE,
        path: 'watchlist/stock',
        parentContextId,
      })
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
      await env.workspace.capture.policies(env.owner),
      [],
      'One explicit request must not opt into future automatic capture.',
    );
    const again = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text, conversationKey: 'direct-watchlist-regression' },
      'watchlist-2',
    );
    const duplicate = await waitFor(again.id, 'succeeded');
    assert.equal(
      (duplicate.result as { assistantMessage: { content: string } }).assistantMessage.content,
      'XYZ, GOOG, KDP, TGT, NFLX, and NVDA are already on your watchlist.',
    );
    assert.equal(
      (
        await env.dwn!.execute({
          operation: 'query',
          module: WATCHLIST_MODULE,
          path: 'watchlist/stock',
          parentContextId,
        })
      ).records?.length,
      6,
    );
    const compound = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Track these stocks and explain the risk: XYZ, GOOG, KDP, TGT, NFLX and NVDA',
        conversationKey: 'direct-watchlist-regression',
      },
      'watchlist-analysis',
    );
    await waitFor(compound.id, 'succeeded');
    assert.equal(
      env.ledger.list(env.owner, { kind: 'apps.build' }).length,
      0,
      'Confirmed saves cannot start an unsolicited app build.',
    );
    const appTurn = env.workspace.submit(
      env.owner,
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
    assert.equal(env.ledger.list(env.owner, { kind: 'apps.publish' }).length, 0);
    readAllowed = false;
    const lookup = env.workspace.submit(
      env.owner,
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
    await env.workspace.authorizeJob(env.owner, lookup.id, [WATCHLIST_MODULE], 'write');
    await waitFor(lookup.id, 'succeeded');
    await env.workspace.capture.setPolicy(env.owner, WATCHLIST_MODULE, 'review', 'manual-review-policy');
    const reviewed = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Track these stocks: AAPL', conversationKey: 'direct-watchlist-regression' },
      'watchlist-review',
    );
    await waitFor(reviewed.id, 'waiting_review');
    assert.equal(
      (
        await env.dwn!.execute({
          operation: 'query',
          module: WATCHLIST_MODULE,
          path: 'watchlist/stock',
          parentContextId,
        })
      ).records?.length,
      6,
      'An explicit review policy is still enforced.',
    );
  } finally {
    await env.cleanup();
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
  const env = await createWorkspaceTestEnv({
    prefix: 'atomic-chat',
    inference: createStubInference({
      model: 'atomic-test',
      generate: async () => generateResult('', { usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }),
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
        return inferenceResult('Created AI Stocks and added NVDA and AMD.', {
          model: 'atomic-test',
          usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
          durationMs: 5,
        });
      },
    }),
  });
  try {
    await env.workspace.capture.setPolicy(env.owner, WATCHLIST_MODULE, 'automatic', 'auto-atomic-watchlists');
    env.workspace.start();
    const submitted = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Make an AI Stocks watchlist with NVDA and AMD.', conversationKey: 'atomic-parent-test' },
      'atomic-1',
    );
    const seenSteps: string[] = [];
    await until(
      () => {
        const snap = env.ledger.get(env.owner, submitted.id);
        if (snap.progress?.activity && !seenSteps.includes(snap.progress.activity))
          seenSteps.push(snap.progress.activity);
        if (snap.status === 'failed') assert.fail(`Unexpected job status ${snap.status}: ${snap.error?.message}`);
        return snap.status === 'succeeded';
      },
      'atomic parent save to succeed',
      10_000,
      10,
    );
    const lists = (await env.dwn!.execute({ operation: 'query', module: WATCHLIST_MODULE, path: 'watchlist' }))
      .records!;
    assert.equal(lists.length, 1);
    assert.equal(lists[0].data.name, 'AI Stocks');
    const stocks = (
      await env.dwn!.execute({
        operation: 'query',
        module: WATCHLIST_MODULE,
        path: WATCHLIST_STOCK_PATH,
        parentContextId: lists[0].contextId,
      })
    ).records!;
    assert.deepEqual(stocks.map(s => s.data.symbol).sort(), ['AMD', 'NVDA']);
    assert.ok(seenSteps.length >= 1);
  } finally {
    await env.cleanup();
  }
});

test('anaphoric direct requests bypass pre-LLM shortcut and turns without records_save enqueue no passive capture', async () => {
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

  const env = await createWorkspaceTestEnv({
    prefix: 'followup',
    inference: createStubInference({
      model: 'followup-test',
      run: async input =>
        inferenceResult(`Got it: ${input.messages.at(-1)?.content}`, {
          model: 'followup-test',
          usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
          durationMs: 2,
        }),
    }),
  });
  try {
    env.workspace.start();
    const first = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'I found two tickets: Standup and Dentist.',
        conversationKey: 'followup-conversation-01',
        timeZone: 'America/New_York',
      },
      'turn-1',
    );
    await env.untilJob(first.id, 'succeeded', 10_000);
    const second = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Add those to my calendar.', conversationKey: 'followup-conversation-01', timeZone: 'America/New_York' },
      'turn-2',
    );
    await env.untilJob(second.id, 'succeeded', 10_000);
    assert.equal(
      env.ledger.list(env.owner, { kind: 'capture.records' }).length,
      0,
      'turns without records_save must not enqueue passive capture.records jobs',
    );
  } finally {
    await env.cleanup();
  }
});

test('generate_image tool saves generated image encrypted to DWN, attaches to reply, and enforces turn limit', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=',
    'base64',
  );
  let thirdResult: unknown;

  const env = await createWorkspaceTestEnv({
    prefix: 'gen-img',
    inference: createStubInference({
      model: 'gen-img-test',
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
        return inferenceResult('Here are the two illustrations I created for you.', {
          model: 'gen-img-test',
          usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
          durationMs: 2,
        });
      },
    }),
    workspace: {
      imageGenerator: {
        model: 'google/gemini-3.1-flash-image',
        generate: async () => ({
          bytes: new Uint8Array(png),
          mimeType: 'image/png',
          model: 'google/gemini-3.1-flash-image',
          usage: { promptTokens: 5, completionTokens: 50, totalTokens: 55, cost: 0.01 },
        }),
      },
    },
  });
  try {
    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Draw a golden dog wearing ink-blue glasses.', conversationKey: 'gen-img-conversation-01' },
      'gen-img-turn-1',
    );
    const completed = await env.untilJob(job.id, 'succeeded', 20_000);
    assert.equal((thirdResult as { status: string }).status, 'limit_reached');
    const done = completed.result as {
      assistantMessage: { attachments?: Array<{ recordId: string; filename: string; mimeType: string }> };
    };
    assert.equal(done.assistantMessage.attachments?.length, 2);
    assert.equal(done.assistantMessage.attachments![0].filename, 'briand-mascot.png');
    const fetched = await env.dwn!.execute({
      operation: 'attachment',
      recordId: done.assistantMessage.attachments![0].recordId,
    });
    assert.deepEqual(Buffer.from(fetched.attachment!.data!, 'base64'), png);
  } finally {
    await env.cleanup();
  }
});

test('chat turn uses web_fetch provenance and run_code over full >25KB CSV attachment to attach JSON and CSV exports', async () => {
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

  let uploadedId = '';
  let codeToolOutcome: any;
  let webFetchOutcome: any;
  const env = await createWorkspaceTestEnv({
    prefix: 'tools',
    inference: createStubInference({
      model: 'tools-test',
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
            attachmentIds: [uploadedId],
            code: `
          const rows = readCsv('expenses-2026.csv');
          const totals = { Food: 0, Travel: 0 };
          for (const r of rows) totals[r.category] = (totals[r.category] || 0) + Number(r.amount);
          writeFile('category-totals.json', { rows: rows.length, totals });
          writeFile('category-totals.csv', csv.stringify([{ category: 'Food', total: totals.Food }, { category: 'Travel', total: totals.Travel }]));
          return { rows: rows.length, totals };
        `,
          },
          { signal: input.signal!, callId: 'code-call-1' },
        );

        return inferenceResult('Analyzed all 1,200 rows and attached your chart and CSV summary.', {
          model: 'tools-test',
          usage: { promptTokens: 4, completionTokens: 8, totalTokens: 12 },
          durationMs: 2,
          sources: (webFetchOutcome.result as any).sources,
        });
      },
    }),
    workspace: {
      codeSandbox: new LocalCodeSandboxRunner({ useBwrap: 'auto' }),
      webFetchTool: () => webFetchTool,
    },
  });

  try {
    // Upload a >25 KB CSV attachment (larger than MAX_ATTACHMENT_TEXT_CHARS=20,000) so run_code proves full reads.
    const rows = Array.from({ length: 1200 }, (_, i) => `row-${i + 1},${i < 600 ? 'Food' : 'Travel'},${(i % 10) + 1}`);
    const bigCsv = 'id,category,amount\n' + rows.join('\n') + '\n';
    const uploaded = await env.dwn!.execute({
      operation: 'write-attachment',
      operationId: 'seed-big-csv-1',
      filename: 'expenses-2026.csv',
      mimeType: 'text/csv',
      data: Buffer.from(bigCsv, 'utf8').toString('base64'),
    });
    uploadedId = uploaded.recordId!;

    env.workspace.start();
    const job = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Summarize https://irs-guide.example.test/expenses and chart my attached CSV.',
        conversationKey: 'tools-runcode-conv-0001',
        attachments: [
          {
            recordId: uploadedId,
            filename: 'expenses-2026.csv',
            mimeType: 'text/csv',
            size: uploaded.attachmentRef!.size,
            sha256: uploaded.attachmentRef!.sha256,
          },
        ],
      },
      'tools-turn-1',
    );

    const completed = await env.untilJob(job.id, 'succeeded', 25_000);
    assert.equal(codeToolOutcome.result.status, 'ok');
    assert.deepEqual(codeToolOutcome.result.result, { rows: 1200, totals: { Food: 3300, Travel: 3300 } });
    const done = completed.result as {
      assistantMessage: {
        attachments?: Array<{ recordId: string; filename: string; mimeType: string }>;
        sources?: Array<{ url: string }>;
      };
    };
    assert.equal(done.assistantMessage.sources?.[0]?.url, 'https://irs-guide.example.test/expenses');
    assert.equal(done.assistantMessage.attachments?.length, 2);
    const jsonRef = done.assistantMessage.attachments!.find(a => a.filename === 'category-totals.json')!;
    const csvRef = done.assistantMessage.attachments!.find(a => a.filename === 'category-totals.csv')!;
    assert.ok(jsonRef && csvRef);
    assert.equal(jsonRef.mimeType, 'application/json');
    assert.equal(csvRef.mimeType, 'text/csv');

    const jsonText = (await env.dwn!.execute({ operation: 'attachment', recordId: jsonRef.recordId })).attachment!
      .text!;
    assert.deepEqual(JSON.parse(jsonText), { rows: 1200, totals: { Food: 3300, Travel: 3300 } });
    const csvText = (await env.dwn!.execute({ operation: 'attachment', recordId: csvRef.recordId })).attachment!.text!;
    assert.match(csvText, /category,total\nFood,3300\nTravel,3300/);
  } finally {
    await env.cleanup();
  }
});

test('multi-turn conversation preserves earlier attachments, full analysis (>1500 chars), attachment_inspect, and cross-turn image editing', async () => {
  const shot1Buf = TINY_PNG;
  const shot2Buf = TINY_PNG;
  const editedBuf = TINY_PNG;

  const longAnalysis = `Portfolio rows: ${'TGT=465.792; GOOG=288.693; '.repeat(90)}XYZ qty=210 cost=50.04; BRK.B qty=50 cost=482.98.`;
  assert.ok(longAnalysis.length > 2000);

  const analyzerCalls: Array<{ filename: string; question: string; data: string }> = [];
  const imageGenCalls: Array<{ prompt: string; referenceImage?: { mimeType: string; data: string } }> = [];
  let turnNumber = 0;
  let shot1Id = '';
  let shot2Id = '';
  let turn2AttachmentsSeen: any[] = [];
  let turn2MemoriesSeen: any[] = [];
  let turn2HistoryMsgContent = '';
  let inspectShot2Outcome: any;
  let inspectUnknownOutcome: any;
  let editTurn1ImageOutcome: any;

  const env = await createWorkspaceTestEnv({
    prefix: 'multiturn-attach',
    inference: createStubInference({
      model: 'multiturn-test',
      run: async input => {
        turnNumber += 1;
        if (turnNumber === 1) {
          assert.equal(input.attachments?.length, 2);
          assert.equal(input.attachments![0].turn, 'current');
          assert.equal(input.attachments![0].content, longAnalysis);
          return inferenceResult('Saved 7 positions from the second screenshot; XYZ and BRK.B can be added too.', {
            model: 'multiturn-test',
            usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
            durationMs: 2,
          });
        }

        turn2AttachmentsSeen = input.attachments ?? [];
        turn2MemoriesSeen = input.memories ?? [];
        turn2HistoryMsgContent = input.messages[0]?.content ?? '';
        const inspectTool = input.tools!.find(t => t.definition.function.name === 'attachment_inspect')!;
        const genTool = input.tools!.find(t => t.definition.function.name === 'generate_image')!;
        assert.ok(inspectTool && genTool);

        inspectShot2Outcome = await inspectTool.execute(
          { recordId: shot2Id, question: 'What does the bottom footnote say?' },
          { signal: input.signal!, callId: 'inspect-shot2' },
        );
        inspectUnknownOutcome = await inspectTool.execute(
          { recordId: 'nonexistent-record-id', question: 'Check unknown file' },
          { signal: input.signal!, callId: 'inspect-missing' },
        );
        editTurn1ImageOutcome = await genTool.execute(
          {
            prompt: 'Dark-mode styled copy of the first portfolio screenshot',
            referenceAttachmentId: shot1Id,
            filename: 'shot1-styled.png',
          },
          { signal: input.signal!, callId: 'edit-shot1' },
        );

        return inferenceResult(
          'Found XYZ and BRK.B from the earlier screenshot, checked the footnote, and generated a styled version.',
          {
            model: 'multiturn-test',
            usage: { promptTokens: 4, completionTokens: 8, totalTokens: 12 },
            durationMs: 2,
          },
        );
      },
    }),
    workspace: {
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
    },
  });

  try {
    const shot1 = await env.dwn!.execute({
      operation: 'write-attachment',
      operationId: 'mt-shot-1',
      filename: 'shot1.png',
      mimeType: 'image/png',
      data: shot1Buf.toString('base64'),
    });
    const shot2 = await env.dwn!.execute({
      operation: 'write-attachment',
      operationId: 'mt-shot-2',
      filename: 'shot2.png',
      mimeType: 'image/png',
      data: shot2Buf.toString('base64'),
    });
    shot1Id = shot1.recordId!;
    shot2Id = shot2.recordId!;

    env.workspace.start();
    const job1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Please keep track of my stock portfolio.',
        conversationKey: 'multi-turn-attach-conv-1',
        attachments: [
          {
            recordId: shot1Id,
            filename: 'shot1.png',
            mimeType: 'image/png',
            size: shot1.attachmentRef!.size,
            sha256: shot1.attachmentRef!.sha256,
          },
          {
            recordId: shot2Id,
            filename: 'shot2.png',
            mimeType: 'image/png',
            size: shot2.attachmentRef!.size,
            sha256: shot2.attachmentRef!.sha256,
          },
        ],
      },
      'mt-turn-1',
    );
    await env.untilJob(job1.id, 'succeeded', 20_000);

    const job2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      {
        text: 'Also add XYZ and BRK.B from the first screenshot, check the footnote in the second screenshot, and style the first screenshot.',
        conversationKey: 'multi-turn-attach-conv-1',
      },
      'mt-turn-2',
    );
    const done2 = await env.untilJob(job2.id, 'succeeded', 20_000);

    assert.equal(turn2AttachmentsSeen.length, 2);
    const seen1 = turn2AttachmentsSeen.find(a => a.recordId === shot1Id);
    const seen2 = turn2AttachmentsSeen.find(a => a.recordId === shot2Id);
    assert.ok(seen1 && seen2);
    assert.equal(seen1.turn, 'earlier');
    assert.equal(seen1.filename, 'shot1.png');
    assert.equal(seen1.content, longAnalysis);
    assert.ok(seen1.content.includes('XYZ qty=210 cost=50.04; BRK.B qty=50 cost=482.98.'));
    assert.equal(seen2.turn, 'earlier');

    // Attachments live in conversation_attachments, not duplicated in recalled memories.
    assert.equal(
      turn2MemoriesSeen.some(m => m.id === shot1Id || m.id === shot2Id),
      false,
    );
    assert.match(
      turn2HistoryMsgContent,
      new RegExp(`Attached files:.*shot1\\.png.*${shot1Id}.*shot2\\.png.*${shot2Id}`),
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
    await env.cleanup();
  }
});

test('unauthorized collection saves show draft findings and proposed records first, never touch wallet on dismiss, and deduplicate after approval', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let eventsAllowed = false;
  let finishingSawNoResearch = false;
  const env = await createWorkspaceTestEnv({
    prefix: 'review-first',
    approveModules: ['events'],
    inference: createStubInference({
      model: 'review-first-test',
      run: async input => {
        if (input.research === false) {
          finishingSawNoResearch = true;
          const anySaved = (input.recordResults ?? []).some(r => r.status === 'saved' || r.status === 'duplicate');
          return inferenceResult(
            anySaved
              ? 'Saved the new conference and kept your existing IIW entry.'
              : 'Kept the conference list above; nothing was saved to Events.',
            {
              model: 'review-first-test',
              usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              durationMs: 5,
              generationIds: ['gen-finish'],
            },
          );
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
        return inferenceResult(
          'Here are two self-sovereign AI & Identity conferences:\n1. Internet Identity Workshop 42\n2. Open Source AI Summit',
          {
            model: 'review-first-test',
            sources: [
              {
                id: 'web-1',
                url: 'https://iiw.idcommons.net',
                title: 'IIW',
                excerpt: 'Internet Identity Workshop',
                retrievedAt: '2026-12-18T00:00:00Z',
              },
            ],
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            durationMs: 5,
            generationIds: ['gen-pass-1'],
          },
        );
      },
    }),
    executeBackgroundData: async (_owner, op: BackgroundDataOperation, options, fallback) => {
      if ('module' in op && op.module === EVENTS && !eventsAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Events access.', {
          permissionRequest: { modules: [EVENTS], access: 'write' },
        });
      }
      const res = (await fallback(op, options)) as { modules?: string[] };
      return op.operation === 'status'
        ? { ...res, modules: res.modules?.filter(uri => eventsAllowed || uri !== EVENTS) }
        : res;
    },
  });
  try {
    // Seed an existing IIW event in the owner's DWN (simulating a record written by another Enbox app)
    // while eventsAllowed stays false so Briand cannot see it until the owner approves saving.
    await env.dwn!.execute({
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
    env.workspace.start();

    // 1) Dismissing proposed records finishes without ever granting Events access or re-searching.
    const dismissedJob = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Find AI and Identity conferences and save them.', conversationKey: 'review-first-dismiss' },
      'review-first-dismiss-1',
    );
    const waitingDismiss = await env.untilJob(dismissedJob.id, 'waiting_review', 20_000);
    assert.match(waitingDismiss.progress?.draftText ?? '', /Internet Identity Workshop 42/);
    assert.equal(waitingDismiss.progress?.draftSources?.[0]?.url, 'https://iiw.idcommons.net/');
    assert.deepEqual((waitingDismiss.result as { requiredAccess?: Record<string, string> }).requiredAccess, {
      [EVENTS]: 'write',
    });
    const dismissReviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === dismissedJob.id);
    assert.equal(dismissReviews.length, 2);
    await env.workspace.decideReviews(
      env.owner,
      dismissReviews.map(r => ({ reviewId: r.reviewId, verdict: 'dismissed' as const })),
      'dismiss-all-events',
    );
    const dismissedDone = await env.untilJob(dismissedJob.id, 'succeeded', 20_000);
    assert.equal(eventsAllowed, false, 'dismissing must never require wallet authorization');
    assert.equal(finishingSawNoResearch, true, 'dismissing finishes cleanly without re-searching');
    assert.match(
      (dismissedDone.result as { assistantMessage: { content: string } }).assistantMessage.content,
      /nothing was saved/i,
    );

    // 2) Approving proposed records grants Events access, then deduplicates against the pre-existing IIW record before writing.
    finishingSawNoResearch = false;
    const approvedJob = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Find AI and Identity conferences and save them.', conversationKey: 'review-first-approve' },
      'review-first-approve-1',
    );
    const waitingApprove = await env.untilJob(approvedJob.id, 'waiting_review', 20_000);
    assert.match(waitingApprove.progress?.draftText ?? '', /Open Source AI Summit/);
    const approveReviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === approvedJob.id);
    assert.equal(approveReviews.length, 2);
    eventsAllowed = true;
    await env.workspace.decideReviews(
      env.owner,
      approveReviews.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'approve-all-events',
    );
    await env.untilJob(approvedJob.id, 'succeeded', 20_000);
    assert.equal(finishingSawNoResearch, true);
    const storedEvents = (await env.dwn!.execute({ operation: 'query', module: EVENTS, path: 'event' })).records ?? [];
    assert.deepEqual(
      storedEvents.map(r => r.data.title).sort(),
      ['Internet Identity Workshop 42', 'Open Source AI Summit'],
      'pre-existing event is deduplicated after approval before writing',
    );
  } finally {
    await env.cleanup();
  }
});

test('Quick Capture on nested modules stages parent-selection (2+ parents) and missing-ancestor-access review cards instead of dropping as disabled', async () => {
  const BELONGINGS = findModule('belongings')!.bundle.definition.module;
  const DEVICES = findModule('devices')!.bundle.definition.module;
  let scenario: 'two_parents' | 'missing_ancestor' = 'two_parents';
  let belongingsAllowed = false;
  let devicesAllowed = false;
  let photoId = '';

  const env = await createWorkspaceTestEnv({
    prefix: 'qc-nested',
    approveModules: ['belongings', 'devices'],
    executeBackgroundData: async (_owner, op: BackgroundDataOperation, opts, fallback) => {
      const mod = 'module' in op ? op.module : undefined;
      if (mod === BELONGINGS && !belongingsAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Belongings.', {
          permissionRequest: { modules: [BELONGINGS], access: 'read' },
        });
      }
      if (mod === DEVICES && !devicesAllowed) {
        throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Devices.', {
          permissionRequest: { modules: [DEVICES], access: 'write' },
        });
      }
      const res = (await fallback(op, opts)) as { modules?: string[] };
      return op.operation === 'status'
        ? {
            ...res,
            modules: res.modules?.filter(
              uri => (uri !== BELONGINGS || belongingsAllowed) && (uri !== DEVICES || devicesAllowed),
            ),
          }
        : res;
    },
    inference: createStubInference({
      model: 'qc-nested-model',
      run: async input => {
        if (input.research === false) {
          return inferenceResult('Saved your Quick Capture item.', { model: 'qc-nested-model', durationMs: 2 });
        }
        const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
        if (scenario === 'two_parents') {
          await saveTool.execute(
            {
              module: WATCHLIST_MODULE,
              path: WATCHLIST_STOCK_PATH,
              records: [{ symbol: 'MSFT', state: 'watching' }],
            },
            { signal: input.signal!, callId: 'qc-stock-1' },
          );
        } else {
          await saveTool.execute(
            {
              module: DEVICES,
              path: 'item/device',
              records: [{ kind: 'computer', operatingSystem: 'macOS 15', operatingState: 'active' }],
            },
            { signal: input.signal!, callId: 'qc-device-1' },
          );
        }
        return inferenceResult('Staged Quick Capture for review.', { model: 'qc-nested-model', durationMs: 2 });
      },
    }),
    workspace: {
      attachmentAnalyzer: {
        analyze: async () => ({
          status: 'ready',
          text: 'Screenshot showing MSFT ticker and MacBook Pro specs.',
          coverage: 'Full image read.',
          model: 'vision-qc-test',
          usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
        }),
      },
    },
  });

  try {
    const uploaded = await env.dwn!.execute({
      operation: 'write-attachment',
      operationId: 'qc-photo-1',
      filename: 'capture.png',
      mimeType: 'image/png',
      data: TINY_PNG.toString('base64'),
    });
    photoId = uploaded.recordId!;
    const attachment = {
      recordId: photoId,
      filename: 'capture.png',
      mimeType: 'image/png',
      size: uploaded.attachmentRef!.size,
      sha256: uploaded.attachmentRef!.sha256,
    };

    // Seed 2 existing watchlists so Watchlists has 2+ parent choices.
    const techList = await env.dwn!.execute({
      operation: 'commit',
      module: WATCHLIST_MODULE,
      path: 'watchlist',
      operationId: 'qc-wl-tech',
      data: { name: 'Tech' },
    });
    await env.dwn!.execute({
      operation: 'commit',
      module: WATCHLIST_MODULE,
      path: 'watchlist',
      operationId: 'qc-wl-energy',
      data: { name: 'Energy' },
    });

    env.workspace.start();

    // (a) Photo-only Quick Capture (empty text) with 2+ parents stages parent-selection review (never silently disabled).
    scenario = 'two_parents';
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: '', quickCapture: true, attachments: [attachment], conversationKey: 'qc-nested-parents-conv' },
      'qc-nested-1',
    );
    await env.untilJob(j1.id, 'waiting_review', 20_000);
    const reviews1 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j1.id);
    assert.equal(reviews1.length, 1);
    assert.equal(reviews1[0].candidate.requireReview, true, 'Quick Capture preserves requireReview');
    assert.equal(reviews1[0].parentChoices?.length, 2, 'stages both existing watchlists for parent choice');
    await env.workspace.decideReviews(
      env.owner,
      [
        {
          reviewId: reviews1[0].reviewId,
          verdict: 'approved',
          data: reviews1[0].candidate.data,
          parentContextId: techList.recordId!,
        },
      ],
      'qc-nested-approve-1',
    );
    await env.untilJob(j1.id, 'succeeded', 20_000);
    const savedStocks = (
      await env.dwn!.execute({
        operation: 'query',
        module: WATCHLIST_MODULE,
        path: WATCHLIST_STOCK_PATH,
        parentContextId: techList.recordId!,
      })
    ).records!;
    assert.deepEqual(
      savedStocks.map(r => r.data.symbol),
      ['MSFT'],
    );

    // (b) Quick Capture on nested Devices with missing ancestor (Belongings) access stages review with requiredAccess.
    scenario = 'missing_ancestor';
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: '', quickCapture: true, attachments: [attachment], conversationKey: 'qc-nested-access-conv' },
      'qc-nested-2',
    );
    const waiting2 = await env.untilJob(j2.id, 'waiting_review', 20_000);
    assert.deepEqual((waiting2.result as { requiredAccess?: Record<string, string> }).requiredAccess, {
      [BELONGINGS]: 'read',
      [DEVICES]: 'write',
    });
    const reviews2 = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === j2.id);
    assert.equal(reviews2.length, 1);
    assert.deepEqual(reviews2[0].requiredAccess, { [BELONGINGS]: 'read', [DEVICES]: 'write' });
  } finally {
    await env.cleanup();
  }
});

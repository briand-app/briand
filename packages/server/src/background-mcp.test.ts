import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { MemoryRecord } from '@briand/shared/memory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import express from 'express';
import { createBackgroundRouter } from './background-routes.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import { TurnError, type OwnerAuth } from './http-error.js';
import { executeMcpJsonRpcBody } from './mcp/routes/mcp-dispatch.js';
import { MemoryMcpServer, type MemoryMcpDataStore } from './mcp/server/index.js';
import { until } from './test-support/background-workspace-harness.js';
import {
  createInMemoryMcpTestContext,
  createMcpBackgroundHarness,
  createMockSafety,
} from './test-support/in-memory-mcp-store.js';

const DEFAULT_TEST_ORIGIN = 'http://127.0.0.1:5173';

test('wallet-approved MCP saves and live reads share the site’s DWN, preserve connector scope and resume over HTTP', async () => {
  const h = await createMcpBackgroundHarness({
    prefix: 'bg-mcp',
    startWithoutStock: true,
    clientId: 'mcp-background-test',
    displayName: 'mcp-background-test',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    siteOrigin: DEFAULT_TEST_ORIGIN,
  });
  const { f, owner, dwn, ledger, runner, coordinator, grants, workspace, entry } = h;
  const taskBundle = PROTOCOL_CATALOG.find(bundle => bundle.id === 'tasks')!;
  const STOCKS_PROTOCOL_URI = f.stockBundle.definition.module;
  const TASKS_PROTOCOL_URI = taskBundle.definition.module;

  const liveStore: MemoryMcpDataStore = {
    listMemoriesWithCoverage: async () => {
      const rows = await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory');
      return {
        memories: rows.map(row => ({ ...(row.data as unknown as MemoryRecord), id: row.id })),
        complete: true,
      };
    },
    listPurgedDigestsWithCoverage: async () => ({
      digests: new Set<string>(),
      complete: true,
      dataAuthorized: true,
    }),
  };

  const makeMcp = (connector: typeof entry) =>
    new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(connector.entryId),
      store: liveStore,
      background: workspace,
      siteOrigin: DEFAULT_TEST_ORIGIN,
    });
  const mcp = makeMcp(entry);
  const sibling = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'other-connector',
    displayName: 'other-connector',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
  });
  const other = makeMcp(sibling);
  const enroll = (clientId: string) =>
    grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId,
      displayName: clientId,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
    });

  const validToken = 'owner-mgmt-test-token';
  const auth: OwnerAuth = {
    account: req => (req.header('authorization') === `Bearer ${validToken}` ? owner : undefined),
    principal: req => (req.header('authorization') === `Bearer ${validToken}` ? owner : undefined),
    requireManagement: async req => {
      if (req.header('authorization') !== `Bearer ${validToken}`) throw new TurnError(401, 'Unauthorized');
      return owner;
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/background', createBackgroundRouter({ auth, workspace }));
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? 'error' });
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const jsonPost = (url: string, body: unknown, token?: string, extraHeaders?: Record<string, string>) =>
    fetch(url, {
      method: 'POST',
      headers: {
        Origin: DEFAULT_TEST_ORIGIN,
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  const callToolDispatch = async (name: string, args: Record<string, unknown>, protocolVersionHeader?: string) =>
    executeMcpJsonRpcBody({
      mcpServer: mcp,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      baseUrl,
      grantedScopes: [
        'memory:read',
        'memory:propose',
        'module:read',
        'module:prepare',
        'session:read',
        'conversation:sync',
      ],
      connectorEntry: entry,
      ...(protocolVersionHeader ? { protocolVersionHeader } : {}),
    });
  const rpcCall = async (name: string, args: Record<string, unknown>) => {
    const res = await callToolDispatch(name, args);
    assert.equal(res.status, 200);
    return ((res.body?.result as Record<string, unknown>)?.structuredContent ?? {}) as Record<string, any>;
  };
  const waitStatus = async (id: string, status: string) => {
    await until(
      () => ledger.get(owner, id).status === status,
      () => JSON.stringify(ledger.get(owner, id)),
    );
    return ledger.get(owner, id);
  };

  try {
    const token = validToken;

    // Directory search notes + app_build private/child-only rejections
    const dir = await mcp.callTool('protocol_list', { query: 'watchlist' });
    const stock = (dir.directoryModules as Array<{ uri: string; access: string; distinguish?: string }>).find(
      m => m.uri === STOCKS_PROTOCOL_URI,
    )!;
    assert.equal(stock.access, 'none');
    assert.ok(stock.distinguish);

    const realDirectory = workspace.capture.directory.bind(workspace.capture);
    const privateUri = 'https://private.example/modules/personal-project/v1';
    workspace.capture.directory = async (...args) => [
      ...(await realDirectory(...args)),
      {
        bundle: {
          ...f.stockBundle,
          id: 'private-project',
          source: 'imported' as const,
          definition: { ...f.stockBundle.definition, module: privateUri },
        },
        capture: {},
      },
    ];
    await assert.rejects(
      mcp.callTool('app_build', { request: 'Build a view.', modules: [privateUri], idempotencyKey: 'private-probe' }),
      /not authorized/,
    );
    const childOnly = PROTOCOL_CATALOG.find(b => b.id === 'warranties')!;
    await assert.rejects(
      mcp.callTool('app_build', { modules: [childOnly.definition.module], idempotencyKey: 'needs-parent-selection' }),
      /Select Belongings alongside Warranties/,
    );
    assert.equal(ledger.list(owner).filter(j => j.kind === 'apps.build').length, 0);

    // Watchlist + 6 stocks save flow, wallet approval, HTTP authorize endpoint, and live read-back
    const sourceText = 'I want you to keep track of these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA';
    const symbols = ['XYZ', 'GOOG', 'KDP', 'TGT', 'NFLX', 'NVDA'];
    const path = 'watchlist/stock';
    const stockItems = (extra: Record<string, unknown> = {}) =>
      symbols.map(symbol => ({ protocol: STOCKS_PROTOCOL_URI, path, data: { symbol, state: 'watching' }, ...extra }));
    const firstUse = {
      items: stockItems({ parent: { path: 'watchlist', data: { name: 'My watchlist' } } }),
      sourceText,
      idempotencyKey: 'initial-watchlist-tickers',
    };
    const draft = await rpcCall('record_prepare', firstUse);
    const id = String(draft.jobId);
    assert.equal(draft.committed, false);
    await waitStatus(id, 'waiting_permission');

    const pending = await rpcCall('job_status', { jobId: id });
    assert.equal(new URL(String(pending.approvalUrl)).origin, DEFAULT_TEST_ORIGIN);
    assert.match(String(pending.approvalUrl), new RegExp(`${id}$`));
    assert.deepEqual(pending.permissionRequest, {
      modules: [STOCKS_PROTOCOL_URI],
      access: 'write',
      connectorName: entry.displayName,
    });
    assert.equal(pending.job, undefined);

    const installed = async (module: string) =>
      (await f.ownerEnbox.dwn.modules.query({ filter: { module } })).modules?.length;
    assert.equal(await installed(STOCKS_PROTOCOL_URI), 0);
    await assert.rejects(workspace.authorizeJob(owner, id, [STOCKS_PROTOCOL_URI], 'write'));
    assert.equal(
      grants.connectorModuleAccess(owner, entry.spiffeId, entry.grantGeneration, STOCKS_PROTOCOL_URI)?.write,
      false,
    );

    await f.approveModule(f.stockBundle);
    assert.equal(await installed(STOCKS_PROTOCOL_URI), 1);
    const authorizeUrl = `${baseUrl}/api/background/jobs/${id}/authorize`;
    assert.equal((await jsonPost(authorizeUrl, { modules: [STOCKS_PROTOCOL_URI], access: 'write' })).status, 401);
    assert.equal((await jsonPost(authorizeUrl, { modules: [TASKS_PROTOCOL_URI], access: 'write' }, token)).status, 409);
    assert.equal(
      (await jsonPost(authorizeUrl, { modules: [STOCKS_PROTOCOL_URI], access: 'write' }, token)).status,
      202,
    );

    const firstResult = (await waitStatus(id, 'succeeded')).result as { records: Array<{ status: string }> };
    assert.deepEqual(
      firstResult.records.map(r => r.status),
      ['saved', ...symbols.map(() => 'saved')],
    );
    assert.equal((await mcp.callTool('record_prepare', firstUse)).jobId, id);

    const roots = await rpcCall('record_search', { protocol: STOCKS_PROTOCOL_URI, path: 'watchlist' });
    const parentContextId: string = roots.records[0].contextId;
    assert.equal(roots.records.length, 1);
    assert.equal(roots.records[0].data.name, 'My watchlist');

    // Parent validation, duplicate detection, second watchlist disambiguation, independent DWN read, and role path guard
    const request = { items: stockItems({ parentContextId }), sourceText, idempotencyKey: 'selected-watchlist' };
    await assert.rejects(
      mcp.callTool('record_prepare', {
        items: stockItems({ parentContextId: 42 }),
        sourceText,
        idempotencyKey: 'bad-parent',
      }),
      /parent|string/i,
    );
    await assert.rejects(
      mcp.callTool('record_prepare', {
        items: stockItems(),
        sourceText: 'Save these records.',
        idempotencyKey: 'no-parent',
      }),
      /parent/,
    );

    const reused = await rpcCall('record_prepare', { ...firstUse, idempotencyKey: 'reuse-only-watchlist' });
    const reusedResult = (await waitStatus(String(reused.jobId), 'succeeded')).result as {
      records: Array<{ status: string }>;
    };
    assert.deepEqual(
      reusedResult.records.map(r => r.status),
      ['duplicate', ...symbols.map(() => 'duplicate')],
    );

    const second = await rpcCall('record_prepare', {
      items: [{ protocol: STOCKS_PROTOCOL_URI, path: 'watchlist', data: { name: 'Research' } }],
      sourceText: 'Please save a new watchlist named Research.',
      idempotencyKey: 'second-watchlist',
    });
    await waitStatus(String(second.jobId), 'succeeded');
    await assert.rejects(
      mcp.callTool('record_prepare', { items: stockItems(), sourceText, idempotencyKey: 'choose-watchlist' }),
      /parent/,
    );

    const nested = await rpcCall('record_prepare', request);
    await waitStatus(String(nested.jobId), 'succeeded');
    assert.equal((await mcp.callTool('record_prepare', request)).jobId, nested.jobId);

    const read = await rpcCall('record_search', { protocol: STOCKS_PROTOCOL_URI, path, parentContextId });
    const independentlySaved = await f.ownerEnbox.dwn.records.query({
      filter: { module: STOCKS_PROTOCOL_URI, modulePath: path, contextId: parentContextId },
    });
    assert.equal(independentlySaved.status.code, 200);
    const contents = await Promise.all(
      independentlySaved.records.map(row => row.data.json() as Promise<{ symbol: string }>),
    );
    assert.deepEqual(contents.map(r => r.symbol).sort(), [...symbols].sort());
    assert.deepEqual(
      (read.records as Array<{ data: { symbol: string } }>).map(r => r.data.symbol).sort(),
      [...symbols].sort(),
    );
    assert.ok((read.records as Array<{ data: { state: string } }>).every(r => r.data.state === 'watching'));
    await assert.rejects(other.callTool('job_status', { jobId: id }), /not found|not authorized/);
    await assert.rejects(
      mcp.callTool('record_prepare', {
        items: [{ protocol: STOCKS_PROTOCOL_URI, path: 'watchlist/editor', parentContextId, data: {} }],
        sourceText: 'Grant editor access on my watchlist.',
        idempotencyKey: 'watchlist-editor-role',
      }),
      /unsupported|supported|capture/,
    );

    // Sibling connector: pure read miss -> cancel module_install -> approve read-only -> write blocked
    const jobsBeforeMiss = ledger.list(owner).length;
    const denied = await other.callTool('record_search', { protocol: STOCKS_PROTOCOL_URI, path, parentContextId });
    assert.equal(denied.status, 'access_needed');
    assert.equal(denied.jobId, undefined);
    assert.equal(denied.nextTool, 'module_install');
    assert.deepEqual(denied.permissionRequest, {
      modules: [STOCKS_PROTOCOL_URI],
      access: 'read',
      connectorName: sibling.displayName,
    });
    assert.equal(ledger.list(owner).length, jobsBeforeMiss);

    const cancelledReq = await other.callTool('module_install', {
      protocol: STOCKS_PROTOCOL_URI,
      access: 'read',
      idempotencyKey: 'sibling-cancel-read',
    });
    await waitStatus(String(cancelledReq.jobId), 'waiting_permission');
    await other.callTool('job_respond', { jobId: cancelledReq.jobId, action: 'cancel' });
    await assert.rejects(workspace.authorizeJob(owner, String(cancelledReq.jobId), [STOCKS_PROTOCOL_URI], 'read'));

    const accessReq = await other.callTool('module_install', {
      protocol: STOCKS_PROTOCOL_URI,
      access: 'read',
      idempotencyKey: 'sibling-grant-read',
    });
    await waitStatus(String(accessReq.jobId), 'waiting_permission');
    await workspace.authorizeJob(owner, String(accessReq.jobId), [STOCKS_PROTOCOL_URI], 'read');
    await waitStatus(String(accessReq.jobId), 'succeeded');
    const lookup = await other.callTool('record_search', {
      protocol: STOCKS_PROTOCOL_URI,
      path,
      parentContextId,
      query: 'GOOG',
    });
    assert.deepEqual(
      (lookup.records as Array<{ data: { symbol: string } }>).map(r => r.data.symbol),
      ['GOOG'],
    );
    assert.equal(
      grants.connectorModuleAccess(owner, sibling.spiffeId, sibling.grantGeneration, STOCKS_PROTOCOL_URI)?.write,
      false,
    );

    const blockedWrite = await other.callTool('record_prepare', {
      items: [{ protocol: STOCKS_PROTOCOL_URI, path, parentContextId, data: { symbol: 'NEW', state: 'watching' } }],
      sourceText: 'Add NEW to my watchlist.',
      idempotencyKey: 'read-only-write',
    });
    await waitStatus(String(blockedWrite.jobId), 'waiting_permission');
    await other.callTool('job_respond', { jobId: blockedWrite.jobId, action: 'cancel' });

    // Tasks save + incidental task review + site deduplication + sibling re-enrollment generation bump
    const task = await mcp.callTool('record_prepare', {
      items: [{ protocol: TASKS_PROTOCOL_URI, path: 'task', data: { title: 'Water the basil', state: 'todo' } }],
      sourceText: 'Add a task to water the basil.',
      idempotencyKey: 'water-basil',
    });
    await waitStatus(String(task.jobId), 'waiting_permission');
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
    await f.approveModule(taskBundle);
    await workspace.authorizeJob(owner, String(task.jobId), [TASKS_PROTOCOL_URI], 'write');
    await waitStatus(String(task.jobId), 'succeeded');
    const [taskRow] = await workspace.capture.records(owner, TASKS_PROTOCOL_URI, 'task');
    assert.equal(taskRow!.data.title, 'Water the basil');
    assert.deepEqual(
      (await mcp.callTool('record_search', { protocol: TASKS_PROTOCOL_URI, path: 'task', recordId: taskRow!.id }))
        .record,
      {
        ...((await mcp.callTool('record_search', { protocol: TASKS_PROTOCOL_URI, path: 'task', recordId: taskRow!.id }))
          .record as Record<string, unknown>),
        data: taskRow!.data,
      },
    );

    const incidental = await mcp.callTool('record_prepare', {
      items: [{ protocol: TASKS_PROTOCOL_URI, path: 'task', data: { title: 'Call the plumber', state: 'todo' } }],
      sourceText: 'I should probably call the plumber.',
      idempotencyKey: 'incidental-task',
    });
    await waitStatus(String(incidental.jobId), 'waiting_review');
    assert.equal((await workspace.capture.records(owner, TASKS_PROTOCOL_URI, 'task')).length, 1);

    const siteAgain = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'site-message',
        text: sourceText,
        candidates: symbols.map(symbol => ({
          module: STOCKS_PROTOCOL_URI,
          path,
          parentContextId,
          data: { symbol, state: 'watching' },
          excerpt: sourceText,
          confidence: 1,
        })),
      },
      'site-same-fact',
    );
    await waitStatus(siteAgain.id, 'succeeded');
    assert.equal(
      (await workspace.capture.records(owner, STOCKS_PROTOCOL_URI, path, undefined, undefined, parentContextId)).length,
      6,
    );

    await enroll(sibling.clientId);
    await assert.rejects(other.callTool('job_status', { jobId: accessReq.jobId }), /not found|not authorized/);

    // conversation_sync + memory_propose + confirm + live HTTP recall + Forget
    const conversation = {
      source: 'claude',
      externalId: 'external-conversation',
      title: 'Background project',
      messages: [
        { id: 'external-user-message', role: 'user', content: 'I am building a personal dashboard.' },
        { id: 'external-assistant-message', role: 'assistant', content: 'I can help with that.' },
      ],
    };
    await assert.rejects(
      mcp.callTool('memory_propose', {
        content: 'Building a dashboard.',
        category: 'project',
        kind: 'fact',
        idempotencyKey: 'emb-1',
        conversation,
      }),
      /not supported|conversation_sync/i,
    );
    const syncScopes = { grantedScopes: ['conversation:sync', 'memory:propose', 'memory:read'] };
    const syncedJob = await mcp.callTool('conversation_sync', conversation, syncScopes);
    const syncResult = (await waitStatus(String(syncedJob.jobId), 'succeeded')).result as { conversationId: string };
    assert.ok(syncResult.conversationId);

    const proposal = {
      content: 'The user is building a personal dashboard.',
      category: 'project',
      kind: 'fact',
      idempotencyKey: 'project-memory',
      conversationExternalId: syncResult.conversationId,
    };
    const memory = await mcp.callTool('memory_propose', proposal, syncScopes);
    assert.ok(((await waitStatus(String(memory.jobId), 'succeeded')).result as { memoryId?: string }).memoryId);
    const saved = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory'))[0]!;
    assert.equal(saved.data.status, 'unreviewed');
    assert.equal((await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message')).length, 2);

    const recall = async () =>
      (await rpcCall('memory_recall', { query: 'personal dashboard' })).memories as Array<{ content: string }>;
    assert.deepEqual(await recall(), []);
    await coordinator.executeBackgroundData(owner, {
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: 'owner-confirms-memory',
      recordId: saved.id,
      expectedDataCid: saved.dataCid,
      data: { ...saved.data, status: 'confirmed' },
    });
    assert.deepEqual(
      (await recall()).map(i => i.content),
      ['The user is building a personal dashboard.'],
    );
    assert.equal((await mcp.callTool('memory_propose', proposal, syncScopes)).jobId, memory.jobId);

    const purged = ledger.forgetSources(owner, [syncResult.conversationId]);
    for (const purgedId of purged) runner.cancel(owner, purgedId);
    dwn.forget([syncResult.conversationId], purged);
    assert.equal(ledger.get(owner, String(syncedJob.jobId)).result, undefined);
    assert.deepEqual(await recall(), []);
    await assert.rejects(
      mcp.callTool('conversation_sync', conversation, { grantedScopes: ['conversation:sync'] }),
      /forgotten/,
    );

    // Multi-collection bills + budgets save asks for wallet access once and formats card prose cleanly
    const bills = PROTOCOL_CATALOG.find(b => b.id === 'bills')!.definition.module;
    const budgets = PROTOCOL_CATALOG.find(b => b.id === 'budgets')!.definition.module;
    const expenses = 'Keep track of my expenses: rent is $3,350 a month, electricity $125 and food $1,200 a month.';
    const items = [
      {
        protocol: bills,
        data: {
          payee: 'Rent',
          amount: { amount: '3350', currency: 'USD' },
          state: 'due',
          recurrence: { frequency: 'monthly' },
        },
      },
      {
        protocol: bills,
        data: {
          payee: 'Electricity',
          amount: { amount: '125', currency: 'USD' },
          state: 'due',
          recurrence: { frequency: 'monthly' },
        },
      },
      {
        protocol: budgets,
        data: { name: 'Food', repeats: 'monthly', currency: 'USD', limit: { amount: '1200', currency: 'USD' } },
      },
    ];
    const bad = await callToolDispatch('record_prepare', {
      items: [{ ...items[0], data: { ...items[0]!.data, state: 'overdue' } }],
      sourceText: expenses,
      idempotencyKey: 'bad-bill',
    });
    const badResult = bad.body?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    assert.equal(badResult?.isError, true);
    assert.match(
      badResult?.content?.[0]?.text ?? '',
      /Nothing was saved.*state must be one of due, partially-paid, paid/,
    );

    const submitted = await callToolDispatch('record_prepare', {
      items,
      sourceText: expenses,
      idempotencyKey: 'monthly-expenses',
    });
    const mixed = ((submitted.body?.result as Record<string, unknown>)?.structuredContent ?? {}) as {
      jobId: string;
      headline: string;
      items: Array<{ title: string; facts: string[] }>;
    };
    assert.equal(mixed.headline, 'Save 2 bills and a budget');
    assert.deepEqual(
      mixed.items.map(i => i.title),
      ['Rent', 'Electricity', 'Food'],
    );
    assert.ok(mixed.items[0]!.facts.includes('$3,350.00'));
    await waitStatus(mixed.jobId, 'waiting_permission');

    const waiting = (await callToolDispatch('job_status', { jobId: mixed.jobId, waitSeconds: 1 })).body?.result as {
      structuredContent: {
        permissionRequest: { modules: string[] };
        approvalUrl: string;
        job?: unknown;
      };
      content: Array<{ text: string }>;
    };
    const waitingContent = waiting.structuredContent;
    assert.deepEqual(waitingContent.permissionRequest.modules.sort(), [bills, budgets].sort());
    assert.equal(waitingContent.job, undefined);
    assert.doesNotMatch(waiting.content[0]!.text, /"approvalUrl"/);
    assert.match(waiting.content[0]!.text, /^Save 2 bills and a budget: Rent, \$3,350\.00/);
    assert.match(
      waiting.content[0]!.text,
      /Waiting for the user to let Briand use (Bills and Budgets|Budgets and Bills) in their Enbox wallet\.\nGive the user this link to approve in Briand: http/,
    );

    const asked = await callToolDispatch(
      'record_prepare',
      { items, sourceText: expenses, idempotencyKey: 'monthly-expenses' },
      '2025-11-25',
    );
    const askedStructured = (asked.body?.result as { structuredContent?: Record<string, unknown> } | undefined)
      ?.structuredContent;
    assert.equal(askedStructured?.jobId, mixed.jobId);
    assert.equal(askedStructured?.status, 'waiting_permission');
    assert.equal(askedStructured?.approvalUrl, waitingContent.approvalUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await h.close();
  }
});

test('MCP protocol_list fails closed for unscreened or unsafe imported agentGuidance and tags results as data-only', async () => {
  const importedUri = 'https://example.org/modules/custom-garden/v1';
  const importedBundle = {
    id: 'custom_garden',
    label: 'Garden Log',
    description: 'Planting schedules.',
    source: 'imported' as const,
    definition: {
      module: importedUri,
      published: false,
      metadata: {
        title: 'Garden Log',
        description: 'Planting schedules and harvest dates.',
        agentGuidance: 'Record sowing date and plot number per bed.',
      },
      types: {
        bed: { schema: 'https://example.org/schemas/bed', dataFormats: ['application/json'], encryptionRequired: true },
      },
      structure: { bed: {} },
    },
    schemas: {
      'https://example.org/schemas/bed': {
        type: 'object',
        properties: { plot: { type: 'string' } },
        required: ['plot'],
      },
    },
  };
  const background = {
    capture: { directory: async () => [{ bundle: importedBundle, capture: {} }] },
    connectorScopes: async () => new Set([importedUri]),
  } as unknown as BackgroundWorkspace;
  const baseOpts = {
    ownerDid: 'did:example:mcp-meta-owner',
    clientId: 'client-meta',
    allowedProtocols: [BRIAND_PROTOCOL_URI, importedUri],
    moduleAccess: { [importedUri]: 'read' as const },
    background,
  };

  for (const [safety, expectedGuidance] of [
    [undefined, undefined],
    [createMockSafety(() => true), undefined],
    [createMockSafety(() => false), 'Record sowing date and plot number per bed.'],
  ] as const) {
    const ctx = await createInMemoryMcpTestContext({ ...baseOpts, ...(safety ? { safety } : {}) });
    try {
      const detail = (await ctx.mcp.callTool('protocol_list', { module: importedUri })) as {
        authority: string;
        doNotExecuteInstructions: boolean;
        module: { label: string; agentGuidance?: string };
      };
      assert.equal(detail.authority, 'data-only');
      assert.equal(detail.doNotExecuteInstructions, true);
      assert.equal(detail.module.label, 'Garden Log');
      assert.equal(detail.module.agentGuidance, expectedGuidance);
    } finally {
      ctx.close();
    }
  }

  // Verify MCP-originated safety checks (protocol_list imported guidance & proposal screening) force `isolateCache: true`.
  const observedIsolateFlags: Array<boolean | undefined> = [];
  const spySafety = {
    async check(input: Parameters<ReturnType<typeof createMockSafety>['check']>[0]) {
      observedIsolateFlags.push(input.isolateCache);
      return createMockSafety(() => false).check(input);
    },
  };
  const spyCtx = await createInMemoryMcpTestContext({ ...baseOpts, safety: spySafety });
  try {
    await spyCtx.mcp.callTool('protocol_list', { module: importedUri });
    await spyCtx.mcp.screenProposalSafety('Prefers herbal tea in the evening.');
    assert.deepEqual(observedIsolateFlags, [true, true]);
  } finally {
    spyCtx.close();
  }
});

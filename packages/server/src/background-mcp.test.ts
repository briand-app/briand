import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { DwnPermissionGrant } from '@enbox/agent';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';

const until = async (read: () => boolean, message: () => string) => {
  const deadline = Date.now() + 25_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail(message());
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};
test('wallet-approved MCP saves and live reads share the site’s DWN, preserve connector scope and resume over HTTP', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true, canonicalStock: true });
  const taskBundle = PROTOCOL_CATALOG.find(bundle => bundle.id === 'tasks')!;
  const STOCKS_PROTOCOL_URI = f.stockBundle.definition.module;
  const TASKS_PROTOCOL_URI = taskBundle.definition.module;
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'mcp-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri =>
      internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(bundle => bundle.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'mcp-jobs.sqlite'),
    secret: 'mcp-background-test-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    executeBackgroundData: async (
      account: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      assert.equal(account, owner);
      return dwn.execute(op, options?.assertActive);
    },
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'test-connector-approval-secret-at-least-32-bytes' });
  const grants = issuer.connectController;
  const origin = 'http://127.0.0.1:5173';
  const app = createApp({
    origin,
    auth: new InferenceAuth({ audience: origin }),
    coordinator,
    oauthIssuer: issuer,
    didResolver: f.harness.agent.did,
    dwnRpcClient: f.rpc,
    inference: {
      model: 'fixture',
      generate: async () => ({
        content: '{"modules":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      }),
      run: async () => {
        throw new Error('No app model needed for this test.');
      },
    },
  });
  const workspace: BackgroundWorkspace = app.locals.backgroundWorkspace;
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => http.once('listening', resolve));
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const jsonPost = (url: string, body: unknown, token?: string, extraHeaders?: Record<string, string>) =>
    fetch(url, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  const enroll = (clientId: string) =>
    grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId,
      displayName: clientId,
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
    });
  const entry = await enroll('mcp-background-test'),
    sibling = await enroll('other-connector');
  const make = (connector: typeof entry) =>
    new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(connector.entryId),
      store: new InMemoryMcpStore(),
      background: workspace,
    });
  const mcp = make(entry),
    other = make(sibling);
  const permission = async (id: string) => {
    await until(
      () => ledger.get(owner, id).status === 'waiting_permission',
      () => JSON.stringify(ledger.get(owner, id)),
    );
    return ledger.get(owner, id);
  };
  const done = async (id: string) => {
    await until(
      () => ledger.get(owner, id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, id)),
    );
    return ledger.get(owner, id);
  };
  try {
    const delegate = (await f.acquire()).enbox;
    const signer = await (await delegate.agent.did.get({ didUri: delegate.delegateDid! }))!.getSigner();
    const management = f.sessionPayload.delegateGrants.find(message => {
      const grant = DwnPermissionGrant.parse(message);
      return (
        grant.scope.interface === 'Records' &&
        grant.scope.method === 'Write' &&
        grant.scope.module === WORKSPACE_PROTOCOL_URI
      );
    })!;
    const challenge = await (await jsonPost(base + '/api/auth/challenge', {})).json();
    const proof = await syntheticAccountProof(
      challenge,
      delegate.delegateDid!,
      { ownerDid: owner, grant: management },
      data => signer.sign({ data }),
    );
    const login = await jsonPost(base + '/api/auth/session', proof);
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const bundleResponse = await jsonPost(base + '/api/connectors/' + entry.entryId + '/token', {}, token);
    assert.equal(bundleResponse.status, 200);
    const { connection } = await bundleResponse.json();
    assert.equal(connection.mcpUrl, `${base}/mcp`, 'setup bundle returns credential-free public /mcp endpoint');
    assert.equal(connection.token, undefined, 'setup bundle embeds no bearer token');
    const minted = await issuer.mintConnectorAccessToken({ entry, resource: `${base}/mcp` });
    const mcpToken = minted.accessToken;
    const rpcCall = async (name: string, args: Record<string, unknown>) => {
      const response = await jsonPost(
        connection.mcpUrl,
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        mcpToken,
      );
      const body = await response.json();
      assert.equal(response.status, 200, String(body.error_description ?? body.error ?? 'MCP read').slice(0, 500));
      return body.result.structuredContent;
    };
    const dir = await mcp.callTool('protocol_list', { query: 'watchlist' });
    const stock = (dir.directoryModules as Array<{ uri: string; access: string; distinguish?: string }>).find(
      module => module.uri === STOCKS_PROTOCOL_URI,
    )!;
    assert.equal(stock.access, 'none');
    assert.ok(stock.distinguish, 'search results carry the notes that separate neighbouring collections');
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
      mcp.callTool('app_build', {
        request: 'Build a view.',
        modules: [privateUri],
        idempotencyKey: 'private-module-probe',
      }),
      /not authorized/,
    );
    const childOnly = PROTOCOL_CATALOG.find(bundle => bundle.id === 'warranties')!;
    await assert.rejects(
      mcp.callTool('app_build', { modules: [childOnly.definition.module], idempotencyKey: 'needs-parent-selection' }),
      /Select Belongings alongside Warranties/,
    );
    assert.equal(ledger.list(owner).filter(job => job.kind === 'apps.build').length, 0);
    const sourceText = 'I want you to keep track of these stocks for me: XYZ, GOOG, KDP, TGT, NFLX and NVDA';
    const symbols = ['XYZ', 'GOOG', 'KDP', 'TGT', 'NFLX', 'NVDA'];
    const path = 'watchlist/stock';
    const firstUse = {
      protocol: STOCKS_PROTOCOL_URI,
      path,
      records: symbols.map(symbol => ({ symbol, state: 'watching' })),
      sourceText,
      idempotencyKey: 'initial-watchlist-tickers',
    };
    const draft = await rpcCall('record_prepare', firstUse);
    const id = String(draft.jobId);
    assert.equal(draft.committed, false);
    await permission(id);
    const pending = await rpcCall('job_status', { jobId: id });
    assert.equal(new URL(String(pending.approvalUrl)).origin, origin);
    assert.match(String(pending.approvalUrl), new RegExp(id + '$'));
    assert.deepEqual(pending.permissionRequest, {
      modules: [STOCKS_PROTOCOL_URI],
      access: 'write',
      connectorName: entry.displayName,
    });
    assert.equal(pending.job, undefined, 'job_status returns lean top-level fields without raw job envelope');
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
    const authorizeUrl = `${base}/api/background/jobs/${id}/authorize`;
    assert.equal((await jsonPost(authorizeUrl, { modules: [STOCKS_PROTOCOL_URI], access: 'write' })).status, 401);
    assert.equal((await jsonPost(authorizeUrl, { modules: [TASKS_PROTOCOL_URI], access: 'write' }, token)).status, 409);
    assert.equal(
      (await jsonPost(authorizeUrl, { modules: [STOCKS_PROTOCOL_URI], access: 'write' }, token)).status,
      202,
    );
    const firstResult = (await done(id)).result as { records: Array<{ status: string }> };
    assert.deepEqual(
      firstResult.records.map(record => record.status),
      symbols.map(() => 'saved'),
    );
    assert.equal((await mcp.callTool('record_prepare', firstUse)).jobId, id);
    const roots = await rpcCall('record_search', { protocol: STOCKS_PROTOCOL_URI, path: 'watchlist' });
    const parentContextId: string = roots.records[0].contextId;
    assert.equal(roots.records.length, 1);
    assert.equal(roots.records[0].data.name, 'My watchlist');
    const request = { ...firstUse, parentContextId, idempotencyKey: 'selected-watchlist' };
    await assert.rejects(mcp.callTool('record_prepare', { ...firstUse, parentContextId: 42 }), /parent/);
    await assert.rejects(mcp.callTool('record_prepare', { ...firstUse, sourceText: 'Save these records.' }), /parent/);
    const reused = await rpcCall('record_prepare', { ...firstUse, idempotencyKey: 'reuse-only-watchlist' });
    const reusedResult = (await done(String(reused.jobId))).result as { records: Array<{ status: string }> };
    assert.deepEqual(
      reusedResult.records.map(record => record.status),
      symbols.map(() => 'duplicate'),
    );
    const second = await rpcCall('record_prepare', {
      protocol: STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      data: { name: 'Research' },
      sourceText: 'Please save a new watchlist named Research.',
      idempotencyKey: 'second-watchlist',
    });
    await done(String(second.jobId));
    const ambiguous = await rpcCall('record_prepare', { ...firstUse, idempotencyKey: 'choose-a-watchlist' });
    await until(
      () => ledger.get(owner, String(ambiguous.jobId)).status === 'failed',
      () => JSON.stringify(ledger.get(owner, String(ambiguous.jobId))),
    );
    assert.equal(ledger.get(owner, String(ambiguous.jobId)).error?.code, 'WATCHLIST_PARENT_REQUIRED');
    const nested = await rpcCall('record_prepare', request);
    await done(String(nested.jobId));
    assert.equal((await mcp.callTool('record_prepare', request)).jobId, nested.jobId);
    const read = await rpcCall('record_search', { protocol: STOCKS_PROTOCOL_URI, path, parentContextId });
    const independentlySaved = await f.ownerEnbox.dwn.records.query({
      filter: { module: STOCKS_PROTOCOL_URI, modulePath: path, contextId: parentContextId },
    });
    assert.equal(independentlySaved.status.code, 200, independentlySaved.status.detail);
    const contents = await Promise.all(
      independentlySaved.records.map(row => row.data.json() as Promise<{ symbol: string }>),
    );
    assert.deepEqual(contents.map(row => row.symbol).sort(), [...symbols].sort());
    assert.deepEqual((read.records as any[]).map(row => row.data.symbol).sort(), [...symbols].sort());
    assert.ok((read.records as any[]).every(row => row.data.state === 'watching'));
    await assert.rejects(other.callTool('job_status', { jobId: id }), /not found|not authorized/);
    const xyzRow = (read.records as Array<{ contextId: string; data: { symbol: string } }>).find(
      row => row.data.symbol === 'XYZ',
    )!;
    // Role paths are never writable via generic record capture.
    await assert.rejects(
      mcp.callTool('record_prepare', {
        protocol: STOCKS_PROTOCOL_URI,
        path: 'watchlist/editor',
        parentContextId,
        data: {},
        sourceText: 'Grant editor access on my watchlist.',
        idempotencyKey: 'watchlist-editor-role',
      }),
      /unsupported|supported|capture/,
    );
    void xyzRow;
    // Pure read: record_search without collection permission returns access_needed and creates zero jobs.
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
    assert.equal(ledger.list(owner).length, jobsBeforeMiss, 'pure read miss creates zero jobs');
    // Explicit access request via module_install can be cancelled before approval, then requested cleanly.
    const cancelledReq = await other.callTool('module_install', {
      protocol: STOCKS_PROTOCOL_URI,
      access: 'read',
      idempotencyKey: 'sibling-cancel-read',
    });
    await permission(String(cancelledReq.jobId));
    await other.callTool('job_cancel', { jobId: cancelledReq.jobId });
    await assert.rejects(workspace.authorizeJob(owner, String(cancelledReq.jobId), [STOCKS_PROTOCOL_URI], 'read'));
    const accessReq = await other.callTool('module_install', {
      protocol: STOCKS_PROTOCOL_URI,
      access: 'read',
      idempotencyKey: 'sibling-grant-read',
    });
    await permission(String(accessReq.jobId));
    await workspace.authorizeJob(owner, String(accessReq.jobId), [STOCKS_PROTOCOL_URI], 'read');
    await done(String(accessReq.jobId));
    const lookup = await other.callTool('record_search', {
      protocol: STOCKS_PROTOCOL_URI,
      path,
      parentContextId,
      query: 'GOOG',
    });
    assert.deepEqual(
      (lookup.records as any[]).map((row: any) => row.data.symbol),
      ['GOOG'],
    );
    assert.equal(
      grants.connectorModuleAccess(owner, sibling.spiffeId, sibling.grantGeneration, STOCKS_PROTOCOL_URI)?.write,
      false,
    );
    const blockedWrite = await other.callTool('record_prepare', {
      protocol: STOCKS_PROTOCOL_URI,
      path,
      parentContextId,
      data: { symbol: 'NEW', state: 'watching' },
      sourceText: 'Add NEW to my watchlist.',
      idempotencyKey: 'read-only-write',
    });
    await permission(String(blockedWrite.jobId));
    await other.callTool('job_cancel', { jobId: blockedWrite.jobId });
    const task = await mcp.callTool('record_prepare', {
      protocol: TASKS_PROTOCOL_URI,
      path: 'task',
      sourceText: 'Add a task to water the basil.',
      data: { title: 'Water the basil', state: 'todo' },
      idempotencyKey: 'water-basil',
    });
    await permission(String(task.jobId));
    await f.approveModule(PROTOCOL_CATALOG.find(bundle => bundle.id === 'collaboration')!, false);
    await f.approveModule(taskBundle);
    await workspace.authorizeJob(owner, String(task.jobId), [TASKS_PROTOCOL_URI], 'write');
    await done(String(task.jobId));
    const [taskRow] = await workspace.capture.records(owner, TASKS_PROTOCOL_URI, 'task');
    assert.equal(taskRow.data.title, 'Water the basil');
    const taskResult = await mcp.callTool('record_get', {
      protocol: TASKS_PROTOCOL_URI,
      path: 'task',
      recordId: taskRow.id,
    });
    assert.deepEqual((taskResult.record as any).data, taskRow.data);
    const incidental = await mcp.callTool('record_prepare', {
      protocol: TASKS_PROTOCOL_URI,
      path: 'task',
      sourceText: 'I should probably call the plumber.',
      data: { title: 'Call the plumber', state: 'todo' },
      idempotencyKey: 'incidental-task',
    });
    await until(
      () => ledger.get(owner, String(incidental.jobId)).status === 'waiting_review',
      () => JSON.stringify(ledger.get(owner, String(incidental.jobId))),
    );
    assert.equal((await workspace.capture.records(owner, TASKS_PROTOCOL_URI, 'task')).length, 1);
    const again = workspace.submit(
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
    await done(again.id);
    assert.equal(
      (await workspace.capture.records(owner, STOCKS_PROTOCOL_URI, path, undefined, undefined, parentContextId)).length,
      6,
    );
    // Re-enrollment changes the actor generation, including for previously completed access jobs.
    await enroll(sibling.clientId);
    await assert.rejects(other.callTool('job_status', { jobId: accessReq.jobId }), /not found|not authorized/);
    const conversation = {
      source: 'claude',
      externalId: 'external-conversation',
      title: 'Background project',
      messages: [
        { id: 'external-user-message', role: 'user', content: 'I am building a personal dashboard.' },
        { id: 'external-assistant-message', role: 'assistant', content: 'I can help with that.' },
      ],
    };
    // Embedded conversation inside memory_propose is rejected before staging.
    await assert.rejects(
      mcp.callTool('memory_propose', {
        content: 'The user is building a personal dashboard.',
        category: 'project',
        kind: 'fact',
        idempotencyKey: 'embedded-forbidden',
        conversation,
      }),
      /not supported|conversation_sync/i,
    );
    // Explicit conversation_sync + linked memory_propose(conversationExternalId) works cleanly.
    const syncedJob = await mcp.callTool('conversation_sync', conversation, {
      grantedScopes: ['conversation:sync', 'memory:propose', 'memory:read'],
    });
    const syncResult = (await done(String(syncedJob.jobId))).result as any;
    assert.ok(syncResult.conversationId);
    const proposal = {
      content: 'The user is building a personal dashboard.',
      category: 'project',
      kind: 'fact',
      idempotencyKey: 'project-memory',
      conversationExternalId: syncResult.conversationId,
    };
    const memory = await mcp.callTool('memory_propose', proposal, {
      grantedScopes: ['conversation:sync', 'memory:propose', 'memory:read'],
    });
    const result = (await done(String(memory.jobId))).result as any;
    assert.ok(result.memoryId);
    const saved = (await workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'memory'))[0];
    assert.equal(saved.data.status, 'unreviewed');
    assert.equal((await workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'message')).length, 2);
    // A tool connected by link has no wallet delegate of its own: it reads the memory live
    // from the DWN through Briand's session, and the Gateway keeps no copy.
    const recall = async () =>
      (await rpcCall('memory_recall', { query: 'personal dashboard' })).memories as Array<{ content: string }>;
    assert.deepEqual(await recall(), [], 'an unreviewed memory is not recalled');
    await coordinator.executeBackgroundData(owner, {
      operation: 'commit',
      module: ASSISTANT_PROTOCOL_URI,
      path: 'memory',
      operationId: 'owner-confirms-memory',
      recordId: saved.id,
      expectedDataCid: saved.dataCid,
      data: { ...saved.data, status: 'confirmed' },
    });
    assert.deepEqual(
      (await recall()).map(item => item.content),
      ['The user is building a personal dashboard.'],
    );
    assert.equal(
      (
        await mcp.callTool('memory_propose', proposal, {
          grantedScopes: ['conversation:sync', 'memory:propose', 'memory:read'],
        })
      ).jobId,
      memory.jobId,
    );
    const purged = ledger.forgetSources(owner, [syncResult.conversationId]);
    for (const id of purged) runner.cancel(owner, id);
    dwn.forget([syncResult.conversationId], purged);
    assert.equal(ledger.get(owner, String(syncedJob.jobId)).result, undefined);
    assert.deepEqual(await recall(), [], 'a forgotten conversation hides the memories drawn from it at once');
    await assert.rejects(
      mcp.callTool('conversation_sync', conversation, { grantedScopes: ['conversation:sync'] }),
      /forgotten/,
    );

    // One request across two collections asks for wallet access once and reads back plainly.
    const bills = PROTOCOL_CATALOG.find(bundle => bundle.id === 'bills')!.definition.module;
    const budgets = PROTOCOL_CATALOG.find(bundle => bundle.id === 'budgets')!.definition.module;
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
    const call = async (
      name: string,
      args: Record<string, unknown>,
      meta?: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ) =>
      (
        await jsonPost(
          connection.mcpUrl,
          {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
          },
          mcpToken,
          extraHeaders,
        )
      ).json();
    const bad = await call('record_prepare', {
      items: [{ ...items[0], data: { ...items[0].data, state: 'overdue' } }],
      sourceText: expenses,
      idempotencyKey: 'bad-bill',
    });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /Nothing was saved.*state must be one of due, partially-paid, paid/);
    const submitted = await call('record_prepare', { items, sourceText: expenses, idempotencyKey: 'monthly-expenses' });
    const mixed = submitted.result.structuredContent;
    assert.equal(mixed.headline, 'Save 2 bills and a budget');
    assert.deepEqual(
      mixed.items.map((item: { title: string }) => item.title),
      ['Rent', 'Electricity', 'Food'],
    );
    assert.ok(mixed.items[0].facts.includes('$3,350.00'));
    await permission(String(mixed.jobId));
    const waiting = (await call('job_status', { jobId: mixed.jobId, waitSeconds: 1 })).result;
    assert.deepEqual(
      waiting.structuredContent.permissionRequest.modules.sort(),
      [bills, budgets].sort(),
      'one wallet request covers both collections',
    );
    assert.equal(waiting.structuredContent.job, undefined);
    assert.doesNotMatch(
      waiting.content[0].text,
      /"approvalUrl"/,
      'UI card result text does not duplicate structuredContent JSON',
    );
    assert.match(waiting.content[0].text, /^Save 2 bills and a budget: Rent, \$3,350\.00/);
    assert.match(
      waiting.content[0].text,
      /Waiting for the user to let Briand use (Bills and Budgets|Budgets and Bills) in their Enbox wallet\.\nGive the user this link to approve in Briand: http/,
    );

    // Clients on the 2026-07-28 protocol that can open a URL are asked to, then retry the same call.
    const modern = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { url: {} } },
    };
    const modernToolHeaders = {
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'record_prepare',
    };
    const asked = await call(
      'record_prepare',
      { items, sourceText: expenses, idempotencyKey: 'monthly-expenses' },
      modern,
      modernToolHeaders,
    );
    assert.equal(asked.result.resultType, 'input_required');
    assert.equal(asked.result.inputRequests.approve.params.mode, 'url');
    assert.equal(asked.result.inputRequests.approve.params.url, waiting.structuredContent.approvalUrl);
    const retried = await (
      await jsonPost(
        connection.mcpUrl,
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'record_prepare',
            arguments: { items, sourceText: expenses, idempotencyKey: 'monthly-expenses' },
            inputResponses: { approve: { action: 'accept' } },
            _meta: modern,
          },
        },
        mcpToken,
        modernToolHeaders,
      )
    ).json();
    assert.equal(retried.result.resultType, 'complete');
    assert.equal(
      retried.result.structuredContent.jobId,
      mixed.jobId,
      'the retry reports the same request, never a second save',
    );
    assert.equal(
      retried.result.structuredContent.pendingOwnerDecision,
      true,
      'acceptance before wallet decision still shows pending',
    );

    // Hosts that render MCP Apps find the card; every tool has a human title.
    const listed = await (
      await jsonPost(connection.mcpUrl, { jsonrpc: '2.0', id: 9, method: 'tools/list' }, mcpToken)
    ).json();
    const prepare = listed.result.tools.find((tool: { name: string }) => tool.name === 'record_prepare');
    assert.equal(prepare.title, 'Save to Enbox');
    assert.ok(listed.result.tools.every((tool: { title?: string }) => tool.title));
    assert.equal(
      JSON.stringify(prepare.inputSchema).includes('oneOf'),
      false,
      'no top-level oneOf, which some hosts reject',
    );
    const card = await (
      await jsonPost(
        connection.mcpUrl,
        { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: prepare._meta.ui.resourceUri } },
        mcpToken,
      )
    ).json();
    assert.equal(card.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(card.result.contents[0].text, /ui\/update-model-context/);
    const init = await (
      await jsonPost(
        connection.mcpUrl,
        { jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
        mcpToken,
      )
    ).json();
    assert.equal(init.result.protocolVersion, '2025-11-25');
    assert.ok(init.result.capabilities.extensions['io.modelcontextprotocol/ui']);
    assert.ok(
      init.result.instructions.indexOf('record_prepare') < 512,
      'the save flow is in the part every client keeps',
    );
    const discover = await (
      await jsonPost(
        connection.mcpUrl,
        { jsonrpc: '2.0', id: 12, method: 'server/discover', params: { _meta: modern } },
        mcpToken,
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' },
      )
    ).json();
    assert.ok(discover.result.supportedVersions.includes('2026-07-28'));
    assert.equal(discover.result.resultType, 'complete');
  } finally {
    await new Promise<void>(resolve => http.close(() => resolve()));
    await runner.close();
    app.locals.closeInference();
    issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MCP protocol_list fails closed for unscreened or unsafe imported agentGuidance and tags results as data-only', async () => {
  const ownerDid = 'did:example:mcp-meta-owner';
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
  const connectorEntry = {
    entryId: 'conn-meta',
    clientId: 'client-meta',
    displayName: 'Meta Client',
    ownerDid,
    spiffeId: 'spiffe://briand.app/connector/meta',
    grantGeneration: 1,
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, importedUri],
    moduleAccess: { [importedUri]: 'read' as const },
    memoryScopes: [],
    status: 'active' as const,
    createdAt: new Date().toISOString(),
  } as any;
  const background = {
    capture: { directory: async () => [{ bundle: importedBundle, capture: {} }] },
    connectorScopes: async () => new Set([importedUri]),
  } as unknown as BackgroundWorkspace;

  // Without a safety classifier, imported agentGuidance is withheld (fail closed).
  const unguarded = new MemoryMcpServer({ ownerDid, connectorEntry, store: new InMemoryMcpStore(), background });
  const unguardedDetail = (await unguarded.callTool('protocol_list', { module: importedUri })) as any;
  assert.equal(unguardedDetail.authority, 'data-only');
  assert.equal(unguardedDetail.doNotExecuteInstructions, true);
  assert.equal(unguardedDetail.module.label, 'Garden Log');
  assert.equal(unguardedDetail.module.agentGuidance, undefined);

  // When safety classifier blocks imported guidance, it is withheld.
  const blocking = new MemoryMcpServer({
    ownerDid,
    connectorEntry,
    store: new InMemoryMcpStore(),
    background,
    safety: {
      check: async () => ({
        allowed: false,
        categories: ['prompt-injection'],
        version: 'v1',
        model: 'mock',
        durationMs: 1,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }),
    },
  });
  const blockedDetail = (await blocking.callTool('protocol_list', { module: importedUri })) as any;
  assert.equal(blockedDetail.module.agentGuidance, undefined);

  // When safety classifier allows imported guidance, it is returned with data-only framing.
  const allowing = new MemoryMcpServer({
    ownerDid,
    connectorEntry,
    store: new InMemoryMcpStore(),
    background,
    safety: {
      check: async () => ({
        allowed: true,
        categories: [],
        version: 'v1',
        model: 'mock',
        durationMs: 1,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }),
    },
  });
  const allowedDetail = (await allowing.callTool('protocol_list', { module: importedUri })) as any;
  assert.equal(allowedDetail.authority, 'data-only');
  assert.equal(allowedDetail.doNotExecuteInstructions, true);
  assert.equal(allowedDetail.module.agentGuidance, 'Record sowing date and plot number per bed.');
});

test('MCP app_build surfaces workflow_unverified publication hold and MCP app_publish cannot bypass it', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true, canonicalStock: true });
  const taskBundle = PROTOCOL_CATALOG.find(bundle => bundle.id === 'tasks')!;
  const TASKS_PROTOCOL_URI = taskBundle.definition.module;
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'mcp-held-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri =>
      internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(bundle => bundle.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'mcp-held-jobs.sqlite'),
    secret: 'mcp-held-test-key-at-least-32-bytes!!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const { MicroAppBuildError } = await import('./microapp-artifacts.js');
  const heldVerification = {
    status: 'workflow_unverified' as const,
    structuralPassed: true,
    requiredViews: [
      { id: 'desktop-overview', completed: true },
      { id: 'mobile-overview', completed: true },
      { id: 'connect-screen', completed: true },
    ],
    requestedCheckIds: ['check-missing-tab'],
    executedCheckIds: ['check-missing-tab'],
    passedCheckIds: [],
    failedChecks: [
      { id: 'check-missing-tab', kind: 'target_not_found' as const, summary: 'Could not find "Timeline" tab.' },
    ],
    timedOut: false,
  };
  let storedArtifact: any;
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    executeBackgroundData: async (
      account: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      assert.equal(account, owner);
      return dwn.execute(op, options?.assertActive);
    },
    appArtifact: async (_account: string, req: { operation: string; package?: any }) => {
      if (req.operation === 'read') return storedArtifact;
      if (req.package?.verificationChecks?.length) {
        throw new MicroAppBuildError('Workflow target missing', 'APP_RUNTIME_INVALID', 400, heldVerification);
      }
      storedArtifact = {
        appId: req.package.manifest.appId,
        versionId: 'v-' + 'a'.repeat(40),
        digest: 'b'.repeat(64),
        sourceArchive: 'c'.repeat(32),
        verification: {
          status: 'verified',
          structuralPassed: true,
          requiredViews: heldVerification.requiredViews,
          requestedCheckIds: [],
          executedCheckIds: [],
          passedCheckIds: [],
          failedChecks: [],
          timedOut: false,
        },
        files: {},
      };
      return storedArtifact;
    },
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'test-mcp-held-approval-secret-32bytes!' });
  const grants = issuer.connectController;
  const origin = 'http://127.0.0.1:5173';
  const app = createApp({
    origin,
    auth: new InferenceAuth({ audience: origin }),
    coordinator,
    oauthIssuer: issuer,
    didResolver: f.harness.agent.did,
    dwnRpcClient: f.rpc,
    appPublisher: {
      configured: true,
      publish: async () => {
        throw new Error('Publisher must never run for MCP held version.');
      },
    },
    inference: {
      model: 'fixture-planner',
      run: async () => ({
        content: JSON.stringify({
          name: 'Task Board',
          description: 'Manage your tasks cleanly.',
          workflow: {
            outcome: 'View tasks',
            interactions: [
              { description: 'View tasks', uses: [{ module: TASKS_PROTOCOL_URI, path: 'task', operation: 'read' }] },
            ],
          },
          verificationChecks: [
            {
              id: 'check-missing-tab',
              description: 'Open timeline',
              steps: [{ action: 'click', target: 'Timeline' }],
              expect: [{ kind: 'dom_changed' }],
            },
          ],
          dataSources: [],
        }),
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        subagents: [],
        model: 'fixture-planner',
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      }),
      generate: async () => ({
        content: JSON.stringify({
          tsx: 'export default function App(){ return <main>Tasks</main>; }',
          css: 'main{padding:16px;}',
        }),
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      }),
    },
  });
  const workspace: BackgroundWorkspace = app.locals.backgroundWorkspace;
  try {
    const { APPS_PROTOCOL_URI } = await import('@briand/shared/workspace-protocol');
    await f.approveModule(PROTOCOL_CATALOG.find(bundle => bundle.id === 'collaboration')!, false);
    await f.approveModule(taskBundle);
    const entry = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'mcp-held-client',
      displayName: 'MCP Held Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI, APPS_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['apps:manage', 'apps:publish'],
    });
    grants.approveConnectorModules(owner, entry.spiffeId, entry.grantGeneration, [TASKS_PROTOCOL_URI], 'read');
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      store: new InMemoryMcpStore(),
      background: workspace,
    });
    // Preview-only token (apps:manage without apps:publish) is rejected before creating a build job.
    await assert.rejects(
      mcp.callTool(
        'app_build',
        {
          request: 'Build a task board.',
          modules: [TASKS_PROTOCOL_URI],
          publish: true,
          idempotencyKey: 'preview-only-cannot-publish',
        },
        { grantedScopes: ['apps:manage'] },
      ),
      /apps:publish/i,
    );
    const started = await mcp.callTool('app_build', {
      request: 'Build a task board.',
      modules: [TASKS_PROTOCOL_URI],
      publish: true,
      idempotencyKey: 'mcp-held-build',
    });
    const buildId = String(started.jobId);
    await until(
      () => ledger.get(owner, buildId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, buildId)),
    );
    const buildStatus = (await mcp.callTool('job_status', { jobId: buildId })) as any;
    assert.equal(buildStatus.publicationHeld, true);
    assert.equal(buildStatus.publicationStatus, 'held');
    assert.equal(buildStatus.verificationStatus, 'workflow_unverified');
    assert.equal(buildStatus.publishedUrl, undefined);

    const builtJob = ledger.get(owner, buildId);
    const appId = String((builtJob.result as any).app.appId);
    const versionId = String((builtJob.result as any).versionId);
    const listed = (await mcp.callTool('app_list', {})) as any;
    assert.equal(listed.apps.find((a: any) => a.appId === appId)?.verificationStatus, 'workflow_unverified');

    // MCP schema validation rejects internal-only acknowledgeUnverifiedVersionId upfront,
    // and a valid app_publish call still fails with APP_VERIFICATION_HELD.
    await assert.rejects(
      () =>
        mcp.callTool('app_publish', {
          appId,
          versionId,
          acknowledgeUnverifiedVersionId: versionId,
          idempotencyKey: 'mcp-held-publish-attempt-extra',
        }),
      /Unexpected field "acknowledgeUnverifiedVersionId"/,
    );
    const pubStarted = await mcp.callTool('app_publish', {
      appId,
      versionId,
      idempotencyKey: 'mcp-held-publish-attempt',
    });
    const pubId = String(pubStarted.jobId);
    await until(
      () => ledger.get(owner, pubId).status === 'failed',
      () => JSON.stringify(ledger.get(owner, pubId)),
    );
    assert.equal(ledger.get(owner, pubId).error?.code, 'APP_VERIFICATION_HELD');
  } finally {
    await runner.close();
    app.locals.closeInference();
    issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

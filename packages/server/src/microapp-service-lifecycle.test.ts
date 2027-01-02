import assert from 'node:assert/strict';
import test from 'node:test';
import { hasCompleteAppVerification } from '@briand/shared/app-artifacts';
import { findModule } from '@briand/shared/module-directory';
import { APP_BUILD_CONFIRM_WAIT_CODE, type PersonalApp } from '@briand/shared/personal-apps';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import express from 'express';
import { AppDataSources } from './app-data-sources.js';
import { createBackgroundRouter } from './background-routes.js';
import type { OwnerAuth } from './http-error.js';
import type { InferenceProvider } from './inference.js';
import { MemoryMcpServer } from './mcp/server/index.js';
import { validateAppBuild } from './microapps/index.js';
import { InMemoryConnectorRegistry, InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  createDeferred,
  createMicroAppTestEnv,
  makeVerifiedSummary,
  minimalAppSource,
  parsePlanningPayload,
  reply,
  sha256Hex,
  simplePlanJson,
  testInferenceModels,
  until,
  waitUntil,
} from './test-support/microapp-test-harness.js';

test('the agent builds from schemas, keeps private values out of artifacts, exports source ZIP, and resumes a necessary app question', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'apps',
    secret: 'app-service-test-secret-minimum-32-bytes',
    executeBackgroundData: async (reqOwner, op, opts, fallback) => {
      assert.equal(reqOwner, env.owner);
      return fallback(op, opts?.assertActive);
    },
  });
  const STOCKS = env.f.stockBundle.definition.module;
  const TASKS = findModule('tasks')!.bundle.definition.module;
  const combinedModules = [TASKS, STOCKS];
  const reviewRequest = 'I want to review tasks alongside the stocks I follow. Ask which task view to use.';
  const taskWorkflow = (edit: boolean) => ({
    outcome: 'Prioritize tasks for a research session and review watchlisted stocks.',
    interactions: [
      {
        description: edit
          ? 'Order tasks by priority and mark the next task done.'
          : 'Order tasks by priority and focus on open work.',
        uses: [{ module: TASKS, path: 'task', operation: edit ? 'update' : 'read' }],
      },
      {
        description: 'Choose a watchlist and review its stocks for this session.',
        uses: [
          { module: STOCKS, path: 'watchlist', operation: 'read' },
          { module: STOCKS, path: 'watchlist/stock', operation: 'read' },
        ],
      },
    ],
  });

  let [probes, omittedWriteRepairs] = [0, 0];
  const sources = new AppDataSources({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => (
      (probes += 1), { body: '{"items":[{"title":"Public release"}]}', contentType: 'application/json' }
    ),
  });
  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async input => {
      assert.equal(input.execution, 'app-planning');
      assert.ok(input.messages.length >= 2);
      assert.equal(JSON.parse(input.messages.at(-1)!.content).modules, undefined);
      const payload = parsePlanningPayload(input.messages);
      assert.equal(JSON.stringify(payload).includes('PRIVATE_RECORD_CANARY'), false);
      if (payload.modules.length === 2) {
        assert.deepEqual(
          payload.modules.map((m: { module: string }) => m.module),
          combinedModules,
        );
        assert.ok(input.messages[0].content.length <= 32_000);
        assert.ok(payload.modules.every((m: { agentGuidance?: string }) => Boolean(m.agentGuidance)));
        assert.ok(
          payload.request === reviewRequest ||
            payload.request === '' ||
            payload.request === validateAppBuild({ modules: combinedModules, appId: 'app-existing123' }).request,
        );
      }
      if (payload.request === reviewRequest && !payload.clarifications.length) {
        return reply(JSON.stringify({ question: 'Should this task app use a board or a chronological list?' }));
      }
      if (payload.modules[0].module === STOCKS) {
        assert.equal(payload.modules[0].mayRequestWrite, false);
        const probe = input.tools?.find(tool => tool.definition.function.name === 'public_source_probe');
        assert.ok(probe);
        const res = await probe.execute(
          { url: 'https://data.example.com/releases', format: 'json' },
          { signal: input.signal!, callId: 'probe' },
        );
        assert.equal((res.result as any).ok, true);
      }
      if (payload.previousApp || payload.request === reviewRequest) {
        assert.deepEqual(
          payload.modules.map((m: { mayRequestWrite: boolean }) => m.mayRequestWrite),
          [false, false],
        );
      }
      if (payload.request === '' && !payload.previousApp) {
        assert.deepEqual(
          payload.modules.map((m: { mayRequestWrite: boolean }) => m.mayRequestWrite),
          [true, true],
        );
      }
      const workflow =
        payload.modules[0].module === TASKS
          ? taskWorkflow(!payload.request && payload.modules[0].mayRequestWrite)
          : {
              outcome: 'Pick a stock for further research.',
              interactions: [
                {
                  description: 'Review the stocks in each watchlist alongside a verified release feed.',
                  uses: [{ module: STOCKS, path: 'watchlist/stock', operation: 'read' }],
                },
              ],
            };
      return reply(
        JSON.stringify({
          name: payload.modules[0].module === TASKS ? 'Task board' : 'Watchlist',
          description: 'A personal research workspace.',
          workflow,
          dataSources:
            payload.modules[0].module === STOCKS
              ? [{ id: 'releases', label: 'Public releases', url: 'https://data.example.com/releases', format: 'json' }]
              : [],
        }),
      );
    },
    generate: async input => {
      assert.equal(input.purpose, 'app-code');
      assert.equal(input.prompt.includes('PRIVATE_RECORD_CANARY'), false);
      const payload = JSON.parse(input.prompt);
      assert.equal(payload.manifest.services, undefined);
      const combined = payload.manifest.bindings.length === 2;
      if (!combined) assert.deepEqual(payload.manifest.bindings[0].permissions, ['read']);
      if (combined) {
        assert.match(input.system, /beautiful/i);
        assert.deepEqual(
          payload.modules.map((m: { uri: string }) => m.uri),
          combinedModules,
        );
        assert.ok(
          payload.request === reviewRequest ||
            payload.request === '' ||
            payload.request === validateAppBuild({ modules: combinedModules, appId: 'app-existing123' }).request,
        );
        const edit = !payload.request;
        assert.deepEqual(payload.workflow, taskWorkflow(edit));
        assert.deepEqual(
          payload.manifest.bindings.map((b: { permissions: string[] }) => b.permissions),
          [edit ? ['read', 'write'] : ['read'], ['read']],
        );
        assert.equal(payload.manifest.workflow, undefined);
        assert.equal(
          payload.manifest.bindings.some((b: Record<string, unknown>) => 'schemaSnapshot' in b),
          false,
        );
      }
      const mod = payload.manifest.bindings[0].module;
      const path = mod === TASKS ? 'task' : 'watchlist';
      const hasFeed = payload.manifest.dataSources.length > 0;
      const canComplete = payload.manifest.bindings[0].permissions.includes('write');
      if (canComplete && payload.repairDiagnostics) {
        assert.match(payload.repairDiagnostics, /Implement the planned user action with ModuleStore: patch\.run/);
        assert.match(payload.repairSource.tsx, /Task board/);
        assert.equal(payload.repairSource.tsx.includes('Mark done'), false);
        assert.ok(payload.repairSource.css);
        assert.equal(payload.previousSource, undefined);
        omittedWriteRepairs++;
      }
      const completeAction =
        canComplete && payload.repairDiagnostics ? `<Complete moduleUri={'${mod}'} path={'task'} item={r}/>` : '';
      const completeComponent = completeAction
        ? `function Complete({moduleUri,path,item}:{moduleUri:string,path:string,item:AppRecord}){const app=useFeature(AppStore);return <button onClick={()=>void app.collection(moduleUri,path).patch.run({id:item.record.id,patch:{state:'done'}})}>Mark done</button>}`
        : '';
      const view =
        mod === TASKS
          ? `<div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:12}}>{['todo','in-progress','done','cancelled'].map(status=><section key={status}><h2>{status}</h2>{records.filter(r=>r.value.state===status).map(r=><article key={r.record.id}>{String(r.value.title)}${completeAction}</article>)}</section>)}</div>`
          : `<div>{records.map(r=><section key={r.record.id}><h2>{String(r.value.name)}</h2><Stocks context={r.record.contextId}/></section>)}</div>`;
      const listItems =
        mod === STOCKS
          ? `function Stocks({context}:{context:string}){const app=useFeature(AppStore);const{records}=useStore(app.collection('${mod}','watchlist/stock').within(context));return <ul>{records.map(r=><li key={r.record.id}>{String(r.value.symbol)}</li>)}</ul>}`
          : '';
      const watchlists = combined
        ? `function SavedWatchlists(){const app=useFeature(AppStore);const {records}=useStore(app.collection('${STOCKS}','watchlist'));return <aside><h2>Watchlists</h2>{records.map(r=><p key={r.record.id}>{String(r.value.name)}</p>)}</aside>}`
        : '';
      const tsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore${canComplete ? ',type AppRecord' : ''}${hasFeed ? ',useDataSource' : ''}}from'./runtime';${completeComponent}${listItems}${watchlists}export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records,status,error}=useStore(app.collection('${mod}','${path}'));${hasFeed ? "const feed=useDataSource<{items:Array<{title:string}>}>('releases');" : ''}return <main><h1>${mod === TASKS ? 'Task board' : 'Watchlist'}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{status==='loading'?<p>Loading</p>:null}{error?<p>{error.message}</p>:null}${view}${combined ? '<SavedWatchlists/>' : ''}${hasFeed ? '<aside><h2>Public releases</h2>{feed.error?<p>{feed.error}</p>:null}{feed.data?.items.map((item,i)=><p key={i}>{item.title}</p>)}</aside>' : ''}</main>}`;
      return reply(JSON.stringify({ tsx, css: 'body{font-family:system-ui}main{padding:24px}' }));
    },
  };

  const grants = new InMemoryConnectorRegistry();
  const owner = env.owner;
  const enroll = (clientId: string) =>
    grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId,
      displayName: clientId,
      allowedProtocols: [APPS_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose', 'module:read', 'module:prepare', 'apps:manage'],
    });
  const [creator, sibling] = [await enroll('app-creator'), await enroll('another-client')];
  const workspace = env.createWorkspace({
    connectorAccess: grants,
    inference,
    dataSources: sources,
  });
  const connector = (entry: typeof creator) =>
    new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
    });
  const [mcp, other] = [connector(creator), connector(sibling)];

  try {
    const list = await env.dwn.execute({
      operation: 'commit',
      module: STOCKS,
      path: 'watchlist',
      operationId: 'private-list',
      data: { name: 'My research' },
    });
    assert.ok(list.recordId);
    await env.dwn.execute({
      operation: 'commit',
      module: STOCKS,
      path: 'watchlist/stock',
      parentContextId: list.recordId,
      operationId: 'private-input',
      data: { symbol: 'PRIVATE', state: 'watching', notes: 'PRIVATE_RECORD_CANARY' },
    });
    workspace.start();
    const request = {
      request: 'Create a table of my watchlist and a public release feed.',
      modules: [STOCKS],
      idempotencyKey: 'build-watchlist',
    };
    await assert.rejects(
      () =>
        mcp.callTool('app_build', { ...request, context: { module: STOCKS, messageId: 'other-conversation-message' } }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_ARGUMENTS',
    );
    const submitted = await mcp.callTool('app_build', request);
    const build = env.ledger.get(owner, String(submitted.jobId));
    assert.equal(build.appContext, undefined);
    await until(env.ledger, owner, build.id, 'waiting_permission');
    assert.deepEqual((env.ledger.get(owner, build.id).result as any).permissionRequest, {
      modules: [STOCKS],
      access: 'read',
      connectorName: creator.displayName,
    });
    await workspace.authorizeJob(owner, build.id, [STOCKS], 'read');
    await until(env.ledger, owner, build.id, 'succeeded');
    const app = (env.ledger.get(owner, build.id).result as any).app;
    assert.ok(probes >= 1);

    const readyStatus = await mcp.callTool('job_status', { jobId: build.id });
    assert.equal(readyStatus.status, 'succeeded');
    assert.equal(new URL(String(readyStatus.previewUrl)).searchParams.get('app'), app.appId);
    assert.equal(JSON.stringify(readyStatus).includes('sourceToken'), false);
    assert.equal((await mcp.callTool('app_build', request)).jobId, build.id);
    assert.equal((await mcp.callTool('app_list', {})).apps instanceof Array, true);
    assert.deepEqual((await other.callTool('app_list', {})).apps, []);
    for (const call of [
      () => other.callTool('job_status', { jobId: build.id }),
      () => other.callTool('app_build', { ...request, appId: app.appId, idempotencyKey: 'sibling-revise' }),
    ]) {
      await assert.rejects(call, /not found|not authorized/);
    }
    await enroll(creator.clientId);
    assert.deepEqual((await mcp.callTool('app_list', {})).apps, []);

    const artifact = await env.artifacts!.read(app.appId, app.currentVersion);
    assert.equal(
      artifact.files.some(file => Buffer.from(file.data, 'base64').includes(Buffer.from('PRIVATE_RECORD_CANARY'))),
      false,
    );
    const versions = await workspace.microapps.versions(owner, app.appId);
    assert.equal(versions.length, 1);
    const exported = await workspace.microapps.exportAppSourceZip(owner, app.appId, versions[0]!.versionId);
    assert.equal(exported?.filename, `${app.appId}-${versions[0]!.versionId}.zip`);
    assert.equal(exported?.zip.readUInt32LE(0), 0x04034b50);
    assert.equal(await workspace.microapps.exportAppSourceZip(owner, app.appId, `v-${'0'.repeat(40)}`), undefined);
    assert.equal((await workspace.apps(owner)).apps[0].status, 'preview');

    const context = { module: TASKS, messageId: 'saved-task-message' };
    const tasks = workspace.submit(
      owner,
      'apps.build',
      { request: reviewRequest, modules: combinedModules, writeModules: [], context },
      'build-tasks',
    );
    assert.deepEqual(tasks.appContext, context);
    await until(env.ledger, owner, tasks.id, 'waiting_review');
    assert.match((env.ledger.get(owner, tasks.id).result as any).question, /board/);
    env.ledger.answer(owner, tasks.id, 'Use a board.');
    env.runner.tick();
    await until(env.ledger, owner, tasks.id, 'succeeded');
    const taskApp = (env.ledger.get(owner, tasks.id).result as { app: { appId: string; currentVersion: string } }).app;
    assert.equal((await workspace.apps(owner)).apps.length, 2);

    const revision = workspace.submit(
      owner,
      'apps.build',
      { appId: taskApp.appId, modules: combinedModules },
      'revise-tasks',
    );
    await until(env.ledger, owner, revision.id, 'succeeded');
    const selection = workspace.submit(owner, 'apps.build', { modules: combinedModules }, 'modules-only');
    await until(env.ledger, owner, selection.id, 'succeeded');
    const preview = env.ledger.get(owner, selection.id).result as {
      app: { status: string; manifest: { bindings: Array<{ module: string }> } };
    };
    assert.equal(preview.app.status, 'preview');
    assert.equal(omittedWriteRepairs, 1);
    assert.deepEqual(
      preview.app.manifest.bindings.map(b => b.module),
      combinedModules,
    );
  } finally {
    await env.cleanup();
  }
});

test('an app asks once before sharing any record field with an external service and keeps the approved plan', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'consent',
    artifacts: false,
    secret: 'app-service-test-secret-minimum-32-bytes',
  });
  const STOCKS = env.f.stockBundle.definition.module;
  const owner = env.owner;
  const sources = new AppDataSources({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => ({ body: '{"price":"1.00"}', contentType: 'application/json' }),
  });
  let plans = 0;
  let withReason = true;
  const quote = {
    id: 'quotes',
    label: 'Quotes',
    url: 'https://quotes.example.com/v1/quote?symbol={symbol}',
    format: 'json',
    parameters: { symbol: { module: STOCKS, path: 'watchlist/stock', field: 'symbol', sample: 'NVDA' } },
  };
  const notes = {
    id: 'research',
    label: 'Research',
    url: 'https://research.example.com/search?q={reason}',
    format: 'json',
    parameters: { reason: { module: STOCKS, path: 'watchlist/stock', field: 'reason', sample: 'Earnings' } },
  };
  const workspace = env.createWorkspace({
    inference: {
      model: 'test-app-builder',
      run: async () => {
        plans++;
        return reply(
          simplePlanJson({
            name: 'Watchlist prices',
            dataSources: withReason ? [quote, notes] : [quote],
            uses: [{ module: STOCKS, path: 'watchlist/stock', operation: 'read' }],
          }),
        );
      },
      generate: async () => {
        throw Object.assign(new Error('Generation is outside this test.'), { code: 'TEST_STOP' });
      },
    },
    dataSources: sources,
  });
  const stages = (id: string) => env.ledger.events(owner, 0, id).map(e => e.stage);
  try {
    workspace.start();
    const build = workspace.submit(
      owner,
      'apps.build',
      { request: 'Show live prices for my watchlist.', modules: [STOCKS] },
      'consent-build',
      { channel: 'site', actorId: owner },
    );
    await until(env.ledger, owner, build.id, 'waiting_review');
    const asked = env.ledger.get(owner, build.id).result as {
      sharing: Array<{ field?: string; collection?: string; host?: string; url?: string; purpose?: string }>;
      sharingApprovals: string[];
      question: string;
    };
    assert.deepEqual(asked.sharing.map(i => i.field).sort(), ['reason', 'symbol']);
    const researchItem = asked.sharing.find(i => i.host === 'research.example.com')!;
    assert.equal(researchItem.collection, 'Stock Watchlists');
    assert.ok(researchItem.url?.includes('research.example.com') && (researchItem.purpose ?? '').length > 0);
    assert.ok(asked.question.includes('used for'));
    assert.equal(asked.sharingApprovals.length, 2);
    assert.match(asked.question, /share symbol from Stock Watchlists with quotes\.example\.com/);
    assert.match(asked.question, /reason from Stock Watchlists with research\.example\.com/);
    assert.equal(plans, 1);

    env.ledger.answer(owner, build.id, 'Allow sharing.', true);
    await until(env.ledger, owner, build.id, 'failed');
    assert.equal(plans, 1);
    assert.ok(stages(build.id).includes('app_specified'));

    // Ticker symbols alone also ask explicit 1-click consent (no publicLookupFields bypass).
    withReason = false;
    const prices = workspace.submit(
      owner,
      'apps.build',
      { request: 'Show live prices for my watchlist.', modules: [STOCKS] },
      'public-build',
      { channel: 'site', actorId: owner },
    );
    await until(env.ledger, owner, prices.id, 'waiting_review');
    const askedPrices = env.ledger.get(owner, prices.id).result as {
      sharing: Array<{ field?: string; host?: string }>;
    };
    assert.deepEqual(
      [askedPrices.sharing.length, askedPrices.sharing[0].field, askedPrices.sharing[0].host],
      [1, 'symbol', 'quotes.example.com'],
    );
    env.ledger.answer(owner, prices.id, 'Allow sharing.', true);
    await until(env.ledger, owner, prices.id, 'failed');
    assert.ok(stages(prices.id).includes('app_specified'));
  } finally {
    await env.cleanup();
  }
});

test('deleteApp requires wallet delete access, cancels active jobs, cleans DWN + artifacts, and keeps user data intact', async () => {
  let deletedArtifactAppId: string | undefined;
  const env = await createMicroAppTestEnv({
    prefix: 'del',
    deleteAccess: { grantImmediately: false, appName: 'Delete app access' },
    secret: 'app-delete-test-secret-minimum-32-bytes',
    deleteAppArtifact: async (_owner, appId, artifacts) => {
      deletedArtifactAppId = appId;
      await artifacts.deleteApp(appId);
    },
  });
  const owner = env.owner;
  const STOCKS = env.f.stockBundle.definition.module;

  const workspace = env.createWorkspace({
    inference: {
      model: 'test-app-builder',
      run: async () =>
        reply(
          simplePlanJson({
            name: 'Stock Board',
            uses: [{ module: STOCKS, path: 'watchlist/stock', operation: 'read' }],
          }),
        ),
      generate: async () => reply(JSON.stringify(minimalAppSource(STOCKS, 'watchlist'))),
    },
  });
  let appEvents = 0;
  const stopListen = workspace.listingChanges.add((evtOwner, topic) => {
    if (evtOwner === owner && topic === 'apps') appEvents++;
  });

  const routerApp = express();
  routerApp.use(express.json());
  const mockAuth: OwnerAuth = {
    account: () => owner,
    principal: () => owner,
    requireManagement: async () => owner,
  };
  routerApp.use('/background', createBackgroundRouter({ auth: mockAuth, workspace }));
  const server = await new Promise<import('node:http').Server>(resolve => {
    const s = routerApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as import('node:net').AddressInfo).port;

  try {
    workspace.start();
    const wl = await env.dwn.execute({
      operation: 'commit',
      module: STOCKS,
      path: 'watchlist',
      operationId: 'seed-wl',
      data: { name: 'Tech' },
    });
    assert.ok(wl.recordId);
    await env.dwn.execute({
      operation: 'commit',
      module: STOCKS,
      path: 'watchlist/stock',
      parentContextId: wl.recordId,
      operationId: 'seed-stk',
      data: { symbol: 'AAPL', state: 'watching' },
    });

    const buildJob = workspace.submit(owner, 'apps.build', { modules: [STOCKS] }, 'build-to-delete');
    await until(env.ledger, owner, buildJob.id, 'succeeded');

    const { apps } = await workspace.apps(owner);
    assert.equal(apps.length, 1);
    const app = apps[0]!;

    const pendingBuild = env.ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Rebuild pending',
      input: { appId: app.appId, modules: [STOCKS] },
      idempotencyKey: 'pending-build-del',
      availableAt: Date.now() + 3_600_000,
    });

    // Without RecordsDelete on APPS_PROTOCOL_URI, deletion is blocked cleanly.
    await assert.rejects(workspace.deleteApp(owner, app.appId), err => (err as { status?: number }).status === 403);
    assert.equal((await workspace.apps(owner)).apps.length, 1);

    // Grant delete permission and delete via HTTP DELETE endpoint.
    await env.grantDelete();
    const beforeEvents = appEvents;
    const delRes = await fetch(`http://127.0.0.1:${port}/background/apps/${encodeURIComponent(app.appId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { deleted: true, appId: app.appId });

    assert.equal(env.ledger.get(owner, pendingBuild.id).status, 'cancelled');
    assert.equal(deletedArtifactAppId, app.appId);
    await assert.rejects(env.artifacts!.read(app.appId, app.currentVersion!), /not found/i);
    assert.equal((await workspace.apps(owner)).apps.length, 0);
    assert.equal((await workspace.microapps.versions(owner, app.appId)).length, 0);
    assert.ok(appEvents > beforeEvents);
    assert.equal((await env.dwn.execute({ operation: 'query', module: STOCKS, path: 'watchlist' })).records?.length, 1);
  } finally {
    stopListen();
    server.close();
    await env.cleanup();
  }
});

test('deleteApp cancels in-progress initial build and revision build without recreating apps after ledger reopen', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'delete-race',
    deleteAccess: { grantImmediately: true, appName: 'Delete app race test' },
    capturePreviews: false,
    secret: 'delete-race-secret-min-32-bytes!!',
  });
  const owner = env.owner;
  const STOCKS = env.f.stockBundle.definition.module;
  let genEntered = createDeferred();
  let releaseGen = createDeferred();

  try {
    assert.ok(
      (
        await env.dwn.execute({
          operation: 'commit',
          module: STOCKS,
          path: 'watchlist',
          operationId: 'seed-user-watchlist-1',
          data: { name: 'Keep My Watchlist' },
        })
      ).committed,
    );
    let [holdGenerate, buildCounter] = [false, 0];

    const workspace = env.createWorkspace({
      inference: {
        model: 'test-delete-race',
        models: testInferenceModels(),
        run: async () => {
          buildCounter += 1;
          return reply(
            simplePlanJson({
              name: `Delete Test App ${buildCounter}`,
              uses: [{ module: STOCKS, path: 'watchlist', operation: 'read' }],
            }),
          );
        },
        generate: async () => {
          if (holdGenerate) {
            holdGenerate = false;
            genEntered.resolve();
            await releaseGen.promise;
          }
          return reply(
            JSON.stringify(
              minimalAppSource(STOCKS, 'watchlist', {
                heading: `App ${buildCounter}`,
                css: `main{padding:${12 + buildCounter}px}`,
              }),
            ),
          );
        },
      },
    });
    workspace.start();

    const versionsFor = async (appId: string) =>
      (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion')).filter(r => r.data?.appId === appId)
        .length;

    // 1. Initial build paused during codegen after building row appears.
    holdGenerate = true;
    const initJob = workspace.submit(owner, 'apps.build', { modules: [STOCKS], writeModules: [] }, 'del-init-build');
    await genEntered.promise;
    const initAppId = (await workspace.apps(owner)).apps[0]!.appId;
    await workspace.deleteApp(owner, initAppId);
    assert.equal((await workspace.apps(owner)).apps.length, 0);
    releaseGen.resolve();
    await waitUntil(() => env.ledger.get(owner, initJob.id).status === 'cancelled', 'init build cancelled', 2_000);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(
      [
        env.ledger.get(owner, initJob.id).status,
        (await workspace.apps(owner)).apps.length,
        await versionsFor(initAppId),
      ],
      ['cancelled', 0, 0],
    );

    // 2. Revision build paused during codegen.
    const baseJob = workspace.submit(owner, 'apps.build', { modules: [STOCKS], writeModules: [] }, 'del-rev-base');
    const revAppId = ((await until(env.ledger, owner, baseJob.id, 'succeeded')).result as any).app.appId as string;
    genEntered = createDeferred();
    releaseGen = createDeferred();
    holdGenerate = true;
    const revJob = workspace.submit(
      owner,
      'apps.build',
      { appId: revAppId, modules: [STOCKS], writeModules: [], request: 'Rev 2' },
      'del-rev-build',
    );
    await genEntered.promise;
    await workspace.deleteApp(owner, revAppId);
    releaseGen.resolve();
    await waitUntil(() => env.ledger.get(owner, revJob.id).status === 'cancelled', 'rev build cancelled', 2_000);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(
      [
        env.ledger.get(owner, revJob.id).status,
        (await workspace.apps(owner)).apps.filter(a => a.appId === revAppId).length,
        await versionsFor(revAppId),
      ],
      ['cancelled', 0, 0],
    );

    // Underlying user data remains intact, and ledger reopen preserves cancelled state.
    const userWatchlists = await workspace.capture.records(owner, STOCKS, 'watchlist');
    assert.equal(userWatchlists.length, 1);
    assert.equal(userWatchlists[0]!.data?.name, 'Keep My Watchlist');
    await env.reopenLedger();
    for (const id of [initJob.id, revJob.id]) assert.equal(env.ledger.get(owner, id).status, 'cancelled');
  } finally {
    releaseGen.resolve();
    await env.cleanup();
  }
});

test('lost acknowledgment AFTER real DWN commit at :app-ready recovers cleanly and enforces check sets', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let loseAppReadyAckOnce = true;

  const env = await createMicroAppTestEnv({
    prefix: 'lost-ack',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'lost-ack-secret-min-32-bytes!!!!',
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      const result = await fallback(op, opts?.assertActive);
      if (op.operation === 'commit' && op.module === APPS_PROTOCOL_URI && op.path === 'app') {
        if (op.operationId?.endsWith(':app-ready') && loseAppReadyAckOnce) {
          loseAppReadyAckOnce = false;
          throw new Error('Simulated lost reply after :app-ready commit');
        }
      }
      return result;
    },
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        return {
          ...(await fallback(req)),
          verification: makeVerifiedSummary(['desktop-overview', 'mobile-overview', 'connect-screen']),
        };
      }
      return fallback(req);
    },
  });

  // Missing connect-screen view fails verification gate when requireWalletUi is true.
  assert.equal(hasCompleteAppVerification(makeVerifiedSummary(), { requireWalletUi: true }), false);

  const workspace = env.createWorkspace({
    inference: {
      model: 'test-lost-ack',
      models: testInferenceModels(),
      run: async () =>
        reply(
          simplePlanJson({ name: 'Lost Ack Events', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }),
        ),
      generate: async () => reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Lost Ack' }))),
    },
  });
  try {
    workspace.start();
    const buildJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'lost-ack-build-1',
    );
    const doneBuild = await until(env.ledger, env.owner, buildJob.id, 'succeeded');
    assert.equal(loseAppReadyAckOnce, false);
    assert.equal((doneBuild.result as any).verification?.status, 'verified');
  } finally {
    await env.cleanup();
  }
});

test('Step 8 (Topics 7, 10, 14, Items 4 & 5): auto-attaches files/v1, grants delete permission, keeps cross-module parent writable, and omits proxy for corsDirect sources', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'step8',
    capturePreviews: false,
    secret: 'step8-features-secret-min-32-bytes',
  });
  const BELONGINGS = findModule('belongings')!.bundle.definition.module;
  const DEVICES = findModule('devices')!.bundle.definition.module;
  const FILES_URI = 'https://enbox.id/modules/files/v1';

  const corsSources = new AppDataSources({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => ({
      body: JSON.stringify({ ok: true, items: ['a', 'b'] }),
      contentType: 'application/json',
      corsDirect: true,
    }),
  });

  let plannerMayWriteBelongings = false;
  const workspace = env.createWorkspace({
    inference: {
      model: 'test-step8',
      models: testInferenceModels(),
      run: async input => {
        const parsed = parsePlanningPayload(input.messages);
        plannerMayWriteBelongings = Boolean(parsed.modules.find((m: any) => m.module === BELONGINGS)?.mayRequestWrite);
        return reply(
          simplePlanJson({
            name: 'Device Inventory',
            dataSources: [
              {
                id: 'specs',
                label: 'Specs',
                purpose: 'Look up public hardware specs',
                url: 'https://specs.example.org/v1/list',
                format: 'json',
              },
            ],
            uses: [
              { module: BELONGINGS, path: 'item', operation: 'read' },
              { module: BELONGINGS, path: 'item', operation: 'create' },
              { module: DEVICES, path: 'item/device', operation: 'read' },
              { module: DEVICES, path: 'item/device', operation: 'delete' },
            ],
          }),
        );
      },
      generate: async () =>
        reply(
          JSON.stringify({
            tsx: `import React from 'react'; import { useEnboxConnection, useFeature, useStore } from '@enbox/react'; import { AppStore, useDataSource, useFileMedia } from './runtime';
            export default function App() {
              const conn = useEnboxConnection(); const app = useFeature(AppStore);
              const itemsCol = app.collection('${BELONGINGS}', 'item'); const items = useStore(itemsCol);
              const firstCtx = items.records[0]?.record.contextId;
              const devCol = firstCtx ? app.collection('${DEVICES}', 'item/device').within(firstCtx) : null;
              const devs = useStore(devCol, { fallback: { status: 'idle', records: [], hasMore: false, current: false, isLoadingMore: false } });
              const photo = useFileMedia(items.records[0]?.value.photos?.[0]); const specs = useDataSource('specs');
              if (!conn.isConnected) return <main><button onClick={() => void conn.connect()}>Connect</button></main>;
              return <main><button onClick={() => void itemsCol.create.run({ name: 'Laptop', state: 'owned' })}>Add item</button>{devs.records.map(d => <button key={d.record.id} onClick={() => void devCol?.delete.run(d.record.id)}>Remove</button>)}{photo.url && photo.isInlineImage ? <img src={photo.url} alt={photo.filename} /> : null}<span>{String(Boolean(specs.data))}</span></main>;
            }`,
            css: 'main{padding:16px}',
          }),
        ),
    },
    dataSources: corsSources,
  });
  try {
    workspace.start();
    const job = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [BELONGINGS, DEVICES], writeModules: [DEVICES], publish: false },
      'step8-features-1',
    );
    const manifest = ((await until(env.ledger, env.owner, job.id, 'succeeded')).result as { app: PersonalApp }).app
      .manifest;
    assert.equal(plannerMayWriteBelongings, true);
    assert.deepEqual(manifest.bindings.find(b => b.module === BELONGINGS)?.permissions, ['read', 'write']);
    assert.deepEqual(manifest.bindings.find(b => b.module === DEVICES)?.permissions, ['read', 'delete']);
    const filesBinding = manifest.bindings.find(b => b.module === FILES_URI);
    assert.deepEqual([filesBinding?.permissions, filesBinding?.paths], [['read'], ['file', 'file/content']]);
    assert.equal(manifest.dataSources[0]?.corsDirect, true);
    assert.equal(manifest.services, undefined);
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService reads authoritative DWN app record (not 5-min listed cache) for revision builds', async () => {
  const STOCKS = findModule('stock-watchlists')!.bundle.definition.module;
  const env = await createMicroAppTestEnv({
    prefix: 'auth-app-cas',
    capturePreviews: false,
    secret: 'auth-app-cas-regression-secret-32-bytes!',
  });

  let buildNum = 0;
  let observedRevPrevDesc: string | undefined;
  const workspace = env.createWorkspace({
    inference: {
      model: 'test-auth-cas',
      models: testInferenceModels(),
      run: async input => {
        buildNum += 1;
        const p = parsePlanningPayload(input.messages);
        if (p.previousApp) observedRevPrevDesc = p.previousApp.description;
        return reply(
          simplePlanJson({
            name: `Auth CAS App V${buildNum}`,
            description: `Description V${buildNum}`,
            uses: [{ module: STOCKS, path: 'watchlist', operation: 'read' }],
          }),
        );
      },
      generate: async () =>
        reply(JSON.stringify(minimalAppSource(STOCKS, 'watchlist', { heading: `CAS V${buildNum}` }))),
    },
  });
  try {
    workspace.start();
    const b1 = workspace.submit(env.owner, 'apps.build', { modules: [STOCKS], writeModules: [] }, 'cas-b1');
    const b1Res = (await until(env.ledger, env.owner, b1.id, 'succeeded')).result as any;
    const appId = b1Res.app.appId as string;

    // Warm 5-min listed cache, then update DWN out-of-band without invalidating cache.
    assert.equal((await workspace.apps(env.owner)).apps.find(a => a.appId === appId)?.description, 'Description V1');
    const liveRow = (await workspace.capture.records(env.owner, APPS_PROTOCOL_URI, 'app')).find(
      r => r.data?.appId === appId,
    )!;
    const commitRes = await workspace.data(env.owner, {
      operation: 'commit',
      module: APPS_PROTOCOL_URI,
      path: 'app',
      operationId: 'out-of-band-dwn-update',
      recordId: liveRow.id,
      expectedDataCid: liveRow.dataCid,
      data: {
        ...liveRow.data,
        description: 'Authoritative Out-Of-Band Description',
        updatedAt: new Date(Date.now() + 10_000).toISOString(),
      },
      tags: { key: sha256Hex(appId) },
    });
    assert.ok(commitRes && 'recordId' in commitRes && commitRes.recordId);

    // Revision build reads authoritative DWN description rather than stale listed cache.
    const revJob = workspace.submit(
      env.owner,
      'apps.build',
      { appId, modules: [STOCKS], writeModules: [], request: 'Polish colors.' },
      'cas-revise-authoritative',
    );
    await until(env.ledger, env.owner, revJob.id, 'succeeded');
    assert.equal(observedRevPrevDesc, 'Authoritative Out-Of-Band Description');
  } finally {
    await env.cleanup();
  }
});

test('exportAppSourceZip resolves child and parent dependencies from the live module directory', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'zip-live',
    approveModules: ['warranties', 'belongings'],
    secret: 'z'.repeat(32),
  });
  const workspace = env.createWorkspace({});
  try {
    const wUri = findModule('warranties')!.bundle.definition.module;
    const bUri = findModule('belongings')!.bundle.definition.module;
    const [appId, versionId] = ['app-zip-parent-live', `v-${'a'.repeat(40)}`];
    await workspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${appId}:${versionId}`,
      {
        schemaVersion: 1,
        appId,
        versionId,
        artifactDigest: 'd'.repeat(64),
        createdAt: '2026-01-01T00:00:00Z',
        source: { tsx: 'export default function App(){return null;}', css: '' },
        manifest: {
          schemaVersion: 1,
          appId,
          name: 'Warranties',
          description: 'Warranties',
          runtimeVersion: 1,
          dataSources: [],
          bindings: [{ module: wUri, fingerprint: 'fw', paths: ['item/warranty'], permissions: ['read'] }],
        },
      },
      'seed-zip',
    );
    const content =
      (await workspace.microapps.exportAppSourceZip(env.owner, appId, versionId))?.zip.toString('utf8') ?? '';
    assert.ok(content.includes(wUri), 'exported ZIP includes bound child module');
    assert.ok(content.includes(bUri), 'exported ZIP transitively includes live parent module dependency');
  } finally {
    await env.cleanup();
  }
});

test('apps.build worker defense-in-depth pauses requireConfirmation:true before inference until confirmed', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'confirm-defense',
    approveModules: ['places'],
    secret: 'c'.repeat(32),
  });
  let inferenceCalls = 0;
  const PLACES = findModule('places')!.bundle.definition.module;
  const workspace = env.createWorkspace({
    inference: {
      model: 'confirm-defense-model',
      run: async () => {
        inferenceCalls++;
        return reply(
          simplePlanJson({
            name: 'Dining Guide',
            uses: [{ module: PLACES, path: 'place', operation: 'read' }],
          }),
        );
      },
      generate: async () => {
        inferenceCalls++;
        return reply(JSON.stringify(minimalAppSource(PLACES, 'place', { heading: 'Dining Guide' })));
      },
    },
  });
  try {
    workspace.start();
    const job = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [PLACES], writeModules: [PLACES], request: 'Dining guide app.', requireConfirmation: true },
      'confirm-defense-1',
    );
    await until(env.ledger, env.owner, job.id, 'waiting_review');
    const paused = env.ledger.get(env.owner, job.id);
    assert.equal(paused.error?.code, APP_BUILD_CONFIRM_WAIT_CODE);
    assert.equal(inferenceCalls, 0, 'inference must not run while requireConfirmation is true');

    const confirmed = env.ledger.confirmAppBuild(env.owner, job.id, {
      request: 'Dining guide app with exact street address.',
      writeModules: [],
    });
    assert.equal(confirmed.status, 'queued');
    env.runner.tick();
    await until(env.ledger, env.owner, job.id, 'succeeded');
    assert.ok(inferenceCalls >= 2, 'inference runs after confirmation');
  } finally {
    await env.cleanup();
  }
});

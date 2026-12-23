import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { hasCompleteAppVerification } from '@briand/shared/app-artifacts';
import { findModule } from '@briand/shared/module-directory';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { canonicalJson } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import express from 'express';
import { AppDataSources } from './app-data-sources.js';
import { createBackgroundRouter } from './background-routes.js';
import type { InferenceProvider } from './inference.js';
import type { InferenceAuth } from './inference-auth.js';
import { MemoryMcpServer } from './mcp/server/index.js';
import { validateAppBuild } from './microapps/index.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  createMicroAppTestEnv,
  createMockR2Publisher,
  minimalAppSource,
  parsePlanningPayload,
  reply,
  testInferenceModels,
  until,
} from './test-support/microapp-test-harness.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

test('the agent builds and publishes from schemas, keeps private values out of artifacts, and resumes a necessary app question', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'apps',
    secret: 'app-service-test-secret-minimum-32-bytes',
    executeBackgroundData: async (reqOwner, op, opts, fallback) => {
      assert.equal(reqOwner, env.owner);
      return fallback(op, opts?.assertActive);
    },
  });
  const STOCKS_PROTOCOL_URI = env.f.stockBundle.definition.module;
  const TASKS_PROTOCOL_URI = findModule('tasks')!.bundle.definition.module;
  const combinedModules = [TASKS_PROTOCOL_URI, STOCKS_PROTOCOL_URI];
  const reviewRequest = 'I want to review tasks alongside the stocks I follow. Ask which task view to use.';
  const taskWorkflow = (edit: boolean) => ({
    outcome: 'Prioritize tasks for a research session and review watchlisted stocks.',
    interactions: [
      {
        description: edit
          ? 'Order tasks by priority and mark the next task done.'
          : 'Order tasks by priority and focus on open work.',
        uses: [{ module: TASKS_PROTOCOL_URI, path: 'task', operation: edit ? 'update' : 'read' }],
      },
      {
        description: 'Choose a watchlist and review its stocks for this session.',
        uses: [
          { module: STOCKS_PROTOCOL_URI, path: 'watchlist', operation: 'read' },
          { module: STOCKS_PROTOCOL_URI, path: 'watchlist/stock', operation: 'read' },
        ],
      },
    ],
  });

  let published = 0,
    probes = 0,
    omittedWriteRepairs = 0;
  const sources = new AppDataSources({
    secret: 'app-source-service-test-key-minimum-32-bytes',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => {
      probes++;
      return { body: '{"items":[{"title":"Public release"}]}', contentType: 'application/json' };
    },
  });
  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async input => {
      assert.equal(input.execution, 'app-planning');
      assert.ok(
        input.messages.length >= 2,
        'Module specifications must be separated from the final user intent message.',
      );
      assert.equal(
        JSON.parse(input.messages.at(-1)!.content).modules,
        undefined,
        'Final intent message must not embed module definitions.',
      );
      const payload = parsePlanningPayload(input.messages);
      assert.equal(JSON.stringify(payload).includes('PRIVATE_RECORD_CANARY'), false);
      if (payload.modules.length === 2) {
        assert.deepEqual(
          payload.modules.map((item: { module: string }) => item.module),
          combinedModules,
        );
        assert.ok(
          input.messages[0].content.length <= 32_000,
          'The real app planner must accept multiple canonical schemas together.',
        );
        assert.ok(
          payload.modules.every((item: { agentGuidance?: string }) => Boolean(item.agentGuidance)),
          'Selected catalog modules include bounded agentGuidance.',
        );
        assert.ok(
          payload.request === reviewRequest ||
            payload.request === '' ||
            payload.request === validateAppBuild({ modules: combinedModules, appId: 'app-existing123' }).request,
        );
      }
      if (payload.request === reviewRequest && !payload.clarifications.length)
        return reply(JSON.stringify({ question: 'Should this task app use a board or a chronological list?' }));
      if (payload.modules[0].module === STOCKS_PROTOCOL_URI) {
        assert.equal(
          payload.modules[0].mayRequestWrite,
          false,
          'The read-only connector can only plan read interactions.',
        );
        const probe = input.tools?.find(tool => tool.definition.function.name === 'public_source_probe');
        assert.ok(probe);
        const result = await probe.execute(
          { url: 'https://data.example.com/releases', format: 'json' },
          { signal: input.signal!, callId: 'probe' },
        );
        assert.equal((result.result as any).ok, true);
      }
      if (payload.previousApp || payload.request === reviewRequest)
        assert.deepEqual(
          payload.modules.map((item: { mayRequestWrite: boolean }) => item.mayRequestWrite),
          [false, false],
          'Explicit read-only requests and later revisions constrain writes.',
        );
      if (payload.request === '' && !payload.previousApp)
        assert.deepEqual(
          payload.modules.map((item: { mayRequestWrite: boolean }) => item.mayRequestWrite),
          [true, true],
        );
      const workflow =
        payload.modules[0].module === TASKS_PROTOCOL_URI
          ? taskWorkflow(!payload.request && payload.modules[0].mayRequestWrite)
          : {
              outcome: 'Pick a stock for further research.',
              interactions: [
                {
                  description: 'Review the stocks in each watchlist alongside a verified release feed.',
                  uses: [{ module: STOCKS_PROTOCOL_URI, path: 'watchlist/stock', operation: 'read' }],
                },
              ],
            };
      return reply(
        JSON.stringify({
          name: payload.modules[0].module === TASKS_PROTOCOL_URI ? 'Task board' : 'Watchlist',
          description: 'A personal research workspace.',
          workflow,
          dataSources:
            payload.modules[0].module === STOCKS_PROTOCOL_URI
              ? [{ id: 'releases', label: 'Public releases', url: 'https://data.example.com/releases', format: 'json' }]
              : [],
        }),
      );
    },
    generate: async input => {
      assert.equal(input.purpose, 'app-code');
      assert.equal(input.prompt.includes('PRIVATE_RECORD_CANARY'), false);
      const payload = JSON.parse(input.prompt);
      assert.equal(payload.manifest.services, undefined, 'Source capability tokens are not sent to the model');
      const combined = payload.manifest.bindings.length === 2;
      if (!combined) assert.deepEqual(payload.manifest.bindings[0].permissions, ['read']);
      if (combined) {
        assert.match(input.system, /beautiful/i, 'Design guidance belongs in the root generation prompt.');
        assert.deepEqual(
          payload.modules.map((item: { uri: string }) => item.uri),
          combinedModules,
        );
        assert.ok(
          payload.request === reviewRequest ||
            payload.request === '' ||
            payload.request === validateAppBuild({ modules: combinedModules, appId: 'app-existing123' }).request,
        );
        const edit = !payload.request;
        assert.deepEqual(
          payload.workflow,
          taskWorkflow(edit),
          'Every repair and generation receives the validated interactions.',
        );
        assert.deepEqual(
          payload.manifest.bindings.map((binding: { permissions: string[] }) => binding.permissions),
          [edit ? ['read', 'write'] : ['read'], ['read']],
        );
        assert.equal(
          payload.manifest.workflow,
          undefined,
          'The private workflow does not enter the portable manifest.',
        );
        assert.equal(
          payload.manifest.bindings.some((binding: Record<string, unknown>) => 'schemaSnapshot' in binding),
          false,
          'Internal schema snapshots must never bloat generation prompts.',
        );
      }
      const module = payload.manifest.bindings[0].module;
      const path = module === TASKS_PROTOCOL_URI ? 'task' : 'watchlist';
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
      // The first mock generation forgets the action entirely. Its repair uses
      // a component that receives its binding via props.
      const completeAction =
        canComplete && payload.repairDiagnostics ? `<Complete moduleUri={'${module}'} path={'task'} item={r}/>` : '';
      const completeComponent = completeAction
        ? `function Complete({moduleUri,path,item}:{moduleUri:string,path:string,item:AppRecord}){const app=useFeature(AppStore);return <button onClick={()=>void app.collection(moduleUri,path).patch.run({id:item.record.id,patch:{state:'done'}})}>Mark done</button>}`
        : '';
      const view =
        module === TASKS_PROTOCOL_URI
          ? `<div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:12}}>{['todo','in-progress','done','cancelled'].map(status=><section key={status}><h2>{status}</h2>{records.filter(r=>r.value.state===status).map(r=><article key={r.record.id}>{String(r.value.title)}${completeAction}</article>)}</section>)}</div>`
          : `<div>{records.map(r=><section key={r.record.id}><h2>{String(r.value.name)}</h2><Stocks context={r.record.contextId}/></section>)}</div>`;
      const listItems =
        module === STOCKS_PROTOCOL_URI
          ? `function Stocks({context}:{context:string}){const app=useFeature(AppStore);const{records}=useStore(app.collection('${module}','watchlist/stock').within(context));return <ul>{records.map(r=><li key={r.record.id}>{String(r.value.symbol)}</li>)}</ul>}`
          : '';
      const watchlists = combined
        ? `function SavedWatchlists(){const app=useFeature(AppStore);const {records}=useStore(app.collection('${STOCKS_PROTOCOL_URI}','watchlist'));return <aside><h2>Watchlists</h2>{records.map(r=><p key={r.record.id}>{String(r.value.name)}</p>)}</aside>}`
        : '';
      const tsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore${canComplete ? ',type AppRecord' : ''}${hasFeed ? ',useDataSource' : ''}}from'./runtime';${completeComponent}${listItems}${watchlists}export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records,status,error}=useStore(app.collection('${module}','${path}'));${hasFeed ? "const feed=useDataSource<{items:Array<{title:string}>}>('releases');" : ''}return <main><h1>${module === TASKS_PROTOCOL_URI ? 'Task board' : 'Watchlist'}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{status==='loading'?<p>Loading</p>:null}{error?<p>{error.message}</p>:null}${view}${combined ? '<SavedWatchlists/>' : ''}${hasFeed ? '<aside><h2>Public releases</h2>{feed.error?<p>{feed.error}</p>:null}{feed.data?.items.map((item,i)=><p key={i}>{item.title}</p>)}</aside>' : ''}</main>}`;
      return {
        content: JSON.stringify({ tsx, css: 'body{font-family:system-ui}main{padding:24px}' }),
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        finishReason: 'stop',
      };
    },
  };
  const issuer = new OAuthIssuer({ masterKey: 'test-app-connector-account-key-at-least-32-bytes' });
  const grants = issuer.connectController;
  const owner = env.owner;
  const enroll = (clientId: string) =>
    grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId,
      displayName: clientId,
      allowedProtocols: [APPS_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose', 'module:read', 'module:prepare', 'apps:manage', 'apps:publish'],
    });
  const creator = await enroll('app-creator'),
    sibling = await enroll('another-client');
  let publishNow!: () => void;
  const firstPublication = new Promise<void>(resolve => {
    publishNow = resolve;
  });
  const workspace = env.createWorkspace({
    connectorAccess: grants,
    inference,
    dataSources: sources,
    dataSourceUrl: 'https://api.example.com/api/app-data',
    publisher: {
      configured: true,
      publish: async (_owner, artifact) => {
        await firstPublication;
        published++;
        return {
          url: `https://${artifact.appId}.apps.example`,
          deploymentId: `deployment-${published}`,
          publishedAt: new Date().toISOString(),
        };
      },
    },
  });
  await issuer.getIssuerKeys();
  const connector = (entry: typeof creator) =>
    new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
    });
  const mcp = connector(creator),
    other = connector(sibling);
  try {
    const list = await env.dwn.execute({
      operation: 'commit',
      module: STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'private-list',
      data: { name: 'My research' },
    });
    assert.ok(list.recordId);
    await env.dwn.execute({
      operation: 'commit',
      module: STOCKS_PROTOCOL_URI,
      path: 'watchlist/stock',
      parentContextId: list.recordId,
      operationId: 'private-input',
      data: { symbol: 'PRIVATE', state: 'watching', notes: 'PRIVATE_RECORD_CANARY' },
    });
    workspace.start();
    const request = {
      request: 'Create and publish a table of my watchlist and a public release feed.',
      modules: [STOCKS_PROTOCOL_URI],
      publish: true,
      idempotencyKey: 'build-watchlist',
    };
    await assert.rejects(
      () =>
        mcp.callTool('app_build', {
          ...request,
          context: { module: STOCKS_PROTOCOL_URI, messageId: 'other-conversation-message' },
        }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_ARGUMENTS',
      'A connector cannot inject a private site conversation context into app_build.',
    );
    const submitted = await mcp.callTool('app_build', request);
    const build = env.ledger.get(owner, String(submitted.jobId));
    assert.equal(build.appContext, undefined, 'A connector cannot attach its work to a private site conversation.');
    await until(env.ledger, owner, build.id, 'waiting_permission');
    assert.deepEqual((env.ledger.get(owner, build.id).result as any).permissionRequest, {
      modules: [STOCKS_PROTOCOL_URI],
      access: 'read',
      connectorName: creator.displayName,
    });
    await workspace.authorizeJob(owner, build.id, [STOCKS_PROTOCOL_URI], 'read');
    await until(env.ledger, owner, build.id, 'succeeded');
    const app = (env.ledger.get(owner, build.id).result as any).app;
    const publication = env.ledger.list(owner).find(job => job.kind === 'apps.publish')!;
    assert.ok(publication);
    const queued = await mcp.callTool('job_status', { jobId: build.id });
    assert.equal(queued.committed, false);
    assert.ok(['queued', 'running'].includes(String(queued.status)));
    assert.equal(new URL(String(queued.previewUrl)).searchParams.get('app'), app.appId);
    assert.equal(queued.publishedUrl, undefined);
    publishNow();
    await until(env.ledger, owner, publication.id, 'succeeded');
    const originResult = env.ledger.get(owner, build.id);
    assert.equal(originResult.publicationJob?.id, publication.id);
    assert.equal((originResult.result as { publicationRequested: boolean }).publicationRequested, true);
    assert.deepEqual(originResult.publicationJob?.appContext, { buildJobId: build.id });
    assert.equal(
      (originResult.publicationJob?.result as { publication: { url: string } }).publication.url,
      `https://${app.appId}.apps.example`,
    );
    assert.equal(published, 1);
    assert.ok(probes >= 1);
    const publishedStatus = await mcp.callTool('job_status', { jobId: build.id });
    assert.equal(publishedStatus.status, 'succeeded');
    assert.equal(publishedStatus.publishedUrl, `https://${app.appId}.apps.example`);
    assert.equal(JSON.stringify(publishedStatus).includes('sourceToken'), false);
    const pubTraces = await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'trace');
    const pubTrace = pubTraces.find(row => row.data.traceId === publication.id)?.data;
    assert.equal(pubTrace?.kind, 'apps.publish');
    assert.equal(pubTrace?.status, 'completed');
    assert.equal(pubTrace?.url, `https://${app.appId}.apps.example`);
    assert.equal(pubTrace?.appId, app.appId);
    assert.equal((await mcp.callTool('app_build', request)).jobId, build.id);
    assert.equal((await mcp.callTool('app_list', {})).apps instanceof Array, true);
    assert.deepEqual((await other.callTool('app_list', {})).apps, []);
    await assert.rejects(other.callTool('job_status', { jobId: build.id }), /not found|not authorized/);
    await assert.rejects(
      other.callTool('app_publish', {
        appId: app.appId,
        versionId: app.currentVersion,
        idempotencyKey: 'sibling-publish',
      }),
      /not found|not authorized/,
    );
    await assert.rejects(
      other.callTool('app_build', { ...request, appId: app.appId, idempotencyKey: 'sibling-revise' }),
      /not found|not authorized/,
    );
    await enroll(creator.clientId);
    assert.deepEqual(
      (await mcp.callTool('app_list', {})).apps,
      [],
      'A new registration cannot take over apps created by an earlier generation.',
    );
    const artifact = await env.artifacts!.read(app.appId, app.currentVersion);
    assert.equal(
      artifact.files.some(file => Buffer.from(file.data, 'base64').includes(Buffer.from('PRIVATE_RECORD_CANARY'))),
      false,
    );
    const versions = await workspace.microapps.versions(owner, app.appId);
    assert.equal(versions.length, 1);
    const exported = await workspace.microapps.exportAppSourceZip(owner, app.appId, versions[0]!.versionId);
    assert.ok(exported);
    assert.equal(exported.filename, `${app.appId}-${versions[0]!.versionId}.zip`);
    assert.equal(exported.zip.readUInt32LE(0), 0x04034b50);
    assert.equal(await workspace.microapps.exportAppSourceZip(owner, app.appId, `v-${'0'.repeat(40)}`), undefined);
    assert.equal((await workspace.apps(owner)).apps[0].status, 'published');
    const context = { module: TASKS_PROTOCOL_URI, messageId: 'saved-task-message' };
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
    assert.equal(env.ledger.get(owner, tasks.id).publicationJob, undefined);
    const taskApp = (env.ledger.get(owner, tasks.id).result as { app: { appId: string; currentVersion: string } }).app;
    assert.throws(
      () =>
        workspace.submit(
          owner,
          'apps.publish',
          { appId: taskApp.appId, versionId: taskApp.currentVersion, context: { buildJobId: build.id } },
          'wrong-parent',
        ),
      /finished build/,
    );
    const manual = workspace.submit(
      owner,
      'apps.publish',
      { appId: taskApp.appId, versionId: taskApp.currentVersion, context: { buildJobId: tasks.id } },
      'manual-publish',
    );
    await until(env.ledger, owner, manual.id, 'succeeded');
    assert.equal(env.ledger.get(owner, tasks.id).publicationJob?.id, manual.id);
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
    assert.equal(
      omittedWriteRepairs,
      1,
      'A board that omitted the planned mutation was repaired before receiving a write binding.',
    );
    assert.deepEqual(
      preview.app.manifest.bindings.map(binding => binding.module),
      combinedModules,
    );
  } finally {
    publishNow();
    issuer.close();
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
    secret: 'app-source-service-test-key-minimum-32-bytes',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => ({ body: '{"price":"1.00"}', contentType: 'application/json' }),
  });
  let plans = 0,
    withReason = true;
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
  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async () => {
      plans++;
      return reply(
        JSON.stringify({
          name: 'Watchlist prices',
          description: 'Prices for the stocks I follow.',
          dataSources: withReason ? [quote, notes] : [quote],
          workflow: {
            outcome: 'See the price of each stock I follow.',
            interactions: [
              {
                description: 'List each stock with its latest quote.',
                uses: [{ module: STOCKS, path: 'watchlist/stock', operation: 'read' }],
              },
            ],
          },
        }),
      );
    },
    generate: async () => {
      throw Object.assign(new Error('Generation is outside this test.'), { code: 'TEST_STOP' });
    },
  };
  const workspace = env.createWorkspace({
    inference,
    dataSources: sources,
    dataSourceUrl: 'https://api.example.com/api/app-data',
  });
  const stages = (id: string) => env.ledger.events(owner, 0, id).map(event => event.stage);
  try {
    workspace.start();
    // Every record field sent to an external host (both symbol and reason) requires explicit sharing consent.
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
    assert.equal(asked.sharing.length, 2);
    assert.deepEqual(asked.sharing.map(item => item.field).sort(), ['reason', 'symbol']);
    const researchItem = asked.sharing.find(item => item.host === 'research.example.com')!;
    assert.equal(researchItem.collection, 'Stock Watchlists');
    assert.ok(researchItem.url?.includes('research.example.com'));
    assert.ok((researchItem.purpose ?? '').length > 0);
    assert.ok(asked.question.includes('used for'));
    assert.equal(asked.sharingApprovals.length, 2);
    assert.match(asked.question, /share symbol from Stock Watchlists with quotes\.example\.com/);
    assert.match(asked.question, /reason from Stock Watchlists with research\.example\.com/);
    assert.equal(plans, 1);
    // Allowing it continues with the same plan rather than planning (and asking) again.
    env.ledger.answer(owner, build.id, 'Allow sharing.', true);
    await until(env.ledger, owner, build.id, 'failed');
    assert.equal(plans, 1, 'The approved plan is reused.');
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
      sharingApprovals: string[];
    };
    assert.equal(askedPrices.sharing.length, 1);
    assert.equal(askedPrices.sharing[0].field, 'symbol');
    assert.equal(askedPrices.sharing[0].host, 'quotes.example.com');
    env.ledger.answer(owner, prices.id, 'Allow sharing.', true);
    await until(env.ledger, owner, prices.id, 'failed');
    assert.ok(stages(prices.id).includes('app_specified'));
  } finally {
    await env.cleanup();
  }
});

test('deleteApp requires wallet delete access, unpublishes the app, cancels active jobs, cleans DWN + artifacts, and keeps user data intact', async () => {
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
  const mockR2 = createMockR2Publisher({
    path: join(env.f.dir, 'del-pubs.sqlite'),
    ownershipSecret: 'app-delete-pub-secret-minimum-32-bytes-ok',
  });

  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Stock Board',
          description: 'View tracked stocks.',
          dataSources: [],
          workflow: {
            outcome: 'View tracked stocks.',
            interactions: [
              { description: 'List stocks.', uses: [{ module: STOCKS, path: 'watchlist/stock', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async () => reply(JSON.stringify(minimalAppSource(STOCKS, 'watchlist'))),
  };

  const workspace = env.createWorkspace({ inference, publisher: mockR2.publisher });
  let appEvents = 0;
  const stopListen = workspace.listingChanges.add((evtOwner, topic) => {
    if (evtOwner === owner && topic === 'apps') appEvents++;
  });

  const routerApp = express();
  routerApp.use(express.json());
  const mockAuth = {
    account: () => owner,
    principal: () => owner,
    requireManagement: async () => owner,
  } as unknown as InferenceAuth;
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

    const buildJob = workspace.submit(owner, 'apps.build', { modules: [STOCKS], publish: true }, 'build-to-delete');
    await until(env.ledger, owner, buildJob.id, 'succeeded');
    const pubJob = env.ledger.list(owner).find(job => job.kind === 'apps.publish')!;
    await until(env.ledger, owner, pubJob.id, 'succeeded');

    const { apps } = await workspace.apps(owner);
    assert.equal(apps.length, 1);
    const app = apps[0]!;
    assert.match(app.publishedUrl ?? '', /^https:\/\/[a-z]+-[a-z]+\.on\.briand\.app$/);
    const slug = new URL(app.publishedUrl!).hostname.replace(/\.on\.briand\.app$/, '');
    assert.equal(mockR2.releases.has(slug), true);

    // Seed an active future publish job tied to this appId.
    const pendingPublish = env.ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.publish',
      title: 'Publish pending',
      input: { appId: app.appId, versionId: app.currentVersion! },
      idempotencyKey: 'pending-publish-del',
      availableAt: Date.now() + 3_600_000,
    });

    // 1) Without RecordsDelete on APPS_PROTOCOL_URI, deletion stops BEFORE unpublishing.
    await assert.rejects(workspace.deleteApp(owner, app.appId), err => (err as { status?: number }).status === 403);
    assert.equal(mockR2.releases.has(slug), true, 'Hosted release stays live if delete permission is missing');
    assert.equal((await workspace.apps(owner)).apps.length, 1);

    // 2) Grant delete permission on BriandProtocol and delete via HTTP DELETE endpoint.
    await env.grantDelete();

    const beforeEvents = appEvents;
    const delRes = await fetch(`http://127.0.0.1:${port}/background/apps/${encodeURIComponent(app.appId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { deleted: true, appId: app.appId });

    // Verify all layers cleaned up cleanly.
    assert.equal(mockR2.releases.has(slug), false, 'Published R2 release was removed');
    assert.equal(env.ledger.get(owner, pendingPublish.id).status, 'cancelled', 'Active app jobs cancelled');
    assert.equal(deletedArtifactAppId, app.appId);
    await assert.rejects(env.artifacts!.read(app.appId, app.currentVersion!), /not found/i);
    assert.equal((await workspace.apps(owner)).apps.length, 0, 'App removed from DWN listing');
    assert.equal((await workspace.microapps.versions(owner, app.appId)).length, 0, 'Versions removed from DWN');
    assert.ok(appEvents > beforeEvents, 'Listing change listener notified');

    // Underlying Enbox data (stocks watchlist) remains completely untouched!
    const watchlistsAfter = await env.dwn.execute({ operation: 'query', module: STOCKS, path: 'watchlist' });
    assert.equal(watchlistsAfter.records?.length, 1);
  } finally {
    stopListen();
    server.close();
    mockR2.close();
    await env.cleanup();
  }
});

test('MicroAppService serializes final PersonalApp metadata mutations and retries CID conflicts when v1 deployment metadata write interleaves with v2 build', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let v1PublishedVersionWriteStarted!: () => void;
  const v1PublishedVersionWriteStartedPromise = new Promise<void>(resolve => {
    v1PublishedVersionWriteStarted = resolve;
  });
  let releaseV1PublishedVersionWrite!: () => void;
  const releaseV1PublishedVersionWritePromise = new Promise<void>(resolve => {
    releaseV1PublishedVersionWrite = resolve;
  });
  let injectConflictOnce = true;

  const env = await createMicroAppTestEnv({
    prefix: 'metadata-race',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'metadata-race-secret-min-32-bytes!',
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      // Interleave point: pause v1 publish right DURING its appVersion deployment-metadata write
      // (after publisher.publish() already returned and before published-app writes PersonalApp).
      if (
        op.operation === 'commit' &&
        op.module === APPS_PROTOCOL_URI &&
        op.path === 'appVersion' &&
        op.operationId?.endsWith(':published-version')
      ) {
        v1PublishedVersionWriteStarted();
        await releaseV1PublishedVersionWritePromise;
      }
      // Also exercise the CID-conflict retry path once on published-app!
      if (
        op.operation === 'commit' &&
        op.module === APPS_PROTOCOL_URI &&
        op.path === 'app' &&
        op.operationId?.endsWith(':published-app') &&
        injectConflictOnce
      ) {
        injectConflictOnce = false;
        const err = new Error('Simulated concurrent CID conflict') as Error & { code?: string; status?: number };
        err.code = 'BACKGROUND_RECORD_CONFLICT';
        err.status = 409;
        throw err;
      }
      return fallback(op, opts?.assertActive);
    },
  });

  let buildNum = 0;
  const inference: InferenceProvider = {
    model: 'test-race',
    models: testInferenceModels(),
    run: async () => {
      buildNum += 1;
      return reply(
        JSON.stringify({
          name: buildNum === 1 ? 'Events V1' : 'Events V2',
          description: buildNum === 1 ? 'First draft' : 'Second draft',
          dataSources: [],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async () =>
      reply(
        JSON.stringify(
          minimalAppSource(EVENTS, 'event', {
            heading: `V${buildNum}`,
            css: `main{padding:${buildNum === 1 ? 16 : 24}px}`,
          }),
        ),
      ),
  };

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => ({
      url: `https://${artifact.appId}.on.briand.app`,
      deploymentId: `dep-${artifact.versionId.slice(0, 8)}`,
      publishedAt: new Date().toISOString(),
    }),
  };

  const workspace = env.createWorkspace({ inference, publisher });
  try {
    workspace.start();

    // 1. Build v1
    const buildV1 = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: false },
      'race-build-v1',
    );
    await until(env.ledger, env.owner, buildV1.id, 'succeeded');
    const v1Res = env.ledger.get(env.owner, buildV1.id).result as any;
    const appId = v1Res.app.appId as string;
    const v1VersionId = v1Res.versionId as string;

    // 2. Start publishing v1 and wait until it pauses inside the appVersion deployment-metadata write
    const pubV1 = workspace.submit(env.owner, 'apps.publish', { appId, versionId: v1VersionId }, 'race-pub-v1');
    await v1PublishedVersionWriteStartedPromise;

    // 3. While v1's deployment-metadata write is paused, build v2 to completion!
    const buildV2 = workspace.submit(
      env.owner,
      'apps.build',
      { appId, modules: [EVENTS], writeModules: [], publish: false, request: 'Upgrade to V2' },
      'race-build-v2',
    );
    await until(env.ledger, env.owner, buildV2.id, 'succeeded');
    const v2Res = env.ledger.get(env.owner, buildV2.id).result as any;
    const v2VersionId = v2Res.versionId as string;
    assert.notEqual(v2VersionId, v1VersionId);

    // 4. Release v1's deployment-metadata write (which also hits one simulated CID conflict and retries cleanly!)
    releaseV1PublishedVersionWrite();
    await until(env.ledger, env.owner, pubV1.id, 'succeeded');
    assert.equal(injectConflictOnce, false, 'CID conflict retry path must have executed');

    // 5. Query and decrypt PersonalApp + versions directly from the DWN!
    const appRows = await workspace.capture.records(env.owner, APPS_PROTOCOL_URI, 'app');
    const decryptedApp = appRows.find(row => row.data?.appId === appId)?.data as any;
    assert.ok(decryptedApp, 'Decrypted PersonalApp record must exist');
    assert.equal(
      decryptedApp.currentVersion,
      v2VersionId,
      'Delayed v1 metadata write MUST NOT move currentVersion back from v2 to v1',
    );
    assert.equal(decryptedApp.manifest?.name, 'Events V2', 'v2 manifest MUST stay intact');
    assert.equal(decryptedApp.publishedVersion, v1VersionId, 'v1 publication pointer must still be recorded');
    assert.equal(decryptedApp.publishedUrl, `https://${appId}.on.briand.app`, 'v1 publishedUrl must still be recorded');

    const versionRows = await workspace.capture.records(env.owner, APPS_PROTOCOL_URI, 'appVersion');
    const v1Row = versionRows.find(row => row.data?.versionId === v1VersionId)?.data as any;
    const v2Row = versionRows.find(row => row.data?.versionId === v2VersionId)?.data as any;
    assert.ok(v1Row?.deployment?.url, 'v1 version record retains deployment metadata');
    assert.ok(v2Row, 'v2 version record survives intact');
  } finally {
    await env.cleanup();
  }
});

test('deleteApp cancels in-progress initial build, revision build, and in-flight publish without recreating apps or leaving active host releases after ledger reopen', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'delete-race',
    deleteAccess: { grantImmediately: true, appName: 'Delete app race test' },
    capturePreviews: false,
    secret: 'delete-race-secret-min-32-bytes!!',
  });
  const owner = env.owner;
  const STOCKS = env.f.stockBundle.definition.module;
  let releaseGenerate = () => {};
  let releasePublish = () => {};
  try {
    // Seed one real user watchlist record so we prove user data stays intact after deleting apps.
    const seedRecord = await env.dwn.execute({
      operation: 'commit',
      module: STOCKS,
      path: 'watchlist',
      operationId: 'seed-user-watchlist-1',
      data: { name: 'Keep My Watchlist' },
    });
    assert.ok(seedRecord.committed);

    let holdGenerate = false;
    let generateEntered!: () => void;
    let generateEnteredPromise = new Promise<void>(resolve => {
      generateEntered = resolve;
    });
    let releaseGeneratePromise = new Promise<void>(resolve => {
      releaseGenerate = resolve;
    });
    let buildCounter = 0;

    const inference: InferenceProvider = {
      model: 'test-delete-race',
      models: testInferenceModels(),
      run: async () => {
        buildCounter += 1;
        return reply(
          JSON.stringify({
            name: `Delete Test App ${buildCounter}`,
            description: 'Testing deletion mid-flight.',
            dataSources: [],
            workflow: {
              outcome: 'View watchlist.',
              interactions: [
                { description: 'List watchlist.', uses: [{ module: STOCKS, path: 'watchlist', operation: 'read' }] },
              ],
            },
          }),
        );
      },
      generate: async () => {
        if (holdGenerate) {
          holdGenerate = false;
          generateEntered();
          await releaseGeneratePromise;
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
    };

    const activeReleases = new Map<string, { url: string; versionId: string }>();
    let holdPublish = false;
    let publishEntered!: () => void;
    const publishEnteredPromise = new Promise<void>(resolve => {
      publishEntered = resolve;
    });
    const releasePublishPromise = new Promise<void>(resolve => {
      releasePublish = resolve;
    });

    const publisher = {
      configured: true,
      publish: async (_owner: string, artifact: any) => {
        if (holdPublish) {
          holdPublish = false;
          publishEntered();
          await releasePublishPromise;
        }
        // Deliberately simulate a host upload that completed even if AbortSignal fired mid-flight
        const pub = {
          url: `https://${artifact.appId}.on.briand.app`,
          deploymentId: `dep-${artifact.versionId.slice(0, 8)}`,
          publishedAt: new Date().toISOString(),
        };
        activeReleases.set(artifact.appId, { url: pub.url, versionId: artifact.versionId });
        return pub;
      },
      unpublish: async (_owner: string, appId: string) => {
        activeReleases.delete(appId);
      },
    };

    const workspace = env.createWorkspace({ inference, publisher });
    workspace.start();

    // 1. Initial build (NO input.appId, publish: true) paused during code generation after building row appears
    holdGenerate = true;
    const initJob = workspace.submit(
      owner,
      'apps.build',
      { modules: [STOCKS], writeModules: [], publish: true },
      'del-init-build',
    );
    await generateEnteredPromise;

    const listedBuilding = (await workspace.apps(owner)).apps;
    assert.equal(listedBuilding.length, 1);
    const initAppId = listedBuilding[0]!.appId;
    await workspace.deleteApp(owner, initAppId);
    assert.equal((await workspace.apps(owner)).apps.length, 0);

    const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000) => {
      const deadline = performance.now() + timeoutMs;
      while (!predicate() && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    };

    // Release delayed generation -> cancelled build must NOT recreate app, write version, enqueue publish, or publish host release
    releaseGenerate();
    await waitUntil(() => env.ledger.get(owner, initJob.id).status === 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(env.ledger.get(owner, initJob.id).status, 'cancelled');
    assert.equal((await workspace.apps(owner)).apps.length, 0);
    assert.equal(
      (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion')).filter(r => r.data?.appId === initAppId)
        .length,
      0,
    );
    assert.equal(env.ledger.list(owner, { kind: 'apps.publish' }).length, 0);
    assert.equal(activeReleases.size, 0);

    // 2. Revision build paused during generation -> deleteApp cancels revision and removes app + versions cleanly
    const baseJob = workspace.submit(
      owner,
      'apps.build',
      { modules: [STOCKS], writeModules: [], publish: false },
      'del-rev-base',
    );
    await until(env.ledger, owner, baseJob.id, 'succeeded');
    const revAppId = (env.ledger.get(owner, baseJob.id).result as any).app.appId as string;

    generateEnteredPromise = new Promise<void>(resolve => {
      generateEntered = resolve;
    });
    releaseGeneratePromise = new Promise<void>(resolve => {
      releaseGenerate = resolve;
    });
    holdGenerate = true;
    const revJob = workspace.submit(
      owner,
      'apps.build',
      { appId: revAppId, modules: [STOCKS], writeModules: [], publish: true, request: 'Rev 2' },
      'del-rev-build',
    );
    await generateEnteredPromise;
    await workspace.deleteApp(owner, revAppId);
    releaseGenerate();
    await waitUntil(() => env.ledger.get(owner, revJob.id).status === 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(env.ledger.get(owner, revJob.id).status, 'cancelled');
    assert.equal((await workspace.apps(owner)).apps.filter(a => a.appId === revAppId).length, 0);
    assert.equal(
      (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion')).filter(r => r.data?.appId === revAppId)
        .length,
      0,
    );
    assert.equal(activeReleases.size, 0);

    // 3. In-flight publication paused inside publisher.publish -> deleteApp cancels publish, and late host upload is reconciled via unpublish()
    const pubBaseJob = workspace.submit(
      owner,
      'apps.build',
      { modules: [STOCKS], writeModules: [], publish: false },
      'del-pub-base',
    );
    await until(env.ledger, owner, pubBaseJob.id, 'succeeded');
    const pubBaseRes = env.ledger.get(owner, pubBaseJob.id).result as any;
    const pubAppId = pubBaseRes.app.appId as string;
    const pubVersionId = pubBaseRes.versionId as string;

    holdPublish = true;
    const pubJob = workspace.submit(
      owner,
      'apps.publish',
      { appId: pubAppId, versionId: pubVersionId },
      'del-pub-flight',
    );
    await publishEnteredPromise;
    await workspace.deleteApp(owner, pubAppId);
    releasePublish();
    await waitUntil(() => env.ledger.get(owner, pubJob.id).status === 'cancelled' && activeReleases.size === 0);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(env.ledger.get(owner, pubJob.id).status, 'cancelled');
    assert.equal((await workspace.apps(owner)).apps.filter(a => a.appId === pubAppId).length, 0);
    assert.equal(
      (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion')).filter(r => r.data?.appId === pubAppId)
        .length,
      0,
    );
    assert.equal(activeReleases.size, 0, 'Late in-flight host release must be unpublished immediately after Delete');

    // Underlying user data remains completely intact
    const userWatchlists = await workspace.capture.records(owner, STOCKS, 'watchlist');
    assert.equal(userWatchlists.length, 1);
    assert.equal(userWatchlists[0]!.data?.name, 'Keep My Watchlist');

    // Reopen job ledger from SQLite and verify all deleted-app jobs stay cancelled
    await env.reopenLedger();
    assert.equal(env.ledger.get(owner, initJob.id).status, 'cancelled');
    assert.equal(env.ledger.get(owner, revJob.id).status, 'cancelled');
    assert.equal(env.ledger.get(owner, pubJob.id).status, 'cancelled');
  } finally {
    releaseGenerate();
    releasePublish();
    await env.cleanup();
  }
});

test('lost acknowledgment AFTER real DWN commit at :app-ready and :published-app recovers cleanly without BACKGROUND_OPERATION_CONFLICT and enforces exact check sets & truthful publicationState', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let loseAppReadyAckOnce = true;
  let losePublishedAppAckOnce = true;
  let publisherCalls = 0;

  const env = await createMicroAppTestEnv({
    prefix: 'lost-ack',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'lost-ack-secret-min-32-bytes!!!!',
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      // Execute the REAL DWN commit FIRST, then simulate a lost reply before returning to coordinator!
      const result = await fallback(op, opts?.assertActive);
      if (
        op.operation === 'commit' &&
        op.module === APPS_PROTOCOL_URI &&
        op.path === 'app' &&
        op.operationId?.endsWith(':app-ready') &&
        loseAppReadyAckOnce
      ) {
        loseAppReadyAckOnce = false;
        throw new Error('Simulated lost reply after :app-ready commit');
      }
      if (
        op.operation === 'commit' &&
        op.module === APPS_PROTOCOL_URI &&
        op.path === 'app' &&
        op.operationId?.endsWith(':published-app') &&
        losePublishedAppAckOnce
      ) {
        losePublishedAppAckOnce = false;
        throw new Error('Simulated lost reply after :published-app commit');
      }
      return result;
    },
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        const built = await fallback(req);
        return {
          ...built,
          verification: {
            status: 'verified' as const,
            structuralPassed: true,
            requiredViews: [
              { id: 'desktop-overview', completed: true },
              { id: 'mobile-overview', completed: true },
              { id: 'connect-screen', completed: true },
            ],
            requestedCheckIds: [],
            executedCheckIds: [],
            passedCheckIds: [],
            failedChecks: [],
            timedOut: false,
          },
        };
      }
      return fallback(req);
    },
  });

  // Finding E1: exact set equality on requested/executed/passed checks
  assert.equal(
    hasCompleteAppVerification(
      {
        status: 'verified',
        structuralPassed: true,
        requiredViews: [
          { id: 'desktop-overview', completed: true },
          { id: 'mobile-overview', completed: true },
          { id: 'connect-screen', completed: true },
        ],
        requestedCheckIds: ['calendar'],
        executedCheckIds: ['calendar', 'save'],
        passedCheckIds: ['calendar'],
        failedChecks: [],
        timedOut: false,
      },
      ['calendar'],
      { requireWalletUi: true },
    ),
    false,
    'Extra unpassed executed check ID must fail exact-set verification gate',
  );

  // Finding E2a: succeeded build that explicitly set publicationRequested: false / publicationState: not_requested must NOT reconstruct pending
  const skippedJob = env.ledger.enqueue({
    ownerDid: env.owner,
    kind: 'apps.build',
    title: 'Skipped local check',
    input: { modules: [EVENTS], publish: true },
    idempotencyKey: 'e2a-not-requested',
  });
  const skippedLease = env.ledger.claim(30_000, ['apps.build']);
  assert.ok(skippedLease);
  env.ledger.complete(skippedLease!, {
    app: { appId: 'app-e2a-1', name: 'Test' },
    versionId: 'v-e2a-1',
    publicationRequested: false,
    publicationState: 'not_requested',
  });
  const loadedSkipped = env.ledger.get(env.owner, skippedJob.id);
  assert.equal((loadedSkipped.result as any).publicationState, 'not_requested');
  assert.equal((loadedSkipped.result as any).publicationRequested, false);
  assert.equal(loadedSkipped.progress?.publicationState, 'not_requested');

  const inference: InferenceProvider = {
    model: 'test-lost-ack',
    models: testInferenceModels(),
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Lost Ack Events',
          description: 'Tests post-commit lost ack recovery.',
          dataSources: [],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async () => reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Lost Ack' }))),
  };

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => {
      publisherCalls += 1;
      return {
        url: `https://${artifact.appId}.on.briand.app`,
        deploymentId: `dep-${publisherCalls}`,
        publishedAt: '2026-12-16T21:00:00.000Z',
      };
    },
  };

  const workspace = env.createWorkspace({ inference, publisher });
  try {
    workspace.start();
    const buildJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: true },
      'lost-ack-build-1',
    );
    await until(env.ledger, env.owner, buildJob.id, 'succeeded');
    assert.equal(loseAppReadyAckOnce, false, 'Lost ack after :app-ready commit must have been injected');
    const doneBuild = env.ledger.get(env.owner, buildJob.id);
    assert.equal(doneBuild.status, 'succeeded');
    assert.equal((doneBuild.result as any).verification?.status, 'verified');

    const pubJobs = env.ledger.list(env.owner, { kind: 'apps.publish' });
    assert.equal(pubJobs.length, 1);
    await until(env.ledger, env.owner, pubJobs[0]!.id, 'succeeded');
    assert.equal(losePublishedAppAckOnce, false, 'Lost ack after :published-app commit must have been injected');
    assert.equal(
      publisherCalls,
      1,
      'Retry after :published-app lost ack must reuse checkpointed publication and publish exactly once',
    );
    const donePub = env.ledger.get(env.owner, pubJobs[0]!.id);
    assert.equal(donePub.status, 'succeeded');
    assert.equal((donePub.result as any).app?.publishedVersion, (doneBuild.result as any).versionId);
  } finally {
    await env.cleanup();
  }
});

test('cancelling v2 publish with transient DWN read failure keeps live v1 online (#2), and resuming superseded v1 publish preserves v2 until deliberate rollback (#3)', async () => {
  let failAppQueryOnce = false;
  let failPublishedVersionOnceForJob: string | null = null;
  const env = await createMicroAppTestEnv({
    prefix: 'pub-lifecycle',
    capturePreviews: false,
    secret: 'pub-lifecycle-secret-min-32-bytes',
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      if (op.operation === 'query' && op.module === APPS_PROTOCOL_URI && op.path === 'app' && failAppQueryOnce) {
        failAppQueryOnce = false;
        throw new Error('Simulated transient DWN query failure');
      }
      if (
        op.operation === 'commit' &&
        op.module === APPS_PROTOCOL_URI &&
        op.path === 'appVersion' &&
        failPublishedVersionOnceForJob &&
        op.operationId === `${failPublishedVersionOnceForJob}:published-version`
      ) {
        failPublishedVersionOnceForJob = null;
        throw new Error('Simulated crash after host upload before DWN commit');
      }
      return fallback(op, opts?.assertActive);
    },
  });
  const owner = env.owner;
  const STOCKS = env.f.stockBundle.definition.module;

  let holdPutOnce = false;
  let putEntered!: () => void;
  const putEnteredPromise = new Promise<void>(resolve => {
    putEntered = resolve;
  });

  const mockR2 = createMockR2Publisher({
    path: join(env.f.dir, 'pub-lifecycle-r2.sqlite'),
    ownershipSecret: 'pub-lifecycle-r2-secret-min-32-ok',
    tombstoneOnDelete: true,
    onBeforePut: async (_slug, sig) => {
      if (!holdPutOnce) return;
      holdPutOnce = false;
      putEntered();
      await new Promise<void>((_resolve, reject) => {
        if (sig?.aborted) {
          reject(sig.reason ?? new Error('Aborted'));
          return;
        }
        sig?.addEventListener('abort', () => reject(sig.reason ?? new Error('Aborted')), { once: true });
      });
    },
  });

  let buildNum = 0;
  const inference: InferenceProvider = {
    model: 'test-pub-lifecycle',
    models: testInferenceModels(),
    run: async () => {
      buildNum += 1;
      return reply(
        JSON.stringify({
          name: `Lifecycle App V${buildNum}`,
          description: `Version ${buildNum}`,
          dataSources: [],
          workflow: {
            outcome: 'View watchlist.',
            interactions: [
              { description: 'List watchlist.', uses: [{ module: STOCKS, path: 'watchlist', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async () =>
      reply(
        JSON.stringify(
          minimalAppSource(STOCKS, 'watchlist', {
            heading: `Release V${buildNum}`,
            css: `main{padding:${10 + buildNum}px}`,
          }),
        ),
      ),
  };

  const workspace = env.createWorkspace({ inference, publisher: mockR2.publisher });
  try {
    workspace.start();

    // 1. Build & publish v1 cleanly
    const b1 = workspace.submit(
      owner,
      'apps.build',
      { modules: [STOCKS], writeModules: [], publish: false },
      'life-b1',
    );
    await until(env.ledger, owner, b1.id, 'succeeded');
    const appId = (env.ledger.get(owner, b1.id).result as any).app.appId as string;
    const v1Id = (env.ledger.get(owner, b1.id).result as any).versionId as string;

    const p1 = workspace.submit(owner, 'apps.publish', { appId, versionId: v1Id }, 'life-p1');
    await until(env.ledger, owner, p1.id, 'succeeded');
    const p1Pub = (env.ledger.get(owner, p1.id).result as any).publication as { url: string; deploymentId: string };
    const slug = new URL(p1Pub.url).hostname.split('.')[0]!;
    assert.equal(mockR2.releases.get(slug)?.versionId, v1Id);

    // 2. Build v2, pause v2 publish before host admission, click Cancel + inject transient DWN query error (#2):
    //    MUST produce ZERO host DELETEs and leave live v1 completely intact!
    const b2 = workspace.submit(
      owner,
      'apps.build',
      { appId, modules: [STOCKS], writeModules: [], publish: false, request: 'V2' },
      'life-b2',
    );
    await until(env.ledger, owner, b2.id, 'succeeded');
    const v2Id = (env.ledger.get(owner, b2.id).result as any).versionId as string;

    holdPutOnce = true;
    const p2Cancel = workspace.submit(owner, 'apps.publish', { appId, versionId: v2Id }, 'life-p2-cancel');
    await putEnteredPromise;
    failAppQueryOnce = true;
    env.runner.cancel(owner, p2Cancel.id);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(env.ledger.get(owner, p2Cancel.id).status, 'cancelled');
    assert.equal(
      mockR2.deleteCalls,
      0,
      'Ordinary cancellation with transient DWN error MUST NEVER trigger host DELETE',
    );
    assert.equal(mockR2.releases.get(slug)?.state, 'active');
    assert.equal(mockR2.releases.get(slug)?.versionId, v1Id);
    assert.equal(mockR2.releases.get(slug)?.deploymentId, p1Pub.deploymentId);
    failAppQueryOnce = false;

    // 3. Finding #3: Start a v1 republish that uploads to host then fails BEFORE DWN metadata write;
    //    then publish v2 to completion; then resume the old failed v1 job -> DWN MUST stay on v2 (matching host)!
    const oldV1Job = env.ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.publish',
      title: 'Publish V1 interrupted',
      input: { appId, versionId: v1Id },
      idempotencyKey: 'life-p1-interrupted',
      maxAttempts: 1,
    });
    failPublishedVersionOnceForJob = oldV1Job.id;
    env.runner.tick();
    await until(env.ledger, owner, oldV1Job.id, 'failed');

    const p2 = workspace.submit(owner, 'apps.publish', { appId, versionId: v2Id }, 'life-p2-live');
    await until(env.ledger, owner, p2.id, 'succeeded');
    assert.equal(mockR2.releases.get(slug)?.versionId, v2Id);
    const appAfterV2 = (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app')).find(
      r => r.data?.appId === appId,
    )?.data as any;
    assert.equal(appAfterV2.publishedVersion, v2Id);

    // Resume old failed v1 job -> succeeds, preserves v1 historical version receipt, does NOT move DWN back to v1!
    env.ledger.resume(owner, oldV1Job.id);
    env.runner.tick();
    await until(env.ledger, owner, oldV1Job.id, 'succeeded');
    const appAfterOldResume = (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app')).find(
      r => r.data?.appId === appId,
    )?.data as any;
    assert.equal(mockR2.releases.get(slug)?.versionId, v2Id, 'Host stays on v2');
    assert.equal(
      appAfterOldResume.publishedVersion,
      v2Id,
      'Resuming superseded v1 publish MUST NOT regress DWN publishedVersion back to v1',
    );

    // 4. Deliberate rollback as a NEW publish job for v1 -> BOTH host and DWN move cleanly to v1!
    const rollbackJob = workspace.submit(owner, 'apps.publish', { appId, versionId: v1Id }, 'life-p1-rollback');
    await until(env.ledger, owner, rollbackJob.id, 'succeeded');
    const appAfterRollback = (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app')).find(
      r => r.data?.appId === appId,
    )?.data as any;
    assert.equal(mockR2.releases.get(slug)?.versionId, v1Id, 'Deliberate rollback updates host to v1');
    assert.equal(appAfterRollback.publishedVersion, v1Id, 'Deliberate rollback updates DWN publishedVersion to v1');
  } finally {
    mockR2.close();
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
    secret: 'step8-cors-direct-secret-32-bytes-minimum',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => ({
      body: JSON.stringify({ ok: true, items: ['a', 'b'] }),
      contentType: 'application/json',
      corsDirect: true,
    }),
  });

  let plannerMayWriteBelongings = false;
  const inference: InferenceProvider = {
    model: 'test-step8',
    models: testInferenceModels(),
    run: async input => {
      const parsedModules = input.messages
        .map(m => {
          try {
            return JSON.parse(m.content);
          } catch {
            return {};
          }
        })
        .flatMap(obj => (Array.isArray(obj.modules) ? obj.modules : []));
      const belongingsSpec = parsedModules.find((m: any) => m.module === BELONGINGS);
      plannerMayWriteBelongings = Boolean(belongingsSpec?.mayRequestWrite);
      return reply(
        JSON.stringify({
          name: 'Device Inventory',
          description: 'Manage belongings and devices.',
          dataSources: [
            {
              id: 'specs',
              label: 'Specs',
              purpose: 'Look up public hardware specs',
              url: 'https://specs.example.org/v1/list',
              format: 'json',
            },
          ],
          workflow: {
            outcome: 'Track devices under belongings and remove retired ones.',
            interactions: [
              {
                description: 'Create and list belongings items.',
                uses: [
                  { module: BELONGINGS, path: 'item', operation: 'read' },
                  { module: BELONGINGS, path: 'item', operation: 'create' },
                ],
              },
              {
                description: 'List and delete device details under each belonging.',
                uses: [
                  { module: DEVICES, path: 'item/device', operation: 'read' },
                  { module: DEVICES, path: 'item/device', operation: 'delete' },
                ],
              },
            ],
          },
        }),
      );
    },
    generate: async () =>
      reply(
        JSON.stringify({
          tsx: `import React from 'react';
        import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
        import { AppStore, useDataSource, useFileMedia } from './runtime';
        export default function App() {
          const conn = useEnboxConnection();
          const app = useFeature(AppStore);
          const itemsCol = app.collection('${BELONGINGS}', 'item');
          const items = useStore(itemsCol);
          const firstCtx = items.records[0]?.record.contextId;
          const devCol = firstCtx ? app.collection('${DEVICES}', 'item/device').within(firstCtx) : null;
          const devs = useStore(devCol, { fallback: { status: 'idle', records: [], hasMore: false, current: false, isLoadingMore: false } });
          const photo = useFileMedia(items.records[0]?.value.photos?.[0]);
          const specs = useDataSource('specs');
          if (!conn.isConnected) return <main><button onClick={() => void conn.connect()}>Connect</button></main>;
          return <main>
            <button onClick={() => void itemsCol.create.run({ name: 'Laptop', state: 'owned' })}>Add item</button>
            {devs.records.map(d => <button key={d.record.id} onClick={() => void devCol?.delete.run(d.record.id)}>Remove</button>)}
            {photo.url && photo.isInlineImage ? <img src={photo.url} alt={photo.filename} /> : null}
            <span>{String(Boolean(specs.data))}</span>
          </main>;
        }`,
          css: 'main{padding:16px}',
        }),
      ),
  };

  const workspace = env.createWorkspace({
    inference,
    dataSources: corsSources,
    dataSourceUrl: 'https://api.example.com/api/app-data',
  });
  try {
    workspace.start();
    // Pass writeModules: [DEVICES] (child only) — Topic 10 automatically keeps required parent BELONGINGS writable too!
    const job = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [BELONGINGS, DEVICES], writeModules: [DEVICES], publish: false },
      'step8-features-1',
    );
    await until(env.ledger, env.owner, job.id, 'succeeded');
    assert.equal(
      plannerMayWriteBelongings,
      true,
      'Required cross-module parent must stay write-eligible when child is writable',
    );

    const result = env.ledger.get(env.owner, job.id).result as { app: PersonalApp; versionId: string };
    const manifest = result.app.manifest;
    const belongingsBinding = manifest.bindings.find(b => b.module === BELONGINGS);
    const devicesBinding = manifest.bindings.find(b => b.module === DEVICES);
    const filesBinding = manifest.bindings.find(b => b.module === FILES_URI);

    assert.deepEqual(belongingsBinding?.permissions, ['read', 'write']);
    assert.deepEqual(devicesBinding?.permissions, ['read', 'delete']);
    assert.ok(filesBinding, 'files/v1 must auto-attach when selected module links files/photos/manuals');
    assert.deepEqual(filesBinding?.permissions, ['read']);
    assert.deepEqual(filesBinding?.paths, ['file', 'file/content']);
    assert.equal(manifest.dataSources[0]?.corsDirect, true);
    assert.equal(
      manifest.services,
      undefined,
      'CORS-direct sources must omit Briand proxy services for zero server dependency',
    );
  } finally {
    await env.cleanup();
  }
});

test('pre-PR-#38 12-file stored app artifact (icon.svg + icon-192.png) reopens cleanly for preview and republish', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'legacy-12file-publish',
    secret: 'legacy-12file-publish-secret-32-bytes!',
  });
  const STOCKS_URI = env.f.stockBundle.definition.module;
  const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

  let publishedArtifact: { files: Array<{ path: string }>; digest: string; versionId: string } | undefined;
  const workspace = env.createWorkspace({
    publisher: {
      configured: true,
      publish: async (_owner, artifact) => {
        publishedArtifact = artifact;
        return {
          url: `https://${artifact.appId}.apps.example`,
          deploymentId: 'dep-legacy-12file',
          publishedAt: new Date().toISOString(),
        };
      },
    },
  });
  try {
    workspace.start();
    const appId = 'app-legacy-12file';
    const versionId = `v-${'c'.repeat(40)}`;
    const manifest: PersonalApp['manifest'] = {
      schemaVersion: 1,
      appId,
      name: 'Legacy Watchlist',
      description: 'Pre-PR-#38 production artifact.',
      runtimeVersion: 1,
      bindings: [
        {
          module: STOCKS_URI,
          fingerprint: 'fp-legacy',
          paths: ['watchlist'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    };
    const fileEntries: Array<[string, Buffer]> = [
      ['index.html', Buffer.from('<!doctype html><html><body>legacy</body></html>')],
      ['host.js', Buffer.from('console.log("host");')],
      ['app.js', Buffer.from('console.log("app");')],
      ['validator.js', Buffer.from('console.log("validator");')],
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['modules.json', Buffer.from('[]')],
      ['fixtures.json', Buffer.from('{}')],
      ['styles.css', Buffer.from('body{margin:0}')],
      ['icon.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
      ['icon-192.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02])],
      ['sw.js', Buffer.from('self.addEventListener("fetch",()=>{});')],
      ['_headers', Buffer.from('/*\n  Referrer-Policy: strict-origin\n')],
    ];
    const files = fileEntries.map(([path, buf]) => ({
      path,
      sha256: sha(buf),
      size: buf.length,
      data: buf.toString('base64'),
    }));
    const digest = sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));
    const legacyDir = join(env.f.dir, 'legacy-12file-publish-artifacts', appId, versionId);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, 'artifact.json'), JSON.stringify({ appId, versionId, digest, files }), 'utf8');

    const now = new Date().toISOString();
    const appRecord: PersonalApp = {
      schemaVersion: 1,
      appId,
      name: manifest.name,
      description: manifest.description,
      status: 'preview',
      currentVersion: versionId,
      manifest,
      createdAt: now,
      updatedAt: now,
    };
    const versionRecord: PersonalAppVersion = {
      schemaVersion: 1,
      appId,
      versionId,
      manifest,
      source: { tsx: 'export default function App(){return null;}', css: '' },
      artifactDigest: digest,
      createdAt: now,
    };
    await workspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'app',
      appId,
      appRecord as unknown as Record<string, unknown>,
      'seed-legacy-app',
    );
    await workspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${appId}:${versionId}`,
      versionRecord as unknown as Record<string, unknown>,
      'seed-legacy-ver',
    );

    // 1. Preview / artifact reader opens the 12-file artifact cleanly with exact digest.
    const opened = await workspace.microapps.artifact(env.owner, appId, versionId);
    assert.equal(opened.files.length, 12);
    assert.equal(opened.digest, digest);
    assert.ok(opened.files.some(file => file.path === 'icon-192.png'));

    // 2. Publishing / republishing succeeds and delivers all 12 files intact to the host publisher.
    const pubJob = workspace.submit(env.owner, 'apps.publish', { appId, versionId }, 'republish-legacy-12file');
    await until(env.ledger, env.owner, pubJob.id, 'succeeded');
    assert.equal(publishedArtifact?.files.length, 12);
    assert.equal(publishedArtifact?.digest, digest);
    assert.ok(publishedArtifact?.files.some(file => file.path === 'icon-192.png'));
  } finally {
    await env.cleanup();
  }
});

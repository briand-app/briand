import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { executeConnectApproval } from '@enbox/agent';
import { normalizeModuleRequests } from '@enbox/auth';
import { findModule, moduleDirectory } from '@briand/shared/module-directory';
import { describeServicePurpose, PUBLIC_KEYLESS_SERVICES } from '@briand/shared/public-services';
import { protocolPaths } from '@briand/shared/record-schema';
import {
  internalWorkspaceBundle,
  APP_CACHE_PROTOCOL_URI,
  APPS_PROTOCOL_URI,
  BACKGROUND_CONTEXT_ID,
  PersonalAppsProtocol,
  WorkspaceProtocol,
} from '@briand/shared/workspace-protocol';
import { AppCacheProtocol } from '@briand/shared/briand-protocol';
import { SessionProtocol } from '@briand/shared/session-protocol';
import { AttachmentProtocol } from '@briand/shared/attachment-protocol';
import { createBackgroundRouter } from './background-routes.js';
import type { InferenceAuth } from './inference-auth.js';
import { DelegatedDwnSessionPool } from './mcp/delegated-dwn-store.js';
import { createDefaultLocalConnectorEntry } from './mcp/mcp-server.js';
import { R2AppPublisher } from './r2-app-publisher.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner, JobExecutionError, type JobExecutionContext } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { WorkerSandboxManager } from './worker-sandbox.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import type { InferenceProvider, InferenceResult } from './inference.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { hasCompleteAppVerification, type AppArtifact, type AppBuildPackage } from '@briand/shared/app-artifacts';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { AppDataSources } from './app-data-sources.js';
import { sourceArchiveZip } from './zip-archive.js';
import { MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import {
  APP_GENERATION_INSTRUCTIONS,
  APP_REPAIR_INSTRUCTIONS,
  buildAppGenerationInstructions,
  buildAppRepairInstructions,
  MicroAppService,
  parseAppSource,
  validateAppBuild,
} from './microapp-service.js';
import { resolveAppModelVariants } from '@briand/shared/app-model-variants';
import {
  appGenerationPrompt,
  appPathCapabilities,
  appPlanningMessages,
  detectAppPromptCapabilities,
  planningModule,
  sanitizeAppQuestions,
  validateAppWorkflow,
} from './microapp-planning.js';
import {
  appBindingPaths,
  appModuleParentOptions,
  reachableAppPaths,
  type PersonalApp,
} from '@briand/shared/personal-apps';

const reply = (content: string): InferenceResult => ({
  content,
  model: 'test-app-builder',
  reasoningDetails: [],
  usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
  durationMs: 10,
  subagents: [],
  generationIds: [],
  finishReason: 'stop',
  toolRuns: [],
  actions: [],
});
const parsePlanningPayload = (messages: ReadonlyArray<{ content: string }>) => {
  const parts = messages.map(m => JSON.parse(m.content));
  const last = parts.at(-1) ?? {};
  return {
    modules: parts.flatMap(part => part.modules ?? []),
    clarifications: parts.flatMap(part => (part.clarification !== undefined ? [part.clarification] : [])),
    previousApp: parts.find(part => part.previousApp !== undefined)?.previousApp,
    repairDiagnostics: parts.find(part => part.repairDiagnostics !== undefined)?.repairDiagnostics,
    request: last.request,
    interactive: last.interactive,
  };
};
async function until(ledger: BackgroundJobLedger, owner: string, id: string, status: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (ledger.get(owner, id).status !== status) {
    const job = ledger.get(owner, id);
    if (job.status === 'failed' || (job.status.startsWith('waiting_') && status !== job.status))
      assert.fail(JSON.stringify(job));
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${status}: ${JSON.stringify(job)}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('a generated source package is read from fenced blocks or JSON, with stray fences removed', () => {
  const tsx = "import { useState } from 'react';\nexport default function App() { return <p>{`a ${1}`}</p>; }";
  const css = '.a { color: red; }';
  // The JSON object the builder asks for, alone or in a json fence.
  assert.deepEqual(parseAppSource(JSON.stringify({ tsx, css })), { tsx, css });
  // Two fenced blocks are read as well, with words around them ignored.
  assert.deepEqual(parseAppSource('Here it is.\n```tsx\n' + tsx + '\n```\n\n```css\n' + css + '\n```\nDone.'), {
    tsx,
    css,
  });
  assert.deepEqual(parseAppSource('```json\n' + JSON.stringify({ tsx, css }) + '\n```'), { tsx, css });
  // A model sometimes fences the code inside the JSON strings; left in, the fence breaks every template literal.
  assert.deepEqual(
    parseAppSource(JSON.stringify({ tsx: '```tsx\n' + tsx + '\n```', css: '```css\n' + css + '\n```' })),
    { tsx, css },
  );
  // Incomplete or empty packages are not source.
  assert.equal(parseAppSource('```tsx\n' + tsx), undefined);
  assert.equal(parseAppSource('```tsx\n' + tsx + '\n```'), undefined);
  assert.equal(parseAppSource('{"tsx": "   ", "css": ""}'), undefined);
  assert.equal(parseAppSource('I could not build this app.'), undefined);
  // The specification echoed back has no source in it.
  assert.equal(
    parseAppSource('{"request":"","clarifications":[],"workflow":{"outcome":"x","interactions":[]}}'),
    undefined,
  );
  assert.equal(parseAppSource('```tsx\n' + 'x'.repeat(128_001) + '\n```\n```css\n\n```'), undefined);
});

test('generation instructions teach full-viewport standalone dapp craft without naming specific demo apps', () => {
  assert.doesNotMatch(APP_GENERATION_INSTRUCTIONS, /\b(?:notesd|dnoted)\b/i);
  assert.doesNotMatch(APP_GENERATION_INSTRUCTIONS, /runtime header already spans/i);
  assert.match(APP_GENERATION_INSTRUCTIONS, /100dvh/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /data-theme="dark"/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\boneOf\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\buseEnboxConnection\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /React DOM/i);
  assert.match(APP_GENERATION_INSTRUCTIONS, /@enbox\/react/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\.\/runtime/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\brecharts\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\{"tsx":/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /user best practices for UX and UI/i);
  assert.match(APP_GENERATION_INSTRUCTIONS, /progressive disclosure/i);
  assert.match(APP_GENERATION_INSTRUCTIONS, /focus-visible/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /390×844/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /preview screenshots/i);
  assert.match(APP_REPAIR_INSTRUCTIONS, /user best practices for UX and UI/i);
});

test('generation and repair instructions expose normal web APIs, leaflet, lucide-react, and curated keyless services while banning script execution primitives and API-key map tiles', () => {
  assert.match(APP_GENERATION_INSTRUCTIONS, /\bleaflet\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\blucide-react\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\bfetch\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\blocalStorage\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /server\.arcgisonline\.com/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /tile\.openstreetmap\.fr\/hot/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /NEVER use CARTO/i);
  assert.match(APP_GENERATION_INSTRUCTIONS, /geocode\.arcgis\.com/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /forStorage=false/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /attemptedRef/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /Stored coordinates FIRST[\s\S]*agentGuidance/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /module metadata\/agentGuidance/);
  for (const id of ['places', 'events', 'trips']) {
    assert.match(
      findModule(id)!.bundle.definition.metadata?.agentGuidance ?? '',
      /https:\/\/enbox\.id\/modules\/places\/v1/,
    );
  }
  assert.match(APP_GENERATION_INSTRUCTIONS, /photon\.komoot\.io/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /api\.open-meteo\.com/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\bdangerouslySetInnerHTML\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /<script>/);
  assert.match(APP_REPAIR_INSTRUCTIONS, /\bleaflet\b/);
  assert.match(APP_REPAIR_INSTRUCTIONS, /basemaps\.cartocdn\.com/);
  assert.match(APP_REPAIR_INSTRUCTIONS, /forStorage=false/);
  assert.match(APP_REPAIR_INSTRUCTIONS, /headless browser runtime verification/i);
  assert.match(APP_REPAIR_INSTRUCTIONS, /\[VISUAL_CONTRAST\]/);
  assert.match(APP_REPAIR_INSTRUCTIONS, /\bfetch\(\)/);
  assert.match(APP_REPAIR_INSTRUCTIONS, /<script>/);

  const mapServices = PUBLIC_KEYLESS_SERVICES.filter(entry => entry.category === 'maps');
  assert.ok(mapServices.some(entry => entry.id === 'esri-topo-tiles' && entry.url.includes('{z}/{y}/{x}')));
  assert.ok(mapServices.some(entry => entry.id === 'osm-hot-tiles' && entry.url.includes('tile.openstreetmap.fr/hot')));
  const geocodeServices = PUBLIC_KEYLESS_SERVICES.filter(entry => entry.category === 'geocoding');
  assert.ok(geocodeServices.some(entry => entry.id === 'arcgis-geocode' && entry.url.includes('forStorage=false')));
  assert.ok(geocodeServices.some(entry => entry.id === 'photon-geocode'));
  assert.ok(!PUBLIC_KEYLESS_SERVICES.some(entry => entry.url.includes('basemaps.cartocdn.com')));
  assert.ok(!PUBLIC_KEYLESS_SERVICES.some(entry => entry.url.includes('tile.openstreetmap.org')));
  assert.match(
    describeServicePurpose(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    ),
    /basemap tiles/i,
  );
  assert.match(describeServicePurpose('https://a.tile.openstreetmap.fr/hot/10/280/425.png'), /basemap tiles/i);
  assert.match(describeServicePurpose('https://tile.openstreetmap.org/10/280/425.png'), /basemap tiles/i);
  assert.match(
    describeServicePurpose(
      'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&forStorage=false',
    ),
    /map coordinates/i,
  );
});

test('a module selection is sufficient to build an app and a blank revision preserves its purpose', () => {
  const module = findModule('tasks')!.bundle.definition.module;
  const input = { modules: [module] };
  const create = validateAppBuild(input);
  assert.equal(create.request, '', 'Module-only creation leaves the product decision to the planner.');
  assert.deepEqual(validateAppBuild({ ...input, request: '  ' }), create);
  assert.equal(create.writeModules, undefined);
  assert.deepEqual(validateAppBuild({ ...input, writeModules: [] }).writeModules, []);
  assert.equal(create.publish, false);
  assert.match(validateAppBuild({ ...input, appId: 'app-existing123' }).request, /preserve its existing features/i);
  assert.throws(() => validateAppBuild({ modules: [] }), /at least one/);
  const many = Array.from({ length: 100 }, (_, i) => 'https://modules.example/' + i);
  assert.deepEqual(validateAppBuild({ modules: [...many, many[0]], writeModules: many }).modules, many);
  assert.throws(() => validateAppBuild({ ...input, request: 1 }), /description/);
  assert.throws(() => validateAppBuild({ ...input, request: 'a'.repeat(4001) }), /4,000/);
  assert.equal(validateAppBuild({ ...input, modelVariant: 'hydrogen-inkling' }).modelVariant, 'hydrogen-inkling');
  assert.throws(() => validateAppBuild({ ...input, modelVariant: 'anthropic/claude-fable-5.2' }), /variant/i);
});

test('workflow verification accepts useful read interactions and confines planned actions to supported paths and permissions', () => {
  const projections = ['tasks', 'stock-watchlists'].map((id, i) => {
    const item = findModule(id)!;
    return planningModule(
      item,
      {
        module: item.bundle.definition.module,
        paths: appBindingPaths(item.bundle),
        fingerprint: '',
        permissions: ['read'],
      },
      i === 0,
    );
  });
  const [tasks, stocks] = projections;
  assert.match(tasks.paths.find(item => item.path === 'task')!.fields.state, /done/);
  assert.match(tasks.paths.find(item => item.path === 'task')!.fields.dueOn, /date/);
  const stock = stocks.paths.find(item => item.path === 'watchlist/stock')!;
  assert.equal(stock.parentPath, 'watchlist');
  assert.match(stock.fields.symbol, /string/);
  const focus = { module: tasks.module, path: 'task', operation: 'update' };
  const watch = { module: stocks.module, path: stock.path, operation: 'read' };
  const plan = (uses: Array<typeof focus>) => ({
    outcome: 'Finish the highest-priority research task.',
    interactions: [
      {
        description:
          'Order open tasks by priority, show watchlisted stocks alongside them, and complete the selected task.',
        uses,
      },
    ],
  });
  assert.deepEqual(validateAppWorkflow(plan([focus, watch]), projections), plan([focus, watch]));
  const detailed = plan([focus, watch]);
  detailed.interactions[0].description = detailed.interactions[0].description.repeat(8);
  assert.deepEqual(validateAppWorkflow(detailed, projections), detailed);
  detailed.interactions[0].description = 'a'.repeat(2001);
  assert.throws(() => validateAppWorkflow(detailed, projections), /2,000 characters.*interaction 1/);
  assert.throws(() => validateAppWorkflow(plan([focus, { ...watch, operation: 'create' }]), projections), /Only read/);
  assert.throws(
    () => validateAppWorkflow(plan([focus, { ...watch, path: 'invented' }]), projections),
    /exact selected/,
  );
  assert.throws(() => validateAppWorkflow(plan([focus]), projections), /each selected module/);
  const overloaded = plan([focus, watch]);
  overloaded.interactions = Array(4).fill(overloaded.interactions[0]);
  assert.throws(() => validateAppWorkflow(overloaded, projections, 3), /at most 3/);
  const frozen = projections.map(module => ({
    ...module,
    paths: module.paths.map(path => ({ ...path, immutable: true })),
  }));
  assert.throws(() => validateAppWorkflow(plan([focus, watch]), frozen), /immutable/);
});

test('a build requires selected, readable parent modules and exposes their actual paths to planning and generation', async () => {
  const [belongings, warranties, tasks] = ['belongings', 'warranties', 'tasks'].map(id => findModule(id)!);
  const belongingsUri = belongings.bundle.definition.module;
  const warrantiesUri = warranties.bundle.definition.module;
  const directory = [warranties, belongings, tasks];
  assert.deepEqual(
    appModuleParentOptions(
      warranties.bundle,
      directory.map(item => item.bundle),
    ),
    [[belongingsUri]],
  );
  assert.deepEqual(reachableAppPaths(tasks.bundle, [tasks.bundle]), ['task', 'task/checklistItem', 'state']);
  let planned = 0,
    generated = 0;
  const inference: InferenceProvider = {
    model: 'parent-test',
    async run(input) {
      planned++;
      const payload = JSON.parse(input.messages[0].content);
      const paths = payload.modules.find((item: { module: string }) => item.module === warrantiesUri).paths;
      assert.equal(paths[0].parentModule, belongingsUri);
      assert.equal(paths[0].parentPath, 'item');
      assert.equal(paths[1].parentModule, warrantiesUri);
      assert.equal(paths[1].parentPath, 'item/warranty');
      return reply(
        JSON.stringify({
          name: 'Warranty Tracker',
          description: 'Choose an item and review its warranty coverage.',
          dataSources: [],
          workflow: {
            outcome: 'Check warranty coverage on owned belongings.',
            interactions: [
              {
                description: 'Choose an item and review its warranty.',
                uses: [
                  { module: belongingsUri, path: 'item', operation: 'read' },
                  { module: warrantiesUri, path: 'item/warranty', operation: 'read' },
                ],
              },
            ],
          },
        }),
      );
    },
    async generate(input) {
      generated++;
      const payload = JSON.parse(input.prompt);
      const warranty = payload.modules.find((item: { uri: string }) => item.uri === warrantiesUri).paths[0];
      assert.equal(warranty.parentModule, belongingsUri);
      assert.equal(warranty.parentPath, 'item');
      assert.deepEqual(warranty.operations, ['read']);
      throw new Error('Reached source generation');
    },
  };
  const service = new MicroAppService({
    inference,
    capture: { directory: async () => directory, records: async () => [], upsertModule: async () => {} },
  } as unknown as BackgroundWorkspace);
  const context = {
    lease: { ownerDid: 'did:example:owner', job: { id: 'job-parent-test', createdAt: new Date().toISOString() } },
    signal: new AbortController().signal,
    assertActive() {},
    checkpoint() {},
  } as unknown as JobExecutionContext;
  await assert.rejects(service.build({ modules: [warrantiesUri] }, context), /Select Belongings alongside Warranties/);
  assert.equal(planned, 0);
  await assert.rejects(
    service.build({ modules: [warrantiesUri, belongingsUri] }, context),
    /Reached source generation/,
  );
  assert.equal(planned, 1);
  assert.equal(generated, 1);
});

test('a path with required DWN tags can update existing records but cannot plan an unsupported create', () => {
  const item = structuredClone(findModule('goals')!);
  const uri = item.bundle.definition.module;
  item.bundle.definition.structure.goal.$tags = { $requiredTags: ['kind'], kind: { type: 'string' } };
  const module = planningModule(item, { module: uri, paths: ['goal'], fingerprint: '', permissions: ['read'] }, true);
  assert.deepEqual(module.paths[0].operations, ['read', 'update', 'delete']);
  const plan = (operation: string) => ({
    outcome: 'Maintain a goal.',
    interactions: [{ description: 'Set its target.', uses: [{ module: uri, path: 'goal', operation }] }],
  });
  assert.deepEqual(validateAppWorkflow(plan('update'), [module]), plan('update'));
  assert.throws(() => validateAppWorkflow(plan('create'), [module]), /supports read, update, delete/);
});

test('the whole directory reaches planning and generation within their text budgets', () => {
  const directory = moduleDirectory();
  const available = directory.map(item => item.bundle);
  const specs = directory.flatMap(item => {
    const paths = reachableAppPaths(item.bundle, available);
    return paths.length
      ? [
          planningModule(
            item,
            { module: item.bundle.definition.module, paths, fingerprint: 'known', permissions: ['read', 'write'] },
            true,
          ),
        ]
      : [];
  });
  const messages = appPlanningMessages({ modules: specs, request: '', clarifications: [] });
  assert.ok(messages.length <= 40);
  assert.ok(messages.every(message => message.content.length <= 32_000));
  assert.ok(messages.reduce((sum, message) => sum + message.content.length, 0) <= 64_000);
  assert.deepEqual(
    messages.flatMap(message => JSON.parse(message.content).modules ?? []).map(spec => spec.module),
    specs.map(spec => spec.module),
  );
  const uses = specs.map(spec => ({
    module: spec.module,
    path: spec.paths[0].path,
    operation: spec.label === 'Goals' ? 'update' : 'read',
  }));
  const workflow = validateAppWorkflow(
    {
      outcome: 'Organize saved work.',
      interactions: [{ description: 'Review each collection and update a goal.', uses }],
    },
    specs,
  );
  const columns = specs.map(spec => {
    const bundle = available.find(candidate => candidate.definition.module === spec.module)!;
    return {
      uri: spec.module,
      label: spec.label,
      paths: protocolPaths(bundle)
        .filter(path => spec.paths.some(record => record.path === path.path))
        .map(path => ({
          ...appPathCapabilities(bundle, path, true),
          schema: path.schema,
        })),
    };
  });
  const prompt = appGenerationPrompt({ workflow, modules: columns });
  assert.ok(Buffer.byteLength(JSON.stringify({ currentUserIntent: null, contentToClassify: prompt })) <= 262_144);
  const generated = JSON.parse(prompt);
  assert.deepEqual(
    generated.modules.map((spec: { uri: string }) => spec.uri),
    specs.map(spec => spec.module),
  );
  assert.deepEqual(
    generated.modules.find((spec: { label: string }) => spec.label === 'Goals').paths[0].schema,
    columns.find(spec => spec.label === 'Goals')!.paths[0].schema,
  );
  const stocks = generated.modules.find((spec: { label: string }) => spec.label === 'Stock Watchlists');
  assert.ok(stocks.paths.find((path: { path: string }) => path.path === 'watchlist/stock').exampleRecord.data.symbol);
});

test('five module schemas and long clarification history reach planning without dropping the request', () => {
  const modules = ['media-library', 'tasks', 'income', 'contacts', 'credentials'].map(id => {
    const item = findModule(id)!;
    return planningModule(
      item,
      {
        module: item.bundle.definition.module,
        paths: appBindingPaths(item.bundle),
        fingerprint: '',
        permissions: ['read'],
      },
      false,
    );
  });
  const clarifications = Array.from({ length: 10 }, (_, i) => String(i).repeat(2000));
  const request = 'Make the next task actionable. '.repeat(100);
  const messages = appPlanningMessages({ modules, request, clarifications });
  assert.ok(messages.length > 1);
  assert.ok(messages.every(message => message.content.length <= 32_000));
  assert.deepEqual(
    messages.map(message => JSON.parse(message.content)).flatMap(part => part.modules ?? []),
    modules.map(module => JSON.parse(JSON.stringify(module))),
  );
  assert.deepEqual(
    messages.map(message => JSON.parse(message.content)).flatMap(part => part.clarification ?? []),
    clarifications,
  );
  assert.equal(JSON.parse(messages.at(-1)!.content).request, request);
});

test('the agent builds and publishes from schemas, keeps private values out of artifacts, and resumes a necessary app question', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const STOCKS_PROTOCOL_URI = f.stockBundle.definition.module;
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
  const dwn = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'apps-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'apps-jobs.sqlite'),
    secret: 'app-service-test-secret-minimum-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'builds'), useBwrap: false }),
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
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      assert.equal(owner, f.owner.did.uri);
      return dwn.execute(op, options?.assertActive);
    },
    appArtifact: async (
      _owner: string,
      request:
        | { operation: 'build'; package: AppBuildPackage }
        | { operation: 'read'; appId: string; versionId: string },
    ) =>
      request.operation === 'build'
        ? artifacts.build(request.package)
        : artifacts.read(request.appId, request.versionId),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'test-app-connector-account-key-at-least-32-bytes' });
  const grants = issuer.connectController;
  const owner = f.owner.did.uri;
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
  const workspace = new BackgroundWorkspace(coordinator, {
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
    const list = await dwn.execute({
      operation: 'commit',
      module: STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'private-list',
      data: { name: 'My research' },
    });
    assert.ok(list.recordId);
    await dwn.execute({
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
    const build = ledger.get(owner, String(submitted.jobId));
    assert.equal(build.appContext, undefined, 'A connector cannot attach its work to a private site conversation.');
    await until(ledger, owner, build.id, 'waiting_permission');
    assert.deepEqual((ledger.get(owner, build.id).result as any).permissionRequest, {
      modules: [STOCKS_PROTOCOL_URI],
      access: 'read',
      connectorName: creator.displayName,
    });
    await workspace.authorizeJob(owner, build.id, [STOCKS_PROTOCOL_URI], 'read');
    await until(ledger, f.owner.did.uri, build.id, 'succeeded');
    const app = (ledger.get(f.owner.did.uri, build.id).result as any).app;
    const publication = ledger.list(f.owner.did.uri).find(job => job.kind === 'apps.publish')!;
    assert.ok(publication);
    const queued = await mcp.callTool('job_status', { jobId: build.id });
    assert.equal(queued.committed, false);
    assert.ok(['queued', 'running'].includes(String(queued.status)));
    assert.equal(new URL(String(queued.previewUrl)).searchParams.get('app'), app.appId);
    assert.equal(queued.publishedUrl, undefined);
    publishNow();
    await until(ledger, f.owner.did.uri, publication.id, 'succeeded');
    const originResult = ledger.get(f.owner.did.uri, build.id);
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
    const pubTraces = await workspace.capture.records(f.owner.did.uri, APPS_PROTOCOL_URI, 'trace');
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
    const artifact = await artifacts.read(app.appId, app.currentVersion);
    assert.equal(
      artifact.files.some(file => Buffer.from(file.data, 'base64').includes(Buffer.from('PRIVATE_RECORD_CANARY'))),
      false,
    );
    const versions = await workspace.microapps.versions(f.owner.did.uri, app.appId);
    assert.equal(versions.length, 1);
    assert.equal(sourceArchiveZip(versions[0].sourceArchive).readUInt32LE(0), 0x04034b50);
    assert.equal((await workspace.apps(f.owner.did.uri)).apps[0].status, 'published');
    await f.approveModule(internalWorkspaceBundle(APP_CACHE_PROTOCOL_URI)!, true);
    const refresh = workspace.submit(f.owner.did.uri, 'apps.refresh', { appId: app.appId }, 'refresh-public-source');
    await until(ledger, f.owner.did.uri, refresh.id, 'succeeded');
    const cached = await workspace.capture.records(f.owner.did.uri, APP_CACHE_PROTOCOL_URI, 'cache');
    assert.equal(cached.length, 1);
    assert.deepEqual(cached[0].data.data, { items: [{ title: 'Public release' }] });
    assert.equal(cached[0].data.appId, app.appId);
    assert.equal(app.manifest.cache.path, 'cache');
    const remoteCache = await f.ownerEnbox.dwn.records.read({ filter: { recordId: cached[0].id } });
    assert.ok(remoteCache.record?.encryption);
    const context = { module: TASKS_PROTOCOL_URI, messageId: 'saved-task-message' };
    const tasks = workspace.submit(
      f.owner.did.uri,
      'apps.build',
      { request: reviewRequest, modules: combinedModules, writeModules: [], context },
      'build-tasks',
    );
    assert.deepEqual(tasks.appContext, context);
    await until(ledger, f.owner.did.uri, tasks.id, 'waiting_review');
    assert.match((ledger.get(f.owner.did.uri, tasks.id).result as any).question, /board/);
    ledger.answer(f.owner.did.uri, tasks.id, 'Use a board.');
    runner.tick();
    await until(ledger, f.owner.did.uri, tasks.id, 'succeeded');
    assert.equal(ledger.get(f.owner.did.uri, tasks.id).publicationJob, undefined);
    const taskApp = (ledger.get(f.owner.did.uri, tasks.id).result as { app: { appId: string; currentVersion: string } })
      .app;
    assert.throws(
      () =>
        workspace.submit(
          f.owner.did.uri,
          'apps.publish',
          { appId: taskApp.appId, versionId: taskApp.currentVersion, context: { buildJobId: build.id } },
          'wrong-parent',
        ),
      /finished build/,
    );
    const manual = workspace.submit(
      f.owner.did.uri,
      'apps.publish',
      { appId: taskApp.appId, versionId: taskApp.currentVersion, context: { buildJobId: tasks.id } },
      'manual-publish',
    );
    await until(ledger, f.owner.did.uri, manual.id, 'succeeded');
    assert.equal(ledger.get(f.owner.did.uri, tasks.id).publicationJob?.id, manual.id);
    assert.equal((await workspace.apps(f.owner.did.uri)).apps.length, 2);
    const revision = workspace.submit(
      owner,
      'apps.build',
      { appId: taskApp.appId, modules: combinedModules },
      'revise-tasks',
    );
    await until(ledger, owner, revision.id, 'succeeded');
    const selection = workspace.submit(owner, 'apps.build', { modules: combinedModules }, 'modules-only');
    await until(ledger, owner, selection.id, 'succeeded');
    const preview = ledger.get(owner, selection.id).result as {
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
    await runner.close();
    issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('an app asks once before sharing any record field with an external service and keeps the approved plan', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const STOCKS = f.stockBundle.definition.module,
    owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'consent-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'consent-jobs.sqlite'),
    secret: 'app-service-test-secret-minimum-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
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
    dataSources: sources,
    dataSourceUrl: 'https://api.example.com/api/app-data',
  });
  const stages = (id: string) => ledger.events(owner, 0, id).map(event => event.stage);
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
    await until(ledger, owner, build.id, 'waiting_review');
    const asked = ledger.get(owner, build.id).result as {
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
    ledger.answer(owner, build.id, 'Allow sharing.', true);
    await until(ledger, owner, build.id, 'failed');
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
    await until(ledger, owner, prices.id, 'waiting_review');
    const askedPrices = ledger.get(owner, prices.id).result as {
      sharing: Array<{ field?: string; host?: string }>;
      sharingApprovals: string[];
    };
    assert.equal(askedPrices.sharing.length, 1);
    assert.equal(askedPrices.sharing[0].field, 'symbol');
    assert.equal(askedPrices.sharing[0].host, 'quotes.example.com');
    ledger.answer(owner, prices.id, 'Allow sharing.', true);
    await until(ledger, owner, prices.id, 'failed');
    assert.ok(stages(prices.id).includes('app_specified'));
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('allowlisted appModelVariants route per-build planning and code models without accepting arbitrary model IDs', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const tasksBundle = findModule('tasks')!.bundle;
  await f.approveModule(tasksBundle);
  const TASKS = tasksBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'ab-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'ab-jobs.sqlite'),
    secret: 'app-ab-test-secret-minimum-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const observed: Array<{ kind: 'plan' | 'code'; modelOverride?: string }> = [];
  const inference: InferenceProvider = {
    model: 'deepseek/deepseek-v4.1-flash-1017',
    models: {
      chat: 'deepseek/deepseek-v4.1-flash-1017',
      catalog: 'deepseek/deepseek-v4.1-flash-1017',
      appPlanning: 'google/gemini-4-hydrogen',
      appCode: 'qwen/qwen4-max',
      specialist: 'thinkingmachines/inkling-2-small',
      webSearch: 'deepseek/deepseek-v4.1-flash-1017',
    },
    run: async input => {
      observed.push({ kind: 'plan', modelOverride: input.modelOverride });
      return reply(
        JSON.stringify({
          name: 'Task Triage',
          description: 'Review saved tasks.',
          dataSources: [],
          workflow: {
            outcome: 'Triage tasks.',
            interactions: [
              { description: 'List saved tasks.', uses: [{ module: TASKS, path: 'task', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async input => {
      observed.push({ kind: 'code', modelOverride: input.modelOverride });
      return reply(
        JSON.stringify({
          tsx:
            "import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime'; export default function App() { const app = useFeature(AppStore); const { records } = useStore(app.collection(" +
            JSON.stringify(TASKS) +
            ", 'task')); return <main>{records.length}</main>; }",
          css: 'main{padding:16px}',
        }),
      );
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
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => {
      const versionId = `v-${'a'.repeat(40)}`;
      if (req.operation === 'read') return { appId: req.appId, versionId, digest: 'digest-1', files: [] } as any;
      return {
        appId: 'app',
        versionId,
        digest: 'digest-1',
        sourceArchive: 'archive-1',
        files: [],
        verification: {
          status: 'skipped' as const,
          structuralPassed: false,
          requiredViews: [],
          requestedCheckIds: [],
          executedCheckIds: [],
          passedCheckIds: [],
          failedChecks: [],
          timedOut: false,
        },
      };
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    inference,
    appModelVariants: resolveAppModelVariants('hydrogen-inkling,inkling-small'),
  });
  try {
    workspace.start();
    assert.throws(
      () => workspace.submit(owner, 'apps.build', { modules: [TASKS], modelVariant: 'qwen4' }, 'ab-disabled'),
      /not enabled/i,
    );
    const job = workspace.submit(
      owner,
      'apps.build',
      { modules: [TASKS], modelVariant: 'hydrogen-inkling' },
      'ab-enabled',
    );
    await until(ledger, owner, job.id, 'succeeded');
    assert.deepEqual(observed, [
      { kind: 'plan', modelOverride: 'google/gemini-4-hydrogen' },
      { kind: 'code', modelOverride: 'thinkingmachines/inkling-2-small' },
    ]);
    const finished = ledger.get(owner, job.id).result as {
      modelVariant?: string;
      buildModels?: { appPlanning: string; appCode: string };
    };
    assert.equal(finished.modelVariant, 'hydrogen-inkling');
    assert.deepEqual(finished.buildModels, {
      appPlanning: 'google/gemini-4-hydrogen',
      appCode: 'thinkingmachines/inkling-2-small',
    });
    const versions = await workspace.microapps.versions(owner, (finished as any).app.appId);
    assert.equal(versions[0].modelVariant, 'hydrogen-inkling');
    assert.deepEqual(versions[0].buildModels, {
      appPlanning: 'google/gemini-4-hydrogen',
      appCode: 'thinkingmachines/inkling-2-small',
    });
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('deleteApp requires wallet delete access, unpublishes the app, cancels jobs/schedules, cleans DWN + artifacts, and keeps user data intact', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const STOCKS = f.stockBundle.definition.module;
  const upgradedPool = new DelegatedDwnSessionPool({
    didResolver: f.harness.agent.did,
    rpcClient: f.rpc,
    backgroundWrites: true,
    additionalModules: [
      { module: WorkspaceProtocol, permissions: ['read', 'write'] },
      { module: PersonalAppsProtocol, permissions: ['read', 'write', 'delete'] },
      { module: SessionProtocol, permissions: ['read', 'write'] },
      { module: AttachmentProtocol, permissions: ['read'] },
    ],
  });
  let upgradedSession: ReturnType<typeof f.acquire> | undefined;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'del-dwn.sqlite'),
    acquire: () => upgradedSession ?? f.acquire(),
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'del-jobs.sqlite'),
    secret: 'app-delete-test-secret-minimum-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'artifacts'), sandbox });

  const remoteReleases = new Map<string, any>();
  const publisher = new R2AppPublisher({
    path: join(f.dir, 'del-pubs.sqlite'),
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: 'app-delete-pub-secret-minimum-32-bytes-ok',
    fetch: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const match = /^\/releases\/([^/]+)$/.exec(url.pathname);
      if (!match) return new Response('Not found', { status: 404 });
      const slug = decodeURIComponent(match[1]!);
      if (method === 'HEAD') return new Response(null, { status: remoteReleases.has(slug) ? 200 : 404 });
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        remoteReleases.set(slug, body);
        return Response.json({ ok: true, slug, deploymentId: `${slug}-dep1`, publishedAt: body.publishedAt });
      }
      if (method === 'DELETE') {
        const existed = remoteReleases.delete(slug);
        return Response.json({ ok: true, slug, deleted: existed ? 1 : 0 }, { status: existed ? 200 : 404 });
      }
      return new Response('Method Not Allowed', { status: 405 });
    },
  });

  let deletedArtifactAppId: string | undefined;
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
    appArtifact: async (
      _owner: string,
      req: { operation: 'build'; package: AppBuildPackage } | { operation: 'read'; appId: string; versionId: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId, req.versionId)),
    deleteAppArtifact: async (_owner: string, appId: string) => {
      deletedArtifactAppId = appId;
      await artifacts.deleteApp(appId);
    },
  } as unknown as CloudCoordinator;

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
    generate: async () =>
      reply(
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${STOCKS}','watchlist'));return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: 'main{padding:16px}',
        }),
      ),
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, publisher });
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
    const wl = await dwn.execute({
      operation: 'commit',
      module: STOCKS,
      path: 'watchlist',
      operationId: 'seed-wl',
      data: { name: 'Tech' },
    });
    assert.ok(wl.recordId);
    await dwn.execute({
      operation: 'commit',
      module: STOCKS,
      path: 'watchlist/stock',
      parentContextId: wl.recordId,
      operationId: 'seed-stk',
      data: { symbol: 'AAPL', state: 'watching' },
    });

    const buildJob = workspace.submit(owner, 'apps.build', { modules: [STOCKS], publish: true }, 'build-to-delete');
    await until(ledger, owner, buildJob.id, 'succeeded');
    const pubJob = ledger.list(owner).find(job => job.kind === 'apps.publish')!;
    await until(ledger, owner, pubJob.id, 'succeeded');

    const { apps } = await workspace.apps(owner);
    assert.equal(apps.length, 1);
    const app = apps[0]!;
    assert.match(app.publishedUrl ?? '', /^https:\/\/[a-z]+-[a-z]+\.on\.briand\.app$/);
    const slug = new URL(app.publishedUrl!).hostname.replace(/\.on\.briand\.app$/, '');
    assert.equal(remoteReleases.has(slug), true);

    // Seed a cache record, an active future job, and a refresh schedule tied to this appId.
    await f.approveModule(internalWorkspaceBundle(APP_CACHE_PROTOCOL_URI)!, true);
    await workspace.capture.upsertModule(
      owner,
      APP_CACHE_PROTOCOL_URI,
      'cache',
      `${app.appId}:src:k`,
      { appId: app.appId, sourceId: 'src', data: { ok: 1 } },
      'seed-cache',
    );
    const pendingRefresh = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.refresh',
      title: 'Refresh pending',
      input: { appId: app.appId },
      idempotencyKey: 'pending-refresh-del',
      availableAt: Date.now() + 3_600_000,
    });
    const scheduleId = `refresh-${createHash('sha256').update(`${owner}\0${app.appId}`).digest('hex').slice(0, 32)}`;
    ledger.upsertSchedule({
      ownerDid: owner,
      id: scheduleId,
      kind: 'apps.refresh',
      title: `Refresh ${app.name}`,
      input: { appId: app.appId },
      intervalMs: 3_600_000,
      enabled: true,
    });

    // 1) Without RecordsDelete on APPS_PROTOCOL_URI, deletion stops BEFORE unpublishing.
    await assert.rejects(workspace.deleteApp(owner, app.appId), err => (err as { status?: number }).status === 403);
    assert.equal(remoteReleases.has(slug), true, 'Hosted release stays live if delete permission is missing');
    assert.equal((await workspace.apps(owner)).apps.length, 1);

    // 2) Grant delete permission on PersonalAppsProtocol and delete via HTTP DELETE endpoint.
    const next = await executeConnectApproval({
      agent: f.harness.agent,
      providerDid: owner,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://briand.pages.dev',
      request: {
        appName: 'Delete app access',
        delegateDid: f.sessionPayload.delegatePortableDid.uri,
        permissionRequests: normalizeModuleRequests([
          { module: PersonalAppsProtocol, permissions: ['read', 'write', 'delete'] },
          { module: AppCacheProtocol, permissions: ['read', 'write', 'delete'] },
        ]),
      },
    });
    const nextGrants = [...f.sessionPayload.delegateGrants, ...next.delegateGrants!];
    const nextRevocations = [...f.sessionPayload.sessionRevocations, ...(next.sessionRevocations ?? [])];
    const upgradedEntry = await createDefaultLocalConnectorEntry({
      ownerDid: owner,
      clientId: BACKGROUND_CONTEXT_ID,
      allowedProtocols: f.allowedModules,
    });
    upgradedEntry.entryId = BACKGROUND_CONTEXT_ID;
    upgradedEntry.grantGeneration = 99;
    upgradedSession = upgradedPool
      .acquireHandle(upgradedEntry, {
        ...f.sessionPayload,
        entryId: BACKGROUND_CONTEXT_ID,
        clientId: BACKGROUND_CONTEXT_ID,
        grantGeneration: 99,
        allowedProtocols: f.allowedModules,
        allowedMemoryScopes: ['*'],
        delegateGrants: nextGrants,
        sessionRevocations: nextRevocations,
        sealedAt: new Date().toISOString(),
      })
      .then(handle => ({ enbox: handle.enbox, allowedModules: f.allowedModules }));

    const beforeEvents = appEvents;
    const delRes = await fetch(`http://127.0.0.1:${port}/background/apps/${encodeURIComponent(app.appId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { deleted: true, appId: app.appId });

    // Verify all layers cleaned up cleanly.
    assert.equal(remoteReleases.has(slug), false, 'Published R2 release was removed');
    assert.equal(ledger.get(owner, pendingRefresh.id).status, 'cancelled', 'Active app jobs cancelled');
    assert.equal(ledger.listSchedules(owner).length, 0, 'Refresh schedule removed');
    assert.equal(deletedArtifactAppId, app.appId);
    await assert.rejects(artifacts.read(app.appId, app.currentVersion!), /not found/i);
    assert.equal((await workspace.apps(owner)).apps.length, 0, 'App removed from DWN listing');
    assert.equal((await workspace.microapps.versions(owner, app.appId)).length, 0, 'Versions removed from DWN');
    assert.equal(
      (await workspace.capture.records(owner, APP_CACHE_PROTOCOL_URI, 'cache')).length,
      0,
      'Cache removed from DWN',
    );
    assert.ok(appEvents > beforeEvents, 'Listing change listener notified');

    // Underlying Enbox data (stocks watchlist) remains completely untouched!
    const watchlistsAfter = await dwn.execute({ operation: 'query', module: STOCKS, path: 'watchlist' });
    assert.equal(watchlistsAfter.records?.length, 1);
  } finally {
    stopListen();
    server.close();
    publisher.close();
    await upgradedPool.close();
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('planning exposes required/oneOf constraints, app_module_details returns full schemas, and repairs use APP_REPAIR_INSTRUCTIONS with medium effort', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const eventsBundle = findModule('events')!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const eventsPlan = planningModule(
    findModule('events')!,
    { module: EVENTS, paths: ['event'], fingerprint: '', permissions: ['read'] },
    true,
  );
  assert.ok(eventsPlan.paths[0].required?.includes('title'));
  assert.ok(eventsPlan.paths[0].oneOf && eventsPlan.paths[0].oneOf.length >= 2);

  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'repair-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'repair-jobs.sqlite'),
    secret: 'app-repair-test-secret-minimum-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'repair-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'repair-artifacts'), sandbox });
  const calls: Array<{ kind: string; system?: string; reasoningEffort?: string; prompt?: any }> = [];
  let genCount = 0;
  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async input => {
      calls.push({ kind: 'plan', reasoningEffort: input.reasoningEffort });
      const details = input.tools?.find(t => t.definition.function.name === 'app_module_details');
      const fullPathResult = (
        await details!.execute({ module: EVENTS, path: 'event' }, { signal: input.signal!, callId: 'det' })
      ).result as any;
      assert.ok(fullPathResult.paths[0].schema?.oneOf, 'app_module_details(module, path) returns full schema');
      return reply(
        JSON.stringify({
          name: 'Event Planner',
          description: 'Plan events cleanly.',
          design: { layout: 'top-bar', primaryView: 'timeline', accentHint: 'indigo' },
          dataSources: [],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async input => {
      genCount++;
      const payload = JSON.parse(input.prompt);
      calls.push({
        kind: genCount === 1 ? 'code-initial' : 'code-repair',
        system: input.system,
        reasoningEffort: input.reasoningEffort,
        prompt: payload,
      });
      if (genCount === 1) {
        return reply(
          JSON.stringify({
            tsx: `import React from 'react'; export default function App(){ return <main>{missingVar}</main>; }`,
            css: 'main{padding:16px}',
          }),
        );
      }
      return reply(
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: 'main{padding:16px}',
        }),
      );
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
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId!, req.versionId!)),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'repair-flow');
    await until(ledger, owner, job.id, 'succeeded');
    assert.equal(calls[0].reasoningEffort, 'medium');
    assert.equal(
      calls[1].system,
      buildAppGenerationInstructions({
        needsMaps: false,
        needsFiles: false,
        needsExternalData: false,
        isRevision: false,
      }),
    );
    assert.equal(calls[1].reasoningEffort, 'medium');
    assert.deepEqual(calls[1].prompt.design, { layout: 'top-bar', primaryView: 'timeline', accentHint: 'indigo' });
    assert.equal(calls[2].system, buildAppRepairInstructions({ needsMaps: false }));
    assert.equal(calls[2].reasoningEffort, 'medium');

    const traces = await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'trace');
    const buildTrace = traces.find(row => row.data.traceId === job.id)?.data as any;
    assert.ok(buildTrace, 'AppBuildTrace persisted to Briand DWN trace store');
    assert.equal(buildTrace.kind, 'apps.build');
    assert.equal(buildTrace.status, 'completed');
    assert.equal(buildTrace.planningAttempts?.length, 1);
    assert.equal(buildTrace.planningAttempts[0].outcome, 'planned');
    assert.ok(buildTrace.planningAttempts[0].parsedWorkflow);
    assert.equal(buildTrace.codeAttempts?.length, 2);
    assert.equal(buildTrace.codeAttempts[0].kind, 'initial');
    assert.equal(buildTrace.codeAttempts[0].buildCheck?.ok, false);
    assert.equal(buildTrace.codeAttempts[0].buildCheck?.code, 'APP_BUILD_INVALID');
    assert.equal(buildTrace.codeAttempts[1].kind, 'source_repair');
    assert.equal(buildTrace.codeAttempts[1].buildCheck?.ok, true);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('sanitizeAppQuestions and validateAppBuild handle structured proposals, option coercion, and interactive mode', () => {
  assert.equal(sanitizeAppQuestions(null), undefined);
  assert.equal(sanitizeAppQuestions({ questions: [] }), undefined);

  const parsed = sanitizeAppQuestions({
    proposal: {
      name: 'Morning Focus Desk',
      summary: 'Combines tasks and watchlists into a daily check-in workspace.',
      highlights: ['Priority queue', 'Watchlist notes', ''],
    },
    questions: [
      {
        id: 'layout',
        prompt: 'Which main workspace layout fits best?',
        kind: 'single',
        options: [
          { label: 'Focus board', detail: 'Grouped by urgency', recommended: true },
          { label: 'Focus board', detail: 'Duplicate ignored' },
          { label: 'Agenda list', detail: 'Sorted by due date' },
        ],
      },
      {
        id: 'extras',
        prompt: 'Which optional helpers should be included?',
        kind: 'multi',
        options: [{ label: 'Only one option' }],
      },
      { id: 'q3', prompt: 'Third', kind: 'text' },
      { id: 'q4', prompt: 'Fourth', kind: 'text' },
      { id: 'q5', prompt: 'Fifth ignored', kind: 'text' },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.proposal?.name, 'Morning Focus Desk');
  assert.deepEqual(parsed.proposal?.highlights, ['Priority queue', 'Watchlist notes']);
  assert.equal(parsed.questions.length, 4);
  assert.equal(parsed.questions[0].options?.length, 2);
  assert.equal(parsed.questions[0].options?.[0].recommended, true);
  assert.equal(parsed.questions[1].kind, 'text', 'Questions with fewer than 2 valid options coerce to text');
  assert.equal(parsed.questions[1].options, undefined);
  assert.match(parsed.fallbackQuestion, /1\. Which main workspace layout fits best\?/);

  const nonInteractive = validateAppBuild({ modules: ['https://example.com/m'] });
  assert.equal('interactive' in nonInteractive, false);
  assert.equal(validateAppBuild({ modules: ['https://example.com/m'], interactive: true }).interactive, true);
  assert.throws(
    () => validateAppBuild({ modules: ['https://example.com/m'], interactive: 'yes' }),
    /Invalid app build options/,
  );
  assert.equal(
    validateAppBuild({ modules: ['https://example.com/m'], clarifications: ['x'.repeat(4000)] }).clarifications?.length,
    1,
  );
  assert.throws(
    () => validateAppBuild({ modules: ['https://example.com/m'], clarifications: ['x'.repeat(4001)] }),
    /short text answers/,
  );
});

test('interactive planning pauses with structured questions, prevents post-answer loops, and passes diffed context on revisions', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const STOCKS = f.stockBundle.definition.module;
  const tasksBundle = findModule('tasks')!.bundle;
  await f.approveModule(tasksBundle);
  const TASKS = tasksBundle.definition.module;

  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'int-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'int-jobs.sqlite'),
    secret: 'app-interactive-test-secret-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'int-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'int-artifacts'), sandbox });

  const planPayloads: any[] = [];
  const genPayloads: any[] = [];
  let planCall = 0;

  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async input => {
      const payload = parsePlanningPayload(input.messages);
      planPayloads.push(payload);
      planCall++;
      // Call 1 (interactive build): emit proposal + structured questions.
      // Call 2 (immediately after user answers): mistakenly emit questions again to verify repair prevents looping.
      if (planCall === 1 || planCall === 2) {
        return reply(
          JSON.stringify({
            proposal: {
              name: 'Task Pulse',
              summary: 'Manage active tasks cleanly.',
              highlights: ['Filter by status', 'Quick add drawer'],
            },
            questions: [
              {
                id: 'view',
                prompt: 'What primary layout would you like?',
                kind: 'single',
                options: [
                  { label: 'Focus list', detail: 'Today & high priority first', recommended: true },
                  { label: 'Kanban board', detail: 'Columns per status' },
                ],
              },
            ],
          }),
        );
      }
      // Call 3 (repaired post-answer plan) and Call 4 (revision): return final plan.
      const modulesUsed = payload.previousApp
        ? [
            { module: TASKS, path: 'task', operation: 'read' as const },
            { module: STOCKS, path: 'watchlist', operation: 'read' as const },
          ]
        : [{ module: TASKS, path: 'task', operation: 'update' as const }];
      return reply(
        JSON.stringify({
          name: payload.previousApp ? 'Task & Watchlist Hub' : 'Task Pulse',
          description: 'Daily task focus workspace.',
          workflow: {
            outcome: 'Review and prioritize items.',
            interactions: [{ description: 'Review items in one place.', uses: modulesUsed }],
          },
          dataSources: [],
        }),
      );
    },
    generate: async input => {
      const payload = JSON.parse(input.prompt);
      genPayloads.push(payload);
      const isRevision = Boolean(payload.previousSource);
      const hasUpdate = payload.manifest.bindings[0].permissions.includes('write');
      const tsx = isRevision
        ? `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const c=useEnboxConnection();const app=useFeature(AppStore);const t=useStore(app.collection('${TASKS}','task'));const s=useStore(app.collection('${STOCKS}','watchlist'));return <main>{!c.isConnected?<button onClick={()=>void c.connect()}>Connect</button>:null}{t.records.length + s.records.length}</main>}`
        : `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const c=useEnboxConnection();const app=useFeature(AppStore);const col=app.collection('${TASKS}','task');const{records}=useStore(col);return <main>{!c.isConnected?<button onClick={()=>void c.connect()}>Connect</button>:null}{records.map(r=><button key={r.record.id} onClick={()=>${hasUpdate ? `void col.patch.run({id:r.record.id,patch:{state:'done'}})` : 'undefined'}}>{String(r.value.title)}</button>)}</main>}`;
      return reply(JSON.stringify({ tsx, css: 'main{padding:16px}' }));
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
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId!, req.versionId!)),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });

  try {
    workspace.start();
    const job = workspace.submit(owner, 'apps.build', { modules: [TASKS], interactive: true }, 'interactive-build-1');
    await until(ledger, owner, job.id, 'waiting_review');

    const paused = ledger.get(owner, job.id).result as any;
    assert.equal(paused.proposal?.name, 'Task Pulse');
    assert.equal(paused.questions?.length, 1);
    assert.equal(paused.questions?.[0]?.kind, 'single');
    assert.match(paused.question, /1\. What primary layout would you like\?/);
    assert.equal(planPayloads[0].interactive, true);

    ledger.answer(owner, job.id, 'Q: What primary layout would you like?\nA: Kanban board', false);
    runner.tick();
    await until(ledger, owner, job.id, 'succeeded');

    assert.equal(planCall, 3, 'Planner repaired out of repeating questions after answer was supplied.');
    assert.equal(planPayloads[2].interactive, false);
    assert.match(planPayloads[2].repairDiagnostics, /already answered your questions/i);

    const builtApp = (ledger.get(owner, job.id).result as { app: { appId: string } }).app;
    const revJob = workspace.submit(
      owner,
      'apps.build',
      { appId: builtApp.appId, modules: [TASKS, STOCKS], request: 'Add watchlists side by side and fix button focus.' },
      'interactive-rev-1',
    );
    await until(ledger, owner, revJob.id, 'succeeded');

    const revPlan = planPayloads[3];
    assert.equal(revPlan.previousApp?.name, 'Task Pulse');
    assert.deepEqual(revPlan.previousApp?.addedModules, [STOCKS]);
    assert.equal(revPlan.previousApp?.modules?.[0]?.module, TASKS);
    assert.ok(genPayloads[1].previousSource?.tsx, 'Revision generation receives previous app TSX/CSS.');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService feeds APP_RUNTIME_INVALID failures into APP_REPAIR_INSTRUCTIONS and succeeds on self-healed rebuild', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'runtime-repair-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'runtime-repair-jobs.sqlite'),
    secret: 'runtime-repair-test-secret-minimum-32-b',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'runtime-repair-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'runtime-repair-artifacts'), sandbox });

  let buildCalls = 0;
  let genCount = 0;
  const seenBuildPackages: any[] = [];
  const seenGenPrompts: any[] = [];
  const seenRepairPrompts: any[] = [];
  const inference: InferenceProvider = {
    model: 'test-runtime-repair',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Map',
          description: 'Browse upcoming events.',
          dataSources: [],
          verificationChecks: [
            {
              id: 'open-map-pins',
              description: 'Switch to Map view and verify event pins render',
              steps: [{ action: 'click', target: 'Map', role: 'tab' }],
              expect: [{ kind: 'map_markers', minCount: 1 }, { kind: 'no_alert_error' }],
            },
            {
              id: 'secret-leak-dropped',
              description: 'Should be dropped by credential filter',
              steps: [{ action: 'fill', target: 'Note', value: 'sk-ant-api03-secretvalue12345678901234567890' }],
              expect: [{ kind: 'no_alert_error' }],
            },
          ],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async input => {
      genCount++;
      const payload = JSON.parse(input.prompt);
      seenGenPrompts.push(payload);
      if (genCount > 1) {
        assert.equal(input.system, APP_REPAIR_INSTRUCTIONS);
        seenRepairPrompts.push(payload);
      }
      return reply(
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>${genCount === 1 ? 'Broken' : 'Healed'}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: 'main{padding:16px}',
        }),
      );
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
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        buildCalls++;
        seenBuildPackages.push(req.package);
        if (buildCalls === 1) {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [INTENT_CHECK_FAILED] Intent check "open-map-pins" failed: Expected at least 1 map marker.\n2. [RUNAWAY_FETCH_LOOP] photon.komoot.io requested 8 times.',
            'APP_RUNTIME_INVALID',
            422,
          );
        }
        return artifacts.build(req.package);
      }
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'runtime-repair-1');
    await until(ledger, owner, job.id, 'succeeded');

    assert.equal(buildCalls, 2);
    assert.equal(genCount, 2);
    assert.equal(
      seenGenPrompts[0].verificationChecks?.length,
      1,
      'Initial generation receives sanitized verificationChecks with leaked credentials stripped.',
    );
    assert.equal(seenGenPrompts[0].verificationChecks[0].id, 'open-map-pins');
    assert.equal(
      seenBuildPackages[0].verificationChecks?.length,
      1,
      'Build package carries planned verificationChecks to the builder.',
    );
    assert.equal(seenRepairPrompts.length, 1);
    assert.equal(
      seenRepairPrompts[0].verificationChecks?.length,
      1,
      'Repair prompt retains planned verificationChecks.',
    );
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[INTENT_CHECK_FAILED\]/);
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[RUNAWAY_FETCH_LOOP\]/);
    const traces = await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'trace');
    const buildTrace = traces.find(row => row.data.traceId === job.id)?.data as any;
    assert.equal(buildTrace.codeAttempts?.length, 2);
    assert.equal(buildTrace.codeAttempts[0].buildCheck?.code, 'APP_RUNTIME_INVALID');
    assert.equal(buildTrace.codeAttempts[1].kind, 'source_repair');
    assert.equal(buildTrace.codeAttempts[1].buildCheck?.ok, true);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService runs multimodal visual QA on preview screenshots, self-heals once, caps visual repairs at 1, and records visualQa usage in build trace', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'visual-qa-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'visual-qa-jobs.sqlite'),
    secret: 'visual-qa-test-secret-minimum-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'visual-qa-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'visual-qa-artifacts'), sandbox });

  const samplePreviews = [
    {
      id: 'desktop-overview',
      caption: 'Desktop Overview',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('desktop-shot').toString('base64'),
    },
    {
      id: 'desktop-dark',
      caption: 'Dark Mode',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('dark-shot').toString('base64'),
    },
  ];

  let codeCalls = 0;
  let visualQaCalls = 0;
  let buildCalls = 0;
  const seenVisualQaModels: string[] = [];
  const seenVisualQaImageCounts: number[] = [];
  const seenRepairPrompts: any[] = [];
  const inference: InferenceProvider = {
    model: 'test-visual-qa-builder',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Board',
          description: 'Browse upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async input => {
      if (input.purpose === 'app-visual-qa') {
        visualQaCalls++;
        seenVisualQaModels.push(input.modelOverride ?? '');
        seenVisualQaImageCounts.push(input.images?.length ?? 0);
        return {
          content: JSON.stringify({
            pass: false,
            summary: 'Dark mode buttons have unreadable contrast.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-dark',
                category: 'contrast',
                message: 'Primary button text is dark charcoal on a dark navy surface in dark mode.',
              },
            ],
          }),
          model: input.modelOverride || 'deepseek/deepseek-v4.1-flash-1214',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 100, completionTokens: 30, totalTokens: 130, cost: 0.002 },
          finishReason: 'stop',
        };
      }
      codeCalls++;
      const payload = JSON.parse(input.prompt);
      if (payload.repairSource) {
        assert.equal(input.system, buildAppRepairInstructions({ needsMaps: false }));
        seenRepairPrompts.push(payload);
      }
      return reply(
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>${codeCalls === 1 ? 'Low Contrast' : 'High Contrast'}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: codeCalls === 1 ? 'main{color:#111;background:#121}' : 'main{color:#f5f5f5;background:#121}',
        }),
      );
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
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        buildCalls++;
        const built = await artifacts.build(req.package);
        return { ...built, previews: samplePreviews };
      }
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'visual-qa-build-1');
    await until(ledger, owner, job.id, 'succeeded');

    assert.equal(buildCalls, 2, 'Visual QA blocking defect triggers one rebuild');
    assert.equal(codeCalls, 2, 'Generator ran initial pass + one visual repair pass');
    assert.equal(visualQaCalls, 1, 'MAX_VISUAL_REPAIRS caps visual QA retries at 1');
    assert.deepEqual(seenVisualQaModels, ['deepseek/deepseek-v4.1-flash-1214']);
    assert.deepEqual(seenVisualQaImageCounts, [2]);
    assert.equal(seenRepairPrompts.length, 1);
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[VISUAL_CONTRAST\] \(desktop-dark\)/);

    const traces = await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'trace');
    const buildTrace = traces.find(row => row.data.traceId === job.id)?.data as any;
    assert.equal(buildTrace.codeAttempts?.length, 2);
    assert.equal(buildTrace.codeAttempts[0].buildCheck?.code, 'APP_VISUAL_QA_FAILED');
    assert.equal(buildTrace.codeAttempts[0].visualQa?.pass, false);
    assert.equal(buildTrace.codeAttempts[0].visualQa?.issues?.[0]?.category, 'contrast');
    assert.equal(buildTrace.codeAttempts[1].kind, 'source_repair');
    assert.equal(buildTrace.codeAttempts[1].buildCheck?.ok, true);
    // 10 (plan) + 10 (code 1) + 130 (visual QA) + 10 (code 2) = 160 total tokens
    assert.equal(buildTrace.usage?.totalTokens, 160);
    assert.equal(buildTrace.usage?.cost, 0.002);

    // Explicitly disabling visual QA (models.appVisualQa: null) skips screenshot critique completely.
    visualQaCalls = 0;
    const disabledInference: InferenceProvider = {
      ...inference,
      models: {
        chat: 'test-visual-qa-builder',
        catalog: 'test-visual-qa-builder',
        appPlanning: 'test-visual-qa-builder',
        appCode: 'test-visual-qa-builder',
        appVisualQa: null,
        specialist: 'test-visual-qa-builder',
        webSearch: 'test-visual-qa-builder',
      },
    };
    const workspaceDisabled = new BackgroundWorkspace(coordinator, { inference: disabledInference });
    workspaceDisabled.start();
    const jobDisabled = workspaceDisabled.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'visual-qa-disabled-1',
    );
    await until(ledger, owner, jobDisabled.id, 'succeeded');
    assert.equal(visualQaCalls, 0, 'Disabled models.appVisualQa skips visual QA even when previews exist');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService falls back to the last Playwright-verified artifact if visual polish breaks the build', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'visual-fallback-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'visual-fallback-jobs.sqlite'),
    secret: 'visual-fallback-test-secret-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'visual-fallback-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'visual-fallback-artifacts'), sandbox });

  const samplePreviews = [
    {
      id: 'desktop-dark',
      caption: 'Dark Mode',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('dark-shot').toString('base64'),
    },
  ];

  let codeCalls = 0;
  let firstVersionId = '';
  const inference: InferenceProvider = {
    model: 'test-visual-fallback',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Safe',
          description: 'Browse upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async input => {
      if (input.purpose === 'app-visual-qa') {
        return {
          content: JSON.stringify({
            pass: false,
            summary: 'Dark mode button contrast issue.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-dark',
                category: 'contrast',
                message: 'Low contrast button.',
              },
            ],
          }),
          model: 'deepseek/deepseek-v4.1-flash-1214',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
          finishReason: 'stop',
        };
      }
      codeCalls++;
      if (codeCalls === 1) {
        return reply(
          JSON.stringify({
            tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>Working v1</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
            css: 'main{padding:16px}',
          }),
        );
      }
      // Every visual repair attempt outputs broken TSX that fails compilation.
      return reply(
        JSON.stringify({
          tsx: `import React from 'react'; export default function App() { const x: number = "broken"; return <main>{x}</main>; }`,
          css: 'main{padding:16px}',
        }),
      );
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
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        const built = await artifacts.build(req.package);
        if (!firstVersionId) firstVersionId = built.versionId;
        return { ...built, previews: samplePreviews };
      }
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'visual-fallback-1');
    await until(ledger, owner, job.id, 'succeeded');

    const result = ledger.get(owner, job.id).result as { versionId: string };
    assert.ok(firstVersionId);
    assert.equal(
      result.versionId,
      firstVersionId,
      'Must ship the original verified artifact rather than failing after broken visual polish',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService sends interactive: false in direct mode and falls back to structural verification when only planner INTENT_CHECK_FAILED persists', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'intent-fallback-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'intent-fallback-jobs.sqlite'),
    secret: 'intent-fallback-test-secret-minimum-32',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'intent-fallback-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'intent-fallback-artifacts'), sandbox });

  let lastPlanUserMsg: Record<string, unknown> | undefined;
  let buildCalls = 0;
  let sawFallbackWithoutChecks = false;
  const inference: InferenceProvider = {
    model: 'test-intent-fallback',
    run: async input => {
      const last = input.messages[input.messages.length - 1];
      lastPlanUserMsg = JSON.parse(String(last?.content ?? '{}'));
      return reply(
        JSON.stringify({
          name: 'Events Board',
          description: 'View upcoming events cleanly.',
          dataSources: [],
          verificationChecks: [
            {
              id: 'impossible_fixture_click',
              description: 'Click an invented fixture title',
              steps: [{ action: 'click', target: 'Nonexistent Demo Event', role: 'button' }],
              expect: [{ kind: 'dom_changed' }],
            },
          ],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async () =>
      reply(
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>Events</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: 'main{padding:16px}',
        }),
      ),
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        buildCalls++;
        if (req.package?.verificationChecks?.length) {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [INTENT_CHECK_FAILED] Intent check "impossible_fixture_click" failed: Step 1 (click "Nonexistent Demo Event") could not find a matching visible element.',
            'APP_RUNTIME_INVALID',
            422,
            {
              status: 'workflow_unverified',
              structuralPassed: true,
              requiredViews: [
                { id: 'desktop-overview', completed: true },
                { id: 'mobile-overview', completed: true },
              ],
              requestedCheckIds: ['impossible_fixture_click'],
              executedCheckIds: ['impossible_fixture_click'],
              passedCheckIds: [],
              failedChecks: [
                {
                  id: 'impossible_fixture_click',
                  kind: 'target_not_found',
                  summary: 'Step 1 could not find Nonexistent Demo Event',
                },
              ],
              timedOut: false,
            },
          );
        }
        sawFallbackWithoutChecks = true;
        return artifacts.build(req.package);
      }
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: true },
      'intent-fallback-1',
    );
    await until(ledger, owner, job.id, 'succeeded');
    const done = ledger.get(owner, job.id);

    assert.equal(lastPlanUserMsg?.interactive, false, 'Direct mode explicitly sends interactive: false to planner');
    assert.equal(
      sawFallbackWithoutChecks,
      true,
      'Must retry once without planner intent checks when only target_not_found persisted',
    );
    assert.equal(buildCalls, 5, '4 full attempts (initial + 3 repairs) followed by 1 structural-only verification');
    const doneResult = done.result as any;
    assert.equal(doneResult?.verification?.status, 'workflow_unverified');
    assert.equal(
      doneResult?.publicationState,
      'held',
      'Automatic publication must be held when workflow checks could not be verified',
    );
    assert.equal(
      doneResult?.publicationRequested,
      false,
      'publicJob must not report publicationRequested=true when held',
    );
    assert.equal(
      ledger.list(owner, { kind: 'apps.publish' }).length,
      0,
      'No apps.publish child job may be enqueued while publication is held',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService enforces release rules: rejects broken Save, retries infra 503 without consuming repairs, recovers interrupted polish from checkpoint, and preserves v2 on delayed v1 publish', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'release-rules-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'release-rules-jobs.sqlite'),
    secret: 'release-rules-test-secret-minimum-32',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
  });

  const validSource = (label: string) => ({
    tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>${label}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
    css: 'main{padding:16px}',
  });

  let mode: 'broken-save' | 'infra-503' | 'plan-overlimit' | 'delayed-publish' = 'broken-save';
  let generateCount = 0;
  let planAttemptCount = 0;
  let releaseDelayedV1Publish!: () => void;
  const delayedV1PublishGate = new Promise<void>(resolve => {
    releaseDelayedV1Publish = resolve;
  });
  let delayedV1Started!: () => void;
  const delayedV1StartedPromise = new Promise<void>(resolve => {
    delayedV1Started = resolve;
  });

  const inference: InferenceProvider = {
    model: 'test-release-rules',
    models: {
      chat: 'test-chat',
      catalog: 'test-catalog',
      specialist: 'test-specialist',
      webSearch: 'test-search',
      appPlanning: 'test-planner',
      appCode: 'test-coder',
      appVisualQa: null,
    },
    run: async () => {
      planAttemptCount += 1;
      if (mode === 'plan-overlimit' && planAttemptCount === 1) {
        return reply(
          JSON.stringify({
            name: 'Events Board',
            description: 'Manage upcoming events.',
            dataSources: [],
            verificationChecks: [
              {
                id: 'too-many-steps',
                description: 'Over-limit flow',
                steps: Array.from({ length: 11 }, (_, i) => ({
                  action: 'fill',
                  target: `Field ${i}`,
                  value: `Val ${i}`,
                })),
                expect: [{ kind: 'text_visible', text: 'Val 0' }],
              },
            ],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      const futureDay = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      return reply(
        JSON.stringify({
          name: mode === 'delayed-publish' && planAttemptCount >= 2 ? 'Events Board v2' : 'Events Board',
          description: 'Manage upcoming events.',
          dataSources: [],
          verificationChecks:
            mode === 'delayed-publish'
              ? []
              : [
                  {
                    id: 'create-event-7-steps',
                    description: 'Create an event across 7 steps',
                    steps: [
                      { action: 'click', target: 'Add event', role: 'button' },
                      { action: 'fill', target: 'Title', value: 'Keynote' },
                      { action: 'fill', target: 'Start', value: futureDay },
                      { action: 'fill', target: 'End', value: futureDay },
                      { action: 'fill', target: 'Venue', value: 'Main Hall' },
                      { action: 'fill', target: 'Notes', value: 'Opening session' },
                      { action: 'click', target: 'Save', role: 'button' },
                    ],
                    expect: [{ kind: 'text_visible', text: 'Keynote' }, { kind: 'no_alert_error' }],
                  },
                ],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async () => {
      generateCount += 1;
      return reply(JSON.stringify(validSource(`Events v${generateCount}`)));
    },
  };

  let failInfraCount = 0;
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        if (mode === 'broken-save') {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [INTENT_CHECK_FAILED] Intent check "create-event-7-steps" failed: Expected text "Keynote" to appear (visible alert: "Missing required field").',
            'APP_RUNTIME_INVALID',
            422,
            {
              status: 'failed',
              structuralPassed: true,
              requiredViews: [{ id: 'desktop-overview', completed: true }],
              requestedCheckIds: ['create-event-7-steps'],
              executedCheckIds: ['create-event-7-steps'],
              passedCheckIds: [],
              failedChecks: [
                { id: 'create-event-7-steps', kind: 'validation_error', summary: 'Missing required field' },
              ],
              timedOut: false,
            },
          );
        }
        if (mode === 'infra-503' && failInfraCount < 6) {
          failInfraCount += 1;
          throw new MicroAppBuildError('Remote app builder unavailable (503).', 'APP_BUILDER_UNAVAILABLE', 503);
        }
        return artifacts.build(req.package);
      }
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => {
      if (mode === 'delayed-publish') {
        delayedV1Started();
        await delayedV1PublishGate;
      }
      return {
        url: `https://${artifact.appId}.on.briand.app`,
        deploymentId: `dep-${artifact.versionId.slice(0, 10)}`,
        publishedAt: new Date().toISOString(),
      };
    },
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, publisher });
  try {
    workspace.start();

    // 1. Concrete broken Save (validation_error) must NEVER be downgraded to workflow_unverified.
    const brokenJob = workspace.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: true },
      'broken-save-1',
    );
    await until(ledger, owner, brokenJob.id, 'failed');
    const brokenDone = ledger.get(owner, brokenJob.id);
    assert.equal(brokenDone.error?.code, 'APP_BUILD_INVALID');
    assert.equal(
      ledger.list(owner, { kind: 'apps.publish' }).length,
      0,
      'Failed broken-save build must not enqueue publish',
    );

    // 2. Persistent plain 503 infra failures must consume 0 source repairs and never regenerate code on retry!
    mode = 'infra-503';
    generateCount = 0;
    failInfraCount = 0;
    const infraJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Build your app',
      input: { modules: [EVENTS], writeModules: [] },
      idempotencyKey: 'infra-503-1',
      maxAttempts: 1,
    });
    runner.tick();
    await until(ledger, owner, infraJob.id, 'failed');
    const infraFailed = ledger.get(owner, infraJob.id);
    assert.equal(infraFailed.error?.code, 'APP_BUILDER_UNAVAILABLE');
    assert.equal(generateCount, 1, 'Infra unavailability must NOT regenerate source code');
    assert.equal(infraFailed.progress?.repairs, undefined, 'Infra unavailability must consume 0 source repairs');
    assert.equal(infraFailed.progress?.verification?.status, 'unavailable');

    // Retrying the failed job verifies the SAME checkpointed source without calling generate() again!
    failInfraCount = 10;
    ledger.resume(owner, infraJob.id);
    runner.tick();
    await until(ledger, owner, infraJob.id, 'succeeded');
    assert.equal(
      generateCount,
      1,
      'Retry after infra interruption re-verifies checkpointed source without regenerating',
    );

    // 3. Over-limit verification check (11 steps) triggers bounded plan repair instead of truncating; 7-step check survives whole!
    mode = 'plan-overlimit';
    planAttemptCount = 0;
    const planJob = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'plan-overlimit-1');
    await until(ledger, owner, planJob.id, 'succeeded');
    assert.equal(planAttemptCount, 2, 'Over-limit check must trigger bounded plan correction');

    // 4. Delayed v1 publish finishing AFTER v2 build must preserve v2 as currentVersion and keep v1 as publishedVersion!
    mode = 'delayed-publish';
    planAttemptCount = 0;
    const build1 = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'delayed-v1');
    await until(ledger, owner, build1.id, 'succeeded');
    const build1Done = ledger.get(owner, build1.id);
    const appId = (build1Done.result as any).app.appId as string;
    const v1 = (build1Done.result as any).versionId as string;

    const pubV1 = workspace.submit(owner, 'apps.publish', { appId, versionId: v1 }, 'pub-v1');
    await delayedV1StartedPromise;

    const build2 = workspace.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], appId, request: 'Version 2 update' },
      'delayed-v2',
    );
    await until(ledger, owner, build2.id, 'succeeded');
    const build2Done = ledger.get(owner, build2.id);
    const v2 = (build2Done.result as any).versionId as string;
    assert.notEqual(v2, v1);

    releaseDelayedV1Publish();
    await until(ledger, owner, pubV1.id, 'succeeded');

    const latestApp = (await workspace.apps(owner)).apps.find(a => a.appId === appId);
    assert.equal(latestApp?.currentVersion, v2, 'Delayed v1 publish must NOT revert currentVersion back to v1');
    assert.equal(latestApp?.publishedVersion, v1, 'Delayed v1 publish accurately records publishedVersion = v1');
    assert.equal(latestApp?.publishedUrl, `https://${appId}.on.briand.app`);
    assert.equal(latestApp?.status, 'published');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService recovers the exact last genuinely verified candidate (versionId, digest, source) from durable checkpoint after interrupted visual polish', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'polish-checkpoint-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'polish-checkpoint-jobs.sqlite'),
    secret: 'polish-checkpoint-secret-minimum-32',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
  });

  const originalSource = {
    tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>Verified Original</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
    css: 'main{padding:16px}',
  };
  let genCalls = 0;
  let readCalls = 0;
  let originalArtifact: any;
  let runnerRef: BackgroundJobRunner | undefined;

  let polishInterrupted!: () => void;
  const polishInterruptedPromise = new Promise<void>(resolve => {
    polishInterrupted = resolve;
  });

  const inference: InferenceProvider = {
    model: 'test-polish-checkpoint',
    models: {
      chat: 'test-chat',
      catalog: 'test-catalog',
      specialist: 'test-specialist',
      webSearch: 'test-search',
      appPlanning: 'test-planner',
      appCode: 'test-coder',
      appVisualQa: 'test-vision',
    },
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Board',
          description: 'View events.',
          dataSources: [],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async input => {
      if (input.purpose === 'app-visual-qa') {
        return reply(
          JSON.stringify({
            pass: false,
            summary: 'Button contrast too low.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-overview',
                category: 'contrast',
                message: 'Increase button contrast.',
              },
            ],
          }),
        );
      }
      genCalls += 1;
      if (genCalls === 1) return reply(JSON.stringify(originalSource));
      // On attempt 1 (genCalls === 2), simulate a real worker restart/interruption by aborting the runner mid-polish
      // after state.lastVerified has been persisted to SQLite.
      if (genCalls === 2) {
        polishInterrupted();
        if (runnerRef) void runnerRef.close();
        throw new JobExecutionError('WORKER_RESTARTED', 'Simulated interruption during polish', true);
      }
      // On attempt 2 (fresh worker with NO in-memory lastVerified), polish generation fails so recovery MUST read
      // state.lastVerified from the SQLite checkpoint!
      throw new Error('Transient polish provider failure after restart');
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
    appArtifact: async (
      _owner: string,
      req: { operation: string; package?: any; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        const built = await artifacts.build(req.package);
        const withPreview = {
          ...built,
          previews: [
            {
              id: 'desktop-overview',
              caption: 'Desktop',
              width: 1280,
              height: 800,
              viewport: 'desktop' as const,
              mimeType: 'image/jpeg' as const,
              data: Buffer.from('fakejpeg').toString('base64'),
            },
          ],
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
        if (!originalArtifact) originalArtifact = withPreview;
        return withPreview;
      }
      readCalls += 1;
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;

  runnerRef = runner;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  const runner2 = new BackgroundJobRunner(ledger, { pollMs: 10 });
  try {
    workspace.start();
    const job = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Build your app',
      input: { modules: [EVENTS], writeModules: [] },
      idempotencyKey: 'polish-checkpoint-1',
      maxAttempts: 2,
    });
    runner.tick();
    // Wait until attempt 1 persists the polishing_app_visuals checkpoint and runner1 requeues on close().
    await polishInterruptedPromise;
    await runner.close();
    const interrupted = ledger.get(owner, job.id);
    assert.equal(interrupted.status, 'queued', 'Interrupted worker shutdown must requeue the job cleanly');
    assert.equal(
      interrupted.stage,
      'interrupted',
      'Interrupted worker shutdown records interrupted stage while preserving durable checkpoint',
    );
    assert.equal(interrupted.progress?.visualRepairs, 1);

    // Start a brand-new worker runner (empty in-memory state) to resume the interrupted job!
    const coordinator2 = { ...coordinator, jobRunner: runner2 } as unknown as CloudCoordinator;
    const workspace2 = new BackgroundWorkspace(coordinator2, { inference });
    workspace2.start();
    runner2.tick();
    await until(ledger, owner, job.id, 'succeeded');
    const done = ledger.get(owner, job.id);
    const doneResult = done.result as any;
    assert.equal(
      readCalls,
      1,
      'Resumed worker must reload verified artifact from durable checkpoint rather than rebuilding',
    );
    assert.equal(doneResult.versionId, originalArtifact.versionId, 'Must recover the exact verified versionId');
    const versions = await workspace2.microapps.versions(owner, doneResult.app.appId);
    const saved = versions.find(v => v.versionId === doneResult.versionId);
    assert.equal(saved?.artifactDigest, originalArtifact.digest, 'Must recover the exact verified digest');
    assert.equal(saved?.source.tsx, originalSource.tsx, 'Must recover the exact verified source');
    assert.equal(saved?.verification?.status, 'verified', 'Must preserve verified status from durable checkpoint');
    assert.equal(
      saved?.verification?.visualQaStatus,
      'failed',
      'Must preserve visualQaStatus: failed from durable checkpoint',
    );
  } finally {
    await runner.close();
    await runner2.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService preserves held verdict across interrupted appVersion/app writes, enforces owner review vs MCP hold, and keeps fallback 503 as infra', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'held-retry-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledgerPath = join(f.dir, 'held-retry-jobs.sqlite');
  let ledger = new BackgroundJobLedger({ path: ledgerPath, secret: 'held-retry-secret-minimum-32-bytes' });
  let runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
  });

  const validSource = {
    tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>Events</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
    css: 'main{padding:16px}',
  };

  let failVersionWriteOnce = true;
  let failAppWriteOnce = false;
  let failStructuralFallback503 = false;
  let publisherCalls = 0;

  const inference: InferenceProvider = {
    model: 'test-held-retry',
    models: {
      chat: 'c',
      catalog: 'c',
      specialist: 'c',
      webSearch: 'c',
      appPlanning: 'p',
      appCode: 'code',
      appVisualQa: null,
    },
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Hold Test',
          description: 'Events app.',
          dataSources: [],
          verificationChecks: [
            {
              id: 'missing-add-btn',
              description: 'Click missing button',
              steps: [{ action: 'click', target: 'Missing Add', role: 'button' }],
              expect: [{ kind: 'text_visible', text: 'Added' }],
            },
          ],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async () => reply(JSON.stringify(validSource)),
  };

  const makeCoordinator = (activeLedger: BackgroundJobLedger, activeRunner: BackgroundJobRunner) =>
    ({
      jobs: activeLedger,
      jobRunner: activeRunner,
      executeBackgroundData: async (
        _owner: string,
        op: BackgroundDataOperation,
        options?: { assertActive?: () => void },
      ) => {
        if (
          op.operation === 'commit' &&
          op.module === APPS_PROTOCOL_URI &&
          op.path === 'appVersion' &&
          failVersionWriteOnce
        ) {
          failVersionWriteOnce = false;
          throw new Error('Simulated transient DWN failure on appVersion write');
        }
        if (
          op.operation === 'commit' &&
          op.module === APPS_PROTOCOL_URI &&
          op.path === 'app' &&
          op.operationId?.endsWith(':app-ready') &&
          failAppWriteOnce
        ) {
          failAppWriteOnce = false;
          throw new Error('Simulated transient DWN failure on app-ready write');
        }
        return dwn.execute(op, options?.assertActive);
      },
      appArtifact: async (
        _owner: string,
        req: { operation: string; package?: any; appId?: string; versionId?: string },
      ) => {
        if (req.operation === 'build') {
          if (req.package?.verificationChecks?.length) {
            throw new MicroAppBuildError(
              '1. [INTENT_CHECK_FAILED] Intent check "missing-add-btn" failed: Could not find button "Missing Add".',
              'APP_RUNTIME_INVALID',
              422,
              {
                status: 'workflow_unverified',
                structuralPassed: true,
                requiredViews: [
                  { id: 'desktop-overview', completed: true },
                  { id: 'mobile-overview', completed: true },
                  { id: 'connect-screen', completed: true },
                ],
                requestedCheckIds: ['missing-add-btn'],
                executedCheckIds: ['missing-add-btn'],
                passedCheckIds: [],
                failedChecks: [
                  { id: 'missing-add-btn', kind: 'target_not_found', summary: 'Could not find button "Missing Add".' },
                ],
                timedOut: false,
              },
            );
          }
          if (failStructuralFallback503) {
            throw new MicroAppBuildError(
              'Remote builder 503 during structural fallback',
              'APP_BUILDER_UNAVAILABLE',
              503,
            );
          }
          // Structural-only build returns disk artifact with status: 'verified' & requestedCheckIds: []
          const built = await artifacts.build(req.package);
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
        return artifacts.read(req.appId!, req.versionId!);
      },
    }) as unknown as CloudCoordinator;

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => {
      publisherCalls += 1;
      return {
        url: `https://${artifact.appId}.on.briand.app`,
        deploymentId: 'dep-1',
        publishedAt: new Date().toISOString(),
      };
    },
  };

  const wsOptions = {
    inference,
    publisher,
    connectorAccess: {
      connectorModuleAccess: () => ({ name: 'Test MCP', read: true, write: true, delete: false }),
      approveConnectorModules: () => {},
    },
  };
  let workspace = new BackgroundWorkspace(makeCoordinator(ledger, runner), wsOptions);
  try {
    workspace.start();

    // 1. Interrupt on first appVersion write after structural fallback -> reopen ledger and resume!
    const job1 = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Build and publish',
      input: { modules: [EVENTS], writeModules: [], publish: true },
      idempotencyKey: 'held-interrupt-version-1',
      maxAttempts: 1,
      origin: {
        channel: 'mcp',
        actorId: 'actor-1',
        grantGeneration: 1,
        grantedScopes: ['apps:manage', 'apps:publish'],
      },
    });
    runner.tick();
    await until(ledger, owner, job1.id, 'failed');
    await runner.close();
    ledger.close();

    // Reopen ledger + fresh worker runner and resume the interrupted job
    ledger = new BackgroundJobLedger({ path: ledgerPath, secret: 'held-retry-secret-minimum-32-bytes' });
    runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
    workspace = new BackgroundWorkspace(makeCoordinator(ledger, runner), wsOptions);
    workspace.start();
    ledger.resume(owner, job1.id);
    runner.tick();
    await until(ledger, owner, job1.id, 'succeeded');

    const done1 = ledger.get(owner, job1.id);
    const res1 = done1.result as any;
    assert.equal(
      res1.verification?.status,
      'workflow_unverified',
      'Resumed build MUST retain workflow_unverified instead of upgrading from disk structural artifact',
    );
    assert.equal(res1.publicationState, 'held');
    assert.equal(res1.publicationRequested, false);
    assert.equal(ledger.list(owner, { kind: 'apps.publish' }).length, 0, 'Must enqueue zero publish follow-ups');
    assert.equal(publisherCalls, 0, 'Must call publisher zero times');

    // 2. Interrupt AFTER appVersion write and BEFORE app-ready update -> still stays held on resume!
    failVersionWriteOnce = false;
    failAppWriteOnce = true;
    const job2 = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Build and publish 2',
      input: { modules: [EVENTS], writeModules: [], publish: true },
      idempotencyKey: 'held-interrupt-app-2',
      maxAttempts: 1,
    });
    runner.tick();
    await until(ledger, owner, job2.id, 'failed');
    ledger.resume(owner, job2.id);
    runner.tick();
    await until(ledger, owner, job2.id, 'succeeded');
    const done2 = ledger.get(owner, job2.id);
    assert.equal((done2.result as any).verification?.status, 'workflow_unverified');
    assert.equal((done2.result as any).publicationState, 'held');
    assert.equal((done2.result as any).publicationRequested, false);
    assert.equal(publisherCalls, 0);

    // 3. Unified manual/MCP release gate on held version:
    //    - ordinary owner publish without review confirmation fails with APP_VERIFICATION_REVIEW_REQUIRED
    const heldAppId = res1.app.appId as string;
    const heldVersionId = res1.versionId as string;
    const unconfirmedPub = workspace.submit(
      owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId },
      'pub-no-ack',
    );
    await until(ledger, owner, unconfirmedPub.id, 'failed');
    assert.equal(ledger.get(owner, unconfirmedPub.id).error?.code, 'APP_VERIFICATION_REVIEW_REQUIRED');
    assert.equal(publisherCalls, 0);

    //    - wrong version confirmation fails with APP_VERIFICATION_REVIEW_REQUIRED
    const wrongAckPub = workspace.submit(
      owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId, acknowledgeUnverifiedVersionId: `v-${'0'.repeat(40)}` },
      'pub-wrong-ack',
    );
    await until(ledger, owner, wrongAckPub.id, 'failed');
    assert.equal(ledger.get(owner, wrongAckPub.id).error?.code, 'APP_VERIFICATION_REVIEW_REQUIRED');
    assert.equal(publisherCalls, 0);

    //    - MCP connector publish fails with APP_VERIFICATION_HELD (cannot bypass hold)
    const mcpPub = workspace.submit(
      owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId },
      'pub-mcp-held',
      { channel: 'mcp', actorId: 'actor-1', grantGeneration: 1, grantedScopes: ['apps:manage', 'apps:publish'] },
    );
    await until(ledger, owner, mcpPub.id, 'failed');
    assert.equal(ledger.get(owner, mcpPub.id).error?.code, 'APP_VERIFICATION_HELD');
    assert.equal(publisherCalls, 0);

    //    - deliberate owner review confirmation tied to exact versionId succeeds!
    const confirmedPub = workspace.submit(
      owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId, acknowledgeUnverifiedVersionId: heldVersionId },
      'pub-confirmed',
    );
    await until(ledger, owner, confirmedPub.id, 'succeeded');
    assert.equal(publisherCalls, 1);

    // 4. Finding 12: 503 during structural fallback stays APP_BUILDER_UNAVAILABLE (not APP_BUILD_INVALID source exhaustion)
    failStructuralFallback503 = true;
    const job3 = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Fallback 503',
      input: { modules: [EVENTS], writeModules: [], publish: true },
      idempotencyKey: 'held-fallback-503',
      maxAttempts: 1,
    });
    runner.tick();
    await until(ledger, owner, job3.id, 'failed');
    assert.equal(ledger.get(owner, job3.id).error?.code, 'APP_BUILDER_UNAVAILABLE');
    assert.equal(ledger.get(owner, job3.id).progress?.verification?.status, 'unavailable');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('MicroAppService serializes final PersonalApp metadata mutations and retries CID conflicts when v1 deployment metadata write interleaves with v2 build', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'metadata-race-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'metadata-race-jobs.sqlite'),
    secret: 'metadata-race-secret-min-32-bytes!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
  });

  let buildNum = 0;
  const inference: InferenceProvider = {
    model: 'test-race',
    models: {
      chat: 'c',
      catalog: 'c',
      specialist: 'c',
      webSearch: 'c',
      appPlanning: 'p',
      appCode: 'code',
      appVisualQa: null,
    },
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
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>V${buildNum}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: `main{padding:${buildNum === 1 ? 16 : 24}px}`,
        }),
      ),
  };

  let v1PublishedVersionWriteStarted!: () => void;
  const v1PublishedVersionWriteStartedPromise = new Promise<void>(resolve => {
    v1PublishedVersionWriteStarted = resolve;
  });
  let releaseV1PublishedVersionWrite!: () => void;
  const releaseV1PublishedVersionWritePromise = new Promise<void>(resolve => {
    releaseV1PublishedVersionWrite = resolve;
  });
  let injectConflictOnce = true;

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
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
      return dwn.execute(op, options?.assertActive);
    },
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package!) : artifacts.read(req.appId!, req.versionId!)),
  } as unknown as CloudCoordinator;

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => ({
      url: `https://${artifact.appId}.on.briand.app`,
      deploymentId: `dep-${artifact.versionId.slice(0, 8)}`,
      publishedAt: new Date().toISOString(),
    }),
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, publisher });
  try {
    workspace.start();

    // 1. Build v1
    const buildV1 = workspace.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: false },
      'race-build-v1',
    );
    await until(ledger, owner, buildV1.id, 'succeeded');
    const v1Res = ledger.get(owner, buildV1.id).result as any;
    const appId = v1Res.app.appId as string;
    const v1VersionId = v1Res.versionId as string;

    // 2. Start publishing v1 and wait until it pauses inside the appVersion deployment-metadata write
    const pubV1 = workspace.submit(owner, 'apps.publish', { appId, versionId: v1VersionId }, 'race-pub-v1');
    await v1PublishedVersionWriteStartedPromise;

    // 3. While v1's deployment-metadata write is paused, build v2 to completion!
    const buildV2 = workspace.submit(
      owner,
      'apps.build',
      { appId, modules: [EVENTS], writeModules: [], publish: false, request: 'Upgrade to V2' },
      'race-build-v2',
    );
    await until(ledger, owner, buildV2.id, 'succeeded');
    const v2Res = ledger.get(owner, buildV2.id).result as any;
    const v2VersionId = v2Res.versionId as string;
    assert.notEqual(v2VersionId, v1VersionId);

    // 4. Release v1's deployment-metadata write (which also hits one simulated CID conflict and retries cleanly!)
    releaseV1PublishedVersionWrite();
    await until(ledger, owner, pubV1.id, 'succeeded');
    assert.equal(injectConflictOnce, false, 'CID conflict retry path must have executed');

    // 5. Query and decrypt PersonalApp + versions directly from the DWN!
    const appRows = await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app');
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

    const versionRows = await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion');
    const v1Row = versionRows.find(row => row.data?.versionId === v1VersionId)?.data as any;
    const v2Row = versionRows.find(row => row.data?.versionId === v2VersionId)?.data as any;
    assert.ok(v1Row?.deployment?.url, 'v1 version record retains deployment metadata');
    assert.ok(v2Row, 'v2 version record survives intact');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('deleteApp cancels in-progress initial build, revision build, and in-flight publish without recreating apps or leaving active host releases after ledger reopen', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const STOCKS = f.stockBundle.definition.module;
  const upgradedPool = new DelegatedDwnSessionPool({
    didResolver: f.harness.agent.did,
    rpcClient: f.rpc,
    backgroundWrites: true,
    additionalModules: [
      { module: WorkspaceProtocol, permissions: ['read', 'write'] },
      { module: PersonalAppsProtocol, permissions: ['read', 'write', 'delete'] },
      { module: SessionProtocol, permissions: ['read', 'write'] },
      { module: AttachmentProtocol, permissions: ['read'] },
    ],
  });
  const ledgerPath = join(f.dir, 'delete-race-jobs.sqlite');
  let ledger = new BackgroundJobLedger({ path: ledgerPath, secret: 'delete-race-secret-min-32-bytes!!' });
  let runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  let dwn: BackgroundDwnStore | undefined;
  let releaseGenerate = () => {};
  let releasePublish = () => {};
  try {
    const delApproval = await executeConnectApproval({
      agent: f.harness.agent,
      providerDid: owner,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://briand.pages.dev',
      request: {
        appName: 'Delete app race test',
        delegateDid: f.sessionPayload.delegatePortableDid.uri,
        permissionRequests: normalizeModuleRequests([
          { module: PersonalAppsProtocol, permissions: ['read', 'write', 'delete'] },
        ]),
      },
    });
    const upgradedEntry = await createDefaultLocalConnectorEntry({
      ownerDid: owner,
      clientId: BACKGROUND_CONTEXT_ID,
      allowedProtocols: f.allowedModules,
    });
    upgradedEntry.entryId = BACKGROUND_CONTEXT_ID;
    upgradedEntry.grantGeneration = 99;
    const acquireWithDelete = () =>
      upgradedPool
        .acquireHandle(upgradedEntry, {
          ...f.sessionPayload,
          entryId: BACKGROUND_CONTEXT_ID,
          clientId: BACKGROUND_CONTEXT_ID,
          grantGeneration: 99,
          allowedProtocols: f.allowedModules,
          allowedMemoryScopes: ['*'],
          delegateGrants: [...f.sessionPayload.delegateGrants, ...delApproval.delegateGrants!],
          sessionRevocations: [...f.sessionPayload.sessionRevocations, ...(delApproval.sessionRevocations ?? [])],
          sealedAt: new Date().toISOString(),
        })
        .then(handle => ({ enbox: handle.enbox, allowedModules: f.allowedModules }));

    dwn = new BackgroundDwnStore({
      ownerDid: owner,
      path: join(f.dir, 'delete-race-dwn.sqlite'),
      acquire: acquireWithDelete,
      resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
    });
    const artifacts = new MicroAppArtifactStore({
      rootDir: join(f.dir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
      capturePreviews: false,
    });

    // Seed one real user watchlist record so we prove user data stays intact after deleting apps.
    const seedRecord = await dwn.execute({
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
      models: {
        chat: 'c',
        catalog: 'c',
        specialist: 'c',
        webSearch: 'c',
        appPlanning: 'p',
        appCode: 'code',
        appVisualQa: null,
      },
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
          JSON.stringify({
            tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${STOCKS}','watchlist'));return <main><h1>App ${buildCounter}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
            css: `main{padding:${12 + buildCounter}px}`,
          }),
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

    const coordinator = {
      jobs: ledger,
      jobRunner: runner,
      executeBackgroundData: async (
        _owner: string,
        op: BackgroundDataOperation,
        options?: { assertActive?: () => void },
      ) => dwn!.execute(op, options?.assertActive),
      appArtifact: async (
        _owner: string,
        req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
      ) => (req.operation === 'build' ? artifacts.build(req.package!) : artifacts.read(req.appId!, req.versionId!)),
    } as unknown as CloudCoordinator;

    const workspace = new BackgroundWorkspace(coordinator, { inference, publisher });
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
    await waitUntil(() => ledger.get(owner, initJob.id).status === 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(ledger.get(owner, initJob.id).status, 'cancelled');
    assert.equal((await workspace.apps(owner)).apps.length, 0);
    assert.equal(
      (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion')).filter(r => r.data?.appId === initAppId)
        .length,
      0,
    );
    assert.equal(ledger.list(owner, { kind: 'apps.publish' }).length, 0);
    assert.equal(activeReleases.size, 0);

    // 2. Revision build paused during generation -> deleteApp cancels revision and removes app + versions cleanly
    const baseJob = workspace.submit(
      owner,
      'apps.build',
      { modules: [STOCKS], writeModules: [], publish: false },
      'del-rev-base',
    );
    await until(ledger, owner, baseJob.id, 'succeeded');
    const revAppId = (ledger.get(owner, baseJob.id).result as any).app.appId as string;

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
    await waitUntil(() => ledger.get(owner, revJob.id).status === 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(ledger.get(owner, revJob.id).status, 'cancelled');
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
    await until(ledger, owner, pubBaseJob.id, 'succeeded');
    const pubBaseRes = ledger.get(owner, pubBaseJob.id).result as any;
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
    await waitUntil(() => ledger.get(owner, pubJob.id).status === 'cancelled' && activeReleases.size === 0);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(ledger.get(owner, pubJob.id).status, 'cancelled');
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
    await runner.close();
    ledger.close();
    ledger = new BackgroundJobLedger({ path: ledgerPath, secret: 'delete-race-secret-min-32-bytes!!' });
    runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
    assert.equal(ledger.get(owner, initJob.id).status, 'cancelled');
    assert.equal(ledger.get(owner, revJob.id).status, 'cancelled');
    assert.equal(ledger.get(owner, pubJob.id).status, 'cancelled');
  } finally {
    releaseGenerate();
    releasePublish();
    await upgradedPool.close();
    await runner.close();
    ledger.close();
    dwn?.close();
    await f.close();
  }
});

test('lost acknowledgment AFTER real DWN commit at :app-ready and :published-app recovers cleanly without BACKGROUND_OPERATION_CONFLICT and enforces exact check sets & truthful publicationState', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'lost-ack-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'lost-ack-jobs.sqlite'),
    secret: 'lost-ack-secret-min-32-bytes!!!!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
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
  const skippedJob = ledger.enqueue({
    ownerDid: owner,
    kind: 'apps.build',
    title: 'Skipped local check',
    input: { modules: [EVENTS], publish: true },
    idempotencyKey: 'e2a-not-requested',
  });
  const skippedLease = ledger.claim(30_000, ['apps.build']);
  assert.ok(skippedLease);
  ledger.complete(skippedLease!, {
    app: { appId: 'app-e2a-1', name: 'Test' },
    versionId: 'v-e2a-1',
    publicationRequested: false,
    publicationState: 'not_requested',
  });
  const loadedSkipped = ledger.get(owner, skippedJob.id);
  assert.equal((loadedSkipped.result as any).publicationState, 'not_requested');
  assert.equal((loadedSkipped.result as any).publicationRequested, false);
  assert.equal(loadedSkipped.progress?.publicationState, 'not_requested');

  let loseAppReadyAckOnce = true;
  let losePublishedAppAckOnce = true;
  let publisherCalls = 0;

  const inference: InferenceProvider = {
    model: 'test-lost-ack',
    models: {
      chat: 'c',
      catalog: 'c',
      specialist: 'c',
      webSearch: 'c',
      appPlanning: 'p',
      appCode: 'code',
      appVisualQa: null,
    },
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
    generate: async () =>
      reply(
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>Lost Ack</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: 'main{padding:16px}',
        }),
      ),
  };

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      // Execute the REAL DWN commit FIRST, then simulate a lost reply before returning to coordinator!
      const result = await dwn.execute(op, options?.assertActive);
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
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        const built = await artifacts.build(req.package!);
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
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;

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

  const workspace = new BackgroundWorkspace(coordinator, { inference, publisher });
  try {
    workspace.start();
    const buildJob = workspace.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: true },
      'lost-ack-build-1',
    );
    await until(ledger, owner, buildJob.id, 'succeeded');
    assert.equal(loseAppReadyAckOnce, false, 'Lost ack after :app-ready commit must have been injected');
    const doneBuild = ledger.get(owner, buildJob.id);
    assert.equal(doneBuild.status, 'succeeded');
    assert.equal((doneBuild.result as any).verification?.status, 'verified');

    const pubJobs = ledger.list(owner, { kind: 'apps.publish' });
    assert.equal(pubJobs.length, 1);
    await until(ledger, owner, pubJobs[0]!.id, 'succeeded');
    assert.equal(losePublishedAppAckOnce, false, 'Lost ack after :published-app commit must have been injected');
    assert.equal(
      publisherCalls,
      1,
      'Retry after :published-app lost ack must reuse checkpointed publication and publish exactly once',
    );
    const donePub = ledger.get(owner, pubJobs[0]!.id);
    assert.equal(donePub.status, 'succeeded');
    assert.equal((donePub.result as any).app?.publishedVersion, (doneBuild.result as any).versionId);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('cancelling v2 publish with transient DWN read failure keeps live v1 online (#2), and resuming superseded v1 publish preserves v2 until deliberate rollback (#3)', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const STOCKS = f.stockBundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'pub-lifecycle-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'pub-lifecycle-jobs.sqlite'),
    secret: 'pub-lifecycle-secret-min-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
  });

  const hostReleases = new Map<
    string,
    { state: 'active' | 'deleted'; generation: number; versionId: string; deploymentId: string; html: string }
  >();
  let hostDeleteCalls = 0;
  let holdPutOnce = false;
  let putEntered!: () => void;
  const putEnteredPromise = new Promise<void>(resolve => {
    putEntered = resolve;
  });

  const publisher = new R2AppPublisher({
    path: join(f.dir, 'pub-lifecycle-r2.sqlite'),
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: 'pub-lifecycle-r2-secret-min-32-ok',
    fetch: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const metaMatch = /^\/releases\/([^/]+)\/meta$/.exec(url.pathname);
      if (metaMatch && method === 'GET') {
        const slug = decodeURIComponent(metaMatch[1]!);
        const cur = hostReleases.get(slug);
        if (!cur) return new Response('Not found', { status: 404 });
        if (cur.state === 'deleted')
          return Response.json({ error: 'Deleted', state: 'deleted', generation: cur.generation }, { status: 404 });
        return Response.json({ slug, ...cur }, { status: 200 });
      }
      const match = /^\/releases\/([^/]+)$/.exec(url.pathname);
      if (!match) return new Response('Not found', { status: 404 });
      const slug = decodeURIComponent(match[1]!);
      if (method === 'HEAD') return new Response(null, { status: hostReleases.has(slug) ? 200 : 404 });
      if (method === 'DELETE') {
        hostDeleteCalls += 1;
        const gen = Number(url.searchParams.get('generation') || '1');
        hostReleases.set(slug, { state: 'deleted', generation: gen, versionId: '', deploymentId: '', html: '' });
        return Response.json({ ok: true, slug, deleted: 1, generation: gen });
      }
      if (method === 'PUT') {
        if (holdPutOnce) {
          holdPutOnce = false;
          putEntered();
          await new Promise<void>((_resolve, reject) => {
            const sig = init?.signal;
            if (sig?.aborted) {
              reject(sig.reason ?? new Error('Aborted'));
              return;
            }
            sig?.addEventListener('abort', () => reject(sig.reason ?? new Error('Aborted')), { once: true });
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        const cur = hostReleases.get(slug);
        if (
          cur &&
          (cur.generation > body.generation || (cur.state === 'deleted' && cur.generation >= body.generation))
        ) {
          return Response.json(
            { ok: false, code: 'RELEASE_SUPERSEDED', currentGeneration: cur.generation, state: cur.state },
            { status: 409 },
          );
        }
        const deploymentId = `${slug}-g${body.generation}-${String(body.hostingDigest).slice(0, 8)}`;
        const htmlFile = (body.files as Array<{ path: string; base64: string }>).find(
          file => file.path === 'index.html',
        );
        hostReleases.set(slug, {
          state: 'active',
          generation: body.generation,
          versionId: body.versionId,
          deploymentId,
          html: htmlFile ? Buffer.from(htmlFile.base64, 'base64').toString('utf8') : '',
        });
        return Response.json({
          ok: true,
          slug,
          deploymentId,
          publishedAt: body.publishedAt,
          generation: body.generation,
        });
      }
      return new Response('Method Not Allowed', { status: 405 });
    },
  });

  let buildNum = 0;
  const inference: InferenceProvider = {
    model: 'test-pub-lifecycle',
    models: {
      chat: 'c',
      catalog: 'c',
      specialist: 'c',
      webSearch: 'c',
      appPlanning: 'p',
      appCode: 'code',
      appVisualQa: null,
    },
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
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${STOCKS}','watchlist'));return <main><h1>Release V${buildNum}</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: `main{padding:${10 + buildNum}px}`,
        }),
      ),
  };

  let failAppQueryOnce = false;
  let failPublishedVersionOnceForJob: string | null = null;
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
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
      return dwn.execute(op, options?.assertActive);
    },
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package!) : artifacts.read(req.appId!, req.versionId!)),
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, { inference, publisher });
  try {
    workspace.start();

    // 1. Build & publish v1 cleanly
    const b1 = workspace.submit(
      owner,
      'apps.build',
      { modules: [STOCKS], writeModules: [], publish: false },
      'life-b1',
    );
    await until(ledger, owner, b1.id, 'succeeded');
    const appId = (ledger.get(owner, b1.id).result as any).app.appId as string;
    const v1Id = (ledger.get(owner, b1.id).result as any).versionId as string;

    const p1 = workspace.submit(owner, 'apps.publish', { appId, versionId: v1Id }, 'life-p1');
    await until(ledger, owner, p1.id, 'succeeded');
    const p1Pub = (ledger.get(owner, p1.id).result as any).publication as { url: string; deploymentId: string };
    const slug = new URL(p1Pub.url).hostname.split('.')[0]!;
    assert.equal(hostReleases.get(slug)?.versionId, v1Id);

    // 2. Build v2, pause v2 publish before host admission, click Cancel + inject transient DWN query error (#2):
    //    MUST produce ZERO host DELETEs and leave live v1 completely intact!
    const b2 = workspace.submit(
      owner,
      'apps.build',
      { appId, modules: [STOCKS], writeModules: [], publish: false, request: 'V2' },
      'life-b2',
    );
    await until(ledger, owner, b2.id, 'succeeded');
    const v2Id = (ledger.get(owner, b2.id).result as any).versionId as string;

    holdPutOnce = true;
    const p2Cancel = workspace.submit(owner, 'apps.publish', { appId, versionId: v2Id }, 'life-p2-cancel');
    await putEnteredPromise;
    failAppQueryOnce = true;
    runner.cancel(owner, p2Cancel.id);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(ledger.get(owner, p2Cancel.id).status, 'cancelled');
    assert.equal(hostDeleteCalls, 0, 'Ordinary cancellation with transient DWN error MUST NEVER trigger host DELETE');
    assert.equal(hostReleases.get(slug)?.state, 'active');
    assert.equal(hostReleases.get(slug)?.versionId, v1Id);
    assert.equal(hostReleases.get(slug)?.deploymentId, p1Pub.deploymentId);

    // 3. Finding #3: Start a v1 republish that uploads to host then fails BEFORE DWN metadata write;
    //    then publish v2 to completion; then resume the old failed v1 job -> DWN MUST stay on v2 (matching host)!
    const oldV1Job = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.publish',
      title: 'Publish V1 interrupted',
      input: { appId, versionId: v1Id },
      idempotencyKey: 'life-p1-interrupted',
      maxAttempts: 1,
    });
    failPublishedVersionOnceForJob = oldV1Job.id;
    runner.tick();
    await until(ledger, owner, oldV1Job.id, 'failed');

    const p2 = workspace.submit(owner, 'apps.publish', { appId, versionId: v2Id }, 'life-p2-live');
    await until(ledger, owner, p2.id, 'succeeded');
    assert.equal(hostReleases.get(slug)?.versionId, v2Id);
    const appAfterV2 = (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app')).find(
      r => r.data?.appId === appId,
    )?.data as any;
    assert.equal(appAfterV2.publishedVersion, v2Id);

    // Resume old failed v1 job -> succeeds, preserves v1 historical version receipt, does NOT move DWN back to v1!
    ledger.resume(owner, oldV1Job.id);
    runner.tick();
    await until(ledger, owner, oldV1Job.id, 'succeeded');
    const appAfterOldResume = (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app')).find(
      r => r.data?.appId === appId,
    )?.data as any;
    assert.equal(hostReleases.get(slug)?.versionId, v2Id, 'Host stays on v2');
    assert.equal(
      appAfterOldResume.publishedVersion,
      v2Id,
      'Resuming superseded v1 publish MUST NOT regress DWN publishedVersion back to v1',
    );

    // 4. Deliberate rollback as a NEW publish job for v1 -> BOTH host and DWN move cleanly to v1!
    const rollbackJob = workspace.submit(owner, 'apps.publish', { appId, versionId: v1Id }, 'life-p1-rollback');
    await until(ledger, owner, rollbackJob.id, 'succeeded');
    const appAfterRollback = (await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app')).find(
      r => r.data?.appId === appId,
    )?.data as any;
    assert.equal(hostReleases.get(slug)?.versionId, v1Id, 'Deliberate rollback updates host to v1');
    assert.equal(appAfterRollback.publishedVersion, v1Id, 'Deliberate rollback updates DWN publishedVersion to v1');
  } finally {
    publisher.close();
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Step 8 (Topics 7, 10, 14, Items 4 & 5): auto-attaches files/v1, grants delete permission, keeps cross-module parent writable, and omits proxy for corsDirect sources', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: false });
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'step8-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'step8-jobs.sqlite'),
    secret: 'step8-features-secret-min-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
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
    models: {
      chat: 'c',
      catalog: 'c',
      specialist: 'c',
      webSearch: 'c',
      appPlanning: 'p',
      appCode: 'code',
      appVisualQa: null,
    },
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

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package!) : artifacts.read(req.appId!, req.versionId!)),
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, {
    inference,
    dataSources: corsSources,
    dataSourceUrl: 'https://api.example.com/api/app-data',
  });
  try {
    workspace.start();
    // Pass writeModules: [DEVICES] (child only) — Topic 10 automatically keeps required parent BELONGINGS writable too!
    const job = workspace.submit(
      owner,
      'apps.build',
      { modules: [BELONGINGS, DEVICES], writeModules: [DEVICES], publish: false },
      'step8-features-1',
    );
    await until(ledger, owner, job.id, 'succeeded');
    assert.equal(
      plannerMayWriteBelongings,
      true,
      'Required cross-module parent must stay write-eligible when child is writable',
    );

    const result = ledger.get(owner, job.id).result as { app: PersonalApp; versionId: string };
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
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Phase 2 interactive: "auto" builds concrete edits directly, asks once when ambiguous, and refreshes fixtureDate after delayed clarification', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;

  // 1) validateAppBuild preserves true, false, 'auto', omitted undefined, revisionAccess modes, and rejects invalid values.
  assert.equal(validateAppBuild({ modules: [EVENTS], interactive: 'auto', request: 'Add filter' }).interactive, 'auto');
  assert.equal(validateAppBuild({ modules: [EVENTS], interactive: true, request: 'Build' }).interactive, true);
  assert.equal(validateAppBuild({ modules: [EVENTS], interactive: false, request: 'Build' }).interactive, false);
  assert.equal(validateAppBuild({ modules: [EVENTS], request: 'Build' }).interactive, undefined);
  assert.throws(() => validateAppBuild({ modules: [EVENTS], interactive: 'sometimes' }), /Invalid app build options/);
  assert.equal(
    validateAppBuild({ modules: [EVENTS], appId: 'app-existing123', revisionAccess: 'keep' }).revisionAccess,
    'keep',
  );
  assert.equal(
    validateAppBuild({ modules: [EVENTS], appId: 'app-existing123', revisionAccess: 'allow-added' }).revisionAccess,
    'allow-added',
  );
  assert.equal(
    validateAppBuild({ modules: [EVENTS], appId: 'app-existing123', revisionAccess: 'automatic' }).revisionAccess,
    'automatic',
  );
  assert.equal(
    validateAppBuild({ modules: [EVENTS], appId: 'app-existing123', revisionAccess: 'read-only' }).revisionAccess,
    'read-only',
  );
  assert.throws(
    () => validateAppBuild({ modules: [EVENTS], appId: 'app-existing123', revisionAccess: 'full' }),
    /Invalid app revision access option/,
  );

  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  await f.approveModule(findModule('events')!.bundle);

  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'phase2-auto-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'phase2-auto-jobs.sqlite'),
    secret: 'phase2-auto-secret-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'phase2-auto-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'phase2-auto-artifacts'), sandbox });

  const observedInteractiveFlags: Array<unknown> = [];
  const observedFixtureDates: string[] = [];
  let planCall = 0;

  const validPlan = JSON.stringify({
    name: 'Events Filter',
    description: 'Browse and filter saved events.',
    dataSources: [],
    workflow: {
      outcome: 'Filter upcoming events by neighborhood.',
      interactions: [
        { description: 'Browse and filter events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
      ],
    },
  });
  const validCode = JSON.stringify({
    tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>Events</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
    css: 'main{padding:16px}',
  });

  const inference: InferenceProvider = {
    model: 'phase2-auto-test',
    models: {
      chat: 'c',
      catalog: 'c',
      specialist: 'c',
      webSearch: 'c',
      appPlanning: 'p',
      appCode: 'code',
      appVisualQa: null,
    },
    run: async input => {
      planCall++;
      const lastPayload = JSON.parse(input.messages.at(-1)!.content);
      observedInteractiveFlags.push(lastPayload.interactive);
      if (typeof lastPayload.currentDate === 'string') observedFixtureDates.push(lastPayload.currentDate);
      // Call 1 (concrete edit): direct plan without questions.
      if (planCall === 1) return reply(validPlan);
      // Call 2 (ambiguous edit, first pass): ask 1 focused question round.
      if (planCall === 2) {
        return reply(
          JSON.stringify({
            proposal: { name: 'Events Redesign', summary: 'Tailor the layout to your preference.' },
            questions: [
              {
                id: 'view',
                prompt: 'Which primary view do you prefer?',
                kind: 'single',
                options: [{ label: 'Calendar grid', recommended: true }, { label: 'Timeline list' }],
              },
            ],
          }),
        );
      }
      // Call 3 (after clarification): returns concrete plan directly.
      return reply(validPlan);
    },
    generate: async () => reply(validCode),
  };

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package!) : artifacts.read(req.appId!, req.versionId!)),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    // A) Concrete edit with interactive: 'auto' builds directly with zero question pause.
    const directJob = workspace.submit(
      owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Add a neighborhood filter bar.',
        interactive: 'auto',
        publish: false,
      },
      'phase2-auto-direct',
    );
    await until(ledger, owner, directJob.id, 'succeeded');
    assert.equal(observedInteractiveFlags[0], 'auto', 'planner receives literal "auto" without boolean coercion');

    // B) Ambiguous edit with interactive: 'auto' pauses once, then refreshes stale fixtureDate on delayed answer.
    const ambiguousJob = workspace.submit(
      owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Make this nicer.',
        interactive: 'auto',
        publish: false,
      },
      'phase2-auto-ambiguous',
    );
    await until(ledger, owner, ambiguousJob.id, 'waiting_review');
    assert.equal(observedInteractiveFlags[1], 'auto');
    // Simulate a multi-day owner wait by backdating the persisted checkpoint's fixtureDate.
    const ledgerDb = (
      ledger as unknown as {
        db: { prepare: (sql: string) => { get: (...p: unknown[]) => unknown; run: (...p: unknown[]) => unknown } };
      }
    ).db;
    const rawRow = ledgerDb.prepare('SELECT checkpoint FROM background_jobs WHERE id = ?').get(ambiguousJob.id) as {
      checkpoint: string;
    };
    assert.ok(rawRow?.checkpoint);
    const cp = (
      ledger as unknown as { unseal: (o: string, id: string, f: string, v: string) => Record<string, unknown> }
    ).unseal(owner, ambiguousJob.id, 'checkpoint', rawRow.checkpoint);
    cp.fixtureDate = '2025-01-15';
    const reEncrypted = (ledger as unknown as { seal: (o: string, id: string, f: string, v: unknown) => string }).seal(
      owner,
      ambiguousJob.id,
      'checkpoint',
      cp,
    );
    ledgerDb.prepare('UPDATE background_jobs SET checkpoint = ? WHERE id = ?').run(reEncrypted, ambiguousJob.id);

    ledger.answer(owner, ambiguousJob.id, 'Calendar grid', false);
    runner.tick();
    await until(ledger, owner, ambiguousJob.id, 'succeeded');
    assert.equal(observedInteractiveFlags[2], false, 'clarified pass switches interactive off so it builds directly');
    assert.equal(
      observedFixtureDates[2],
      new Date().toISOString().slice(0, 10),
      'delayed clarification refreshes fixtureDate to today',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Phase 3 conditional app prompt slices omit unused map/API bloat and preserve retained features across revisions', async () => {
  // 1) Unit checks on detectAppPromptCapabilities:
  const EVENTS = findModule('events')!.bundle.definition.module;
  const PLACES = findModule('places')!.bundle.definition.module;
  const RECEIPTS = findModule('receipts')!.bundle.definition.module;

  // (a) Calendar-only Events app: location field alone must NOT force Leaflet maps or public services.
  const calendarCaps = detectAppPromptCapabilities({
    request: 'Build a clean upcoming schedule calendar.',
    moduleUris: [EVENTS],
    workflowText: 'Browse upcoming events by week and filter by category.',
    designPrimaryView: 'calendar',
    dataSourceCount: 0,
    stage: 'generation',
  });
  assert.equal(calendarCaps.needsMaps, false);
  assert.equal(calendarCaps.needsFiles, false);
  assert.equal(calendarCaps.needsExternalData, false);
  assert.equal(calendarCaps.isRevision, false);
  const calendarSystem = buildAppGenerationInstructions(calendarCaps);
  assert.doesNotMatch(
    calendarSystem,
    /server\.arcgisonline\.com|geocode\.arcgis\.com|useFileMedia|Curated free keyless HTTPS services/,
  );
  assert.ok(
    calendarSystem.length < APP_GENERATION_INSTRUCTIONS.length - 5000,
    'slicing trims >5 KB of unused domain instructions',
  );

  // (b) Map revision whose edit prompt never mentions maps still retains Leaflet via previousSource.
  const mapRevisionCaps = detectAppPromptCapabilities({
    request: 'Change the accent color to forest green.',
    moduleUris: [EVENTS],
    previousApp: { description: 'Explore events in Miami.' },
    previousSource: {
      tsx: `import L from 'leaflet'; export default function App() { const m = L.map(ref.current); return <div />; }`,
      css: '',
    },
    stage: 'planning',
  });
  assert.equal(mapRevisionCaps.needsMaps, true, 'retained Leaflet import in previousSource preserves needsMaps');
  assert.equal(mapRevisionCaps.isRevision, true);
  assert.match(buildAppGenerationInstructions(mapRevisionCaps), /server\.arcgisonline\.com/);

  // (c) Direct live-feed request with dataSources: [] still gets curated public services slice.
  const weatherCaps = detectAppPromptCapabilities({
    request: 'Show upcoming events alongside a 5-day weather forecast.',
    moduleUris: [EVENTS],
    dataSourceCount: 0,
    stage: 'generation',
  });
  assert.equal(weatherCaps.needsExternalData, true);
  assert.match(buildAppGenerationInstructions(weatherCaps), /Curated free keyless HTTPS services/);

  // (d) Map diagnostic on repair flips needsMaps back on even for a non-map module.
  const repairMapCaps = detectAppPromptCapabilities({
    request: 'Simple event board.',
    moduleUris: [EVENTS],
    repairDiagnostics: '1. [EMPTY_MAP] Leaflet map rendered zero markers.',
    stage: 'repair',
  });
  assert.equal(repairMapCaps.needsMaps, true);
  assert.match(buildAppRepairInstructions(repairMapCaps), /basemaps\.cartocdn\.com/);

  // 2) Full MicroAppService build + revision flow:
  // Build 1: Receipts (auto-attaches files/v1) + Places (map-native) -> both files & maps slices included.
  // Build 2: Events revision whose prior version uses Leaflet while edit prompt never mentions maps -> retains needsMaps in planning AND codegen!
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  await f.approveModule(findModule('events')!.bundle);
  await f.approveModule(findModule('places')!.bundle);
  await f.approveModule(findModule('receipts')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'phase3-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'phase3-jobs.sqlite'),
    secret: 'phase3-test-secret-minimum-32-bytes!!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'phase3-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'phase3-artifacts'), sandbox });

  const recordedPlanOpts: Array<Record<string, unknown> | undefined> = [];
  const recordedGenSystems: string[] = [];
  let runIdx = 0;
  const inference: InferenceProvider = {
    model: 'test-phase3',
    run: async input => {
      runIdx++;
      recordedPlanOpts.push(input.appPromptOptions as Record<string, unknown> | undefined);
      if (runIdx === 1) {
        return reply(
          JSON.stringify({
            name: 'Receipts & Places',
            description: 'Track receipts and places.',
            dataSources: [],
            workflow: {
              outcome: 'Track receipts and places.',
              interactions: [
                { description: 'View receipts.', uses: [{ module: RECEIPTS, path: 'receipt', operation: 'read' }] },
                { description: 'Pin places.', uses: [{ module: PLACES, path: 'place', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      return reply(
        JSON.stringify({
          name: 'Events Explorer',
          description: 'Explore upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'Explore events.',
            interactions: [
              { description: 'Browse events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async input => {
      recordedGenSystems.push(input.system);
      const isEvents = input.prompt.includes(EVENTS);
      if (isEvents && recordedGenSystems.length === 2) {
        // First Events build embeds a Leaflet map (mentioning leaflet in TSX so revision detects retained map).
        return reply(
          JSON.stringify({
            tsx: `import React from 'react';import L from 'leaflet';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));void L;return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
            css: 'main{padding:16px}',
          }),
        );
      }
      const mod = isEvents ? EVENTS : RECEIPTS;
      const path = isEvents ? 'event' : 'receipt';
      return reply(
        JSON.stringify({
          tsx: `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${mod}','${path}'));return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: 'main{padding:16px}',
        }),
      );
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
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
    ) => (req.operation === 'build' ? artifacts.build(req.package!) : artifacts.read(req.appId!, req.versionId!)),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    // Build 1: Receipts (file links) + Places (map-native) -> needsFiles=true & needsMaps=true.
    const job1 = workspace.submit(
      owner,
      'apps.build',
      { modules: [RECEIPTS, PLACES], writeModules: [], publish: false },
      'p3-files-maps',
    );
    await until(ledger, owner, job1.id, 'succeeded');
    assert.equal(recordedPlanOpts[0]?.needsFiles, true, 'Receipts triggers needsFiles in planning');
    assert.equal(recordedPlanOpts[0]?.needsMaps, true, 'Places triggers needsMaps in planning');
    assert.match(recordedGenSystems[0], /useFileMedia/, 'Receipts build includes files/v1 useFileMedia slice');
    assert.match(recordedGenSystems[0], /server\.arcgisonline\.com/, 'Places build includes Leaflet map slice');

    // Build 2: Initial Events map app.
    const job2 = workspace.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], request: 'Build an interactive event map', publish: false },
      'p3-events-map',
    );
    await until(ledger, owner, job2.id, 'succeeded');
    const done2 = ledger.get(owner, job2.id);
    const eventsAppId = (done2?.result as { app: { appId: string } }).app.appId;
    assert.equal(recordedPlanOpts[1]?.needsMaps, true);

    // Build 3: Revise that Events app with a prompt that NEVER mentions maps -> previousSource preserves needsMaps!
    const job3 = workspace.submit(
      owner,
      'apps.build',
      {
        appId: eventsAppId,
        modules: [EVENTS],
        writeModules: [],
        request: 'Switch the accent color to emerald.',
        interactive: 'auto',
        publish: false,
      },
      'p3-events-rev',
    );
    await until(ledger, owner, job3.id, 'succeeded');
    assert.equal(recordedPlanOpts[2]?.isRevision, true);
    assert.equal(
      recordedPlanOpts[2]?.needsMaps,
      true,
      'planning retains needsMaps from previousSource even when edit prompt omits map keywords',
    );
    assert.match(
      recordedGenSystems[2],
      /server\.arcgisonline\.com/,
      'codegen retains Leaflet map slice during revision',
    );
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Phase 4 separate attempt counters, escalation schedule (medium->high, truncation->low), visual polish isolation, and 720s build deadline budgeting', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  await f.approveModule(findModule('events')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'phase4-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'phase4-jobs.sqlite'),
    secret: 'phase4-test-secret-minimum-32-bytes!!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'phase4-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'phase4-artifacts'), sandbox });

  const validTsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main><h1>Events</h1>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`;
  const brokenTsx = `import React from 'react'; export default function App() { return <main>{missingSymbol}</main>; }`;
  const samplePreviews = [
    {
      id: 'desktop-overview',
      caption: 'Desktop',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('shot').toString('base64'),
    },
  ];

  // Scenario A: Escalation + Truncation Precedence + Visual Polish Isolation
  // Attempt 1 (initial): medium / 48000 -> broken TSX -> sourceRepairs becomes 1
  // Attempt 2 (1st source repair): medium / 48000 -> broken TSX -> sourceRepairs becomes 2
  // Attempt 3 (2nd source repair): high / 64000 -> truncated (finishReason='length') -> formatRepairs becomes 1, lastCodeTruncated=true
  // Attempt 4 (truncation retry): low / 48000 (precedence!) -> valid TSX -> compiles!
  // Visual QA fails -> visualRepairs becomes 1, sourceRepairs stays 2!
  // Attempt 5 (visual polish): medium / 48000 (NOT high, because visual polish is isolated!) -> valid TSX -> succeeds!
  const recordedCodeCalls: Array<{ reasoningEffort?: string; maxTokens?: number; timeoutMs?: number }> = [];
  let codeAttemptIdx = 0;
  let vqaTriggered = false;
  const inferenceA: InferenceProvider = {
    model: 'test-phase4-a',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Schedule App',
          description: 'Browse upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async input => {
      if (input.purpose === 'app-visual-qa') {
        vqaTriggered = true;
        return {
          content: JSON.stringify({
            pass: false,
            summary: 'Fix header contrast.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-overview',
                category: 'contrast',
                message: 'Low header contrast.',
              },
            ],
          }),
          model: 'deepseek/deepseek-v4.1-flash-1214',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
          finishReason: 'stop',
        };
      }
      codeAttemptIdx++;
      recordedCodeCalls.push({
        reasoningEffort: input.reasoningEffort,
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
      });
      if (codeAttemptIdx <= 2) {
        return reply(JSON.stringify({ tsx: brokenTsx, css: 'main{padding:16px}' }));
      }
      if (codeAttemptIdx === 3) {
        return {
          ...reply('{"tsx":"truncated...'),
          finishReason: 'length',
        };
      }
      return reply(JSON.stringify({ tsx: validTsx, css: 'main{padding:16px}' }));
    },
  };
  const coordinatorA = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
    ) => {
      if (req.operation === 'build') {
        const built = await artifacts.build(req.package!);
        return { ...built, previews: samplePreviews };
      }
      return artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;
  const workspaceA = new BackgroundWorkspace(coordinatorA, { inference: inferenceA });
  try {
    workspaceA.start();
    const jobA = workspaceA.submit(
      owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: false },
      'p4-escalation',
    );
    await until(ledger, owner, jobA.id, 'succeeded');
    assert.equal(vqaTriggered, true, 'visual QA runs even after 2 source repairs');
    assert.equal(recordedCodeCalls.length, 5);
    assert.deepEqual(
      recordedCodeCalls.map(c => [c.reasoningEffort, c.maxTokens]),
      [
        ['medium', 48_000], // initial
        ['medium', 48_000], // 1st source repair
        ['high', 64_000], // 2nd source repair
        ['low', 48_000], // truncation retry takes precedence over 2nd+ source repair
        ['medium', 48_000], // visual polish stays at medium/48k, never escalates to high
      ],
    );
    for (const c of recordedCodeCalls) {
      assert.ok(
        typeof c.timeoutMs === 'number' && c.timeoutMs > 0 && c.timeoutMs <= 240_000,
        'bounded timeoutMs passed to codegen',
      );
    }
    const jobSummary = ledger.get(owner, jobA.id);
    assert.equal(
      jobSummary.progress?.repairs,
      2,
      'sourceRepairs stays 2 (visual polish did not inflate sourceRepairs)',
    );
    assert.equal(jobSummary.progress?.visualRepairs, 1);
    assert.equal(jobSummary.progress?.formatRepairs, 1);

    // Scenario B1: Expired build deadline before planning fails immediately with APP_BUILD_DEADLINE (zero replan loop).
    const micro = new MicroAppService(workspaceA, {});
    const deadlineJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Deadline test',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'p4-deadline',
    });
    const lease = ledger.claim(30_000, ['apps.build'])!;
    assert.equal(lease.job.id, deadlineJob.id);
    const ac = new AbortController();
    await assert.rejects(
      micro.build(lease.input, {
        lease,
        signal: ac.signal,
        deadlineAt: Date.now() + 30_000,
        assertActive: () => {},
        checkpoint: (stage, val) => ledger.checkpoint(lease, stage, val),
      }),
      (err: unknown) =>
        err instanceof JobExecutionError && err.code === 'APP_BUILD_DEADLINE' && err.retryable === false,
    );
    ledger.fail(lease, { code: 'APP_BUILD_DEADLINE', message: 'deadline' }, { retryable: false });

    // Scenario B2: Expired build deadline AFTER :app-started marks persisted app 'failed' (never stuck 'building').
    let clockDeadline = Date.now() + 200_000;
    const deadlineAfterStartInference: InferenceProvider = {
      model: 'test-phase4-b2',
      run: async () => {
        // After planning succeeds, advance deadline inside the 90s finalize reserve so codegen stops cleanly.
        clockDeadline = Date.now() + 30_000;
        return reply(
          JSON.stringify({
            name: 'Deadline Guard App',
            description: 'Browse upcoming events.',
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
      generate: async () => {
        throw new Error('codegen must not run once deadline reserve is reached');
      },
    };
    const workspaceB2 = new BackgroundWorkspace(coordinatorA, { inference: deadlineAfterStartInference });
    const microB2 = new MicroAppService(workspaceB2, {});
    const deadlineJob2 = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Deadline after start test',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'p4-deadline-b2',
    });
    const lease2 = ledger.claim(30_000, ['apps.build'])!;
    assert.equal(lease2.job.id, deadlineJob2.id);
    const ac2 = new AbortController();
    await assert.rejects(
      microB2.build(lease2.input, {
        lease: lease2,
        signal: ac2.signal,
        get deadlineAt() {
          return clockDeadline;
        },
        assertActive: () => {},
        checkpoint: (stage, val) => ledger.checkpoint(lease2, stage, val),
      }),
      (err: unknown) =>
        err instanceof JobExecutionError && err.code === 'APP_BUILD_DEADLINE' && err.retryable === false,
    );
    const persistedApps = (await workspaceB2.apps(owner)).apps;
    const failedApp = persistedApps.find(a => a.name === 'Deadline Guard App');
    assert.ok(failedApp, 'started app record exists');
    assert.equal(failedApp.status, 'failed', 'terminal deadline cleanup flips started app from building to failed');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('PR #23 regressions: delete-only revisions, implicit files/v1 diff, singular question guards, literal fetch() detection, and hard-timeout verification cleanup', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const RECEIPTS = findModule('receipts')!.bundle.definition.module;
  const FILES = 'https://enbox.id/modules/files/v1';

  // 1) P2 #5: detectAppPromptCapabilities matches literal-URL fetch('...'), fetch("..."), and fetch(`...`).
  for (const snippet of [
    `fetch('https://api.frankfurter.dev/v1/latest')`,
    `fetch("https://api.open-meteo.com/v1/forecast")`,
    'fetch(`https://api.coinbase.com/v2/prices/BTC-USD/spot`)',
  ]) {
    const caps = detectAppPromptCapabilities({
      request: 'Tweak spacing.',
      moduleUris: [EVENTS],
      previousSource: { tsx: `export default function App(){ void ${snippet}; return null; }`, css: '' },
      stage: 'generation',
    });
    assert.equal(caps.needsExternalData, true, `must detect retained external fetch for ${snippet}`);
  }

  // 2) P1 #4: planningModule + validateAppWorkflow enforce delete-only bindings without promoting to write.
  const eventsEntry = findModule('events')!;
  const deleteOnlyPlanMod = planningModule(
    eventsEntry,
    { module: EVENTS, fingerprint: 'fp', paths: ['event'], permissions: ['read', 'delete'] },
    false,
    true,
  );
  assert.equal(deleteOnlyPlanMod.mayRequestWrite, false);
  assert.equal(deleteOnlyPlanMod.mayRequestDelete, true);
  assert.deepEqual(deleteOnlyPlanMod.paths[0].operations, ['read', 'delete']);
  assert.throws(
    () =>
      validateAppWorkflow(
        {
          outcome: 'Create events.',
          interactions: [{ description: 'Add event.', uses: [{ module: EVENTS, path: 'event', operation: 'create' }] }],
        },
        [deleteOnlyPlanMod],
      ),
    /Write operations are not available/,
  );
  const validDeleteWorkflow = validateAppWorkflow(
    {
      outcome: 'Clean up old events.',
      interactions: [
        { description: 'Delete stale event.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
      ],
    },
    [deleteOnlyPlanMod],
  );
  assert.equal(validDeleteWorkflow.interactions[0].uses[0].operation, 'delete');

  // 3) End-to-end MicroAppService checks for P1 #4, P2 #2, P2 #3, P2 #4:
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  await f.approveModule(eventsEntry.bundle);
  await f.approveModule(findModule('receipts')!.bundle);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'pr23-apps-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'pr23-apps-jobs.sqlite'),
    secret: 'pr23-apps-regression-secret-32-bytes!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'pr23-apps-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'pr23-apps-artifacts'), sandbox });

  const validEventsDeleteTsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const col=app.collection('${EVENTS}','event');const{records}=useStore(col);return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.map(r=><button key={r.record.id} type="button" onClick={()=>void col.delete.run(r.record.id)}>Remove</button>)}</main>}`;
  const validEventsReadTsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${EVENTS}','event'));return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`;
  const validReceiptsTsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${RECEIPTS}','receipt'));return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`;

  let phase:
    | 'delete_only_init'
    | 'delete_only_revise'
    | 'receipts_init'
    | 'receipts_revise'
    | 'singular_direct'
    | 'singular_omitted'
    | 'singular_repeat'
    | 'verify_timeout' = 'delete_only_init';
  let observedDeleteRevisePlanPayload: any;
  let observedReceiptsRevisePreviousApp: any;
  let singularDirectCalls = 0;
  let singularOmittedCalls = 0;
  let singularRepeatCalls = 0;

  const inference: InferenceProvider = {
    model: 'test-pr23-apps',
    run: async input => {
      const payload = parsePlanningPayload(input.messages);
      if (phase === 'delete_only_init') {
        return reply(
          JSON.stringify({
            name: 'Event Cleaner',
            description: 'Delete stale events.',
            dataSources: [],
            workflow: {
              outcome: 'Delete stale events.',
              interactions: [
                { description: 'Delete event.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'delete_only_revise') {
        observedDeleteRevisePlanPayload = payload;
        return reply(
          JSON.stringify({
            name: 'Event Cleaner',
            description: 'Delete stale events with dark theme.',
            dataSources: [],
            workflow: {
              outcome: 'Delete stale events.',
              interactions: [
                { description: 'Delete event.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'receipts_init') {
        return reply(
          JSON.stringify({
            name: 'Receipt Vault',
            description: 'Browse receipts.',
            dataSources: [],
            workflow: {
              outcome: 'Browse receipts.',
              interactions: [
                { description: 'List receipts.', uses: [{ module: RECEIPTS, path: 'receipt', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'receipts_revise') {
        observedReceiptsRevisePreviousApp = payload.previousApp;
        return reply(
          JSON.stringify({
            name: 'Receipt Vault',
            description: 'Browse receipts in green theme.',
            dataSources: [],
            workflow: {
              outcome: 'Browse receipts.',
              interactions: [
                { description: 'List receipts.', uses: [{ module: RECEIPTS, path: 'receipt', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'singular_direct') {
        singularDirectCalls++;
        if (singularDirectCalls === 1) {
          return reply(JSON.stringify({ question: 'Board or list?' }));
        }
        return reply(
          JSON.stringify({
            name: 'Direct Events',
            description: 'View events.',
            dataSources: [],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'singular_omitted') {
        singularOmittedCalls++;
        if (singularOmittedCalls === 1) {
          // Exact same singular question response as singular_direct, used to verify the
          // intentional interactive: false vs omitted (undefined) contract side by side.
          return reply(JSON.stringify({ question: 'Board or list?' }));
        }
        return reply(
          JSON.stringify({
            name: 'Omitted Interactive Events',
            description: 'View events.',
            dataSources: [],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'singular_repeat') {
        singularRepeatCalls++;
        if (singularRepeatCalls <= 2) {
          return reply(
            JSON.stringify({ question: singularRepeatCalls === 1 ? 'First question?' : 'Second loop question?' }),
          );
        }
        return reply(
          JSON.stringify({
            name: 'Answered Events',
            description: 'View events.',
            dataSources: [],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      return reply(
        JSON.stringify({
          name: 'Slow Verify App',
          description: 'View events.',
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
    generate: async input => {
      const isReceipts = input.prompt.includes(RECEIPTS);
      const isDeletePhase = phase === 'delete_only_init' || phase === 'delete_only_revise';
      return reply(
        JSON.stringify({
          tsx: isReceipts ? validReceiptsTsx : isDeletePhase ? validEventsDeleteTsx : validEventsReadTsx,
          css: 'main{padding:16px}',
        }),
      );
    },
  };

  let hangVerificationOnSignal = false;
  let onVerificationEntered: (() => void) | undefined;
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      op: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(op, options?.assertActive),
    appArtifact: async (
      _owner: string,
      req: { operation: 'build' | 'read'; package?: AppBuildPackage; appId?: string; versionId?: string },
      signal?: AbortSignal,
    ) => {
      if (req.operation === 'build' && hangVerificationOnSignal) {
        onVerificationEntered?.();
        return await new Promise<AppArtifact>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return req.operation === 'build' ? artifacts.build(req.package!) : artifacts.read(req.appId!, req.versionId!);
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });

  try {
    workspace.start();

    // P1 #4: Existing delete-only app revised with "Keep current access" (writeModules omitted)
    // stays strictly ['read', 'delete'] and NEVER becomes writable!
    phase = 'delete_only_init';
    const delInit = workspace.submit(owner, 'apps.build', { modules: [EVENTS], publish: false }, 'pr23-del-init');
    await until(ledger, owner, delInit.id, 'succeeded');
    const delApp = (ledger.get(owner, delInit.id).result as { app: PersonalApp }).app;
    assert.deepEqual(delApp.manifest.bindings[0].permissions, ['read', 'delete']);

    phase = 'delete_only_revise';
    const delRev = workspace.submit(
      owner,
      'apps.build',
      {
        appId: delApp.appId,
        modules: [EVENTS],
        request: 'Switch to a darker color palette.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-del-rev',
    );
    await until(ledger, owner, delRev.id, 'succeeded');
    assert.equal(
      observedDeleteRevisePlanPayload.modules[0].mayRequestWrite,
      false,
      'delete-only binding must keep mayRequestWrite=false on Keep current access revision',
    );
    assert.equal(
      observedDeleteRevisePlanPayload.modules[0].mayRequestDelete,
      true,
      'delete-only binding preserves mayRequestDelete=true',
    );
    assert.deepEqual(observedDeleteRevisePlanPayload.modules[0].paths[0].operations, ['read', 'delete']);
    const revisedDelApp = (ledger.get(owner, delRev.id).result as { app: PersonalApp }).app;
    assert.deepEqual(
      revisedDelApp.manifest.bindings[0].permissions,
      ['read', 'delete'],
      'manifest binding must remain strictly read+delete (no write promotion)',
    );

    // P2 #4: Styling-only revision of Receipts app (with auto-attached files/v1) never reports files/v1 as removed.
    phase = 'receipts_init';
    const recInit = workspace.submit(
      owner,
      'apps.build',
      { modules: [RECEIPTS], writeModules: [], publish: false },
      'pr23-rec-init',
    );
    await until(ledger, owner, recInit.id, 'succeeded');
    const recApp = (ledger.get(owner, recInit.id).result as { app: PersonalApp }).app;
    assert.ok(
      recApp.manifest.bindings.some(b => b.module === FILES),
      'initial Receipts build auto-attached files/v1',
    );

    phase = 'receipts_revise';
    const recRev = workspace.submit(
      owner,
      'apps.build',
      {
        appId: recApp.appId,
        modules: [RECEIPTS],
        request: 'Use a green accent color.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-rec-rev',
    );
    await until(ledger, owner, recRev.id, 'succeeded');
    assert.equal(
      observedReceiptsRevisePreviousApp?.removedModules,
      undefined,
      'implicit files/v1 dependency must not be listed in removedModules',
    );

    // P2 #3a (paired): Compare the exact same singular { question: "Board or list?" } response
    // under interactive: false (rejected -> replans directly) vs interactive omitted (pauses once -> builds after answer).
    phase = 'singular_direct';
    const dirJob = workspace.submit(
      owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Show my events.',
        interactive: false,
        publish: false,
      },
      'pr23-singular-direct',
    );
    await until(ledger, owner, dirJob.id, 'succeeded');
    assert.equal(singularDirectCalls, 2, 'interactive: false rejected singular question and replanned without pausing');

    phase = 'singular_omitted';
    const omittedJob = workspace.submit(
      owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Show my events.',
        publish: false,
      },
      'pr23-singular-omitted',
    );
    await until(ledger, owner, omittedJob.id, 'waiting_review');
    const omittedWait = ledger.get(owner, omittedJob.id).result as { question?: string };
    assert.equal(
      omittedWait?.question,
      'Board or list?',
      'omitted interactive intentionally allows a single blocking singular question',
    );
    ledger.answer(owner, omittedJob.id, 'Board', false);
    runner.tick();
    await until(ledger, owner, omittedJob.id, 'succeeded');
    assert.equal(singularOmittedCalls, 2, 'omitted interactive resumes cleanly after the single question is answered');

    // P2 #3b: After the user answers once, a repeated singular { question } is rejected instead of looping.
    phase = 'singular_repeat';
    const repJob = workspace.submit(
      owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Organize events.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-singular-repeat',
    );
    await until(ledger, owner, repJob.id, 'waiting_review');
    ledger.answer(owner, repJob.id, 'Use a timeline.', false);
    runner.tick();
    await until(ledger, owner, repJob.id, 'succeeded');
    assert.equal(
      singularRepeatCalls,
      3,
      'repeated singular question after clarification was rejected and replanned instead of pausing a second time',
    );

    // P2 #2: Hard deadline abort DURING verification on final attempt still flips persisted app from 'building' to 'failed'.
    phase = 'verify_timeout';
    hangVerificationOnSignal = true;
    const micro = new MicroAppService(workspace, {});
    const vtJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Hard verify timeout',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'pr23-hard-verify-timeout',
      maxAttempts: 1,
    });
    const vtLease = ledger.claim(30_000, ['apps.build'])!;
    assert.equal(vtLease.job.id, vtJob.id);
    const hardDeadlineController = new AbortController();
    const hardCancelController = new AbortController();
    let deadlineReached = false;
    let dynamicDeadlineAt = Date.now() + 600_000;
    onVerificationEntered = () => {
      setTimeout(() => {
        deadlineReached = true;
        dynamicDeadlineAt = Date.now() - 1;
        hardDeadlineController.abort(new DOMException('Timeout', 'TimeoutError'));
      }, 10);
    };
    await assert.rejects(
      micro.build(vtLease.input, {
        lease: vtLease,
        signal: hardDeadlineController.signal,
        get deadlineAt() {
          return dynamicDeadlineAt;
        },
        deadlineExceeded: () => deadlineReached && !hardCancelController.signal.aborted,
        cleanupSignal: hardCancelController.signal,
        assertLeaseActive: () => ledger.assertLease(vtLease),
        cleanupCheckpoint: (stage, val) => ledger.checkpoint(vtLease, stage, val),
        assertActive: () => {
          hardDeadlineController.signal.throwIfAborted();
          ledger.assertLease(vtLease);
        },
        checkpoint: (stage, val) => {
          hardDeadlineController.signal.throwIfAborted();
          ledger.checkpoint(vtLease, stage, val);
        },
      }),
    );
    ledger.fail(vtLease, { code: 'JOB_TIMED_OUT', message: 'timeout' }, { retryable: false });
    const appsAfterHardTimeout = (await workspace.apps(owner)).apps;
    const timedOutApp = appsAfterHardTimeout.find(a => a.name === 'Slow Verify App');
    assert.ok(timedOutApp, 'started app record exists after hard verification timeout');
    assert.equal(
      timedOutApp.status,
      'failed',
      'hard timeout during verification must flip draft from building to failed',
    );

    // P1 follow-up: "Keep current access" does NOT expand a read-only parent collection, and
    // "Allow edits on added" (writeModules: [...existingWrites, ...added]) preserves existing
    // read-only AND delete-only collections while making only newly added collections writable!
    hangVerificationOnSignal = false;
    const ACCOUNTS = findModule('financial-accounts')!.bundle.definition.module;
    const HOLDINGS = findModule('investment-holdings')!.bundle.definition.module;
    const PLACES = findModule('places')!.bundle.definition.module;
    await f.approveModule(findModule('financial-accounts')!.bundle);
    await f.approveModule(findModule('investment-holdings')!.bundle);
    await f.approveModule(findModule('places')!.bundle);

    // Seed an existing app with read-only parent ACCOUNTS + writable child HOLDINGS + delete-only EVENTS.
    const seededAppId = 'app-perm-rev-123456';
    const seededApp: PersonalApp = {
      schemaVersion: 1,
      appId: seededAppId,
      name: 'Portfolio Cleaner',
      description: 'Read accounts, update holdings, delete stale events.',
      status: 'preview',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      manifest: {
        schemaVersion: 1,
        appId: seededAppId,
        name: 'Portfolio Cleaner',
        description: 'Read accounts, update holdings, delete stale events.',
        runtimeVersion: 1,
        bindings: [
          { module: ACCOUNTS, fingerprint: 'seed-acc', paths: ['account'], permissions: ['read'] },
          { module: HOLDINGS, fingerprint: 'seed-hold', paths: ['account/position'], permissions: ['read', 'write'] },
          { module: EVENTS, fingerprint: 'seed-ev', paths: ['event'], permissions: ['read', 'delete'] },
        ],
        dataSources: [],
      },
    };
    await workspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'seed-perm-app',
    );

    const observedPermPayloads: Array<any> = [];
    const permInference: InferenceProvider = {
      model: 'test-perm-rev',
      run: async input => {
        const p = parsePlanningPayload(input.messages);
        observedPermPayloads.push(p);
        const mods = p.modules.map((m: { module: string }) => m.module);
        return reply(
          JSON.stringify({
            name: 'Portfolio Cleaner',
            description: 'Updated.',
            dataSources: [],
            workflow: {
              outcome: 'Browse accounts and manage holdings.',
              interactions: [
                { description: 'Read accounts.', uses: [{ module: ACCOUNTS, path: 'account', operation: 'read' }] },
                {
                  description: 'Update holdings.',
                  uses: [{ module: HOLDINGS, path: 'account/position', operation: 'update' }],
                },
                { description: 'Delete stale events.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
                ...(mods.includes(PLACES)
                  ? [{ description: 'Add places.', uses: [{ module: PLACES, path: 'place', operation: 'create' }] }]
                  : []),
              ],
            },
          }),
        );
      },
      generate: async input => {
        const hasPlaces = JSON.parse(input.prompt).manifest.bindings.some(
          (b: { module: string }) => b.module === PLACES,
        );
        const tsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const acc=useStore(app.collection('${ACCOUNTS}','account'));const holdFamily=app.collection('${HOLDINGS}','account/position');const holdCol=holdFamily.within(acc.records[0]?.record.contextId??'c');const holds=useStore(holdCol);const evCol=app.collection('${EVENTS}','event');const evs=useStore(evCol);${hasPlaces ? `const plCol=app.collection('${PLACES}','place');const pls=useStore(plCol);` : ''}return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{holds.records.length}{evs.records.length}${hasPlaces ? '{pls.records.length}' : ''}<button onClick={()=>void holdCol.patch.run({id:'1',patch:{quantity:'2'}})}>Upd</button><button onClick={()=>void evCol.delete.run('1')}>Del</button>${hasPlaces ? `<button onClick={()=>void plCol.create.run({name:'Spot'})}>Add</button>` : ''}</main>}`;
        return reply(JSON.stringify({ tsx, css: 'main{padding:16px}' }));
      },
    };
    const permWorkspace = new BackgroundWorkspace(coordinator, { inference: permInference });
    permWorkspace.start();

    // (a) Keep current access (writeModules omitted / revisionAccess: 'keep'): read-only parent ACCOUNTS
    // MUST NOT expand to write, and write-only HOLDINGS MUST NOT expand to delete!
    const keepJob = permWorkspace.submit(
      owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS],
        revisionAccess: 'keep',
        request: 'Refresh typography.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-keep-parent-ro',
    );
    await until(ledger, owner, keepJob.id, 'succeeded');
    type PlanMod = {
      module: string;
      mayRequestWrite: boolean;
      mayRequestDelete?: boolean;
      paths: Array<{ operations: string[] }>;
    };
    const effectiveDelete = (m: PlanMod | undefined) => (m ? (m.mayRequestDelete ?? m.mayRequestWrite) : undefined);
    const keepMods = observedPermPayloads[0].modules as PlanMod[];
    assert.equal(
      keepMods.find(m => m.module === ACCOUNTS)?.mayRequestWrite,
      false,
      'Keep current access must NOT expand read-only parent to writable',
    );
    assert.equal(effectiveDelete(keepMods.find(m => m.module === ACCOUNTS)), false);
    assert.equal(keepMods.find(m => m.module === HOLDINGS)?.mayRequestWrite, true);
    assert.equal(
      effectiveDelete(keepMods.find(m => m.module === HOLDINGS)),
      false,
      'Keep current access must NOT expand write-only binding to delete',
    );
    assert.equal(keepMods.find(m => m.module === HOLDINGS)?.paths[0].operations.includes('delete'), false);
    assert.equal(keepMods.find(m => m.module === EVENTS)?.mayRequestWrite, false);
    assert.equal(effectiveDelete(keepMods.find(m => m.module === EVENTS)), true);

    // (b) Allow edits on added (revisionAccess: 'allow-added'):
    // Existing bindings keep exact per-operation permissions (ACCOUNTS read-only, HOLDINGS write-only WITHOUT delete,
    // EVENTS delete-only WITHOUT write), while newly added PLACES is eligible for write & delete!
    const addedJob = permWorkspace.submit(
      owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS, PLACES],
        revisionAccess: 'allow-added',
        request: 'Add a places tab.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-allow-added-only',
    );
    await until(ledger, owner, addedJob.id, 'succeeded');
    const addedMods = observedPermPayloads[1].modules as PlanMod[];
    assert.equal(
      addedMods.find(m => m.module === ACCOUNTS)?.mayRequestWrite,
      false,
      'Allow edits on added must keep existing read-only parent read-only',
    );
    assert.equal(effectiveDelete(addedMods.find(m => m.module === ACCOUNTS)), false);
    assert.equal(
      addedMods.find(m => m.module === HOLDINGS)?.mayRequestWrite,
      true,
      'Allow edits on added preserves existing write permission',
    );
    assert.equal(
      effectiveDelete(addedMods.find(m => m.module === HOLDINGS)),
      false,
      'Allow edits on added must NOT expand existing read/write binding to delete',
    );
    assert.equal(
      addedMods.find(m => m.module === HOLDINGS)?.paths[0].operations.includes('delete'),
      false,
      'Allow edits on added must NOT expose delete on existing read/write paths',
    );
    assert.equal(
      addedMods.find(m => m.module === EVENTS)?.mayRequestWrite,
      false,
      'Allow edits on added must keep existing delete-only collection non-writable',
    );
    assert.equal(
      effectiveDelete(addedMods.find(m => m.module === EVENTS)),
      true,
      'Allow edits on added must preserve existing delete-only capability',
    );
    assert.equal(
      addedMods.find(m => m.module === PLACES)?.mayRequestWrite,
      true,
      'Newly added collection becomes writable',
    );
    assert.equal(
      effectiveDelete(addedMods.find(m => m.module === PLACES)),
      true,
      'Newly added collection becomes deletable',
    );

    // (c) Direct/legacy API caller omitting revisionAccess and passing writeModules: [HOLDINGS, PLACES]
    // also preserves HOLDINGS as write-only WITHOUT expanding delete!
    await permWorkspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'reseed-perm-app-legacy',
    );
    const legacyAddedJob = permWorkspace.submit(
      owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS, PLACES],
        writeModules: [HOLDINGS, PLACES],
        request: 'Add places via writeModules.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-legacy-write-modules-added',
    );
    await until(ledger, owner, legacyAddedJob.id, 'succeeded');
    const legacyMods = observedPermPayloads[2].modules as PlanMod[];
    assert.equal(legacyMods.find(m => m.module === HOLDINGS)?.mayRequestWrite, true);
    assert.equal(
      effectiveDelete(legacyMods.find(m => m.module === HOLDINGS)),
      false,
      'Explicit writeModules on revision must NOT expand existing read/write binding to delete',
    );
    assert.equal(legacyMods.find(m => m.module === HOLDINGS)?.paths[0].operations.includes('delete'), false);
    assert.equal(legacyMods.find(m => m.module === PLACES)?.mayRequestWrite, true);
    assert.equal(effectiveDelete(legacyMods.find(m => m.module === PLACES)), true);

    // (d) Choose based on app features (revisionAccess: 'automatic'): reconsiders write & delete on ALL collections!
    await permWorkspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'reseed-perm-app-auto',
    );
    const autoJob = permWorkspace.submit(
      owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS, PLACES],
        revisionAccess: 'automatic',
        request: 'Let me manage all four collections freely.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-auto-reconsider',
    );
    await until(ledger, owner, autoJob.id, 'succeeded');
    const autoMods = observedPermPayloads[3].modules as PlanMod[];
    for (const uri of [ACCOUNTS, HOLDINGS, EVENTS, PLACES]) {
      assert.equal(
        autoMods.find(m => m.module === uri)?.mayRequestWrite,
        true,
        `automatic revision reconsiders write for ${uri}`,
      );
      assert.equal(
        effectiveDelete(autoMods.find(m => m.module === uri)),
        true,
        `automatic revision reconsiders delete for ${uri}`,
      );
      assert.equal(autoMods.find(m => m.module === uri)?.paths[0].operations.includes('delete'), true);
    }
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

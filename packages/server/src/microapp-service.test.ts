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
import { internalWorkspaceBundle, APP_CACHE_PROTOCOL_URI, APPS_PROTOCOL_URI, BACKGROUND_CONTEXT_ID, PersonalAppsProtocol, WorkspaceProtocol } from '@briand/shared/workspace-protocol';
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
import { BackgroundJobRunner, type JobExecutionContext } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { WorkerSandboxManager } from './worker-sandbox.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import type { InferenceProvider, InferenceResult } from './inference.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { AppDataSources } from './app-data-sources.js';
import { sourceArchiveZip } from './zip-archive.js';
import { InMemoryMcpStore, MemoryMcpServer } from './mcp/mcp-server.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { APP_GENERATION_INSTRUCTIONS, APP_REPAIR_INSTRUCTIONS, MicroAppService, parseAppSource, validateAppBuild } from './microapp-service.js';
import { resolveAppModelVariants } from '@briand/shared/app-model-variants';
import { appGenerationPrompt, appPathCapabilities, appPlanningMessages, planningModule, sanitizeAppQuestions, validateAppWorkflow } from './microapp-planning.js';
import { appBindingPaths, appModuleParentOptions, reachableAppPaths } from '@briand/shared/personal-apps';

const reply = (content: string): InferenceResult => ({ content, model: 'test-app-builder', reasoningDetails: [], usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }, durationMs: 10, subagents: [], generationIds: [], finishReason: 'stop', toolRuns: [], actions: [] });
const parsePlanningPayload = (messages: ReadonlyArray<{ content: string }>) => {
  const parts = messages.map(m => JSON.parse(m.content));
  const last = parts.at(-1) ?? {};
  return {
    modules: parts.flatMap(part => part.modules ?? []),
    clarifications: parts.flatMap(part => part.clarification !== undefined ? [part.clarification] : []),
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
    if (job.status === 'failed' || (job.status.startsWith('waiting_') && status !== job.status)) assert.fail(JSON.stringify(job));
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
  assert.deepEqual(parseAppSource('Here it is.\n```tsx\n' + tsx + '\n```\n\n```css\n' + css + '\n```\nDone.'), { tsx, css });
  assert.deepEqual(parseAppSource('```json\n' + JSON.stringify({ tsx, css }) + '\n```'), { tsx, css });
  // A model sometimes fences the code inside the JSON strings; left in, the fence breaks every template literal.
  assert.deepEqual(parseAppSource(JSON.stringify({ tsx: '```tsx\n' + tsx + '\n```', css: '```css\n' + css + '\n```' })), { tsx, css });
  // Incomplete or empty packages are not source.
  assert.equal(parseAppSource('```tsx\n' + tsx), undefined);
  assert.equal(parseAppSource('```tsx\n' + tsx + '\n```'), undefined);
  assert.equal(parseAppSource('{"tsx": "   ", "css": ""}'), undefined);
  assert.equal(parseAppSource('I could not build this app.'), undefined);
  // The specification echoed back has no source in it.
  assert.equal(parseAppSource('{"request":"","clarifications":[],"workflow":{"outcome":"x","interactions":[]}}'), undefined);
  assert.equal(parseAppSource('```tsx\n' + 'x'.repeat(128_001) + '\n```\n```css\n\n```'), undefined);
});

test('generation instructions teach full-viewport standalone dapp craft without naming specific demo apps', () => {
  assert.doesNotMatch(APP_GENERATION_INSTRUCTIONS, /\b(?:notesd|dnoted)\b/i);
  assert.doesNotMatch(APP_GENERATION_INSTRUCTIONS, /runtime header already spans/i);
  assert.match(APP_GENERATION_INSTRUCTIONS, /100dvh/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /data-theme="dark"/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\boneOf\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\buseWallet\b/);
  assert.match(APP_GENERATION_INSTRUCTIONS, /React DOM/i);
  assert.match(APP_GENERATION_INSTRUCTIONS, /\.\/bridge/);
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
    assert.match(findModule(id)!.bundle.definition.metadata?.agentGuidance ?? '', /https:\/\/enbox\.id\/modules\/places\/v1/);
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
  assert.match(describeServicePurpose('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'), /basemap tiles/i);
  assert.match(describeServicePurpose('https://a.tile.openstreetmap.fr/hot/10/280/425.png'), /basemap tiles/i);
  assert.match(describeServicePurpose('https://tile.openstreetmap.org/10/280/425.png'), /basemap tiles/i);
  assert.match(describeServicePurpose('https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&forStorage=false'), /map coordinates/i);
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
  const many = Array.from({length: 100}, (_, i) => 'https://modules.example/' + i);
  assert.deepEqual(validateAppBuild({ modules: [...many, many[0]], writeModules: many }).modules, many);
  assert.throws(() => validateAppBuild({ ...input, request: 1 }), /description/);
  assert.throws(() => validateAppBuild({ ...input, request: 'a'.repeat(4001) }), /4,000/);
  assert.equal(validateAppBuild({ ...input, modelVariant: 'hydrogen-inkling' }).modelVariant, 'hydrogen-inkling');
  assert.throws(() => validateAppBuild({ ...input, modelVariant: 'anthropic/claude-fable-5.2' }), /variant/i);
});

test('workflow verification accepts useful read interactions and confines planned actions to supported paths and permissions', () => {
  const projections = ['tasks', 'stock-watchlists'].map((id, i) => {
    const item = findModule(id)!;
    return planningModule(item, { module: item.bundle.definition.module, paths: appBindingPaths(item.bundle), fingerprint: '', permissions: ['read'] }, i === 0);
  });
  const [tasks, stocks] = projections;
  assert.match(tasks.paths.find(item => item.path === 'task')!.fields.state, /done/);
  assert.match(tasks.paths.find(item => item.path === 'task')!.fields.dueOn, /date/);
  const stock = stocks.paths.find(item => item.path === 'watchlist/stock')!;
  assert.equal(stock.parentPath, 'watchlist');
  assert.match(stock.fields.symbol, /string/);
  const focus = { module: tasks.module, path: 'task', operation: 'update' };
  const watch = { module: stocks.module, path: stock.path, operation: 'read' };
  const plan = (uses: Array<typeof focus>) => ({ outcome: 'Finish the highest-priority research task.', interactions: [{ description: 'Order open tasks by priority, show watchlisted stocks alongside them, and complete the selected task.', uses }] });
  assert.deepEqual(validateAppWorkflow(plan([focus, watch]), projections), plan([focus, watch]));
  const detailed = plan([focus, watch]);
  detailed.interactions[0].description = detailed.interactions[0].description.repeat(8);
  assert.deepEqual(validateAppWorkflow(detailed, projections), detailed);
  detailed.interactions[0].description = 'a'.repeat(2001);
  assert.throws(() => validateAppWorkflow(detailed, projections), /2,000 characters.*interaction 1/);
  assert.throws(() => validateAppWorkflow(plan([focus, { ...watch, operation: 'create' }]), projections), /Only read/);
  assert.throws(() => validateAppWorkflow(plan([focus, { ...watch, path: 'invented' }]), projections), /exact selected/);
  assert.throws(() => validateAppWorkflow(plan([focus]), projections), /each selected module/);
  const overloaded = plan([focus, watch]);
  overloaded.interactions = Array(4).fill(overloaded.interactions[0]);
  assert.throws(() => validateAppWorkflow(overloaded, projections, 3), /at most 3/);
  const frozen = projections.map(module => ({ ...module, paths: module.paths.map(path => ({ ...path, immutable: true })) }));
  assert.throws(() => validateAppWorkflow(plan([focus, watch]), frozen), /immutable/);
});

test('a build requires selected, readable parent modules and exposes their actual paths to planning and generation', async () => {
  const [goals, plans, tasks] = ['goals', 'learning-plans', 'tasks'].map(id => findModule(id)!);
  const goalsUri = goals.bundle.definition.module;
  const plansUri = plans.bundle.definition.module;
  const directory = [plans, goals, tasks];
  assert.deepEqual(appModuleParentOptions(plans.bundle, directory.map(item => item.bundle)), [[goalsUri]]);
  assert.deepEqual(reachableAppPaths(tasks.bundle, [tasks.bundle]), ['task', 'task/checklistItem', 'state']);
  let planned = 0, generated = 0;
  const inference: InferenceProvider = {
    model: 'parent-test',
    async run(input) {
      planned++;
      const payload = JSON.parse(input.messages[0].content);
      const paths = payload.modules.find((item: { module: string }) => item.module === plansUri).paths;
      assert.equal(paths[0].parentModule, goalsUri);
      assert.equal(paths[0].parentPath, 'goal');
      assert.equal(paths[1].parentModule, plansUri);
      assert.equal(paths[1].parentPath, 'goal/plan');
      return reply(JSON.stringify({ name: 'Learning focus', description: 'Choose a goal and plan a study session.', dataSources: [], workflow: {
        outcome: 'Decide what to study next.', interactions: [{ description: 'Choose a goal and review the activities on its plan.', uses: [
          { module: goalsUri, path: 'goal', operation: 'read' }, { module: plansUri, path: 'goal/plan', operation: 'read' },
        ] }],
      } }));
    },
    async generate(input) {
      generated++;
      const payload = JSON.parse(input.prompt);
      const plan = payload.modules.find((item: { uri: string }) => item.uri === plansUri).paths[0];
      assert.equal(plan.parentModule, goalsUri);
      assert.equal(plan.parentPath, 'goal');
      assert.deepEqual(plan.operations, ['read']);
      throw new Error('Reached source generation');
    },
  };
  const service = new MicroAppService({ inference, capture: { directory: async () => directory, upsertModule: async () => {} } } as unknown as BackgroundWorkspace);
  const context = { lease: { ownerDid: 'did:example:learner', job: { id: 'job-parent-test', createdAt: new Date().toISOString() } }, signal: new AbortController().signal, assertActive() {}, checkpoint() {} } as unknown as JobExecutionContext;
  await assert.rejects(service.build({ modules: [plansUri] }, context), /Select Goals alongside Learning Plans/);
  assert.equal(planned, 0);
  await assert.rejects(service.build({ modules: [plansUri, goalsUri] }, context), /Reached source generation/);
  assert.equal(planned, 1);
  assert.equal(generated, 1);
});

test('a path with required DWN tags can update existing records but cannot plan an unsupported create', () => {
  const item = structuredClone(findModule('goals')!);
  const uri = item.bundle.definition.module;
  item.bundle.definition.structure.goal.$tags = { $requiredTags: ['kind'], kind: { type: 'string' } };
  const module = planningModule(item, { module: uri, paths: ['goal'], fingerprint: '', permissions: ['read'] }, true);
  assert.deepEqual(module.paths[0].operations, ['read', 'update']);
  const plan = (operation: string) => ({ outcome: 'Maintain a goal.', interactions: [{ description: 'Set its target.', uses: [{ module: uri, path: 'goal', operation }] }] });
  assert.deepEqual(validateAppWorkflow(plan('update'), [module]), plan('update'));
  assert.throws(() => validateAppWorkflow(plan('create'), [module]), /supports read, update/);
});

test('the whole directory reaches planning and generation within their text budgets', () => {
  const directory = moduleDirectory();
  const available = directory.map(item => item.bundle);
  const specs = directory.flatMap(item => {
    const paths = reachableAppPaths(item.bundle, available);
    return paths.length ? [planningModule(item, {module:item.bundle.definition.module, paths, fingerprint:'known', permissions:['read','write']}, true)] : [];
  });
  const messages = appPlanningMessages({ modules: specs, request: '', clarifications: [] });
  assert.ok(messages.length <= 40);
  assert.ok(messages.every(message => message.content.length <= 32_000));
  assert.ok(messages.reduce((sum, message) => sum + message.content.length, 0) <= 64_000);
  assert.deepEqual(messages.flatMap(message => JSON.parse(message.content).modules ?? []).map(spec => spec.module), specs.map(spec => spec.module));
  const uses = specs.map(spec => ({ module: spec.module, path: spec.paths[0].path, operation: spec.label === 'Goals' ? 'update' : 'read' }));
  const workflow = validateAppWorkflow({outcome:'Organize saved work.',interactions:[{description:'Review each collection and update a goal.',uses}]}, specs);
  const columns = specs.map(spec => {
    const bundle = available.find(candidate => candidate.definition.module === spec.module)!;
    return { uri: spec.module, label: spec.label, paths: protocolPaths(bundle).filter(path => spec.paths.some(record => record.path === path.path)).map(path => ({
      ...appPathCapabilities(bundle, path, true), schema: path.schema,
    })) };
  });
  const prompt = appGenerationPrompt({workflow, modules:columns});
  assert.ok(Buffer.byteLength(JSON.stringify({ currentUserIntent: null, contentToClassify: prompt })) <= 262_144);
  const generated = JSON.parse(prompt);
  assert.deepEqual(generated.modules.map((spec:{uri:string}) => spec.uri), specs.map(spec => spec.module));
  assert.deepEqual(generated.modules.find((spec:{label:string}) => spec.label === 'Goals').paths[0].schema,
    columns.find(spec => spec.label === 'Goals')!.paths[0].schema);
  const stocks = generated.modules.find((spec: {label: string}) => spec.label === 'Stock Watchlists');
  assert.ok(stocks.paths.find((path: {path: string}) => path.path === 'watchlist/stock').exampleRecord.data.symbol);
});

test('five module schemas and long clarification history reach planning without dropping the request', () => {
  const modules = ['media-library', 'tasks', 'flashcards', 'contacts', 'credentials'].map(id => {
    const item = findModule(id)!;
    return planningModule(item, { module: item.bundle.definition.module, paths: appBindingPaths(item.bundle), fingerprint: '', permissions: ['read'] }, false);
  });
  const clarifications = Array.from({ length: 10 }, (_, i) => String(i).repeat(2000));
  const request = 'Make the next task actionable. '.repeat(100);
  const messages = appPlanningMessages({ modules, request, clarifications });
  assert.ok(messages.length > 1);
  assert.ok(messages.every(message => message.content.length <= 32_000));
  assert.deepEqual(messages.map(message => JSON.parse(message.content)).flatMap(part => part.modules ?? []), modules.map(module => JSON.parse(JSON.stringify(module))));
  assert.deepEqual(messages.map(message => JSON.parse(message.content)).flatMap(part => part.clarification ?? []), clarifications);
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
      { description: edit ? 'Order tasks by priority and mark the next task done.' : 'Order tasks by priority and focus on open work.', uses: [{ module: TASKS_PROTOCOL_URI, path: 'task', operation: edit ? 'update' : 'read' }] },
      { description: 'Choose a watchlist and review its stocks for this session.', uses: [{ module: STOCKS_PROTOCOL_URI, path: 'watchlist', operation: 'read' }, { module: STOCKS_PROTOCOL_URI, path: 'watchlist/stock', operation: 'read' }] },
    ],
  });
  const dwn = new BackgroundDwnStore({ ownerDid: f.owner.did.uri, path: join(f.dir, 'apps-dwn.sqlite'), acquire: f.acquire, resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'apps-jobs.sqlite'), secret: 'app-service-test-secret-minimum-32-bytes' });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'artifacts'), sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'builds'), useBwrap: false }) });
  let published = 0, probes = 0, omittedWriteRepairs = 0;
  const sources = new AppDataSources({ secret: 'app-source-service-test-key-minimum-32-bytes', dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: async () => { probes++; return { body: '{"items":[{"title":"Public release"}]}', contentType: 'application/json' }; } });
  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async input => {
      assert.equal(input.execution, 'app-planning');
      assert.ok(input.messages.length >= 2, 'Module specifications must be separated from the final user intent message.');
      assert.equal(JSON.parse(input.messages.at(-1)!.content).modules, undefined, 'Final intent message must not embed module definitions.');
      const payload = parsePlanningPayload(input.messages);
      assert.equal(JSON.stringify(payload).includes('PRIVATE_RECORD_CANARY'), false);
      if (payload.modules.length === 2) {
        assert.deepEqual(payload.modules.map((item: { module: string }) => item.module), combinedModules);
        assert.ok(input.messages[0].content.length <= 32_000, 'The real app planner must accept multiple canonical schemas together.');
        assert.ok(payload.modules.every((item: { agentGuidance?: string }) => Boolean(item.agentGuidance)), 'Selected catalog modules include bounded agentGuidance.');
        assert.ok(payload.request === reviewRequest || payload.request === '' || payload.request === validateAppBuild({ modules: combinedModules, appId: 'app-existing123' }).request);
      }
      if (payload.request === reviewRequest && !payload.clarifications.length) return reply(JSON.stringify({ question: 'Should this task app use a board or a chronological list?' }));
      if (payload.modules[0].module === STOCKS_PROTOCOL_URI) {
        assert.equal(payload.modules[0].mayRequestWrite, false, 'The read-only connector can only plan read interactions.');
        const probe = input.tools?.find(tool => tool.definition.function.name === 'public_source_probe');
        assert.ok(probe);
        const result = await probe.execute({ url: 'https://data.example.com/releases', format: 'json' }, { signal: input.signal!, callId: 'probe' });
        assert.equal((result.result as any).ok, true);
      }
      if (payload.previousApp || payload.request === reviewRequest) assert.deepEqual(payload.modules.map((item: { mayRequestWrite: boolean }) => item.mayRequestWrite), [false, false], 'Explicit read-only requests and later revisions constrain writes.');
      if (payload.request === '' && !payload.previousApp) assert.deepEqual(payload.modules.map((item: { mayRequestWrite: boolean }) => item.mayRequestWrite), [true, true]);
      const workflow = payload.modules[0].module === TASKS_PROTOCOL_URI ? taskWorkflow(!payload.request && payload.modules[0].mayRequestWrite) : {
        outcome: 'Pick a stock for further research.', interactions: [{ description: 'Review the stocks in each watchlist alongside a verified release feed.', uses: [{ module: STOCKS_PROTOCOL_URI, path: 'watchlist/stock', operation: 'read' }] }],
      };
      return reply(JSON.stringify({ name: payload.modules[0].module === TASKS_PROTOCOL_URI ? 'Task board' : 'Watchlist', description: 'A personal research workspace.', workflow, dataSources: payload.modules[0].module === STOCKS_PROTOCOL_URI ? [{ id: 'releases', label: 'Public releases', url: 'https://data.example.com/releases', format: 'json' }] : [] }));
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
        assert.deepEqual(payload.modules.map((item: { uri: string }) => item.uri), combinedModules);
        assert.ok(payload.request === reviewRequest || payload.request === '' || payload.request === validateAppBuild({ modules: combinedModules, appId: 'app-existing123' }).request);
        const edit = !payload.request;
        assert.deepEqual(payload.workflow, taskWorkflow(edit), 'Every repair and generation receives the validated interactions.');
        assert.deepEqual(payload.manifest.bindings.map((binding: { permissions: string[] }) => binding.permissions), [edit ? ['read', 'write'] : ['read'], ['read']]);
        assert.equal(payload.manifest.workflow, undefined, 'The private workflow does not enter the portable manifest.');
      }
      const module = payload.manifest.bindings[0].module;
      const path = module === TASKS_PROTOCOL_URI ? 'task' : 'watchlist';
      const hasFeed = payload.manifest.dataSources.length > 0;
      const canComplete = payload.manifest.bindings[0].permissions.includes('write');
      if (canComplete && payload.repairDiagnostics) {
        assert.match(payload.repairDiagnostics, /Implement the planned user action with the bridge: updateRecord/);
        assert.match(payload.repairSource.tsx, /Task board/);
        assert.equal(payload.repairSource.tsx.includes('Mark done'), false);
        assert.ok(payload.repairSource.css);
        assert.equal(payload.previousSource, undefined);
        omittedWriteRepairs++;
      }
      // The first mock generation forgets the action entirely. Its repair uses
      // an aliased import and a component that receives its binding via props.
      const completeAction = canComplete && payload.repairDiagnostics ? `<Complete moduleUri={'${module}'} path={'task'} record={r}/>` : '';
      const completeComponent = completeAction ? `function Complete({moduleUri,path,record}:{moduleUri:string,path:string,record:AppRecord}){return <button onClick={()=>saveTask(moduleUri,path,record,{...record.data,state:'done'})}>Mark done</button>}` : '';
      const view = module === TASKS_PROTOCOL_URI ? `<div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:12}}>{['todo','in-progress','done','cancelled'].map(status=><section key={status}><h2>{status}</h2>{records.filter(r=>r.data.state===status).map(r=><article key={r.id}>{String(r.data.title)}${completeAction}</article>)}</section>)}</div>` : `<div>{records.map(r=><section key={r.id}><h2>{String(r.data.name)}</h2><Stocks context={r.contextId!}/></section>)}</div>`;
      const listItems = module === STOCKS_PROTOCOL_URI ? `function Stocks({context}:{context:string}){const{records}=useRecords('${module}','watchlist/stock',context);return <ul>{records.map(r=><li key={r.id}>{String(r.data.symbol)}</li>)}</ul>}` : '';
      const watchlists = combined ? `function SavedWatchlists(){const {records}=useRecords('${STOCKS_PROTOCOL_URI}','watchlist');return <aside><h2>Watchlists</h2>{records.map(r=><p key={r.id}>{String(r.data.name)}</p>)}</aside>}` : '';
      const tsx = `import React from 'react';import{useRecords,useWallet${canComplete?',updateRecord as saveTask,type AppRecord':''}${hasFeed?',useDataSource':''}}from'./bridge';${completeComponent}${listItems}${watchlists}export default function App(){const wallet=useWallet();const{records,loading,error}=useRecords('${module}','${path}');${hasFeed?"const feed=useDataSource<{items:Array<{title:string}>}>('releases');":''}return <main><h1>${module === TASKS_PROTOCOL_URI ? 'Task board' : 'Watchlist'}</h1>{!wallet.connected&&!wallet.demo?<button onClick={()=>wallet.connect()}>Connect</button>:null}{loading?<p>Loading</p>:null}{error?<p>{error}</p>:null}${view}${combined ? '<SavedWatchlists/>' : ''}${hasFeed?"<aside><h2>Public releases</h2>{feed.error?<p>{feed.error}</p>:null}{feed.data?.items.map((item,i)=><p key={i}>{item.title}</p>)}</aside>":''}</main>}`;
      return { content: JSON.stringify({ tsx, css: 'body{font-family:system-ui}main{padding:24px}' }), reasoningDetails: [], usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }, finishReason: 'stop' };
    },
  };
  const coordinator = { jobs: ledger, jobRunner: runner,
    executeBackgroundData: async (owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => { assert.equal(owner, f.owner.did.uri); return dwn.execute(op, options?.assertActive); },
    appArtifact: async (_owner: string, request: { operation: 'build'; package: AppBuildPackage } | { operation: 'read'; appId: string; versionId: string }) => request.operation === 'build' ? artifacts.build(request.package) : artifacts.read(request.appId, request.versionId),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({masterKey:'test-app-connector-account-key-at-least-32-bytes'});
  const grants = issuer.connectController;
  const owner = f.owner.did.uri;
  const enroll = (clientId: string) => grants.upsertConnectorEntry({ownerDid:owner,clientId,displayName:clientId,allowedProtocols:[APPS_PROTOCOL_URI],allowedMemoryScopes:['*']});
  const creator = await enroll('app-creator'), sibling = await enroll('another-client');
  let publishNow!: () => void;
  const firstPublication = new Promise<void>(resolve => { publishNow = resolve; });
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess:grants, inference, dataSources: sources, dataSourceUrl: 'https://api.example.com/api/app-data', publisher: { configured: true, publish: async (_owner, artifact) => { await firstPublication; published++; return { url: `https://${artifact.appId}.apps.example`, deploymentId: `deployment-${published}`, publishedAt: new Date().toISOString() }; } } });
  const keys = await issuer.getIssuerKeys();
  const connector = (entry: typeof creator) => new MemoryMcpServer({ownerDid:owner,connectorEntry:()=>grants.getConnectorById(entry.entryId),background:workspace,
    store:new InMemoryMcpStore(),siteOrigin:'https://briand.example'});
  const mcp = connector(creator), other = connector(sibling);
  try {
    const list = await dwn.execute({ operation: 'commit', module: STOCKS_PROTOCOL_URI, path: 'watchlist', operationId: 'private-list', data: { name: 'My research' } });
    assert.ok(list.recordId);
    await dwn.execute({ operation: 'commit', module: STOCKS_PROTOCOL_URI, path: 'watchlist/stock', parentContextId: list.recordId,
      operationId: 'private-input', data: { symbol: 'PRIVATE', state: 'watching', notes: 'PRIVATE_RECORD_CANARY' } });
    workspace.start();
    const request = { request: 'Create and publish a table of my watchlist and a public release feed.', modules: [STOCKS_PROTOCOL_URI], publish: true, idempotencyKey:'build-watchlist' };
    const submitted = await mcp.callTool('app_build',{...request,context:{module:STOCKS_PROTOCOL_URI,messageId:'other-conversation-message'}});
    const build = ledger.get(owner,String(submitted.jobId));
    assert.equal(build.appContext,undefined,'A connector cannot attach its work to a private site conversation.');
    await until(ledger,owner,build.id,'waiting_permission');
    assert.deepEqual((ledger.get(owner,build.id).result as any).permissionRequest,{modules:[STOCKS_PROTOCOL_URI],access:'read',connectorName:creator.displayName});
    await workspace.authorizeJob(owner,build.id,[STOCKS_PROTOCOL_URI],'read');
    await until(ledger, f.owner.did.uri, build.id, 'succeeded');
    const app = (ledger.get(f.owner.did.uri, build.id).result as any).app;
    const publication = ledger.list(f.owner.did.uri).find(job => job.kind === 'apps.publish')!;
    assert.ok(publication);
    const queued = await mcp.callTool('job_status',{jobId:build.id});
    assert.equal(queued.committed,false);
    assert.ok(['queued','running'].includes(String(queued.status)));
    assert.equal(new URL(String(queued.previewUrl)).searchParams.get('app'),app.appId);
    assert.equal(queued.publishedUrl,undefined);
    publishNow();
    await until(ledger, f.owner.did.uri, publication.id, 'succeeded');
    const originResult = ledger.get(f.owner.did.uri,build.id);
    assert.equal(originResult.publicationJob?.id,publication.id);
    assert.equal((originResult.result as {publicationRequested:boolean}).publicationRequested, true);
    assert.deepEqual(originResult.publicationJob?.appContext,{buildJobId:build.id});
    assert.equal((originResult.publicationJob?.result as {publication:{url:string}}).publication.url,`https://${app.appId}.apps.example`);
    assert.equal(published, 1); assert.ok(probes >= 1);
    const publishedStatus = await mcp.callTool('job_status',{jobId:build.id});
    assert.equal(publishedStatus.status,'succeeded');
    assert.equal(publishedStatus.publishedUrl,`https://${app.appId}.apps.example`);
    assert.equal(JSON.stringify(publishedStatus).includes('sourceToken'),false);
    const pubTraces = await workspace.capture.records(f.owner.did.uri, APPS_PROTOCOL_URI, 'trace');
    const pubTrace = pubTraces.find(row => row.data.traceId === publication.id)?.data;
    assert.equal(pubTrace?.kind, 'apps.publish');
    assert.equal(pubTrace?.status, 'completed');
    assert.equal(pubTrace?.url, `https://${app.appId}.apps.example`);
    assert.equal(pubTrace?.appId, app.appId);
    assert.equal((await mcp.callTool('app_build',request)).jobId,build.id);
    assert.equal((await mcp.callTool('app_list',{})).apps instanceof Array,true);
    assert.deepEqual((await other.callTool('app_list',{})).apps,[]);
    await assert.rejects(other.callTool('job_status',{jobId:build.id}),/not found|not authorized/);
    await assert.rejects(other.callTool('app_publish',{appId:app.appId,versionId:app.currentVersion,idempotencyKey:'sibling-publish'}),/not found|not authorized/);
    await assert.rejects(other.callTool('app_build',{...request,appId:app.appId,idempotencyKey:'sibling-revise'}),/not found|not authorized/);
    await enroll(creator.clientId);
    assert.deepEqual((await mcp.callTool('app_list',{})).apps,[],'A new registration cannot take over apps created by an earlier generation.');
    const artifact = await artifacts.read(app.appId, app.currentVersion);
    assert.equal(artifact.files.some(file => Buffer.from(file.data, 'base64').includes(Buffer.from('PRIVATE_RECORD_CANARY'))), false);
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
    const context = {module:TASKS_PROTOCOL_URI,messageId:'saved-task-message'};
    const tasks = workspace.submit(f.owner.did.uri, 'apps.build', { request: reviewRequest, modules: combinedModules, writeModules: [], context }, 'build-tasks');
    assert.deepEqual(tasks.appContext,context);
    await until(ledger, f.owner.did.uri, tasks.id, 'waiting_review');
    assert.match((ledger.get(f.owner.did.uri, tasks.id).result as any).question, /board/);
    ledger.answer(f.owner.did.uri, tasks.id, 'Use a board.'); runner.tick();
    await until(ledger, f.owner.did.uri, tasks.id, 'succeeded');
    assert.equal(ledger.get(f.owner.did.uri,tasks.id).publicationJob,undefined);
    const taskApp = (ledger.get(f.owner.did.uri,tasks.id).result as {app:{appId:string;currentVersion:string}}).app;
    assert.throws(() => workspace.submit(f.owner.did.uri, 'apps.publish', { appId: taskApp.appId, versionId: taskApp.currentVersion, context:{buildJobId:build.id} }, 'wrong-parent'), /finished build/);
    const manual = workspace.submit(f.owner.did.uri, 'apps.publish', { appId: taskApp.appId, versionId: taskApp.currentVersion, context:{buildJobId:tasks.id} }, 'manual-publish');
    await until(ledger,f.owner.did.uri,manual.id,'succeeded');
    assert.equal(ledger.get(f.owner.did.uri,tasks.id).publicationJob?.id,manual.id);
    assert.equal((await workspace.apps(f.owner.did.uri)).apps.length, 2);
    const revision = workspace.submit(owner, 'apps.build', { appId: taskApp.appId, modules: combinedModules }, 'revise-tasks');
    await until(ledger, owner, revision.id, 'succeeded');
    const selection = workspace.submit(owner, 'apps.build', { modules: combinedModules }, 'modules-only');
    await until(ledger, owner, selection.id, 'succeeded');
    const preview = ledger.get(owner, selection.id).result as { app: { status: string; manifest: { bindings: Array<{ module: string }> } } };
    assert.equal(preview.app.status, 'preview');
    assert.equal(omittedWriteRepairs, 1, 'A board that omitted the planned mutation was repaired before receiving a write binding.');
    assert.deepEqual(preview.app.manifest.bindings.map(binding => binding.module), combinedModules);
  } finally { publishNow(); await runner.close(); issuer.close(); ledger.close(); dwn.close(); await f.close(); }
});

test('an app asks once before sharing private fields with a service, never for public identifiers, and keeps the approved plan', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const STOCKS = f.stockBundle.definition.module, owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({ ownerDid: owner, path: join(f.dir, 'consent-dwn.sqlite'), acquire: f.acquire, resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'consent-jobs.sqlite'), secret: 'app-service-test-secret-minimum-32-bytes' });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sources = new AppDataSources({ secret: 'app-source-service-test-key-minimum-32-bytes', dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: async () => ({ body: '{"price":"1.00"}', contentType: 'application/json' }) });
  let plans = 0, withReason = true;
  const quote = { id: 'quotes', label: 'Quotes', url: 'https://quotes.example.com/v1/quote?symbol={symbol}', format: 'json', parameters: { symbol: { module: STOCKS, path: 'watchlist/stock', field: 'symbol', sample: 'NVDA' } } };
  const notes = { id: 'research', label: 'Research', url: 'https://research.example.com/search?q={reason}', format: 'json', parameters: { reason: { module: STOCKS, path: 'watchlist/stock', field: 'reason', sample: 'Earnings' } } };
  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async () => {
      plans++;
      return reply(JSON.stringify({ name: 'Watchlist prices', description: 'Prices for the stocks I follow.', dataSources: withReason ? [quote, notes] : [quote],
        workflow: { outcome: 'See the price of each stock I follow.', interactions: [{ description: 'List each stock with its latest quote.', uses: [{ module: STOCKS, path: 'watchlist/stock', operation: 'read' }] }] } }));
    },
    generate: async () => { throw Object.assign(new Error('Generation is outside this test.'), { code: 'TEST_STOP' }); },
  };
  const coordinator = { jobs: ledger, jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference, dataSources: sources, dataSourceUrl: 'https://api.example.com/api/app-data' });
  const stages = (id: string) => ledger.events(owner, 0, id).map(event => event.stage);
  try {
    workspace.start();
    // A private field (the reason) needs consent; the public ticker symbol does not.
    const build = workspace.submit(owner, 'apps.build', { request: 'Show live prices for my watchlist.', modules: [STOCKS] }, 'consent-build', { channel: 'site', actorId: owner });
    await until(ledger, owner, build.id, 'waiting_review');
    const asked = ledger.get(owner, build.id).result as { sharing: Array<{ field?: string; collection?: string; host?: string; url?: string; purpose?: string }>; sharingApprovals: string[]; question: string };
    assert.equal(asked.sharing.length, 1);
    assert.equal(asked.sharing[0].field, 'reason');
    assert.equal(asked.sharing[0].collection, 'Stock Watchlists');
    assert.equal(asked.sharing[0].host, 'research.example.com');
    assert.ok(asked.sharing[0].url?.includes('research.example.com'));
    assert.ok((asked.sharing[0].purpose ?? '').length > 0);
    assert.ok(asked.question.includes('used for'));
    assert.equal(asked.sharingApprovals.length, 1);
    assert.match(asked.question, /share reason from Stock Watchlists with research\.example\.com/);
    assert.equal(plans, 1);
    // Allowing it continues with the same plan rather than planning (and asking) again.
    ledger.answer(owner, build.id, 'Allow sharing.', true);
    await until(ledger, owner, build.id, 'failed');
    assert.equal(plans, 1, 'The approved plan is reused.');
    assert.ok(stages(build.id).includes('app_specified'));
    // Ticker symbols alone never ask.
    withReason = false;
    const prices = workspace.submit(owner, 'apps.build', { request: 'Show live prices for my watchlist.', modules: [STOCKS] }, 'public-build', { channel: 'site', actorId: owner });
    await until(ledger, owner, prices.id, 'failed');
    assert.ok(stages(prices.id).includes('app_specified'));
    assert.equal(stages(prices.id).includes('needs_app_clarification'), false);
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
});

test('allowlisted appModelVariants route per-build planning and code models without accepting arbitrary model IDs', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const tasksBundle = findModule('tasks')!.bundle;
  await f.approveModule(tasksBundle);
  const TASKS = tasksBundle.definition.module;
  const dwn = new BackgroundDwnStore({ ownerDid: owner, path: join(f.dir, 'ab-dwn.sqlite'), acquire: f.acquire, resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'ab-jobs.sqlite'), secret: 'app-ab-test-secret-minimum-32-bytes' });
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
      return reply(JSON.stringify({
        name: 'Task Triage',
        description: 'Review saved tasks.',
        dataSources: [],
        workflow: { outcome: 'Triage tasks.', interactions: [{ description: 'List saved tasks.', uses: [{ module: TASKS, path: 'task', operation: 'read' }] }] },
      }));
    },
    generate: async input => {
      observed.push({ kind: 'code', modelOverride: input.modelOverride });
      return reply(JSON.stringify({
        tsx: "import { useRecords } from './bridge'; export default function App() { const { records } = useRecords(" + JSON.stringify(TASKS) + ", 'task'); return <main>{records.length}</main>; }",
        css: 'main{padding:16px}',
      }));
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: string; package?: any; appId?: string; versionId?: string }) => {
      const versionId = `v-${'a'.repeat(40)}`;
      if (req.operation === 'read') return { appId: req.appId, versionId, digest: 'digest-1', files: [] } as any;
      return { appId: 'app', versionId, digest: 'digest-1', sourceArchive: 'archive-1', files: [] };
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference, appModelVariants: resolveAppModelVariants('hydrogen-inkling,inkling-small') });
  try {
    workspace.start();
    assert.throws(
      () => workspace.submit(owner, 'apps.build', { modules: [TASKS], modelVariant: 'qwen4' }, 'ab-disabled'),
      /not enabled/i,
    );
    const job = workspace.submit(owner, 'apps.build', { modules: [TASKS], modelVariant: 'hydrogen-inkling' }, 'ab-enabled');
    await until(ledger, owner, job.id, 'succeeded');
    assert.deepEqual(observed, [
      { kind: 'plan', modelOverride: 'google/gemini-4-hydrogen' },
      { kind: 'code', modelOverride: 'thinkingmachines/inkling-2-small' },
    ]);
    const finished = ledger.get(owner, job.id).result as { modelVariant?: string; buildModels?: { appPlanning: string; appCode: string } };
    assert.equal(finished.modelVariant, 'hydrogen-inkling');
    assert.deepEqual(finished.buildModels, { appPlanning: 'google/gemini-4-hydrogen', appCode: 'thinkingmachines/inkling-2-small' });
    const versions = await workspace.microapps.versions(owner, (finished as any).app.appId);
    assert.equal(versions[0].modelVariant, 'hydrogen-inkling');
    assert.deepEqual(versions[0].buildModels, { appPlanning: 'google/gemini-4-hydrogen', appCode: 'thinkingmachines/inkling-2-small' });
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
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
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'del-jobs.sqlite'), secret: 'app-delete-test-secret-minimum-32-bytes' });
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
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) =>
      dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: 'build'; package: AppBuildPackage } | { operation: 'read'; appId: string; versionId: string }) =>
      req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId, req.versionId),
    deleteAppArtifact: async (_owner: string, appId: string) => {
      deletedArtifactAppId = appId;
      await artifacts.deleteApp(appId);
    },
  } as unknown as CloudCoordinator;

  const inference: InferenceProvider = {
    model: 'test-app-builder',
    run: async () =>
      reply(JSON.stringify({
        name: 'Stock Board',
        description: 'View tracked stocks.',
        dataSources: [],
        workflow: { outcome: 'View tracked stocks.', interactions: [{ description: 'List stocks.', uses: [{ module: STOCKS, path: 'watchlist/stock', operation: 'read' }] }] },
      })),
    generate: async () =>
      reply(JSON.stringify({
        tsx: `import React from 'react';import{useRecords,useWallet}from'./bridge';export default function App(){const wallet=useWallet();const{records}=useRecords('${STOCKS}','watchlist');return <main>{!wallet.connected&&!wallet.demo?<button onClick={()=>wallet.connect()}>Connect</button>:null}{records.length}</main>}`,
        css: 'main{padding:16px}',
      })),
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
    const wl = await dwn.execute({ operation: 'commit', module: STOCKS, path: 'watchlist', operationId: 'seed-wl', data: { name: 'Tech' } });
    assert.ok(wl.recordId);
    await dwn.execute({ operation: 'commit', module: STOCKS, path: 'watchlist/stock', parentContextId: wl.recordId, operationId: 'seed-stk', data: { symbol: 'AAPL', state: 'watching' } });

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
    await workspace.capture.upsertModule(owner, APP_CACHE_PROTOCOL_URI, 'cache', `${app.appId}:src:k`, { appId: app.appId, sourceId: 'src', data: { ok: 1 } }, 'seed-cache');
    const pendingRefresh = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.refresh',
      title: 'Refresh pending',
      input: { appId: app.appId },
      idempotencyKey: 'pending-refresh-del',
      availableAt: Date.now() + 3_600_000,
    });
    const scheduleId = `refresh-${createHash('sha256').update(`${owner}\0${app.appId}`).digest('hex').slice(0, 32)}`;
    ledger.upsertSchedule({ ownerDid: owner, id: scheduleId, kind: 'apps.refresh', title: `Refresh ${app.name}`, input: { appId: app.appId }, intervalMs: 3_600_000, enabled: true });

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
    upgradedSession = upgradedPool.acquireHandle(
      upgradedEntry,
      {
        ...f.sessionPayload,
        entryId: BACKGROUND_CONTEXT_ID,
        clientId: BACKGROUND_CONTEXT_ID,
        grantGeneration: 99,
        allowedProtocols: f.allowedModules,
        allowedMemoryScopes: ['*'],
        delegateGrants: nextGrants,
        sessionRevocations: nextRevocations,
        sealedAt: new Date().toISOString(),
      },
    ).then(handle => ({ enbox: handle.enbox, allowedModules: f.allowedModules }));

    const beforeEvents = appEvents;
    const delRes = await fetch(`http://127.0.0.1:${port}/background/apps/${encodeURIComponent(app.appId)}`, { method: 'DELETE' });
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
    assert.equal((await workspace.capture.records(owner, APP_CACHE_PROTOCOL_URI, 'cache')).length, 0, 'Cache removed from DWN');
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
  const eventsPlan = planningModule(findModule('events')!, { module: EVENTS, paths: ['event'], fingerprint: '', permissions: ['read'] }, true);
  assert.ok(eventsPlan.paths[0].required?.includes('title'));
  assert.ok(eventsPlan.paths[0].oneOf && eventsPlan.paths[0].oneOf.length >= 2);

  const dwn = new BackgroundDwnStore({ ownerDid: owner, path: join(f.dir, 'repair-dwn.sqlite'), acquire: f.acquire, resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'repair-jobs.sqlite'), secret: 'app-repair-test-secret-minimum-32-bytes' });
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
      const fullPathResult = (await details!.execute({ module: EVENTS, path: 'event' }, { signal: input.signal!, callId: 'det' })).result as any;
      assert.ok(fullPathResult.paths[0].schema?.oneOf, 'app_module_details(module, path) returns full schema');
      return reply(JSON.stringify({
        name: 'Event Planner',
        description: 'Plan events cleanly.',
        design: { layout: 'top-bar', primaryView: 'timeline', accentHint: 'indigo' },
        dataSources: [],
        workflow: { outcome: 'View upcoming events.', interactions: [{ description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }] },
      }));
    },
    generate: async input => {
      genCount++;
      const payload = JSON.parse(input.prompt);
      calls.push({ kind: genCount === 1 ? 'code-initial' : 'code-repair', system: input.system, reasoningEffort: input.reasoningEffort, prompt: payload });
      if (genCount === 1) {
        return reply(JSON.stringify({ tsx: `import React from 'react'; export default function App(){ return <main>{missingVar}</main>; }`, css: 'main{padding:16px}' }));
      }
      return reply(JSON.stringify({
        tsx: `import React from 'react';import{useRecords,useWallet}from'./bridge';export default function App(){const wallet=useWallet();const{records}=useRecords('${EVENTS}','event');return <main>{!wallet.connected&&!wallet.demo?<button onClick={()=>wallet.connect()}>Connect</button>:null}{records.length}</main>}`,
        css: 'main{padding:16px}',
      }));
    },
  };
  const coordinator = {
    jobs: ledger, jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: string; package?: any; appId?: string; versionId?: string }) =>
      req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId!, req.versionId!),
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'repair-flow');
    await until(ledger, owner, job.id, 'succeeded');
    assert.equal(calls[0].reasoningEffort, 'medium');
    assert.equal(calls[1].system, APP_GENERATION_INSTRUCTIONS);
    assert.equal(calls[1].reasoningEffort, undefined);
    assert.deepEqual(calls[1].prompt.design, { layout: 'top-bar', primaryView: 'timeline', accentHint: 'indigo' });
    assert.equal(calls[2].system, APP_REPAIR_INSTRUCTIONS);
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
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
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
  assert.throws(() => validateAppBuild({ modules: ['https://example.com/m'], interactive: 'yes' }), /Invalid app build options/);
  assert.equal(validateAppBuild({ modules: ['https://example.com/m'], clarifications: ['x'.repeat(4000)] }).clarifications?.length, 1);
  assert.throws(() => validateAppBuild({ modules: ['https://example.com/m'], clarifications: ['x'.repeat(4001)] }), /short text answers/);
});

test('interactive planning pauses with structured questions, prevents post-answer loops, and passes diffed context on revisions', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const STOCKS = f.stockBundle.definition.module;
  const tasksBundle = findModule('tasks')!.bundle;
  await f.approveModule(tasksBundle);
  const TASKS = tasksBundle.definition.module;

  const dwn = new BackgroundDwnStore({ ownerDid: owner, path: join(f.dir, 'int-dwn.sqlite'), acquire: f.acquire, resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'int-jobs.sqlite'), secret: 'app-interactive-test-secret-32-bytes' });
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
        return reply(JSON.stringify({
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
        }));
      }
      // Call 3 (repaired post-answer plan) and Call 4 (revision): return final plan.
      const modulesUsed = payload.previousApp
        ? [
            { module: TASKS, path: 'task', operation: 'read' as const },
            { module: STOCKS, path: 'watchlist', operation: 'read' as const },
          ]
        : [{ module: TASKS, path: 'task', operation: 'update' as const }];
      return reply(JSON.stringify({
        name: payload.previousApp ? 'Task & Watchlist Hub' : 'Task Pulse',
        description: 'Daily task focus workspace.',
        workflow: {
          outcome: 'Review and prioritize items.',
          interactions: [{ description: 'Review items in one place.', uses: modulesUsed }],
        },
        dataSources: [],
      }));
    },
    generate: async input => {
      const payload = JSON.parse(input.prompt);
      genPayloads.push(payload);
      const isRevision = Boolean(payload.previousSource);
      const hasUpdate = payload.manifest.bindings[0].permissions.includes('write');
      const tsx = isRevision
        ? `import React from 'react';import{useRecords,useWallet}from'./bridge';export default function App(){const w=useWallet();const t=useRecords('${TASKS}','task');const s=useRecords('${STOCKS}','watchlist');return <main>{!w.connected&&!w.demo?<button onClick={()=>w.connect()}>Connect</button>:null}{t.records.length + s.records.length}</main>}`
        : `import React from 'react';import{useRecords,useWallet${hasUpdate ? ',updateRecord,type AppRecord' : ''}}from'./bridge';export default function App(){const w=useWallet();const{records}=useRecords('${TASKS}','task');return <main>{!w.connected&&!w.demo?<button onClick={()=>w.connect()}>Connect</button>:null}{records.map(r=><button key={r.id} onClick={()=>${hasUpdate ? `void updateRecord('${TASKS}','task',r,{...r.data,state:'done'})` : 'undefined'}}>{String(r.data.title)}</button>)}</main>}`;
      return reply(JSON.stringify({ tsx, css: 'main{padding:16px}' }));
    },
  };

  const coordinator = {
    jobs: ledger, jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: string; package?: any; appId?: string; versionId?: string }) =>
      req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId!, req.versionId!),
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
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
});

test('MicroAppService feeds APP_RUNTIME_INVALID failures into APP_REPAIR_INSTRUCTIONS and succeeds on self-healed rebuild', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'runtime-repair-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'runtime-repair-jobs.sqlite'), secret: 'runtime-repair-test-secret-minimum-32-b' });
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
    run: async () => reply(JSON.stringify({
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
      workflow: { outcome: 'View upcoming events.', interactions: [{ description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }] },
    })),
    generate: async input => {
      genCount++;
      const payload = JSON.parse(input.prompt);
      seenGenPrompts.push(payload);
      if (genCount > 1) {
        assert.equal(input.system, APP_REPAIR_INSTRUCTIONS);
        seenRepairPrompts.push(payload);
      }
      return reply(JSON.stringify({
        tsx: `import React from 'react';import{useRecords,useWallet}from'./bridge';export default function App(){const wallet=useWallet();const{records}=useRecords('${EVENTS}','event');return <main><h1>${genCount === 1 ? 'Broken' : 'Healed'}</h1>{!wallet.connected&&!wallet.demo?<button onClick={()=>wallet.connect()}>Connect</button>:null}{records.length}</main>}`,
        css: 'main{padding:16px}',
      }));
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: string; package?: any; appId?: string; versionId?: string }) => {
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
    assert.equal(seenGenPrompts[0].verificationChecks?.length, 1, 'Initial generation receives sanitized verificationChecks with leaked credentials stripped.');
    assert.equal(seenGenPrompts[0].verificationChecks[0].id, 'open-map-pins');
    assert.equal(seenBuildPackages[0].verificationChecks?.length, 1, 'Build package carries planned verificationChecks to the builder.');
    assert.equal(seenRepairPrompts.length, 1);
    assert.equal(seenRepairPrompts[0].verificationChecks?.length, 1, 'Repair prompt retains planned verificationChecks.');
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[INTENT_CHECK_FAILED\]/);
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[RUNAWAY_FETCH_LOOP\]/);
    const traces = await workspace.capture.records(owner, APPS_PROTOCOL_URI, 'trace');
    const buildTrace = traces.find(row => row.data.traceId === job.id)?.data as any;
    assert.equal(buildTrace.codeAttempts?.length, 2);
    assert.equal(buildTrace.codeAttempts[0].buildCheck?.code, 'APP_RUNTIME_INVALID');
    assert.equal(buildTrace.codeAttempts[1].kind, 'source_repair');
    assert.equal(buildTrace.codeAttempts[1].buildCheck?.ok, true);
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
});

test('MicroAppService runs multimodal visual QA on preview screenshots, self-heals once, caps visual repairs at 1, and records visualQa usage in build trace', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'visual-qa-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'visual-qa-jobs.sqlite'), secret: 'visual-qa-test-secret-minimum-32-bytes' });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'visual-qa-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'visual-qa-artifacts'), sandbox });

  const samplePreviews = [
    { id: 'desktop-overview', caption: 'Desktop Overview', mimeType: 'image/jpeg' as const, width: 1280, height: 800, viewport: 'desktop' as const, data: Buffer.from('desktop-shot').toString('base64') },
    { id: 'desktop-dark', caption: 'Dark Mode', mimeType: 'image/jpeg' as const, width: 1280, height: 800, viewport: 'desktop' as const, data: Buffer.from('dark-shot').toString('base64') },
  ];

  let codeCalls = 0;
  let visualQaCalls = 0;
  let buildCalls = 0;
  const seenVisualQaModels: string[] = [];
  const seenVisualQaImageCounts: number[] = [];
  const seenRepairPrompts: any[] = [];
  const inference: InferenceProvider = {
    model: 'test-visual-qa-builder',
    run: async () => reply(JSON.stringify({
      name: 'Events Board',
      description: 'Browse upcoming events.',
      dataSources: [],
      workflow: { outcome: 'View upcoming events.', interactions: [{ description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }] },
    })),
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
              { severity: 'blocking', screenshotId: 'desktop-dark', category: 'contrast', message: 'Primary button text is dark charcoal on a dark navy surface in dark mode.' },
            ],
          }),
          model: input.modelOverride || 'google/gemini-3.1-flash-lite',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 100, completionTokens: 30, totalTokens: 130, cost: 0.002 },
          finishReason: 'stop',
        };
      }
      codeCalls++;
      const payload = JSON.parse(input.prompt);
      if (payload.repairSource) {
        assert.equal(input.system, APP_REPAIR_INSTRUCTIONS);
        seenRepairPrompts.push(payload);
      }
      return reply(JSON.stringify({
        tsx: `import React from 'react';import{useRecords,useWallet}from'./bridge';export default function App(){const wallet=useWallet();const{records}=useRecords('${EVENTS}','event');return <main><h1>${codeCalls === 1 ? 'Low Contrast' : 'High Contrast'}</h1>{!wallet.connected&&!wallet.demo?<button onClick={()=>wallet.connect()}>Connect</button>:null}{records.length}</main>}`,
        css: codeCalls === 1 ? 'main{color:#111;background:#121}' : 'main{color:#f5f5f5;background:#121}',
      }));
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: string; package?: any; appId?: string; versionId?: string }) => {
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
    assert.deepEqual(seenVisualQaModels, ['google/gemini-3.1-flash-lite']);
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
    const jobDisabled = workspaceDisabled.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'visual-qa-disabled-1');
    await until(ledger, owner, jobDisabled.id, 'succeeded');
    assert.equal(visualQaCalls, 0, 'Disabled models.appVisualQa skips visual QA even when previews exist');
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
});

test('MicroAppService falls back to the last Playwright-verified artifact if visual polish breaks the build', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'visual-fallback-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'visual-fallback-jobs.sqlite'), secret: 'visual-fallback-test-secret-32-bytes' });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'visual-fallback-lots'), useBwrap: false });
  const artifacts = new MicroAppArtifactStore({ rootDir: join(f.dir, 'visual-fallback-artifacts'), sandbox });

  const samplePreviews = [
    { id: 'desktop-dark', caption: 'Dark Mode', mimeType: 'image/jpeg' as const, width: 1280, height: 800, viewport: 'desktop' as const, data: Buffer.from('dark-shot').toString('base64') },
  ];

  let codeCalls = 0;
  let firstVersionId = '';
  const inference: InferenceProvider = {
    model: 'test-visual-fallback',
    run: async () => reply(JSON.stringify({
      name: 'Events Safe',
      description: 'Browse upcoming events.',
      dataSources: [],
      workflow: { outcome: 'View upcoming events.', interactions: [{ description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }] },
    })),
    generate: async input => {
      if (input.purpose === 'app-visual-qa') {
        return {
          content: JSON.stringify({
            pass: false,
            summary: 'Dark mode button contrast issue.',
            issues: [{ severity: 'blocking', screenshotId: 'desktop-dark', category: 'contrast', message: 'Low contrast button.' }],
          }),
          model: 'google/gemini-3.1-flash-lite',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
          finishReason: 'stop',
        };
      }
      codeCalls++;
      if (codeCalls === 1) {
        return reply(JSON.stringify({
          tsx: `import React from 'react';import{useRecords,useWallet}from'./bridge';export default function App(){const wallet=useWallet();const{records}=useRecords('${EVENTS}','event');return <main><h1>Working v1</h1>{!wallet.connected&&!wallet.demo?<button onClick={()=>wallet.connect()}>Connect</button>:null}{records.length}</main>}`,
          css: 'main{padding:16px}',
        }));
      }
      // Every visual repair attempt outputs broken TSX that fails compilation.
      return reply(JSON.stringify({
        tsx: `import React from 'react'; export default function App() { const x: number = "broken"; return <main>{x}</main>; }`,
        css: 'main{padding:16px}',
      }));
    },
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: string; package?: any; appId?: string; versionId?: string }) => {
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
    assert.equal(result.versionId, firstVersionId, 'Must ship the original verified artifact rather than failing after broken visual polish');
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
});

test('MicroAppService sends interactive: false in direct mode and falls back to structural verification when only planner INTENT_CHECK_FAILED persists', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const EVENTS = findModule('events')!.bundle.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'intent-fallback-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'intent-fallback-jobs.sqlite'), secret: 'intent-fallback-test-secret-minimum-32' });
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
      return reply(JSON.stringify({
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
        workflow: { outcome: 'View upcoming events.', interactions: [{ description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }] },
      }));
    },
    generate: async () => reply(JSON.stringify({
      tsx: `import React from 'react';import{useRecords,useWallet}from'./bridge';export default function App(){const wallet=useWallet();const{records}=useRecords('${EVENTS}','event');return <main><h1>Events</h1>{!wallet.connected&&!wallet.demo?<button onClick={()=>wallet.connect()}>Connect</button>:null}{records.length}</main>}`,
      css: 'main{padding:16px}',
    })),
  };
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: { operation: string; package?: any; appId?: string; versionId?: string }) => {
      if (req.operation === 'build') {
        buildCalls++;
        if (req.package?.verificationChecks?.length) {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [INTENT_CHECK_FAILED] Intent check "impossible_fixture_click" failed: Step 1 (click "Nonexistent Demo Event") could not find a matching visible element.',
            'APP_RUNTIME_INVALID',
            422,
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
    const job = workspace.submit(owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'intent-fallback-1');
    await until(ledger, owner, job.id, 'succeeded');

    assert.equal(lastPlanUserMsg?.interactive, false, 'Direct mode explicitly sends interactive: false to planner');
    assert.equal(sawFallbackWithoutChecks, true, 'Must retry once without planner intent checks when only INTENT_CHECK_FAILED persisted');
    assert.equal(buildCalls, 5, '4 full attempts (initial + 3 repairs) followed by 1 structural-only verification');
  } finally { await runner.close(); ledger.close(); dwn.close(); await f.close(); }
});

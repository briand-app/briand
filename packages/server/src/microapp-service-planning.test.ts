import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import { resolveAppModelVariants } from '@briand/shared/app-model-variants';
import { findModule, moduleDirectory } from '@briand/shared/module-directory';
import {
  appBindingPaths,
  appModuleParentOptions,
  type PersonalApp,
  reachableAppPaths,
} from '@briand/shared/personal-apps';
import { describeServicePurpose, PUBLIC_KEYLESS_SERVICES } from '@briand/shared/public-services';
import { protocolPaths } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import type { JobExecutionContext } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import type { InferenceProvider } from './inference.js';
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
  APP_GENERATION_INSTRUCTIONS,
  APP_REPAIR_INSTRUCTIONS,
  buildAppGenerationInstructions,
  buildAppRepairInstructions,
  MicroAppService,
  parseAppSource,
  validateAppBuild,
} from './microapp-service.js';
import {
  createMicroAppTestEnv,
  minimalAppSource,
  minimalAppTsx,
  parsePlanningPayload,
  reply,
  testInferenceModels,
  until,
} from './test-support/microapp-test-harness.js';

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

test('allowlisted appModelVariants route per-build planning and code models without accepting arbitrary model IDs', async () => {
  const TASKS = findModule('tasks')!.bundle.definition.module;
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
  const env = await createMicroAppTestEnv({
    prefix: 'ab',
    canonicalStock: true,
    approveModules: ['tasks'],
    artifacts: false,
    secret: 'app-ab-test-secret-minimum-32-bytes',
    appArtifact: async (_owner, req) => {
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
  });
  const workspace = env.createWorkspace({
    inference,
    appModelVariants: resolveAppModelVariants('hydrogen-inkling,inkling-small'),
  });
  try {
    workspace.start();
    assert.throws(
      () => workspace.submit(env.owner, 'apps.build', { modules: [TASKS], modelVariant: 'qwen4' }, 'ab-disabled'),
      /not enabled/i,
    );
    const job = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [TASKS], modelVariant: 'hydrogen-inkling' },
      'ab-enabled',
    );
    await until(env.ledger, env.owner, job.id, 'succeeded');
    assert.deepEqual(observed, [
      { kind: 'plan', modelOverride: 'google/gemini-4-hydrogen' },
      { kind: 'code', modelOverride: 'thinkingmachines/inkling-2-small' },
    ]);
    const finished = env.ledger.get(env.owner, job.id).result as {
      modelVariant?: string;
      buildModels?: { appPlanning: string; appCode: string };
    };
    assert.equal(finished.modelVariant, 'hydrogen-inkling');
    assert.deepEqual(finished.buildModels, {
      appPlanning: 'google/gemini-4-hydrogen',
      appCode: 'thinkingmachines/inkling-2-small',
    });
    const versions = await workspace.microapps.versions(env.owner, (finished as any).app.appId);
    assert.equal(versions[0].modelVariant, 'hydrogen-inkling');
    assert.deepEqual(versions[0].buildModels, {
      appPlanning: 'google/gemini-4-hydrogen',
      appCode: 'thinkingmachines/inkling-2-small',
    });
  } finally {
    await env.cleanup();
  }
});

test('planning exposes required/oneOf constraints, app_module_details returns full schemas, and repairs use APP_REPAIR_INSTRUCTIONS with medium effort', async () => {
  const eventsBundle = findModule('events')!.bundle;
  const EVENTS = eventsBundle.definition.module;
  const eventsPlan = planningModule(
    findModule('events')!,
    { module: EVENTS, paths: ['event'], fingerprint: '', permissions: ['read'] },
    true,
  );
  assert.ok(eventsPlan.paths[0].required?.includes('title'));
  assert.ok(eventsPlan.paths[0].oneOf && eventsPlan.paths[0].oneOf.length >= 2);

  const env = await createMicroAppTestEnv({
    prefix: 'repair',
    canonicalStock: true,
    secret: 'app-repair-test-secret-minimum-32-bytes',
  });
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
      return reply(JSON.stringify(minimalAppSource(EVENTS, 'event')));
    },
  };
  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'repair-flow');
    await until(env.ledger, env.owner, job.id, 'succeeded');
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

    const traces = await workspace.capture.records(env.owner, APPS_PROTOCOL_URI, 'trace');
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
    await env.cleanup();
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
  const env = await createMicroAppTestEnv({
    prefix: 'int',
    canonicalStock: true,
    approveModules: ['tasks'],
    secret: 'app-interactive-test-secret-32-bytes',
  });
  const STOCKS = env.f.stockBundle.definition.module;
  const TASKS = findModule('tasks')!.bundle.definition.module;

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

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [TASKS], interactive: true },
      'interactive-build-1',
    );
    await until(env.ledger, env.owner, job.id, 'waiting_review');

    const paused = env.ledger.get(env.owner, job.id).result as any;
    assert.equal(paused.proposal?.name, 'Task Pulse');
    assert.equal(paused.questions?.length, 1);
    assert.equal(paused.questions?.[0]?.kind, 'single');
    assert.match(paused.question, /1\. What primary layout would you like\?/);
    assert.equal(planPayloads[0].interactive, true);

    env.ledger.answer(env.owner, job.id, 'Q: What primary layout would you like?\nA: Kanban board', false);
    env.runner.tick();
    await until(env.ledger, env.owner, job.id, 'succeeded');

    assert.equal(planCall, 3, 'Planner repaired out of repeating questions after answer was supplied.');
    assert.equal(planPayloads[2].interactive, false);
    assert.match(planPayloads[2].repairDiagnostics, /already answered your questions/i);

    const builtApp = (env.ledger.get(env.owner, job.id).result as { app: { appId: string } }).app;
    const revJob = workspace.submit(
      env.owner,
      'apps.build',
      { appId: builtApp.appId, modules: [TASKS, STOCKS], request: 'Add watchlists side by side and fix button focus.' },
      'interactive-rev-1',
    );
    await until(env.ledger, env.owner, revJob.id, 'succeeded');

    const revPlan = planPayloads[3];
    assert.equal(revPlan.previousApp?.name, 'Task Pulse');
    assert.deepEqual(revPlan.previousApp?.addedModules, [STOCKS]);
    assert.equal(revPlan.previousApp?.modules?.[0]?.module, TASKS);
    assert.ok(genPayloads[1].previousSource?.tsx, 'Revision generation receives previous app TSX/CSS.');
  } finally {
    await env.cleanup();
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

  const env = await createMicroAppTestEnv({
    prefix: 'phase2-auto',
    approveModules: ['events'],
    secret: 'phase2-auto-secret-at-least-32-bytes',
  });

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
  const validCode = JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Events' }));

  const inference: InferenceProvider = {
    model: 'phase2-auto-test',
    models: testInferenceModels(),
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

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    // A) Concrete edit with interactive: 'auto' builds directly with zero question pause.
    const directJob = workspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, directJob.id, 'succeeded');
    assert.equal(observedInteractiveFlags[0], 'auto', 'planner receives literal "auto" without boolean coercion');

    // B) Ambiguous edit with interactive: 'auto' pauses once, then refreshes stale fixtureDate on delayed answer.
    const ambiguousJob = workspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, ambiguousJob.id, 'waiting_review');
    assert.equal(observedInteractiveFlags[1], 'auto');
    // Simulate a multi-day owner wait by backdating the persisted checkpoint's fixtureDate.
    const ledgerDb = (
      env.ledger as unknown as {
        db: { prepare: (sql: string) => { get: (...p: unknown[]) => unknown; run: (...p: unknown[]) => unknown } };
      }
    ).db;
    const rawRow = ledgerDb.prepare('SELECT checkpoint FROM background_jobs WHERE id = ?').get(ambiguousJob.id) as {
      checkpoint: string;
    };
    assert.ok(rawRow?.checkpoint);
    const cp = (
      env.ledger as unknown as { unseal: (o: string, id: string, f: string, v: string) => Record<string, unknown> }
    ).unseal(env.owner, ambiguousJob.id, 'checkpoint', rawRow.checkpoint);
    cp.fixtureDate = '2025-01-15';
    const reEncrypted = (
      env.ledger as unknown as { seal: (o: string, id: string, f: string, v: unknown) => string }
    ).seal(env.owner, ambiguousJob.id, 'checkpoint', cp);
    ledgerDb.prepare('UPDATE background_jobs SET checkpoint = ? WHERE id = ?').run(reEncrypted, ambiguousJob.id);

    env.ledger.answer(env.owner, ambiguousJob.id, 'Calendar grid', false);
    env.runner.tick();
    await until(env.ledger, env.owner, ambiguousJob.id, 'succeeded');
    assert.equal(observedInteractiveFlags[2], false, 'clarified pass switches interactive off so it builds directly');
    assert.equal(
      observedFixtureDates[2],
      new Date().toISOString().slice(0, 10),
      'delayed clarification refreshes fixtureDate to today',
    );
  } finally {
    await env.cleanup();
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
  const env = await createMicroAppTestEnv({
    prefix: 'phase3',
    approveModules: ['events', 'places', 'receipts'],
    secret: 'phase3-test-secret-minimum-32-bytes!!',
  });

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
          JSON.stringify(
            minimalAppSource(EVENTS, 'event', { extraImports: "import L from 'leaflet';", extraBody: 'void L;' }),
          ),
        );
      }
      const mod = isEvents ? EVENTS : RECEIPTS;
      const path = isEvents ? 'event' : 'receipt';
      return reply(JSON.stringify(minimalAppSource(mod, path)));
    },
  };
  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    // Build 1: Receipts (file links) + Places (map-native) -> needsFiles=true & needsMaps=true.
    const job1 = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [RECEIPTS, PLACES], writeModules: [], publish: false },
      'p3-files-maps',
    );
    await until(env.ledger, env.owner, job1.id, 'succeeded');
    assert.equal(recordedPlanOpts[0]?.needsFiles, true, 'Receipts triggers needsFiles in planning');
    assert.equal(recordedPlanOpts[0]?.needsMaps, true, 'Places triggers needsMaps in planning');
    assert.match(recordedGenSystems[0], /useFileMedia/, 'Receipts build includes files/v1 useFileMedia slice');
    assert.match(recordedGenSystems[0], /server\.arcgisonline\.com/, 'Places build includes Leaflet map slice');

    // Build 2: Initial Events map app.
    const job2 = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], request: 'Build an interactive event map', publish: false },
      'p3-events-map',
    );
    await until(env.ledger, env.owner, job2.id, 'succeeded');
    const done2 = env.ledger.get(env.owner, job2.id);
    const eventsAppId = (done2?.result as { app: { appId: string } }).app.appId;
    assert.equal(recordedPlanOpts[1]?.needsMaps, true);

    // Build 3: Revise that Events app with a prompt that NEVER mentions maps -> previousSource preserves needsMaps!
    const job3 = workspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, job3.id, 'succeeded');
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
    await env.cleanup();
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
  let hangVerificationOnSignal = false;
  let onVerificationEntered: (() => void) | undefined;
  const env = await createMicroAppTestEnv({
    prefix: 'pr23-apps',
    approveModules: ['events', 'receipts'],
    secret: 'pr23-apps-regression-secret-32-bytes!',
    appArtifact: async (_owner, req, signal, fallback) => {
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
      return fallback(req);
    },
  });

  const validEventsDeleteTsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const col=app.collection('${EVENTS}','event');const{records}=useStore(col);return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.map(r=><button key={r.record.id} type="button" onClick={()=>void col.delete.run(r.record.id)}>Remove</button>)}</main>}`;
  const validEventsReadTsx = minimalAppTsx(EVENTS, 'event');
  const validReceiptsTsx = minimalAppTsx(RECEIPTS, 'receipt');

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

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();

    // P1 #4: Existing delete-only app revised with "Keep current access" (writeModules omitted)
    // stays strictly ['read', 'delete'] and NEVER becomes writable!
    phase = 'delete_only_init';
    const delInit = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], publish: false }, 'pr23-del-init');
    await until(env.ledger, env.owner, delInit.id, 'succeeded');
    const delApp = (env.ledger.get(env.owner, delInit.id).result as { app: PersonalApp }).app;
    assert.deepEqual(delApp.manifest.bindings[0].permissions, ['read', 'delete']);

    phase = 'delete_only_revise';
    const delRev = workspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, delRev.id, 'succeeded');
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
    const revisedDelApp = (env.ledger.get(env.owner, delRev.id).result as { app: PersonalApp }).app;
    assert.deepEqual(
      revisedDelApp.manifest.bindings[0].permissions,
      ['read', 'delete'],
      'manifest binding must remain strictly read+delete (no write promotion)',
    );

    // P2 #4: Styling-only revision of Receipts app (with auto-attached files/v1) never reports files/v1 as removed.
    phase = 'receipts_init';
    const recInit = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [RECEIPTS], writeModules: [], publish: false },
      'pr23-rec-init',
    );
    await until(env.ledger, env.owner, recInit.id, 'succeeded');
    const recApp = (env.ledger.get(env.owner, recInit.id).result as { app: PersonalApp }).app;
    assert.ok(
      recApp.manifest.bindings.some(b => b.module === FILES),
      'initial Receipts build auto-attached files/v1',
    );

    phase = 'receipts_revise';
    const recRev = workspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, recRev.id, 'succeeded');
    assert.equal(
      observedReceiptsRevisePreviousApp?.removedModules,
      undefined,
      'implicit files/v1 dependency must not be listed in removedModules',
    );

    // P2 #3a (paired): Compare the exact same singular { question: "Board or list?" } response
    // under interactive: false (rejected -> replans directly) vs interactive omitted (pauses once -> builds after answer).
    phase = 'singular_direct';
    const dirJob = workspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, dirJob.id, 'succeeded');
    assert.equal(singularDirectCalls, 2, 'interactive: false rejected singular question and replanned without pausing');

    phase = 'singular_omitted';
    const omittedJob = workspace.submit(
      env.owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Show my events.',
        publish: false,
      },
      'pr23-singular-omitted',
    );
    await until(env.ledger, env.owner, omittedJob.id, 'waiting_review');
    const omittedWait = env.ledger.get(env.owner, omittedJob.id).result as { question?: string };
    assert.equal(
      omittedWait?.question,
      'Board or list?',
      'omitted interactive intentionally allows a single blocking singular question',
    );
    env.ledger.answer(env.owner, omittedJob.id, 'Board', false);
    env.runner.tick();
    await until(env.ledger, env.owner, omittedJob.id, 'succeeded');
    assert.equal(singularOmittedCalls, 2, 'omitted interactive resumes cleanly after the single question is answered');

    // P2 #3b: After the user answers once, a repeated singular { question } is rejected instead of looping.
    phase = 'singular_repeat';
    const repJob = workspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, repJob.id, 'waiting_review');
    env.ledger.answer(env.owner, repJob.id, 'Use a timeline.', false);
    env.runner.tick();
    await until(env.ledger, env.owner, repJob.id, 'succeeded');
    assert.equal(
      singularRepeatCalls,
      3,
      'repeated singular question after clarification was rejected and replanned instead of pausing a second time',
    );

    // P2 #2: Hard deadline abort DURING verification on final attempt still flips persisted app from 'building' to 'failed'.
    phase = 'verify_timeout';
    hangVerificationOnSignal = true;
    const micro = new MicroAppService(workspace, {});
    const vtJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Hard verify timeout',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'pr23-hard-verify-timeout',
      maxAttempts: 1,
    });
    const vtLease = env.ledger.claim(30_000, ['apps.build'])!;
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
        assertLeaseActive: () => env.ledger.assertLease(vtLease),
        cleanupCheckpoint: (stage, val) => env.ledger.checkpoint(vtLease, stage, val),
        assertActive: () => {
          hardDeadlineController.signal.throwIfAborted();
          env.ledger.assertLease(vtLease);
        },
        checkpoint: (stage, val) => {
          hardDeadlineController.signal.throwIfAborted();
          env.ledger.checkpoint(vtLease, stage, val);
        },
      }),
    );
    env.ledger.fail(vtLease, { code: 'JOB_TIMED_OUT', message: 'timeout' }, { retryable: false });
    const appsAfterHardTimeout = (await workspace.apps(env.owner)).apps;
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
    await env.f.approveModule(findModule('financial-accounts')!.bundle);
    await env.f.approveModule(findModule('investment-holdings')!.bundle);
    await env.f.approveModule(findModule('places')!.bundle);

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
      env.owner,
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
    const permWorkspace = env.createWorkspace({ inference: permInference });
    permWorkspace.start();

    // (a) Keep current access (writeModules omitted / revisionAccess: 'keep'): read-only parent ACCOUNTS
    // MUST NOT expand to write, and write-only HOLDINGS MUST NOT expand to delete!
    const keepJob = permWorkspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, keepJob.id, 'succeeded');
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
      env.owner,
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
    await until(env.ledger, env.owner, addedJob.id, 'succeeded');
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
      env.owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'reseed-perm-app-legacy',
    );
    const legacyAddedJob = permWorkspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, legacyAddedJob.id, 'succeeded');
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
      env.owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'reseed-perm-app-auto',
    );
    const autoJob = permWorkspace.submit(
      env.owner,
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
    await until(env.ledger, env.owner, autoJob.id, 'succeeded');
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
    await env.cleanup();
  }
});

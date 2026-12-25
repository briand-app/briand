import assert from 'node:assert/strict';
import test from 'node:test';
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
import { AppDataSources } from './app-data-sources.js';
import type { JobExecutionContext } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import type { InferenceProvider } from './inference.js';
import {
  buildAppGenerationInstructions,
  buildAppPlanningInstructions,
  buildAppRepairInstructions,
  MicroAppService,
  parseAppSource,
  validateAppBuild,
} from './microapps/index.js';
import { resolveBuildAccess } from './microapps/permissions.js';
import {
  appGenerationPrompt,
  appPathCapabilities,
  appPlanningMessages,
  detectAppPromptCapabilities,
  planningModule,
  sanitizeAppQuestions,
  validateAppWorkflow,
} from './microapps/planning.js';
import {
  createMicroAppTestEnv,
  minimalAppSource,
  minimalAppTsx,
  parsePlanningPayload,
  reply,
  simplePlanJson,
  testInferenceModels,
  until,
} from './test-support/microapp-test-harness.js';

test('a generated source package is read from fenced blocks or JSON, with stray fences removed', () => {
  const tsx = "import { useState } from 'react';\nexport default function App() { return <p>{`a ${1}`}</p>; }";
  const css = '.a { color: red; }';
  assert.deepEqual(parseAppSource(JSON.stringify({ tsx, css })), { tsx, css });
  assert.deepEqual(parseAppSource(`Here it is.\n\`\`\`tsx\n${tsx}\n\`\`\`\n\n\`\`\`css\n${css}\n\`\`\`\nDone.`), {
    tsx,
    css,
  });
  assert.deepEqual(parseAppSource(`\`\`\`json\n${JSON.stringify({ tsx, css })}\n\`\`\``), { tsx, css });
  assert.deepEqual(
    parseAppSource(JSON.stringify({ tsx: `\`\`\`tsx\n${tsx}\n\`\`\``, css: `\`\`\`css\n${css}\n\`\`\`` })),
    { tsx, css },
  );
  for (const invalid of [
    `\`\`\`tsx\n${tsx}`,
    `\`\`\`tsx\n${tsx}\n\`\`\``,
    '{"tsx": "   ", "css": ""}',
    'I could not build this app.',
    '{"request":"","clarifications":[],"workflow":{"outcome":"x","interactions":[]}}',
    `\`\`\`tsx\n${'x'.repeat(128_001)}\n\`\`\`\n\`\`\`css\n\n\`\`\``,
  ]) {
    assert.equal(parseAppSource(invalid), undefined);
  }
});

test('generation and repair instructions teach standalone craft, expose normal web APIs + curated keyless services, and ban unsafe primitives/paid tiles', () => {
  const gen = buildAppGenerationInstructions();
  const repair = buildAppRepairInstructions();
  for (const forbidden of [/\b(?:notesd|dnoted)\b/i, /runtime header already spans/i, /openSourceLink/]) {
    assert.doesNotMatch(gen, forbidden);
  }
  for (const re of [
    /100dvh/,
    /data-theme="dark"/,
    /\boneOf\b/,
    /\buseEnboxConnection\b/,
    /React DOM/i,
    /@enbox\/react/,
    /\.\/runtime/,
    /\brecharts\b/,
    /\{"tsx":/,
    /user best practices for UX and UI/i,
    /progressive disclosure/i,
    /focus-visible/,
    /390×844/,
    /preview screenshots/i,
    /\bleaflet\b/,
    /\blucide-react\b/,
    /\bfetch\b/,
    /\blocalStorage\b/,
    /server\.arcgisonline\.com/,
    /tile\.openstreetmap\.fr\/hot/,
    /NEVER use CARTO/i,
    /geocode\.arcgis\.com/,
    /forStorage=false/,
    /attemptedRef/,
    /Stored coordinates FIRST[\s\S]*agentGuidance/,
    /module metadata\/agentGuidance/,
    /photon\.komoot\.io/,
    /api\.open-meteo\.com/,
    /\bdangerouslySetInnerHTML\b/,
    /<script>/,
  ]) {
    assert.match(gen, re);
  }
  for (const re of [
    /user best practices for UX and UI/i,
    /\bleaflet\b/,
    /basemaps\.cartocdn\.com/,
    /forStorage=false/,
    /headless browser runtime verification/i,
    /\[MISSING_DEMO_DATA\]/,
    /\bfetch\(\)/,
    /<script>/,
  ]) {
    assert.match(repair, re);
  }
  for (const id of ['places', 'events', 'trips']) {
    assert.match(
      findModule(id)!.bundle.definition.metadata?.agentGuidance ?? '',
      /https:\/\/enbox\.id\/modules\/places\/v1/,
    );
  }

  const mapServices = PUBLIC_KEYLESS_SERVICES.filter(e => e.category === 'maps');
  assert.ok(mapServices.some(e => e.id === 'esri-topo-tiles' && e.url.includes('{z}/{y}/{x}')));
  assert.ok(mapServices.some(e => e.id === 'osm-hot-tiles' && e.url.includes('tile.openstreetmap.fr/hot')));
  const geocodeServices = PUBLIC_KEYLESS_SERVICES.filter(e => e.category === 'geocoding');
  assert.ok(geocodeServices.some(e => e.id === 'arcgis-geocode' && e.url.includes('forStorage=false')));
  assert.ok(geocodeServices.some(e => e.id === 'photon-geocode'));
  assert.ok(
    !PUBLIC_KEYLESS_SERVICES.some(
      e => e.url.includes('basemaps.cartocdn.com') || e.url.includes('tile.openstreetmap.org'),
    ),
  );
  for (const [url, expected] of [
    [
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
      /basemap tiles/i,
    ],
    ['https://a.tile.openstreetmap.fr/hot/10/280/425.png', /basemap tiles/i],
    ['https://covers.openlibrary.org/b/id/42-M.jpg', /cover art/i],
    ['https://fr.wikipedia.org/api/rest_v1/page/summary/Paris', /wikipedia/i],
    [
      'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&forStorage=false',
      /map coordinates/i,
    ],
  ] as const) {
    assert.match(describeServicePurpose(url), expected);
  }
  assert.equal(describeServicePurpose('https://tile.openstreetmap.org/10/280/425.png'), 'Fetch external public data');
});

test('a module selection is sufficient to build an app and a blank revision preserves its purpose', () => {
  const module = findModule('tasks')!.bundle.definition.module;
  const input = { modules: [module] };
  const create = validateAppBuild(input);
  assert.equal(create.request, '');
  assert.deepEqual(validateAppBuild({ ...input, request: '  ' }), create);
  assert.equal(create.writeModules, undefined);
  assert.deepEqual(validateAppBuild({ ...input, writeModules: [] }).writeModules, []);
  assert.equal(create.publish, false);
  assert.match(validateAppBuild({ ...input, appId: 'app-existing123' }).request, /preserve its existing features/i);
  assert.throws(() => validateAppBuild({ modules: [] }), /at least one/);
  const many = Array.from({ length: 100 }, (_, i) => `https://modules.example/${i}`);
  assert.deepEqual(validateAppBuild({ modules: [...many, many[0]], writeModules: many }).modules, many);
  assert.throws(() => validateAppBuild({ ...input, request: 1 }), /description/);
  assert.throws(() => validateAppBuild({ ...input, request: 'a'.repeat(4001) }), /4,000/);
});

test('workflow verification, delete-only bindings, and path capabilities confine planned actions to supported paths and permissions', () => {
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
  const frozen = projections.map(m => ({ ...m, paths: m.paths.map(p => ({ ...p, immutable: true })) }));
  assert.throws(() => validateAppWorkflow(plan([focus, watch]), frozen), /immutable/);

  // Delete-only bindings enforce read+delete without promoting to write, and appPathCapabilities respects delete flag.
  const eventsEntry = findModule('events')!;
  const eventsUri = eventsEntry.bundle.definition.module;
  const eventPath = protocolPaths(eventsEntry.bundle).find(p => p.path === 'event')!;
  assert.deepEqual(appPathCapabilities(eventsEntry.bundle, eventPath, true, false).operations, [
    'read',
    'create',
    'update',
  ]);
  assert.deepEqual(appPathCapabilities(eventsEntry.bundle, eventPath, true, true).operations, [
    'read',
    'create',
    'update',
    'delete',
  ]);

  const deleteOnlyPlanMod = planningModule(
    eventsEntry,
    { module: eventsUri, fingerprint: 'fp', paths: ['event'], permissions: ['read', 'delete'] },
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
          interactions: [
            { description: 'Add event.', uses: [{ module: eventsUri, path: 'event', operation: 'create' }] },
          ],
        },
        [deleteOnlyPlanMod],
      ),
    /Write operations are not available/,
  );
  const validDeleteWorkflow = validateAppWorkflow(
    {
      outcome: 'Clean up old events.',
      interactions: [
        { description: 'Delete stale event.', uses: [{ module: eventsUri, path: 'event', operation: 'delete' }] },
      ],
    },
    [deleteOnlyPlanMod],
  );
  assert.equal(validDeleteWorkflow.interactions[0].uses[0].operation, 'delete');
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
  let [planned, generated] = [0, 0];
  const inference: InferenceProvider = {
    model: 'parent-test',
    async run(input) {
      planned++;
      const paths = JSON.parse(input.messages[0].content).modules.find(
        (m: { module: string }) => m.module === warrantiesUri,
      ).paths;
      assert.deepEqual(
        [paths[0].parentModule, paths[0].parentPath, paths[1].parentModule, paths[1].parentPath],
        [belongingsUri, 'item', warrantiesUri, 'item/warranty'],
      );
      return reply(
        simplePlanJson({
          name: 'Warranty Tracker',
          uses: [
            { module: belongingsUri, path: 'item', operation: 'read' },
            { module: warrantiesUri, path: 'item/warranty', operation: 'read' },
          ],
        }),
      );
    },
    async generate(input) {
      generated++;
      const warranty = JSON.parse(input.prompt).modules.find((m: { uri: string }) => m.uri === warrantiesUri).paths[0];
      assert.deepEqual(
        [warranty.parentModule, warranty.parentPath, warranty.operations],
        [belongingsUri, 'item', ['read']],
      );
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
  assert.deepEqual([planned, generated], [1, 1]);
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
  const workflow = validateAppWorkflow(
    {
      outcome: 'Organize saved work.',
      interactions: [
        {
          description: 'Review each collection and update a goal.',
          uses: specs.map(spec => ({
            module: spec.module,
            path: spec.paths[0].path,
            operation: spec.label === 'Goals' ? 'update' : 'read',
          })),
        },
      ],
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
        .map(path => ({ ...appPathCapabilities(bundle, path, true), schema: path.schema })),
    };
  });
  const prompt = appGenerationPrompt({ workflow, modules: columns });
  assert.ok(Buffer.byteLength(JSON.stringify({ currentUserIntent: null, contentToClassify: prompt })) <= 262_144);
  const generated = JSON.parse(prompt);
  assert.deepEqual(
    generated.modules.map((s: { uri: string }) => s.uri),
    specs.map(s => s.module),
  );
  assert.deepEqual(
    generated.modules.find((s: { label: string }) => s.label === 'Goals').paths[0].schema,
    columns.find(s => s.label === 'Goals')!.paths[0].schema,
  );
  const stocks = generated.modules.find((s: { label: string }) => s.label === 'Stock Watchlists');
  assert.ok(stocks.paths.find((p: { path: string }) => p.path === 'watchlist/stock').exampleRecord.data.symbol);
});

test('five module schemas, long clarification history, and currentDate/demoDateWindow reach planning without dropping the request', () => {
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
  assert.ok(messages.every(m => m.content.length <= 32_000));
  assert.deepEqual(
    messages.map(m => JSON.parse(m.content)).flatMap(part => part.modules ?? []),
    modules.map(m => JSON.parse(JSON.stringify(m))),
  );
  assert.deepEqual(
    messages.map(m => JSON.parse(m.content)).flatMap(part => part.clarification ?? []),
    clarifications,
  );
  assert.equal(JSON.parse(messages.at(-1)!.content).request, request);

  // Planner messages include currentDate and demoDateWindow when currentDate is supplied.
  const datedMessages = appPlanningMessages({
    request: 'Show my upcoming events',
    clarifications: [],
    modules: [],
    currentDate: '2026-12-18',
  });
  const datedLast = JSON.parse(datedMessages.at(-1)!.content) as {
    currentDate?: string;
    demoDateWindow?: { start: string; end: string };
  };
  assert.equal(datedLast.currentDate, '2026-12-18');
  assert.deepEqual(datedLast.demoDateWindow, { start: '2026-12-20', end: '2027-01-01' });
});

test('planning exposes required/oneOf constraints, app_module_details returns full schemas, and repairs use buildAppRepairInstructions with medium effort', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const eventsPlan = planningModule(
    findModule('events')!,
    { module: EVENTS, paths: ['event'], fingerprint: '', permissions: ['read'] },
    true,
  );
  assert.ok(eventsPlan.paths[0].required?.includes('title'));
  assert.ok(eventsPlan.paths[0].oneOf && eventsPlan.paths[0].oneOf.length >= 2);

  const env = await createMicroAppTestEnv({ prefix: 'repair', secret: 'app-repair-test-secret-minimum-32-bytes' });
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
        simplePlanJson({
          name: 'Event Planner',
          design: { layout: 'top-bar', primaryView: 'timeline', accentHint: 'indigo' },
          uses: [{ module: EVENTS, path: 'event', operation: 'read' }],
        }),
      );
    },
    generate: async input => {
      genCount++;
      calls.push({
        kind: genCount === 1 ? 'code-initial' : 'code-repair',
        system: input.system,
        reasoningEffort: input.reasoningEffort,
        prompt: JSON.parse(input.prompt),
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
    assert.deepEqual(
      [buildTrace.kind, buildTrace.status, buildTrace.planningAttempts?.length, buildTrace.planningAttempts[0].outcome],
      ['apps.build', 'completed', 1, 'planned'],
    );
    assert.ok(buildTrace.planningAttempts[0].parsedWorkflow);
    assert.equal(buildTrace.codeAttempts?.length, 2);
    assert.deepEqual(
      buildTrace.codeAttempts.map((a: any) => [a.kind, a.buildCheck?.ok, a.buildCheck?.code]),
      [
        ['initial', false, 'APP_BUILD_INVALID'],
        ['source_repair', true, undefined],
      ],
    );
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
      summary: 'Combines tasks and watchlists.',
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
  assert.equal(parsed.questions[1].kind, 'text');
  assert.equal(parsed.questions[1].options, undefined);
  assert.match(parsed.fallbackQuestion, /1\. Which main workspace layout fits best\?/);

  const mod = ['https://example.com/m'];
  assert.equal('interactive' in validateAppBuild({ modules: mod }), false);
  assert.equal(validateAppBuild({ modules: mod, interactive: true }).interactive, true);
  assert.throws(() => validateAppBuild({ modules: mod, interactive: 'yes' }), /Invalid app build options/);
  assert.equal(validateAppBuild({ modules: mod, clarifications: ['x'.repeat(4000)] }).clarifications?.length, 1);
  assert.throws(() => validateAppBuild({ modules: mod, clarifications: ['x'.repeat(4001)] }), /short text answers/);
});

test('interactive planning pauses with structured questions, prevents post-answer loops, and passes diffed context on revisions', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'int',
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
      return reply(
        simplePlanJson({
          name: payload.previousApp ? 'Task & Watchlist Hub' : 'Task Pulse',
          uses: payload.previousApp
            ? [
                { module: TASKS, path: 'task', operation: 'read' },
                { module: STOCKS, path: 'watchlist', operation: 'read' },
              ]
            : [{ module: TASKS, path: 'task', operation: 'update' }],
        }),
      );
    },
    generate: async input => {
      const payload = JSON.parse(input.prompt);
      genPayloads.push(payload);
      const isRevision = Boolean(payload.previousSource);
      const hasUpdate = payload.manifest.bindings[0].permissions.includes('write');
      const tsx = isRevision
        ? minimalAppTsx(TASKS, 'task', {
            extraBody: `const s=useStore(app.collection('${STOCKS}','watchlist'));`,
            extraJsx: '{s.records.length}',
          })
        : minimalAppTsx(TASKS, 'task', {
            extraJsx: `{records.map(r=><button key={r.record.id} onClick={()=>${hasUpdate ? `void col.patch.run({id:r.record.id,patch:{state:'done'}})` : 'undefined'}}>{String(r.value.title)}</button>)}`,
          });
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

    assert.equal(planCall, 3);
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

    assert.equal(planPayloads[3].previousApp?.name, 'Task Pulse');
    assert.deepEqual(planPayloads[3].previousApp?.addedModules, [STOCKS]);
    assert.equal(planPayloads[3].previousApp?.modules?.[0]?.module, TASKS);
    assert.ok(genPayloads[1].previousSource?.tsx);
  } finally {
    await env.cleanup();
  }
});

test('Phase 2 interactive modes ("auto", false, omitted) guard singular questions, prevent loops, and refresh stale fixtureDate', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;

  // validateAppBuild preserves true, false, 'auto', omitted undefined, revisionAccess modes, and rejects invalid values.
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
    validateAppBuild({ modules: [EVENTS], appId: 'app-existing123', revisionAccess: 'read-only' }).revisionAccess,
    'read-only',
  );
  for (const invalid of ['allow-added', 'automatic', 'full']) {
    assert.throws(
      () => validateAppBuild({ modules: [EVENTS], appId: 'app-existing123', revisionAccess: invalid }),
      /Invalid app revision access option/,
    );
  }

  const env = await createMicroAppTestEnv({
    prefix: 'phase2-auto',
    approveModules: ['events'],
    secret: 'phase2-auto-secret-at-least-32-bytes',
  });

  const observedInteractiveFlags: Array<unknown> = [];
  const observedFixtureDates: string[] = [];
  let mode: 'auto-direct' | 'auto-ambiguous' | 'singular-false' | 'singular-omitted' | 'singular-repeat' =
    'auto-direct';
  let modeCall = 0;

  const validPlan = simplePlanJson({
    name: 'Events Filter',
    uses: [{ module: EVENTS, path: 'event', operation: 'read' }],
  });
  const validCode = JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Events' }));

  const inference: InferenceProvider = {
    model: 'phase2-auto-test',
    models: testInferenceModels(),
    run: async input => {
      modeCall++;
      const lastPayload = JSON.parse(input.messages.at(-1)!.content);
      observedInteractiveFlags.push(lastPayload.interactive);
      if (typeof lastPayload.currentDate === 'string') observedFixtureDates.push(lastPayload.currentDate);
      if (mode === 'auto-direct') return reply(validPlan);
      if (mode === 'auto-ambiguous' && modeCall === 1) {
        return reply(
          JSON.stringify({
            proposal: { name: 'Events Redesign', summary: 'Tailor layout.' },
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
      if ((mode === 'singular-false' || mode === 'singular-omitted') && modeCall === 1) {
        return reply(JSON.stringify({ question: 'Board or list?' }));
      }
      if (mode === 'singular-repeat' && modeCall <= 2) {
        return reply(JSON.stringify({ question: modeCall === 1 ? 'First question?' : 'Second loop question?' }));
      }
      return reply(validPlan);
    },
    generate: async () => reply(validCode),
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    // A) Concrete edit with interactive: 'auto' builds directly with zero pause.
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
    assert.equal(observedInteractiveFlags[0], 'auto');

    // B) Ambiguous edit with interactive: 'auto' pauses once, then refreshes stale fixtureDate on delayed answer.
    mode = 'auto-ambiguous';
    modeCall = 0;
    const ambiguousJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], request: 'Make this nicer.', interactive: 'auto', publish: false },
      'phase2-auto-ambiguous',
    );
    await until(env.ledger, env.owner, ambiguousJob.id, 'waiting_review');
    assert.equal(observedInteractiveFlags[1], 'auto');
    const ledgerPriv = env.ledger as unknown as {
      db: { prepare: (sql: string) => { get: (...p: unknown[]) => unknown; run: (...p: unknown[]) => unknown } };
      unseal: (o: string, id: string, f: string, v: string) => Record<string, unknown>;
      seal: (o: string, id: string, f: string, v: unknown) => string;
    };
    const rawRow = ledgerPriv.db
      .prepare('SELECT checkpoint FROM background_jobs WHERE id = ?')
      .get(ambiguousJob.id) as { checkpoint: string };
    const cp = ledgerPriv.unseal(env.owner, ambiguousJob.id, 'checkpoint', rawRow.checkpoint);
    cp.fixtureDate = '2025-01-15';
    ledgerPriv.db
      .prepare('UPDATE background_jobs SET checkpoint = ? WHERE id = ?')
      .run(ledgerPriv.seal(env.owner, ambiguousJob.id, 'checkpoint', cp), ambiguousJob.id);
    env.ledger.answer(env.owner, ambiguousJob.id, 'Calendar grid', false);
    env.runner.tick();
    await until(env.ledger, env.owner, ambiguousJob.id, 'succeeded');
    assert.equal(observedInteractiveFlags[2], false);
    assert.equal(observedFixtureDates[2], new Date().toISOString().slice(0, 10));

    // C) Paired singular { question } guards: interactive:false rejects & replans directly (2 calls),
    //    omitted interactive pauses once then resumes (2 calls), and repeated singular question after answer replans (3 calls).
    mode = 'singular-false';
    modeCall = 0;
    const sFalse = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], request: 'Show my events.', interactive: false, publish: false },
      'singular-false',
    );
    await until(env.ledger, env.owner, sFalse.id, 'succeeded');
    assert.equal(modeCall, 2, 'interactive: false rejects singular question and replans without pausing');

    mode = 'singular-omitted';
    modeCall = 0;
    const sOmitted = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], request: 'Show my events.', publish: false },
      'singular-omitted',
    );
    await until(env.ledger, env.owner, sOmitted.id, 'waiting_review');
    assert.equal((env.ledger.get(env.owner, sOmitted.id).result as { question?: string })?.question, 'Board or list?');
    env.ledger.answer(env.owner, sOmitted.id, 'Board', false);
    env.runner.tick();
    await until(env.ledger, env.owner, sOmitted.id, 'succeeded');
    assert.equal(modeCall, 2);

    mode = 'singular-repeat';
    modeCall = 0;
    const sRepeat = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], request: 'Organize events.', interactive: 'auto', publish: false },
      'singular-repeat',
    );
    await until(env.ledger, env.owner, sRepeat.id, 'waiting_review');
    env.ledger.answer(env.owner, sRepeat.id, 'Use a timeline.', false);
    env.runner.tick();
    await until(env.ledger, env.owner, sRepeat.id, 'succeeded');
    assert.equal(modeCall, 3, 'repeated singular question after clarification replans instead of pausing twice');
  } finally {
    await env.cleanup();
  }
});

test('Phase 3 conditional app prompt slices omit unused map/API bloat, detect literal fetch(), preserve retained features, and omit implicit files/v1 from removedModules', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const PLACES = findModule('places')!.bundle.definition.module;
  const RECEIPTS = findModule('receipts')!.bundle.definition.module;
  const FILES = 'https://enbox.id/modules/files/v1';

  const calendarCaps = detectAppPromptCapabilities({
    request: 'Build a clean upcoming schedule calendar.',
    moduleUris: [EVENTS],
    workflowText: 'Browse upcoming events by week and filter by category.',
    designPrimaryView: 'calendar',
    dataSourceCount: 0,
    stage: 'generation',
  });
  assert.deepEqual(
    [calendarCaps.needsMaps, calendarCaps.needsFiles, calendarCaps.needsExternalData, calendarCaps.isRevision],
    [false, false, false, false],
  );
  const calendarSystem = buildAppGenerationInstructions(calendarCaps);
  assert.doesNotMatch(
    calendarSystem,
    /server\.arcgisonline\.com|geocode\.arcgis\.com|useFileMedia|Curated free keyless HTTPS services/,
  );
  assert.ok(calendarSystem.length < buildAppGenerationInstructions().length - 5000);
  assert.doesNotMatch(
    buildAppPlanningInstructions({
      interactive: false,
      needsMaps: false,
      needsFiles: false,
      needsExternalData: false,
      isRevision: false,
    }),
    /server\.arcgisonline\.com|useFileMedia|apps\.refresh/,
  );

  const mapRevCaps = detectAppPromptCapabilities({
    request: 'Change the accent color to forest green.',
    moduleUris: [EVENTS],
    previousApp: { description: 'Explore events in Miami.' },
    previousSource: {
      tsx: `import L from 'leaflet'; export default function App() { const m = L.map(ref.current); return <div />; }`,
      css: '',
    },
    stage: 'planning',
  });
  assert.deepEqual([mapRevCaps.needsMaps, mapRevCaps.isRevision], [true, true]);
  assert.match(buildAppGenerationInstructions(mapRevCaps), /server\.arcgisonline\.com/);

  const weatherCaps = detectAppPromptCapabilities({
    request: 'Show upcoming events alongside a 5-day weather forecast.',
    moduleUris: [EVENTS],
    dataSourceCount: 0,
    stage: 'generation',
  });
  assert.equal(weatherCaps.needsExternalData, true);
  assert.match(buildAppGenerationInstructions(weatherCaps), /Curated free keyless HTTPS services/);

  // Literal-URL fetch() with single, double, or template quotes preserves needsExternalData across revisions.
  for (const snippet of [
    `fetch('https://api.frankfurter.dev/v1/latest')`,
    `fetch("https://api.open-meteo.com/v1/forecast")`,
    'fetch(`https://api.coinbase.com/v2/prices/BTC-USD/spot`)',
  ]) {
    assert.equal(
      detectAppPromptCapabilities({
        request: 'Tweak spacing.',
        moduleUris: [EVENTS],
        previousSource: { tsx: `export default function App(){ void ${snippet}; return null; }`, css: '' },
        stage: 'generation',
      }).needsExternalData,
      true,
    );
  }

  const repairMapCaps = detectAppPromptCapabilities({
    request: 'Simple event board.',
    moduleUris: [EVENTS],
    repairDiagnostics: '1. [EMPTY_MAP] Leaflet map rendered zero markers.',
    stage: 'repair',
  });
  assert.equal(repairMapCaps.needsMaps, true);
  assert.match(buildAppRepairInstructions(repairMapCaps), /basemaps\.cartocdn\.com/);

  const env = await createMicroAppTestEnv({
    prefix: 'phase3',
    approveModules: ['events', 'places', 'receipts'],
    secret: 'phase3-test-secret-minimum-32-bytes!!',
  });
  const recordedPlanPrompts: Array<string | undefined> = [];
  const recordedGenSystems: string[] = [];
  let observedReceiptsRevPreviousApp: any;
  let runIdx = 0;

  const inference: InferenceProvider = {
    model: 'test-phase3',
    run: async input => {
      runIdx++;
      recordedPlanPrompts.push(input.appPlanningPrompt);
      const payload = parsePlanningPayload(input.messages);
      if (runIdx === 1) {
        return reply(
          simplePlanJson({
            name: 'Receipts & Places',
            uses: [
              { module: RECEIPTS, path: 'receipt', operation: 'read' },
              { module: PLACES, path: 'place', operation: 'read' },
            ],
          }),
        );
      }
      if (runIdx === 2) {
        observedReceiptsRevPreviousApp = payload.previousApp;
        return reply(
          simplePlanJson({
            name: 'Receipts & Places',
            uses: [
              { module: RECEIPTS, path: 'receipt', operation: 'read' },
              { module: PLACES, path: 'place', operation: 'read' },
            ],
          }),
        );
      }
      return reply(
        simplePlanJson({ name: 'Events Explorer', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }),
      );
    },
    generate: async input => {
      recordedGenSystems.push(input.system);
      const isEvents = input.prompt.includes(EVENTS);
      if (isEvents && recordedGenSystems.length === 3) {
        return reply(
          JSON.stringify(
            minimalAppSource(EVENTS, 'event', { extraImports: "import L from 'leaflet';", extraBody: 'void L;' }),
          ),
        );
      }
      return reply(JSON.stringify(minimalAppSource(isEvents ? EVENTS : RECEIPTS, isEvents ? 'event' : 'receipt')));
    },
  };
  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    // Build 1: Receipts (auto-attaches files/v1) + Places (map-native).
    const job1 = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [RECEIPTS, PLACES], writeModules: [], publish: false },
      'p3-files-maps',
    );
    await until(env.ledger, env.owner, job1.id, 'succeeded');
    const receiptsApp = (env.ledger.get(env.owner, job1.id).result as { app: PersonalApp }).app;
    assert.ok(
      receiptsApp.manifest.bindings.some(b => b.module === FILES),
      'Receipts auto-attaches files/v1',
    );
    assert.match(recordedPlanPrompts[0] ?? '', /useFileMedia/);
    assert.match(recordedPlanPrompts[0] ?? '', /server\.arcgisonline\.com/);
    assert.match(recordedGenSystems[0], /useFileMedia/);
    assert.match(recordedGenSystems[0], /server\.arcgisonline\.com/);

    // Build 2: Styling-only revision of Receipts + Places never reports implicit files/v1 as removed.
    const job1Rev = workspace.submit(
      env.owner,
      'apps.build',
      {
        appId: receiptsApp.appId,
        modules: [RECEIPTS, PLACES],
        request: 'Use a green accent color.',
        interactive: 'auto',
        publish: false,
      },
      'p3-receipts-rev',
    );
    await until(env.ledger, env.owner, job1Rev.id, 'succeeded');
    assert.equal(observedReceiptsRevPreviousApp?.removedModules, undefined);

    // Build 3 + 4: Events map app revised without mentioning maps retains needsMaps in planning and codegen.
    const job2 = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], request: 'Build an interactive event map', publish: false },
      'p3-events-map',
    );
    await until(env.ledger, env.owner, job2.id, 'succeeded');
    const eventsAppId = (env.ledger.get(env.owner, job2.id).result as { app: { appId: string } }).app.appId;
    assert.match(recordedPlanPrompts[2] ?? '', /server\.arcgisonline\.com/);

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
    assert.match(recordedPlanPrompts[3] ?? '', /On revisions/);
    assert.match(recordedPlanPrompts[3] ?? '', /server\.arcgisonline\.com/);
    assert.match(recordedGenSystems[3], /server\.arcgisonline\.com/);
  } finally {
    await env.cleanup();
  }
});

test('planning preserves owner-approved pendingPlan across transient source probe failures', async () => {
  const S = findModule('stock-watchlists')!.bundle.definition.module;
  const env = await createMicroAppTestEnv({
    prefix: 'pplan',
    approveModules: ['stock-watchlists'],
    secret: 'p'.repeat(32),
  });
  let [planCalls, probeCalls] = [0, 0];
  const dataSources = new AppDataSources({
    secret: 'd'.repeat(32),
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
    transport: async () => {
      if (++probeCalls === 1) throw new Error('Transient 503');
      return { body: '{"symbol":"AAPL","price":215}', contentType: 'application/json', corsDirect: true };
    },
  });
  const plan = simplePlanJson({
    name: 'Quotes',
    dataSources: [
      {
        id: 'q',
        label: 'Q',
        purpose: 'Q',
        url: 'https://q.example.com/{s}',
        format: 'json',
        parameters: { s: { module: S, path: 'watchlist/stock', field: 'symbol', sample: 'AAPL' } },
      },
    ],
    uses: [
      { module: S, path: 'watchlist', operation: 'read' },
      { module: S, path: 'watchlist/stock', operation: 'read' },
    ],
  });
  const ws = env.createWorkspace({
    inference: {
      model: 'test-pplan',
      run: async () => ((planCalls += 1), reply(plan)),
      generate: async () => reply(JSON.stringify(minimalAppSource(S, 'watchlist'))),
    },
    dataSources,
  });
  try {
    ws.start();
    const job = ws.submit(
      env.owner,
      'apps.build',
      { modules: [S], writeModules: [], request: 'Q', publish: false },
      'p1',
    );
    await until(env.ledger, env.owner, job.id, 'waiting_review');
    assert.equal(((env.ledger.get(env.owner, job.id)?.result as any)?.sharingApprovals ?? []).length, 1);
    env.ledger.answer(env.owner, job.id, 'Allow.', true);
    await until(env.ledger, env.owner, job.id, 'succeeded');
    assert.deepEqual([probeCalls, planCalls], [2, 1]);
  } finally {
    await env.cleanup();
  }
});

test('truncated planner responses do not exhaust semantic planning budget, and Retry resets exhausted planning counter', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const env = await createMicroAppTestEnv({
    prefix: 'p1-plan',
    approveModules: ['events'],
    secret: 'harden-p1-plan-secret-min-32-b!!',
    capturePreviews: false,
  });
  const futureDate = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
  const validPlan = simplePlanJson({
    name: 'Venue Agenda',
    uses: [
      { module: EVENTS, path: 'event', operation: 'read' },
      { module: EVENTS, path: 'event', operation: 'create' },
    ],
  });
  const invalidPlan = JSON.stringify({
    name: 'Venue Agenda',
    description: 'Tracks events.',
    workflow: { outcome: '', interactions: [] },
    dataSources: [],
  });
  const validCode = JSON.stringify(
    minimalAppSource(EVENTS, 'event', {
      heading: 'Venue Agenda',
      extraJsx: `<button onClick={()=>void col.create.run({title:'Demo',startsOn:'${futureDate}',state:'confirmed'})}>Save event</button>`,
    }),
  );

  let mode: 'replay-truncated' | 'exhaust-then-retry' = 'replay-truncated';
  let planCall = 0;
  const workspace = env.createWorkspace({
    inference: {
      model: 'test-p1-plan',
      models: testInferenceModels(),
      run: async () => {
        planCall += 1;
        if (mode === 'replay-truncated') {
          if (planCall <= 2)
            return reply('{"name":"Venue Agenda","workflow":{"outcome":"cut off', { finishReason: 'length' });
          return reply(planCall === 3 ? invalidPlan : validPlan);
        }
        return reply(planCall <= 4 ? invalidPlan : validPlan);
      },
      generate: async () => reply(validCode),
    },
  });
  try {
    workspace.start();
    // Scenario A: 2 truncated + 1 invalid workflow + 1 valid plan succeeds on call 4.
    const jobA = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], request: 'Build an upcoming venue agenda' },
      'p1-plan-a',
    );
    await until(env.ledger, env.owner, jobA.id, 'succeeded');
    assert.equal(planCall, 4);

    // Scenario B: 3 semantic failures exhaust planning; Retry resets planningFailures so call 4 (fail) + call 5 (pass) succeeds.
    mode = 'exhaust-then-retry';
    planCall = 0;
    const jobB = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], request: 'Build an upcoming venue agenda' },
      'p1-plan-b',
    );
    await until(env.ledger, env.owner, jobB.id, 'failed');
    assert.equal(planCall, 3);

    env.ledger.resume(env.owner, jobB.id);
    env.runner.tick();
    await until(env.ledger, env.owner, jobB.id, 'succeeded');
    assert.equal(planCall, 5);
  } finally {
    await env.cleanup();
  }
});

test('revisions preserve delete-only, read-only parent, and write-only bindings without unintended permission expansion', async () => {
  // 1) Unit check on resolveBuildAccess: drops delete on removed writeModules while preserving delete-only modules.
  const unitBundles = ['financial-accounts', 'stock-watchlists', 'events', 'places'].map(id => findModule(id)!.bundle);
  const [uAcc, uHold, uEv, uPl] = unitBundles.map(b => b.definition.module);
  const unitMeta = { schemaVersion: 1 as const, appId: 'app-perm-drop', name: 'P', description: 'P' };
  const unitPrev = {
    ...unitMeta,
    status: 'preview',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    manifest: {
      ...unitMeta,
      runtimeVersion: 1,
      dataSources: [],
      bindings: [
        { module: uAcc, fingerprint: 'f1', paths: ['account'], permissions: ['read', 'write', 'delete'] as const },
        { module: uHold, fingerprint: 'f2', paths: ['watchlist'], permissions: ['read', 'write'] as const },
        { module: uEv, fingerprint: 'f3', paths: ['event'], permissions: ['read', 'delete'] as const },
      ],
    },
  } as unknown as PersonalApp;
  const { allowedWrites: w, allowedDeletes: d } = resolveBuildAccess(
    { appId: unitMeta.appId, modules: [uAcc, uHold, uEv, uPl], writeModules: [uHold, uPl] },
    unitPrev,
    unitBundles,
  );
  assert.deepEqual(
    [w.has(uAcc), d.has(uAcc), w.has(uHold), d.has(uHold), w.has(uEv), d.has(uEv), w.has(uPl), d.has(uPl)],
    [false, false, true, false, false, true, true, true],
  );

  // 2) End-to-end revision checks across delete-only Keep Current Access, revisionAccess:'keep', and legacy writeModules.
  const EVENTS = findModule('events')!.bundle.definition.module;
  const ACCOUNTS = findModule('financial-accounts')!.bundle.definition.module;
  const HOLDINGS = findModule('investment-holdings')!.bundle.definition.module;
  const PLACES = findModule('places')!.bundle.definition.module;
  const env = await createMicroAppTestEnv({
    prefix: 'rev-perms',
    approveModules: ['events', 'financial-accounts', 'investment-holdings', 'places'],
    secret: 'rev-perms-test-secret-minimum-32-by!',
    capturePreviews: false,
  });

  type PlanMod = {
    module: string;
    mayRequestWrite: boolean;
    mayRequestDelete?: boolean;
    paths: Array<{ operations: string[] }>;
  };
  const effectiveDelete = (m: PlanMod | undefined) => (m ? (m.mayRequestDelete ?? m.mayRequestWrite) : undefined);
  const observedPayloads: Array<ReturnType<typeof parsePlanningPayload>> = [];

  const inference: InferenceProvider = {
    model: 'test-rev-perms',
    run: async input => {
      const p = parsePlanningPayload(input.messages);
      observedPayloads.push(p);
      const mods = p.modules.map((m: { module: string }) => m.module);
      if (mods.length === 1 && mods[0] === EVENTS) {
        return reply(
          simplePlanJson({ name: 'Event Cleaner', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] }),
        );
      }
      return reply(
        simplePlanJson({
          name: 'Portfolio Cleaner',
          uses: [
            { module: ACCOUNTS, path: 'account', operation: 'read' },
            { module: HOLDINGS, path: 'account/position', operation: 'update' },
            { module: EVENTS, path: 'event', operation: 'delete' },
            ...(mods.includes(PLACES) ? [{ module: PLACES, path: 'place', operation: 'create' }] : []),
          ],
        }),
      );
    },
    generate: async input => {
      const bindings = JSON.parse(input.prompt).manifest.bindings as Array<{ module: string }>;
      if (bindings.length === 1 && bindings[0].module === EVENTS) {
        return reply(
          JSON.stringify(
            minimalAppSource(EVENTS, 'event', {
              extraJsx: `{records.map(r=><button key={r.record.id} type="button" onClick={()=>void col.delete.run(r.record.id)}>Remove</button>)}`,
            }),
          ),
        );
      }
      const hasPlaces = bindings.some(b => b.module === PLACES);
      const tsx = minimalAppTsx(ACCOUNTS, 'account', {
        extraBody: `const holdCol=app.collection('${HOLDINGS}','account/position').within(records[0]?.record.contextId??'c');const holds=useStore(holdCol);const evCol=app.collection('${EVENTS}','event');const evs=useStore(evCol);${hasPlaces ? `const plCol=app.collection('${PLACES}','place');const pls=useStore(plCol);` : ''}`,
        extraJsx: `{holds.records.length}{evs.records.length}${hasPlaces ? '{pls.records.length}' : ''}<button onClick={()=>void holdCol.patch.run({id:'1',patch:{quantity:'2'}})}>Upd</button><button onClick={()=>void evCol.delete.run('1')}>Del</button>${hasPlaces ? `<button onClick={()=>void plCol.create.run({name:'Spot'})}>Add</button>` : ''}`,
      });
      return reply(JSON.stringify({ tsx, css: 'main{padding:16px}' }));
    },
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    // (a) Delete-only app revised with writeModules omitted stays strictly ['read', 'delete'].
    const delInit = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], publish: false }, 'del-init');
    await until(env.ledger, env.owner, delInit.id, 'succeeded');
    const delApp = (env.ledger.get(env.owner, delInit.id).result as { app: PersonalApp }).app;
    assert.deepEqual(delApp.manifest.bindings[0].permissions, ['read', 'delete']);

    const delRev = workspace.submit(
      env.owner,
      'apps.build',
      {
        appId: delApp.appId,
        modules: [EVENTS],
        request: 'Switch to darker palette.',
        interactive: 'auto',
        publish: false,
      },
      'del-rev',
    );
    await until(env.ledger, env.owner, delRev.id, 'succeeded');
    const delRevMod = observedPayloads[1].modules[0] as PlanMod;
    assert.deepEqual(
      [delRevMod.mayRequestWrite, delRevMod.mayRequestDelete, delRevMod.paths[0].operations],
      [false, true, ['read', 'delete']],
    );
    assert.deepEqual(
      (env.ledger.get(env.owner, delRev.id).result as { app: PersonalApp }).app.manifest.bindings[0].permissions,
      ['read', 'delete'],
    );

    // (b) Seed multi-module app: read-only parent ACCOUNTS + write-only child HOLDINGS + delete-only EVENTS.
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
    const seed = (opId: string) =>
      workspace.capture.upsertModule(
        env.owner,
        APPS_PROTOCOL_URI,
        'app',
        seededAppId,
        seededApp as unknown as Record<string, unknown>,
        opId,
      );

    await seed('seed-perm-keep');
    const keepJob = workspace.submit(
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
      'keep-parent-ro',
    );
    await until(env.ledger, env.owner, keepJob.id, 'succeeded');
    const keepMods = observedPayloads[2].modules as PlanMod[];
    const findMod = (list: PlanMod[], uri: string) => list.find(m => m.module === uri);
    assert.equal(findMod(keepMods, ACCOUNTS)?.mayRequestWrite, false);
    assert.equal(effectiveDelete(findMod(keepMods, ACCOUNTS)), false);
    assert.equal(findMod(keepMods, HOLDINGS)?.mayRequestWrite, true);
    assert.equal(effectiveDelete(findMod(keepMods, HOLDINGS)), false);
    assert.equal(findMod(keepMods, HOLDINGS)?.paths[0].operations.includes('delete'), false);
    assert.equal(findMod(keepMods, EVENTS)?.mayRequestWrite, false);
    assert.equal(effectiveDelete(findMod(keepMods, EVENTS)), true);

    // (c) Legacy caller omitting revisionAccess with writeModules: [HOLDINGS, PLACES] preserves HOLDINGS write-only and allows write+delete on PLACES.
    await seed('reseed-perm-legacy');
    const legacyJob = workspace.submit(
      env.owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS, PLACES],
        writeModules: [HOLDINGS, PLACES],
        request: 'Add places.',
        interactive: 'auto',
        publish: false,
      },
      'legacy-write-modules',
    );
    await until(env.ledger, env.owner, legacyJob.id, 'succeeded');
    const legacyMods = observedPayloads[3].modules as PlanMod[];
    assert.equal(findMod(legacyMods, HOLDINGS)?.mayRequestWrite, true);
    assert.equal(effectiveDelete(findMod(legacyMods, HOLDINGS)), false);
    assert.equal(findMod(legacyMods, HOLDINGS)?.paths[0].operations.includes('delete'), false);
    assert.equal(findMod(legacyMods, PLACES)?.mayRequestWrite, true);
    assert.equal(effectiveDelete(findMod(legacyMods, PLACES)), true);
  } finally {
    await env.cleanup();
  }
});

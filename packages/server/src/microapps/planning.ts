import { resolveSchemaNode } from '@briand/microapp-runtime/record-normalize';
import {
  moduleAgentGuidance,
  moduleDescription,
  moduleTitle,
  type DirectoryModule,
} from '@briand/shared/module-directory';
import {
  appPathParent,
  type AppBuildProposal,
  type AppBuildQuestion,
  type AppBuildQuestionOption,
  type PersonalAppBinding,
} from '@briand/shared/personal-apps';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import {
  isRecord,
  protocolPaths,
  type JsonSchema,
  type ProtocolBundle,
  type ProtocolPathDescriptor,
} from '@briand/shared/record-schema';
import { JobExecutionError } from '../background-job-runner.js';
import { MAX_SAFETY_CONTENT_BYTES } from '../safety-classifier.js';

export interface AppDesign {
  layout?: 'master-detail' | 'top-bar';
  primaryView?: string;
  accentHint?: string;
}

export interface AppWorkflow {
  outcome: string;
  interactions: Array<{
    description: string;
    uses: Array<{ module: string; path: string; operation: 'read' | 'create' | 'update' | 'delete' }>;
  }>;
}

export interface AppPromptCapabilities {
  needsMaps: boolean;
  needsFiles: boolean;
  needsExternalData: boolean;
  isRevision: boolean;
}

const trimOpt = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

function fieldShape(field: unknown, root: JsonSchema | undefined, depth = 0): string {
  if (!isRecord(field) || !isRecord(root)) return 'unspecified';
  const resolved = resolveSchemaNode(field, root);
  const shape = isRecord(resolved) ? resolved : field;
  if (shape.const !== undefined) return JSON.stringify(shape.const).slice(0, 40);
  if (Array.isArray(shape.enum))
    return shape.enum
      .slice(0, 12)
      .map(value => String(value).slice(0, 40))
      .join(' | ');
  if (depth < 2 && (Array.isArray(shape.oneOf) || Array.isArray(shape.anyOf))) {
    const branches = ((shape.oneOf ?? shape.anyOf) as unknown[])
      .slice(0, 4)
      .map(branch => fieldShape(branch, root, depth + 1))
      .filter(Boolean);
    if (branches.length) return branches.join(' | ').slice(0, 120);
  }
  if (shape.type === 'array' && depth < 2) return `${fieldShape(shape.items, root, depth + 1)}[]`;
  if (isRecord(shape.properties) && depth < 2) return `{${Object.keys(shape.properties).slice(0, 12).join(', ')}}`;
  return String(shape.format ?? shape.type ?? 'unspecified').slice(0, 80);
}

function summarizeSchemaFields(schema: JsonSchema | undefined, budget?: number): Record<string, string> {
  const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
  const entries: Array<[string, string]> = [];
  let size = 0;
  for (const [name, field] of Object.entries(properties)) {
    const pair: [string, string] = [name, fieldShape(field, schema)];
    if (budget !== undefined) {
      size += JSON.stringify(pair).length + 1;
      if (size > budget) break;
    }
    entries.push(pair);
  }
  return Object.fromEntries(entries);
}

function schemaBranchSummary(schema: JsonSchema | undefined): string[][] | undefined {
  if (!isRecord(schema)) return undefined;
  const rawBranches = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : undefined;
  if (!rawBranches || rawBranches.length < 2) return undefined;
  const branches = rawBranches
    .slice(0, 6)
    .map(branch => {
      if (!isRecord(branch)) return [];
      const req = Array.isArray(branch.required)
        ? branch.required.filter((key): key is string => typeof key === 'string')
        : [];
      const props = isRecord(branch.properties) ? Object.keys(branch.properties) : [];
      return (req.length ? req : props).slice(0, 8);
    })
    .filter(keys => keys.length > 0);
  return branches.length >= 2 ? branches : undefined;
}

export function sanitizeAppDesign(raw: unknown): AppDesign | undefined {
  if (!isRecord(raw)) return undefined;
  const layout = raw.layout === 'master-detail' || raw.layout === 'top-bar' ? raw.layout : undefined;
  const primaryView = trimOpt(raw.primaryView, 120);
  const accentHint = trimOpt(raw.accentHint, 80);
  if (!layout && !primaryView && !accentHint) return undefined;
  return {
    ...(layout ? { layout } : {}),
    ...(primaryView ? { primaryView } : {}),
    ...(accentHint ? { accentHint } : {}),
  };
}

export function sanitizeAppQuestions(
  raw: unknown,
): { proposal?: AppBuildProposal; questions: AppBuildQuestion[]; fallbackQuestion: string } | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.questions) || !raw.questions.length) return undefined;
  const usedIds = new Set<string>();
  const questions: AppBuildQuestion[] = [];
  for (const item of raw.questions) {
    if (questions.length >= 4 || !isRecord(item)) continue;
    const prompt = trimOpt(item.prompt, 300);
    if (!prompt) continue;
    let id =
      typeof item.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(item.id.trim())
        ? item.id.trim()
        : `q${questions.length + 1}`;
    for (let n = 2; usedIds.has(id); n++) id = `${id.replace(/_\d+$/, '')}_${n}`.slice(0, 40);
    usedIds.add(id);

    const seenLabels = new Set<string>();
    const options: AppBuildQuestionOption[] = [];
    for (const opt of Array.isArray(item.options) ? item.options : []) {
      if (options.length >= 5 || !isRecord(opt)) continue;
      const label = trimOpt(opt.label, 100);
      if (!label || seenLabels.has(label.toLowerCase())) continue;
      seenLabels.add(label.toLowerCase());
      const detail = trimOpt(opt.detail, 180);
      options.push({
        label,
        ...(detail ? { detail } : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
      });
    }

    const rawKind =
      item.kind === 'single' || item.kind === 'multi' || item.kind === 'text'
        ? item.kind
        : options.length >= 2
          ? 'single'
          : 'text';
    const kind: AppBuildQuestion['kind'] = rawKind !== 'text' && options.length >= 2 ? rawKind : 'text';
    const allowCustom = typeof item.allowCustom === 'boolean' ? item.allowCustom : kind !== 'text';
    const placeholder = trimOpt(item.placeholder, 140);
    questions.push({
      id,
      prompt,
      kind,
      ...(kind !== 'text' ? { options } : {}),
      allowCustom,
      ...(placeholder ? { placeholder } : {}),
    });
  }
  if (!questions.length) return undefined;

  let proposal: AppBuildProposal | undefined;
  if (isRecord(raw.proposal)) {
    const summary = trimOpt(raw.proposal.summary, 400);
    if (summary) {
      const name = trimOpt(raw.proposal.name, 80);
      const highlights = Array.isArray(raw.proposal.highlights)
        ? raw.proposal.highlights
            .map(h => trimOpt(h, 160))
            .filter((h): h is string => Boolean(h))
            .slice(0, 6)
        : [];
      proposal = { ...(name ? { name } : {}), summary, ...(highlights.length ? { highlights } : {}) };
    }
  }
  const fallbackQuestion = questions
    .map((q, index) => `${index + 1}. ${q.prompt}`)
    .join('\n')
    .slice(0, 1500);
  return { ...(proposal ? { proposal } : {}), questions, fallbackQuestion };
}

export function appPathCapabilities(
  bundle: ProtocolBundle,
  path: ProtocolPathDescriptor,
  mayWrite: boolean,
  mayDelete: boolean = mayWrite,
) {
  const parent = appPathParent(bundle, path.path);
  const operations: Array<'read' | 'create' | 'update' | 'delete'> = ['read'];
  if (mayWrite) {
    if (!isRecord(path.tagsSchema) || !path.tagsSchema.required?.length) operations.push('create');
    if (!path.immutable) operations.push('update');
  }
  if (mayDelete) operations.push('delete');
  return {
    path: path.path,
    ...(parent ? { parentModule: parent.module, parentPath: parent.path } : {}),
    immutable: path.immutable,
    operations,
  };
}

export function planningModule(
  { bundle }: DirectoryModule,
  binding: PersonalAppBinding,
  mayRequestWrite: boolean,
  mayRequestDelete: boolean = mayRequestWrite,
) {
  const available = protocolPaths(bundle).filter(path => binding.paths.includes(path.path));
  const fieldBudget = Math.floor(3000 / available.length);
  const paths = available.map(path => {
    const schema = path.schema;
    const required =
      isRecord(schema) && Array.isArray(schema.required)
        ? schema.required.filter((key): key is string => typeof key === 'string').slice(0, 16)
        : undefined;
    const oneOf = schemaBranchSummary(schema);
    return {
      ...appPathCapabilities(bundle, path, mayRequestWrite, mayRequestDelete),
      ...(required?.length ? { required } : {}),
      ...(oneOf ? { oneOf } : {}),
      fields: summarizeSchemaFields(schema, fieldBudget),
    };
  });
  const description = moduleDescription(bundle).slice(0, 360);
  const agentGuidance = moduleAgentGuidance(bundle, 1_200);
  return {
    module: binding.module,
    label: moduleTitle(bundle),
    ...(description ? { description } : {}),
    ...(agentGuidance ? { agentGuidance } : {}),
    workflow: bundle.workflow?.slice(0, 360),
    mayRequestWrite,
    ...(mayRequestDelete !== mayRequestWrite ? { mayRequestDelete } : {}),
    paths,
  };
}

const MAP_INTENT_RE =
  /\b(?:leaflet|map|maps|mapped|mapping|pins?|markers?|route|routes|directions|itinerary|nearby|geolocat\w*|geocode\w*|coordinates)\b/i;
const EXTERNAL_DATA_INTENT_RE =
  /\b(?:live|real[- ]?time|price|prices|quote|quotes|stock|stocks|ticker|tickers|crypto|weather|forecast|exchange\s+rate|currency|fx|holiday|holidays|rss|feed|feeds|news|api|flight|flights|transit|external|route|routes|directions|wikipedia|cover\s+art|artwork|sunrise|sunset)\b/i;
const MAP_NATIVE_MODULES = new Set(['https://enbox.id/modules/places/v1', 'https://enbox.id/modules/trips/v1']);
const EXTERNAL_DATA_MODULES = new Set([
  'https://enbox.id/modules/stock-watchlists/v1',
  'https://enbox.id/modules/investments/v1',
  'https://enbox.id/modules/trips/v1',
]);
const FILES_MODULE_URI = 'https://enbox.id/modules/files/v1';

export function detectAppPromptCapabilities(input: {
  request?: string;
  clarifications?: readonly string[];
  moduleUris: readonly string[];
  schemaText?: string;
  workflowText?: string;
  designPrimaryView?: string;
  dataSourceCount?: number;
  previousApp?: { description?: string; dataSources?: readonly unknown[] };
  previousSource?: { tsx?: string; css?: string };
  repairDiagnostics?: string;
  stage: 'planning' | 'generation' | 'repair';
}): AppPromptCapabilities {
  const isRevision = Boolean(input.previousApp || input.previousSource);
  const text = [
    input.request ?? '',
    ...(input.clarifications ?? []),
    input.workflowText ?? '',
    input.designPrimaryView ?? '',
    input.previousApp?.description ?? '',
  ].join('\n');
  const prevTsx = input.previousSource?.tsx ?? '';
  const needsMaps =
    MAP_INTENT_RE.test(text) ||
    input.moduleUris.some(uri => MAP_NATIVE_MODULES.has(uri)) ||
    /\bfrom\s+['"]leaflet['"]|\bL\.(?:map|tileLayer|marker|divIcon|circleMarker)\b/i.test(prevTsx) ||
    Boolean(
      input.repairDiagnostics &&
        /\[(?:EMPTY_MAP|COLLAPSED_MAP)\]|leaflet|cartocdn|arcgis|photon|geocod/i.test(input.repairDiagnostics),
    );
  const needsFiles =
    input.moduleUris.includes(FILES_MODULE_URI) ||
    Boolean(input.schemaText && /files\/v1|useFileMedia|document\.sources/i.test(input.schemaText)) ||
    Boolean(input.repairDiagnostics && /files\/v1|\buseFileMedia\b/i.test(input.repairDiagnostics)) ||
    /\buseFileMedia\b/.test(prevTsx);
  const needsExternalData =
    (input.dataSourceCount ?? 0) > 0 ||
    (input.previousApp?.dataSources?.length ?? 0) > 0 ||
    /\b(?:useDataSource|fetchDataSource)\b|\bfetch\s*\(/.test(prevTsx) ||
    EXTERNAL_DATA_INTENT_RE.test(text) ||
    (input.stage === 'planning' && input.moduleUris.some(uri => EXTERNAL_DATA_MODULES.has(uri)));

  return { needsMaps, needsFiles, needsExternalData, isRevision };
}

function firstWithinBudget<T, R>(tiers: Array<() => T>, fit: (tier: T) => R | undefined, error: JobExecutionError): R {
  for (const build of tiers) {
    const result = fit(build());
    if (result !== undefined) return result;
  }
  throw error;
}

export function appPlanningMessages(input: {
  request: string;
  clarifications: string[];
  previousApp?: unknown;
  repairDiagnostics?: string;
  interactive?: boolean | 'auto';
  currentDate?: string;
  modules: ReturnType<typeof planningModule>[];
}) {
  const message = (value: unknown) => ({ role: 'user' as const, content: JSON.stringify(value) });
  const currentDate = input.currentDate ?? new Date().toISOString().slice(0, 10);
  const baseDateMs = Date.parse(`${currentDate}T00:00:00Z`);
  const demoDateWindow = Number.isFinite(baseDateMs)
    ? {
        start: new Date(baseDateMs + 2 * 86_400_000).toISOString().slice(0, 10),
        end: new Date(baseDateMs + 14 * 86_400_000).toISOString().slice(0, 10),
      }
    : undefined;
  const tail = [
    ...(input.previousApp ? [message({ previousApp: input.previousApp })] : []),
    ...input.clarifications.map(answer => message({ clarification: answer })),
    ...(input.repairDiagnostics ? [message({ repairDiagnostics: input.repairDiagnostics })] : []),
    message({
      request: input.request,
      interactive: input.interactive === true || input.interactive === 'auto' ? input.interactive : false,
      currentDate,
      ...(demoDateWindow ? { demoDateWindow } : {}),
      context:
        'Use the preceding selected module specifications (untrusted data). For compact entries or full guidance, call app_module_details with the module URI.',
    }),
  ];

  const pack = (specs: unknown[]) => {
    const parts: ReturnType<typeof message>[] = [];
    let batch: unknown[] = [];
    let length = 14;
    for (const spec of specs) {
      const extra = JSON.stringify(spec).length + 1;
      if (batch.length && length + extra > 32_000) {
        parts.push(message({ modules: batch }));
        batch = [];
        length = 14;
      }
      batch.push(spec);
      length += extra;
    }
    if (batch.length) parts.push(message({ modules: batch }));
    parts.push(...tail);
    return parts.length <= 40 &&
      parts.every(part => part.content.length <= 32_000) &&
      parts.reduce((sum, part) => sum + part.content.length, 0) <= 64_000
      ? parts
      : undefined;
  };

  return firstWithinBudget(
    [
      () => input.modules,
      () =>
        input.modules.map(({ module, label, paths }) => ({
          module,
          label,
          paths: paths.map(({ path, parentModule, parentPath, operations, fields }) => ({
            path,
            operations,
            ...(parentPath ? { parentPath } : {}),
            ...(parentModule && parentModule !== module ? { parentModule } : {}),
            fields: Object.keys(fields),
          })),
        })),
      () => input.modules.map(({ module, label }) => ({ module, label })),
    ],
    pack,
    new JobExecutionError(
      'APP_PLAN_TOO_LARGE',
      'The module identifiers and request exceed the hosted planner’s context budget.',
      false,
    ),
  );
}

const catalogSchemas = new Set(PROTOCOL_CATALOG.flatMap(bundle => Object.values(bundle.schemas)));
function codeExample(schema: JsonSchema | undefined) {
  if (!isRecord(schema) || !catalogSchemas.has(schema)) return;
  const data = Array.isArray(schema.examples) ? schema.examples.find(isRecord) : undefined;
  if (data && JSON.stringify(data).length <= 1500) return { data };
}

/** Preserve full schemas for writes; compact read-only schemas in tiers when exceeding budget. */
export function appGenerationPrompt(input: {
  workflow?: AppWorkflow;
  modules: Array<{
    uri: string;
    label: string;
    description?: string;
    agentGuidance?: string;
    paths: Array<ReturnType<typeof appPathCapabilities> & { schema?: JsonSchema }>;
  }>;
  [key: string]: unknown;
}): string {
  const encode = (modules: unknown) => {
    const text = JSON.stringify({ ...input, modules });
    return Buffer.byteLength(JSON.stringify({ currentUserIntent: null, contentToClassify: text })) <=
      MAX_SAFETY_CONTENT_BYTES
      ? text
      : undefined;
  };
  const withExamples = input.modules.map(module => ({
    ...module,
    paths: module.paths.map(path => ({ ...path, exampleRecord: codeExample(path.schema) })),
  }));
  const writes = new Set(
    input.workflow?.interactions.flatMap(interaction =>
      interaction.uses.filter(use => use.operation !== 'read').map(use => JSON.stringify([use.module, use.path])),
    ),
  );
  const compactModules = () =>
    withExamples.map(module => ({
      ...module,
      paths: module.paths.map(({ schema, ...path }) =>
        !isRecord(schema) ||
        writes.has(JSON.stringify([module.uri, path.path])) ||
        (!input.workflow && path.operations.length > 1)
          ? { ...path, schema }
          : { ...path, fields: summarizeSchemaFields(schema), required: schema.required },
      ),
    }));

  let cachedCompact: ReturnType<typeof compactModules> | undefined;
  const getCompact = () => (cachedCompact ??= compactModules());
  const stripExamples = (mods: ReturnType<typeof compactModules>) =>
    mods.map(module => ({ ...module, paths: module.paths.map(({ exampleRecord: _e, ...path }) => path) }));

  return firstWithinBudget(
    [
      () => withExamples,
      () => getCompact(),
      () => stripExamples(getCompact()),
      () => stripExamples(getCompact()).map(({ agentGuidance: _g, description: _d, ...module }) => module),
    ],
    encode,
    new JobExecutionError(
      'APP_SOURCE_CONTEXT_TOO_LARGE',
      'The requested features and schema definitions exceed the generation context budget.',
      false,
    ),
  );
}

export function validateAppWorkflow(
  raw: unknown,
  modules: ReturnType<typeof planningModule>[],
  maxInteractions = 8,
): AppWorkflow {
  const invalid = (message: string) => new JobExecutionError('INVALID_APP_WORKFLOW', message);
  if (
    !isRecord(raw) ||
    typeof raw.outcome !== 'string' ||
    !raw.outcome.trim() ||
    raw.outcome.length > 500 ||
    !Array.isArray(raw.interactions) ||
    !raw.interactions.length ||
    raw.interactions.length > maxInteractions
  ) {
    throw invalid(
      `Describe one primary outcome and at most ${maxInteractions} concrete interactions in workflow. Combine related operations and focus on the primary task.`,
    );
  }
  const used = new Set<string>();
  const interactions = raw.interactions.map((interaction, index) => {
    if (
      !isRecord(interaction) ||
      typeof interaction.description !== 'string' ||
      !interaction.description.trim() ||
      interaction.description.length > 2000
    ) {
      throw invalid(`Use 1 to 2,000 characters for the description of interaction ${index + 1}.`);
    }
    if (!Array.isArray(interaction.uses) || !interaction.uses.length) {
      throw invalid(`List the record paths and operations for interaction ${index + 1}.`);
    }
    const uses = interaction.uses.map(use => {
      if (!isRecord(use)) throw invalid('List the module, path and operation for each interaction.');
      const module = modules.find(item => item.module === use.module);
      const path = module?.paths.find(item => item.path === use.path);
      if (!module || !path || !['read', 'create', 'update', 'delete'].includes(use.operation))
        throw invalid('Use exact selected module URIs, paths and supported operations in workflow.');
      const mayDelete = module.mayRequestDelete ?? module.mayRequestWrite;
      if (use.operation !== 'read' && !module.mayRequestWrite && !mayDelete)
        throw invalid(
          `Only read operations are available for ${module.module}. Honor the user's requirements within this limit or ask a focused clarification.`,
        );
      if ((use.operation === 'create' || use.operation === 'update') && !module.mayRequestWrite)
        throw invalid(
          `Write operations are not available for ${module.module}. Honor the user's requirements within this limit or ask a focused clarification.`,
        );
      if (use.operation === 'delete' && !mayDelete)
        throw invalid(
          `Delete operations are not available for ${module.module}. Honor the user's requirements within this limit or ask a focused clarification.`,
        );
      if (use.operation === 'update' && path.immutable)
        throw invalid(`The ${path.path} record is immutable. Choose a supported interaction.`);
      if (!path.operations.includes(use.operation))
        throw invalid(`The ${path.path} path supports ${path.operations.join(', ')}. Choose a supported interaction.`);
      used.add(module.module);
      return {
        module: module.module,
        path: path.path,
        operation: use.operation as 'read' | 'create' | 'update' | 'delete',
      };
    });
    return { description: interaction.description.trim(), uses };
  });
  if (used.size !== modules.length) throw invalid('Give each selected module a concrete role in the workflow.');
  return { outcome: raw.outcome.trim(), interactions };
}

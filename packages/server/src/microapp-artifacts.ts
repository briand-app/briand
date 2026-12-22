import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, symlink, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  MAX_APP_BUILD_BYTES,
  hasCompleteAppVerification,
  sanitizeAppVerificationChecks,
  sanitizeAppVerificationSummary,
  type AppArtifact,
  type AppBuildPackage,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import { appPathParent } from '@briand/shared/personal-apps';
import { stripModuleAgentGuidance } from '@briand/shared/module-directory';
import { canonicalJson, cidFromDigest32, isRecord } from '@briand/shared/record-schema';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';
import { WorkerSandboxManager } from './worker-sandbox.js';
import {
  captureAppPreviewsWithReport,
  formatRuntimeIssuesForRepair,
  sanitizePreviewScreenshots,
} from './microapp-screenshots.js';

export class MicroAppBuildError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 422,
    readonly verification?: AppVerificationSummary,
  ) {
    super(message);
  }
}
const publicAssets = [
  'index.html',
  'host.js',
  'app.js',
  'validator.js',
  'manifest.json',
  'modules.json',
  'fixtures.json',
  'styles.css',
  'icon.svg',
  'icon-192.png',
];
const distFiles = [...publicAssets, 'sw.js', '_headers'];
const legacyAppDistFiles = [
  'index.html',
  'host.js',
  'app.js',
  'validator.js',
  'manifest.json',
  'modules.json',
  'fixtures.json',
  'styles.css',
  'sw.js',
  '_headers',
];
const legacySwPublicAssets = [
  'index.html',
  'host.js',
  'frame.js',
  'worker.js',
  'validator.js',
  'manifest.json',
  'modules.json',
  'fixtures.json',
  'styles.css',
];
const legacySwDistFiles = [...legacySwPublicAssets, 'sw.js', '_headers'];
const legacyDistFiles = [...legacySwPublicAssets, '_headers'];
const templateFiles = [
  '.npmrc',
  'build.mjs',
  'build-host.mjs',
  'app-branding.mjs',
  'serve.mjs',
  'src/assets.d.ts',
  'src/runtime.ts',
  'src/demo-application.ts',
  'src/data-parsers.ts',
  'src/app-entry.tsx',
  'src/preview-records.ts',
  'src/record-normalize.ts',
  'src/bootstrap.ts',
  'src/sw.ts',
  'src/validator.ts',
];
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const demoCid = (seed: string) => cidFromDigest32(createHash('sha256').update(seed).digest());
const SYNTHETIC_CID_PATTERN = /^bafyrei[a-z2-7]{52}$/;
const identifier = (value: string) => /^[a-z0-9][a-z0-9-]{8,79}$/.test(value);
export const appVersionId = (input: AppBuildPackage, runtimeFingerprint: string, fixtureDigest: string) =>
  `v-${sha(canonicalJson({ input, runtimeFingerprint, fixtureDigest })).slice(0, 40)}`;

// Only schemas and examples shipped with the application enter this validator.
// Private imports may contain personal examples and untrusted validation rules.
const catalogByModule = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle]));
const exampleEngines = new WeakMap<object, Map<boolean, Ajv | Ajv2020>>();
const SAMPLE_DEMO_LOCATIONS = [
  'Downtown Arts District, 200 E Flagler St, Miami, FL',
  'Waterfront Pavilion, 1901 Convention Center Dr, Miami Beach, FL',
  'Wynwood Walls Plaza, 2516 NW 2nd Ave, Miami, FL',
] as const;

function utcDateString(dayOffset = 0, nowMs = Date.now()): string {
  const dt = new Date(nowMs);
  const utc = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() + dayOffset));
  return utc.toISOString().slice(0, 10);
}

function resolveFixtureDateAnchor(fixtureDate?: string, nowMs = Date.now()): { fixtureDate: string; anchorMs: number } {
  if (typeof fixtureDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fixtureDate)) {
    const ms = parseIsoCalendarDayMs(fixtureDate);
    if (ms !== undefined && new Date(ms).toISOString().slice(0, 10) === fixtureDate) {
      return { fixtureDate, anchorMs: ms };
    }
  }
  const resolved = utcDateString(0, nowMs);
  return { fixtureDate: resolved, anchorMs: parseIsoCalendarDayMs(resolved)! };
}

const HISTORICAL_DATE_FIELD_RE =
  /(?:birth|born|created|updated|recorded|occurred|published|purchased|acquired|completed|finished|paid|signed|logged|observed|measured|issued|readAt|listenedAt|watchedAt)/i;
const SCHEDULE_DATE_FIELD_RE =
  /^(?:starts|ends|due|scheduled|start|end|checkIn|checkOut|departure|arrival|date|remind|deadline)/i;

function parseIsoCalendarDayMs(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value);
  if (!m) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : undefined;
}

function shiftIsoCalendarString(value: string, dayOffset: number): string | undefined {
  if (dayOffset === 0) return value;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const dt = new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]) + dayOffset));
    if (Number.isNaN(dt.getTime())) return undefined;
    return dt.toISOString().slice(0, 10);
  }
  const dateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(.*)$/.exec(value);
  if (dateTime) {
    const dt = new Date(
      Date.UTC(
        Number(dateTime[1]),
        Number(dateTime[2]) - 1,
        Number(dateTime[3]) + dayOffset,
        (Number(dateTime[4]) + dayOffset * 2) % 24,
        Number(dateTime[5]),
        Number(dateTime[6]),
      ),
    );
    if (Number.isNaN(dt.getTime())) return undefined;
    return `${dt.toISOString().slice(0, 19)}${dateTime[7] || 'Z'}`;
  }
  return undefined;
}

// Enbox 34beee78 ships these in modules/media-library/examples.json, outside the
// schemas. Use path-specific examples because works and episodes share types.
const mediaLibraryExamples: Record<string, Record<string, unknown>> = {
  work: { '@type': 'Book', name: 'The Dispossessed', creator: [{ name: 'Ursula K. Le Guin' }], intent: 'queued' },
  'work/activity': {
    kind: 'progress',
    mode: 'read',
    recordedAt: '2026-01-15T12:00:00Z',
    position: { unit: 'page', value: 80 },
  },
  'work/annotation': { kind: 'review', rating: { value: 4, scale: 5 }, body: 'I enjoyed the alternating chapters.' },
  series: {
    '@type': 'PodcastSeries',
    name: 'Field Notes',
    feedUrl: 'https://example.org/podcasts/field-notes/feed.xml',
    following: true,
  },
  'series/episode': { '@type': 'PodcastEpisode', name: 'Urban gardens', guid: 'episode-014', episodeNumber: 14 },
  'series/episode/activity': {
    kind: 'progress',
    mode: 'listen',
    recordedAt: '2026-01-15T12:00:00Z',
    position: { unit: 'seconds', value: 425 },
  },
  'series/episode/annotation': {
    kind: 'note',
    body: 'Look up the raised-bed plan.',
    position: { unit: 'seconds', value: 415 },
  },
  'series/annotation': { kind: 'review', body: 'Field recordings make the show distinctive.' },
};

function exampleRows(
  module: AppBuildPackage['modules'][number],
  path: string,
  schemaUri?: string,
  anchorMs = Date.now(),
): Record<string, unknown>[] | undefined {
  if (module.source !== 'catalog' || !schemaUri) return;
  const bundle = catalogByModule.get(module.definition.module);
  const schema = bundle?.schemas[schemaUri];
  if (!bundle || !isRecord(schema) || canonicalJson(schema) !== canonicalJson(module.schemas[schemaUri])) return;
  const candidates =
    Array.isArray(schema.examples) && schema.examples.length
      ? schema.examples
      : bundle.definition.module === 'https://enbox.id/modules/media-library/v1'
        ? [mediaLibraryExamples[path]]
        : [];
  if (!candidates.length) return;
  const engines = exampleEngines.get(bundle) ?? new Map<boolean, Ajv | Ajv2020>();
  const modern = schema.$schema?.includes('2020-12') === true;
  let engine = engines.get(modern);
  if (!engine) {
    engine = modern ? new Ajv2020({ strict: false }) : new Ajv({ strict: false });
    addFormats(engine);
    for (const [id, entry] of Object.entries(bundle.schemas)) engine.addSchema(entry, id);
    engines.set(modern, engine);
    exampleEngines.set(bundle, engines);
  }
  const validate = engine.getSchema(schemaUri)!;
  const examples = candidates.filter(value => isRecord(value) && validate(value));
  if (!examples.length) return;
  return Array.from({ length: 3 }, (_, i) => {
    const example = examples[i % examples.length];
    let row = structuredClone(example);
    // Several views group by state. Validate each variation against the full
    // authored schema, including conditional branches and nested references.
    for (const key of ['status', 'state']) {
      const values = schema.properties?.[key]?.enum;
      if (Array.isArray(values) && values.length) {
        const variant = { ...row, [key]: values[i % values.length] };
        if (validate(variant)) row = variant;
      }
    }
    const variant = structuredClone(row);
    const label = ['title', 'name', 'headline', 'label'].find(key => typeof variant[key] === 'string');
    if (label && i > 0) variant[label] += ' ' + (i + 1);
    if (typeof variant.symbol === 'string') variant.symbol = `DEMO${i + 1}`;
    if (isRecord(variant.instrument) && typeof variant.instrument.symbol === 'string')
      variant.instrument.symbol = `DEMO${i + 1}`;
    // Re-anchor schedule/event dates from static catalog examples into the near future so
    // upcoming-only views (agendas, reminders, trips) always display sample items cleanly,
    // and stagger dates, venues, and coordinates across demo rows for realistic spread.
    const targetStartDate = utcDateString(2, anchorMs);
    const targetStartMs = parseIsoCalendarDayMs(targetStartDate)!;
    const scheduleEntries: Array<[string, string]> = [];
    let earliestScheduleMs: number | undefined;
    for (const [key, value] of Object.entries(variant)) {
      if (typeof value !== 'string') continue;
      const isDateField = SCHEDULE_DATE_FIELD_RE.test(key) || /(?:At|On|Date)$/.test(key);
      if (!isDateField || HISTORICAL_DATE_FIELD_RE.test(key)) continue;
      const dayMs = parseIsoCalendarDayMs(value);
      if (dayMs === undefined) continue;
      scheduleEntries.push([key, value]);
      if (earliestScheduleMs === undefined || dayMs < earliestScheduleMs) earliestScheduleMs = dayMs;
    }
    const reanchorDays =
      earliestScheduleMs !== undefined && earliestScheduleMs < targetStartMs
        ? Math.round((targetStartMs - earliestScheduleMs) / 86_400_000)
        : 0;
    for (const [key, value] of scheduleEntries) {
      const shifted = shiftIsoCalendarString(value, reanchorDays + i * 2);
      if (shifted) variant[key] = shifted;
    }
    if (i > 0) {
      const scheduleKeys = new Set(scheduleEntries.map(([key]) => key));
      for (const [key, value] of Object.entries(variant)) {
        if (typeof value === 'string') {
          if (
            !scheduleKeys.has(key) &&
            (/^(?:starts|ends|due|occurred|scheduled|published|start|end|date)/i.test(key) ||
              /(?:At|On|Date)$/.test(key))
          ) {
            const shifted = shiftIsoCalendarString(value, i);
            if (shifted) variant[key] = shifted;
          } else if (/^(?:location|venue|placeName)$/i.test(key)) {
            variant[key] = SAMPLE_DEMO_LOCATIONS[i % SAMPLE_DEMO_LOCATIONS.length];
          }
        } else if (
          key === 'coordinates' &&
          isRecord(value) &&
          typeof value.latitude === 'number' &&
          typeof value.longitude === 'number'
        ) {
          variant[key] = {
            ...value,
            latitude: Math.round(Math.max(-90, Math.min(90, value.latitude + i * 0.014)) * 1_000_000) / 1_000_000,
            longitude: Math.round(Math.max(-180, Math.min(180, value.longitude + i * 0.018)) * 1_000_000) / 1_000_000,
          };
        }
      }
    }
    if (validate(variant)) return variant;
    // If staggered date/location fields broke a strict rule, still preserve distinct titles/symbols.
    const fallback = structuredClone(row);
    if (label && i > 0) fallback[label] += ' ' + (i + 1);
    if (typeof fallback.symbol === 'string') fallback.symbol = `DEMO${i + 1}`;
    if (isRecord(fallback.instrument) && typeof fallback.instrument.symbol === 'string')
      fallback.instrument.symbol = `DEMO${i + 1}`;
    return validate(fallback) ? fallback : row;
  });
}

const BRIAND_REF_COMMENT_RE = /^briand-ref:([a-z][a-zA-Z0-9]{0,47})\.([a-z][a-zA-Z0-9]{0,63})$/;

interface FixtureLinkRef {
  field: string;
  targetType: string;
  targetField: string;
  array: boolean;
}

interface FixtureLinkContext {
  moduleUri: string;
  currentPath: string;
  refs: ReadonlyMap<string, FixtureLinkRef>;
  generatedValues: ReadonlyMap<string, unknown[]>;
}

interface RecordRefSchemaInfo {
  isArray: boolean;
  targetModuleConst?: string;
  allowModuleUri: boolean;
  allowModulePath: boolean;
  allowContextId: boolean;
}

const RECORD_REF_FIELD_TO_MODULE_IDS: Readonly<Record<string, readonly string[]>> = {
  goal: ['goals'],
  place: ['places'],
  contact: ['contacts'],
  recipient: ['contacts'],
  clinician: ['contacts'],
  clinicians: ['contacts'],
  vet: ['contacts'],
  landlordContact: ['contacts'],
  emergencyContacts: ['contacts'],
  prescriber: ['contacts'],
  traveller: ['contacts'],
  people: ['contacts'],
  trip: ['trips'],
  reservation: ['reservations'],
  project: ['personal-projects'],
  task: ['tasks'],
  tasks: ['tasks'],
  account: ['financial-accounts', 'online-accounts'],
  accounts: ['financial-accounts', 'online-accounts'],
  accountReferences: ['financial-accounts'],
  receipt: ['receipts', 'files'],
  transaction: ['transactions'],
  purchase: ['purchases'],
  bill: ['bills'],
  recipe: ['recipes'],
  pantryItem: ['pantry'],
  belonging: ['belongings'],
  event: ['events'],
  nextEvent: ['events'],
  residence: ['housing'],
  moodCheckIn: ['mood'],
  journal: ['journal'],
  workout: ['workouts'],
  device: ['devices'],
  subscription: ['subscriptions'],
  insurance: ['insurance'],
  credential: ['credentials'],
  credentials: ['credentials'],
  identityDocument: ['identity-documents'],
  watchlistEntry: ['stock-watchlists'],
  wishlistItem: ['shopping-wishlists'],
  relatedMedication: ['medications'],
  note: ['notebook', 'journal'],
  conversation: ['conversations'],
  files: ['files'],
  photos: ['files'],
  photo: ['files'],
  documents: ['files', 'documents'],
  document: ['files', 'documents'],
  manuals: ['files'],
  images: ['files'],
  attachments: ['files'],
  media: ['files'],
  evidence: ['files'],
  sources: ['files'],
  sourceFile: ['files'],
  geometryFile: ['files'],
  agreement: ['files'],
  snapshot: ['files'],
  prescription: ['files'],
  resources: ['bookmarks', 'media-library', 'notebook', 'files'],
  resource: ['bookmarks', 'media-library', 'notebook', 'files'],
  research: ['bookmarks', 'media-library', 'notebook', 'files'],
};

const INTRA_MODULE_REF_ALIASES: Readonly<Record<string, readonly string[]>> = {
  parentTask: ['task'],
  lastReadMessage: ['message'],
  replyTo: ['message'],
  relatedTransaction: ['transaction'],
  currentContent: ['file/content', 'content'],
  extraction: ['document/extraction', 'extraction'],
  regimen: ['medication/regimen', 'regimen'],
  items: ['purchase/item', 'item'],
};

function resolveFixtureSchemaRef(
  node: any,
  rootSchema?: any,
  schemas?: Record<string, any>,
  seen = new Set<string>(),
): any {
  if (!isRecord(node) || typeof node.$ref !== 'string' || !node.$ref) return node;
  if (seen.has(node.$ref)) return node;
  const nextSeen = new Set(seen);
  nextSeen.add(node.$ref);
  let target: any;
  const local = /^#\/(definitions|\$defs)\/([^/]+)$/.exec(node.$ref);
  if (local && isRecord(rootSchema)) {
    const bucket = local[1] === '$defs' ? rootSchema.$defs : rootSchema.definitions;
    if (isRecord(bucket)) target = bucket[decodeURIComponent(local[2])];
  } else if (schemas) {
    const [baseUri, fragment] = node.$ref.split('#');
    const external = baseUri ? schemas[baseUri] : rootSchema;
    if (isRecord(external)) {
      if (!fragment) target = external;
      else {
        const fragMatch = /^\/(definitions|\$defs)\/([^/]+)$/.exec(fragment);
        if (fragMatch) {
          const bucket = fragMatch[1] === '$defs' ? external.$defs : external.definitions;
          if (isRecord(bucket)) target = bucket[decodeURIComponent(fragMatch[2])];
        }
      }
    }
  }
  if (!isRecord(target)) return node;
  const resolved = resolveFixtureSchemaRef(target, rootSchema, schemas, nextSeen);
  const { $ref: _ignored, ...siblings } = node;
  return Object.keys(siblings).length ? { ...resolved, ...siblings } : resolved;
}

function inspectRecordRefSchema(
  node: any,
  rootSchema?: any,
  schemas?: Record<string, any>,
): RecordRefSchemaInfo | undefined {
  const resolved = resolveFixtureSchemaRef(node, rootSchema, schemas);
  if (!isRecord(resolved)) return undefined;
  if (resolved.type === 'array' && isRecord(resolved.items)) {
    const inner = inspectRecordRefSchema(resolved.items, rootSchema, schemas);
    return inner ? { ...inner, isArray: true } : undefined;
  }
  if (!isRecord(resolved.properties)) return undefined;
  const props = resolved.properties as Record<string, any>;
  const req = Array.isArray(resolved.required) ? resolved.required : [];
  if (!isRecord(props.recordId) || !req.includes('recordId')) return undefined;
  const hasModuleUri = isRecord(props.moduleUri);
  const hasModulePath = isRecord(props.modulePath);
  if (!hasModuleUri && !hasModulePath) return undefined;
  const moduleUriProp = hasModuleUri ? resolveFixtureSchemaRef(props.moduleUri, rootSchema, schemas) : undefined;
  const targetModuleConst = typeof moduleUriProp?.const === 'string' ? moduleUriProp.const : undefined;
  return {
    isArray: false,
    ...(targetModuleConst ? { targetModuleConst } : {}),
    allowModuleUri: hasModuleUri,
    allowModulePath: hasModulePath,
    allowContextId: isRecord(props.contextId),
  };
}

function catalogValidatorFor(
  module: AppBuildPackage['modules'][number],
  schemaUri?: string,
): ((value: unknown) => boolean) | undefined {
  if (module.source !== 'catalog' || !schemaUri) return undefined;
  const bundle = catalogByModule.get(module.definition.module);
  const schema = bundle?.schemas[schemaUri];
  if (!bundle || !isRecord(schema) || canonicalJson(schema) !== canonicalJson(module.schemas[schemaUri]))
    return undefined;
  const engines = exampleEngines.get(bundle) ?? new Map<boolean, Ajv | Ajv2020>();
  const modern = schema.$schema?.includes('2020-12') === true;
  let engine = engines.get(modern);
  if (!engine) {
    engine = modern ? new Ajv2020({ strict: false }) : new Ajv({ strict: false });
    addFormats(engine);
    for (const [id, entry] of Object.entries(bundle.schemas)) engine.addSchema(entry, id);
    engines.set(modern, engine);
    exampleEngines.set(bundle, engines);
  }
  const validate = engine.getSchema(schemaUri);
  return validate ? (value: unknown) => Boolean(validate(value)) : undefined;
}

function extractSchemaRefs(schema: any): Map<string, FixtureLinkRef> {
  const refs = new Map<string, FixtureLinkRef>();
  if (!isRecord(schema) || !isRecord(schema.properties)) return refs;
  for (const [field, prop] of Object.entries(schema.properties)) {
    if (!isRecord(prop) || typeof prop.$comment !== 'string') continue;
    const match = BRIAND_REF_COMMENT_RE.exec(prop.$comment.trim());
    if (!match) continue;
    refs.set(field, {
      field,
      targetType: match[1],
      targetField: match[2],
      array: prop.type === 'array',
    });
  }
  return refs;
}

function applyConditionalFixtureRules(
  schema: any,
  obj: Record<string, unknown>,
  rowIndex: number,
  rootSchema?: any,
  schemas?: Record<string, any>,
  anchorMs = Date.now(),
): void {
  if (!isRecord(schema)) return;
  const props = isRecord(schema.properties) ? (schema.properties as Record<string, any>) : {};

  const applyBranch = (branch: any): void => {
    if (!isRecord(branch)) return;
    if (Array.isArray(branch.allOf)) {
      for (const sub of branch.allOf) applyBranch(sub);
    }
    if (isRecord(branch.if) && isRecord(branch.then)) {
      // unit_bounds pattern: if properties[unitField].const === obj[unitField], clamp then.properties[valueField]
      if (isRecord(branch.if.properties)) {
        let matched = true;
        for (const [k, cond] of Object.entries(branch.if.properties)) {
          if (isRecord(cond) && 'const' in cond) {
            if (obj[k] !== cond.const) {
              matched = false;
              break;
            }
          }
        }
        if (matched) {
          if (isRecord(branch.then.properties)) {
            for (const [k, subSchema] of Object.entries(branch.then.properties)) {
              if (k in obj && isRecord(subSchema)) {
                obj[k] = fixtureValue(
                  { ...(props[k] ?? {}), ...subSchema },
                  k,
                  1,
                  rowIndex,
                  undefined,
                  rootSchema,
                  schemas,
                  anchorMs,
                );
              }
            }
          }
          return;
        }
        if (isRecord(branch.else)) {
          applyBranch(branch.else);
          return;
        }
      }
      // require_any_of with whenAllMissing: if not anyOf(whenAllMissing), ensure one of then.anyOf is present.
      if (isRecord(branch.if.not) && Array.isArray(branch.if.not.anyOf) && Array.isArray(branch.then.anyOf)) {
        const missingList = branch.if.not.anyOf
          .flatMap((entry: any) => (isRecord(entry) && Array.isArray(entry.required) ? entry.required : []))
          .filter((k: unknown): k is string => typeof k === 'string');
        const allMissing = missingList.length > 0 && missingList.every((k: string) => !(k in obj));
        if (allMissing) {
          const choices = branch.then.anyOf
            .flatMap((entry: any) => (isRecord(entry) && Array.isArray(entry.required) ? entry.required : []))
            .filter((k: unknown): k is string => typeof k === 'string');
          if (choices.length && !choices.some((k: string) => k in obj)) {
            const first = choices[0];
            if (props[first])
              obj[first] = fixtureValue(props[first], first, 1, rowIndex, undefined, rootSchema, schemas, anchorMs);
          }
        }
      }
    } else if (Array.isArray(branch.anyOf)) {
      const choices = branch.anyOf
        .flatMap((entry: any) => (isRecord(entry) && Array.isArray(entry.required) ? entry.required : []))
        .filter((k: unknown): k is string => typeof k === 'string');
      if (choices.length && !choices.some((k: string) => k in obj)) {
        const first = choices[0];
        if (props[first])
          obj[first] = fixtureValue(props[first], first, 1, rowIndex, undefined, rootSchema, schemas, anchorMs);
      }
    }
  };

  applyBranch(schema);
}

function fixtureValue(
  rawSchema: any,
  field = 'value',
  depth = 0,
  rowIndex = 0,
  linkContext?: FixtureLinkContext,
  rootSchema?: any,
  schemas?: Record<string, any>,
  anchorMs = Date.now(),
): unknown {
  if (!rawSchema || depth > 8) return null;
  const root = rootSchema ?? rawSchema;
  const schema = resolveFixtureSchemaRef(rawSchema, root, schemas);
  if (!schema) return null;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[rowIndex % schema.enum.length];
  if (depth > 0) {
    const refInfo = inspectRecordRefSchema(schema, root, schemas);
    if (refInfo && !refInfo.isArray) {
      const obj: Record<string, string> = {
        recordId: demoCid(`fixture-ref:${linkContext?.moduleUri ?? ''}:${field}:${rowIndex + 1}`),
      };
      if (refInfo.allowModuleUri) obj.moduleUri = refInfo.targetModuleConst ?? 'https://enbox.id/modules/places/v1';
      if (refInfo.allowModulePath) obj.modulePath = 'item';
      return obj;
    }
  }
  // Check object shape BEFORE schema.anyOf / schema.oneOf so root `require_any_of` rules
  // (`anyOf: [{ required: [...] }, ...]`) preserve the object schema instead of collapsing!
  if (schema.type === 'object' || schema.properties) {
    const entries = Object.entries(schema.properties ?? {});
    const requiredSet = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
    // Always generate EVERY required property first (e.g. appended provenance `source`),
    // and only cap optional fields so no required property is ever truncated away.
    const requiredEntries = entries.filter(([key]) => requiredSet.has(key));
    const optionalEntries = entries
      .filter(([key]) => !requiredSet.has(key) && !/password|secret|license|passport|number|address/i.test(key))
      .slice(0, 16);
    const selectedEntries = [...requiredEntries, ...optionalEntries];
    const obj: Record<string, unknown> = {};
    for (const [key, value] of selectedEntries) {
      // Defer optional RecordReference fields to Pass 2 so they are only populated when a matching target module is co-selected.
      if (!requiredSet.has(key) && inspectRecordRefSchema(value, root, schemas)) {
        continue;
      }
      if (depth === 0 && linkContext) {
        const ref = linkContext.refs.get(key);
        if (ref) {
          const targetKey = `${linkContext.moduleUri}#${ref.targetType}.${ref.targetField}`;
          const targetVals = linkContext.generatedValues.get(targetKey);
          if (ref.targetType === linkContext.currentPath) {
            // Optional self-reference: leave row 0 unlinked and link later rows to row 0 to avoid cycles.
            if (rowIndex === 0 && !requiredSet.has(key)) continue;
            if (targetVals?.length) {
              const chosen = targetVals[0];
              obj[key] = ref.array ? [chosen] : chosen;
              continue;
            }
          } else if (targetVals?.length) {
            const chosen = targetVals[rowIndex % targetVals.length];
            obj[key] = ref.array ? [chosen] : chosen;
            continue;
          }
        }
      }
      obj[key] = fixtureValue(value, key, depth + 1, rowIndex, linkContext, root, schemas, anchorMs);
    }
    if (depth === 0) applyConditionalFixtureRules(schema, obj, rowIndex, root, schemas, anchorMs);
    return obj;
  }
  if (schema.anyOf || schema.oneOf)
    return fixtureValue(
      (schema.anyOf ?? schema.oneOf)[0],
      field,
      depth + 1,
      rowIndex,
      linkContext,
      root,
      schemas,
      anchorMs,
    );
  if (schema.type === 'array') {
    const count = Math.min(8, Math.max(1, Number.isInteger(schema.minItems) ? Number(schema.minItems) : 1));
    return Array.from({ length: count }, (_, idx) =>
      fixtureValue(schema.items, field, depth + 1, rowIndex * count + idx, linkContext, root, schemas, anchorMs),
    );
  }
  if (schema.type === 'boolean') return rowIndex % 2 === 1;
  if (schema.type === 'number' || schema.type === 'integer') {
    const isInt = schema.type === 'integer';
    const minFloor =
      typeof schema.exclusiveMinimum === 'number'
        ? isInt
          ? Math.floor(schema.exclusiveMinimum) + 1
          : schema.exclusiveMinimum + 0.25
        : typeof schema.minimum === 'number'
          ? schema.minimum
          : undefined;
    const maxCeil =
      typeof schema.exclusiveMaximum === 'number'
        ? isInt
          ? Math.ceil(schema.exclusiveMaximum) - 1
          : schema.exclusiveMaximum - 0.25
        : typeof schema.maximum === 'number'
          ? schema.maximum
          : undefined;
    if (minFloor !== undefined && maxCeil !== undefined) {
      const span = Math.max(0, maxCeil - minFloor);
      const raw = minFloor + (span * ((rowIndex % 3) + 1)) / 4;
      return Math.min(maxCeil, Math.max(minFloor, isInt ? Math.round(raw) : Math.round(raw * 100) / 100));
    }
    const base = Math.max(minFloor ?? 0, minFloor !== undefined && minFloor > 3 ? minFloor : isInt ? 3 : 3.5);
    const candidate = base + rowIndex * 2;
    return maxCeil !== undefined ? Math.min(candidate, maxCeil) : candidate;
  }
  if (schema.format === 'date' || /date$/i.test(field)) {
    const baseDate = HISTORICAL_DATE_FIELD_RE.test(field) ? utcDateString(-3, anchorMs) : utcDateString(2, anchorMs);
    const isEndField = /(?:^end|ends(?:At|On|Date)?$|checkOut|arrival|until)/i.test(field);
    return shiftIsoCalendarString(baseDate, rowIndex * 2 + (isEndField ? 1 : 0)) ?? baseDate;
  }
  if (schema.format === 'date-time') {
    const baseDate = HISTORICAL_DATE_FIELD_RE.test(field) ? utcDateString(-3, anchorMs) : utcDateString(2, anchorMs);
    const isEndField = /(?:^end|ends(?:At|On|Date)?$|checkOut|arrival|until)/i.test(field);
    const baseTs = `${baseDate}T${isEndField ? '12:00:00Z' : '10:00:00Z'}`;
    return shiftIsoCalendarString(baseTs, rowIndex * 2) ?? baseTs;
  }
  if (schema.format === 'email') return `sample${rowIndex + 1}@example.com`;
  if (schema.format === 'uri' || schema.pattern === '^https://' || /url|website/i.test(field))
    return `https://example.com/item-${rowIndex + 1}`;
  if (/symbol|ticker/i.test(field)) return `DEMO${rowIndex + 1}`;
  if (/currency|country/i.test(field)) return field.toLowerCase().includes('country') ? 'US' : 'USD';
  if (/location|venue/i.test(field))
    return SAMPLE_DEMO_LOCATIONS[rowIndex % SAMPLE_DEMO_LOCATIONS.length].slice(
      0,
      Math.max(1, schema.maxLength ?? 100),
    );
  // Synthesize common ID and digest shapes without evaluating imported patterns
  // or reading private examples. Repeated field names join across fixture rows.
  if (schema.pattern === '^[0-9a-f]{64}$') return sha(`demo-${field}-${rowIndex + 1}`);
  let value = schema.pattern === '^\\S+$' ? `demo-${field}-${rowIndex + 1}` : `Sample ${field} ${rowIndex + 1}`;
  const minLen = typeof schema.minLength === 'number' ? schema.minLength : 0;
  const maxLen = Math.max(1, typeof schema.maxLength === 'number' ? schema.maxLength : 100);
  if (value.length < minLen) value = value.padEnd(Math.min(minLen, maxLen), 'x');
  return value.slice(0, maxLen);
}

interface EmittedFixtureRow {
  id: string;
  contextId: string;
  parentContextId?: string;
  data: Record<string, unknown>;
  dataCid: string;
  createdAt: string;
  updatedAt: string;
}

function fixtures(input: AppBuildPackage, anchorMs = Date.now()): Record<string, unknown[]> {
  const selected = input.modules.flatMap(module =>
    module.paths
      .filter(path =>
        input.manifest.bindings.some(
          binding => binding.module === module.definition.module && binding.paths.includes(path.path),
        ),
      )
      .map(path => ({ module, path, key: `${module.definition.module}#${path.path}` })),
  );
  const byKey = new Map(selected.map(item => [item.key, item]));
  const refsByKey = new Map(
    selected.map(item => [
      item.key,
      extractSchemaRefs(item.path.schemaUri ? item.module.schemas[item.path.schemaUri] : undefined),
    ]),
  );

  // Sort topologically within each module so referenced target types are generated before referencing types.
  const ordered: typeof selected = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (item: (typeof selected)[number]) => {
    if (visited.has(item.key) || visiting.has(item.key)) return;
    visiting.add(item.key);
    const refs = refsByKey.get(item.key);
    if (refs) {
      for (const ref of refs.values()) {
        if (ref.targetType === item.path.path) continue;
        const dep = byKey.get(`${item.module.definition.module}#${ref.targetType}`);
        if (dep) visit(dep);
      }
    }
    visiting.delete(item.key);
    visited.add(item.key);
    ordered.push(item);
  };
  for (const item of selected) visit(item);

  // Follow actual records across module references. A structural alias can
  // point to a nested record with a different name and a longer context ID.
  function lineageKeys(key: string): string[] {
    const keys: string[] = [];
    const seen = new Set<string>();
    let item = byKey.get(key);
    while (item && !seen.has(item.key)) {
      seen.add(item.key);
      keys.unshift(item.key);
      if (!item.path.parentPath) return keys;
      item = byKey.get(`${item.path.parentModule ?? item.module.definition.module}#${item.path.parentPath}`);
    }
    return [];
  }

  const generatedFieldValues = new Map<string, unknown[]>();
  const rowsByKey = new Map<string, EmittedFixtureRow[]>();

  // Pass 1: synthesize all rows with real base32lower CIDv1 IDs, hierarchical contextIds, and dataCids.
  for (const { module, path, key } of ordered) {
    const ancestorKeys = lineageKeys(key);
    if (!ancestorKeys.length) {
      rowsByKey.set(key, []);
      continue;
    }
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    const refs = refsByKey.get(key) ?? new Map<string, FixtureLinkRef>();
    const examples = exampleRows(module, path.path, path.schemaUri, anchorMs);
    const schemaProps = isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
    const titleProp = schemaProps && isRecord(schemaProps.title) ? schemaProps.title : undefined;
    const safeTitleOverride = Boolean(
      titleProp && titleProp.type === 'string' && !titleProp.enum && !titleProp.pattern,
    );
    const generatedRows: EmittedFixtureRow[] = [];

    for (let i = 0; i < 3; i++) {
      const parts = ancestorKeys.map(ancestorKey => demoCid(`${ancestorKey}#row-${i + 1}`));
      const synthetic = examples
        ? undefined
        : fixtureValue(
            schema,
            'value',
            0,
            i,
            {
              moduleUri: module.definition.module,
              currentPath: path.path,
              refs,
              generatedValues: generatedFieldValues,
            },
            schema,
            module.schemas,
            anchorMs,
          );
      const data: Record<string, unknown> =
        examples?.[i] ??
        (isRecord(synthetic)
          ? {
              ...synthetic,
              ...('symbol' in synthetic ? { symbol: `DEMO${i + 1}` } : {}),
              ...(safeTitleOverride && 'title' in synthetic ? { title: `Sample item ${i + 1}` } : {}),
            }
          : {});
      // Record generated top-level scalar field values so downstream referencing types (even with different
      // foreign-key attribute names) and later rows of self-referencing types join to exact target IDs.
      for (const [fieldName, fieldVal] of Object.entries(data)) {
        if (typeof fieldVal === 'string' || typeof fieldVal === 'number') {
          const valKey = `${module.definition.module}#${path.path}.${fieldName}`;
          const list = generatedFieldValues.get(valKey) ?? [];
          list.push(fieldVal);
          generatedFieldValues.set(valKey, list);
        }
      }
      const createdBase = `${utcDateString(0, anchorMs)}T10:00:00Z`;
      generatedRows.push({
        id: parts.at(-1)!,
        contextId: parts.join('/'),
        ...(parts.length > 1 ? { parentContextId: parts.slice(0, -1).join('/') } : {}),
        data,
        dataCid: demoCid(`${key}#data-${i + 1}#${canonicalJson(data)}`),
        createdAt: shiftIsoCalendarString(createdBase, i) ?? createdBase,
        updatedAt: shiftIsoCalendarString(createdBase, i) ?? createdBase,
      });
    }
    rowsByKey.set(key, generatedRows);
  }

  // Pass 2: connect intra-module and cross-module RecordReference / record-ref fields across co-selected modules.
  const populatedItems = ordered.filter(item => (rowsByKey.get(item.key)?.length ?? 0) > 0);
  const pickBestPathForModule = (moduleUri: string, preferredPath?: string) => {
    const candidates = populatedItems.filter(item => item.module.definition.module === moduleUri);
    if (!candidates.length) return undefined;
    if (preferredPath) {
      const exact = candidates.find(item => item.path.path === preferredPath);
      if (exact) return exact;
    }
    return candidates.find(item => !item.path.parentPath) ?? candidates[0];
  };
  const pickByModuleId = (moduleId: string) => {
    const candidates = populatedItems.filter(item => item.module.id === moduleId);
    if (!candidates.length) return undefined;
    return candidates.find(item => !item.path.parentPath) ?? candidates[0];
  };
  const resolveRefTarget = (
    sourceItem: (typeof selected)[number],
    fieldName: string,
    refInfo: RecordRefSchemaInfo,
    existingRef?: unknown,
  ): (typeof selected)[number] | undefined => {
    const existingObj = Array.isArray(existingRef) ? existingRef[0] : existingRef;
    const existingUri =
      isRecord(existingObj) && typeof existingObj.moduleUri === 'string' ? existingObj.moduleUri : undefined;
    const existingPath =
      isRecord(existingObj) && typeof existingObj.modulePath === 'string' ? existingObj.modulePath : undefined;

    if (refInfo.targetModuleConst) {
      return pickBestPathForModule(refInfo.targetModuleConst, existingPath);
    }
    if (existingUri) {
      const matched = pickBestPathForModule(existingUri, existingPath);
      if (matched) return matched;
    }

    // Check intra-module target paths first (e.g. bookmarks/entry.bookmark -> bookmarks/bookmark).
    const sameMod = populatedItems.filter(
      item => item.module.definition.module === sourceItem.module.definition.module,
    );
    const intraNames = [fieldName, fieldName.replace(/s$/, ''), ...(INTRA_MODULE_REF_ALIASES[fieldName] ?? [])];
    for (const candidateName of intraNames) {
      const match = sameMod.find(
        item => item.path.path === candidateName || item.path.path.split('/').at(-1) === candidateName,
      );
      if (match) return match;
    }

    // Check cross-module co-selected targets by domain field name.
    const moduleIds = RECORD_REF_FIELD_TO_MODULE_IDS[fieldName];
    if (moduleIds) {
      for (const candidateModId of moduleIds) {
        if (candidateModId === sourceItem.module.id) continue;
        const found = pickByModuleId(candidateModId);
        if (found) return found;
      }
    }
    return undefined;
  };

  for (const item of populatedItems) {
    const { module, path, key } = item;
    const rows = rowsByKey.get(key);
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    if (!rows?.length || !isRecord(schema) || !isRecord(schema.properties)) continue;
    const requiredSet = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
    const validateCatalog = catalogValidatorFor(module, path.schemaUri);

    const refFields: Array<{ fieldName: string; info: RecordRefSchemaInfo; required: boolean }> = [];
    for (const [fieldName, propSchema] of Object.entries(schema.properties)) {
      const info = inspectRecordRefSchema(propSchema, schema, module.schemas);
      if (info) refFields.push({ fieldName, info, required: requiredSet.has(fieldName) });
    }
    if (!refFields.length) continue;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      let changed = false;
      for (const { fieldName, info, required } of refFields) {
        const hasField = Object.hasOwn(row.data, fieldName);
        const target = resolveRefTarget(item, fieldName, info, hasField ? row.data[fieldName] : undefined);
        if (target) {
          const isCrossModule = target.module.definition.module !== module.definition.module;
          if (!hasField && !isCrossModule) continue;
          const targetRows = rowsByKey.get(target.key)!;
          const targetRow =
            target.key === key ? targetRows[(i + 1) % targetRows.length] : targetRows[i % targetRows.length];
          const refObj: Record<string, string> = { recordId: targetRow.id };
          if (info.allowModuleUri) refObj.moduleUri = target.module.definition.module;
          if (info.allowModulePath) refObj.modulePath = target.path.path;
          if (info.allowContextId) refObj.contextId = targetRow.contextId;
          const nextVal = info.isArray ? [refObj] : refObj;
          if (!hasField && validateCatalog) {
            const candidate = { ...row.data, [fieldName]: nextVal };
            if (!validateCatalog(candidate)) continue;
          }
          row.data[fieldName] = nextVal;
          changed = true;
        } else if (hasField) {
          if (!required) {
            delete row.data[fieldName];
            changed = true;
          } else {
            // Ensure required RecordReference values whose target module isn't selected still use valid CID format.
            const patchCid = (entry: unknown, idx: number): unknown => {
              if (!isRecord(entry) || typeof entry.recordId !== 'string') return entry;
              if (SYNTHETIC_CID_PATTERN.test(entry.recordId)) return entry;
              changed = true;
              return { ...entry, recordId: demoCid(`${key}:${fieldName}:${i + 1}:${idx}`) };
            };
            row.data[fieldName] = Array.isArray(row.data[fieldName])
              ? row.data[fieldName].map((entry: unknown, idx: number) => patchCid(entry, idx))
              : patchCid(row.data[fieldName], 0);
          }
        }
      }
      if (changed) {
        row.dataCid = demoCid(`${key}#data-${i + 1}#${canonicalJson(row.data)}`);
      }
    }
  }

  return Object.fromEntries(selected.map(({ key }) => [key, rowsByKey.get(key) ?? []]));
}

/** Only maintained build scripts execute, inside the existing air-gapped
 * per-account sandbox. The model supplies bounded TSX and CSS, never commands. */
export class MicroAppArtifactStore {
  private readonly active = new Map<string, Promise<AppArtifact>>();
  private fingerprint?: Promise<string>;
  constructor(
    private readonly options: {
      rootDir: string;
      sandbox: WorkerSandboxManager;
      templateDir?: string;
      dependencyDir?: string;
      remoteBuilderUrl?: string;
      remoteBuilderFetch?: typeof fetch;
      /** Total outer deadline for remote builder attempts (defaults to 210s so retries stay under the 240s coordinator timeout). */
      remoteBuilderTimeoutMs?: number;
      capturePreviews?: boolean;
      /** When capturePreviews is enabled, reject builds that fail headless runtime checks (default: true). */
      verifyRuntime?: boolean;
      /** Optional clock override for deterministic fixtureDate tests. */
      now?: () => number;
    },
  ) {}
  async build(
    input: AppBuildPackage,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AppArtifact> {
    buildOptions?.signal?.throwIfAborted();
    if (
      !isRecord(input) ||
      !isRecord(input.manifest) ||
      !identifier(input.manifest.appId) ||
      input.manifest.runtimeVersion !== 1 ||
      !Array.isArray(input.modules) ||
      !input.modules.length ||
      !isRecord(input.source) ||
      typeof input.source.tsx !== 'string' ||
      input.source.tsx.length > 128_000 ||
      typeof input.source.css !== 'string' ||
      input.source.css.length > 60_000 ||
      Buffer.byteLength(JSON.stringify(input)) > MAX_APP_BUILD_BYTES
    )
      throw new MicroAppBuildError('Invalid or oversized app source package.', 'INVALID_APP_PACKAGE');
    const unsafeCss = /expression\s*\(|(?<![\w-])behavior\s*:|url\s*\(\s*["']?\s*javascript:/i.exec(input.source.css);
    if (unsafeCss)
      throw new MicroAppBuildError(`App styles cannot use ${unsafeCss[0].replace(/\s+/g, '')}.`, 'APP_EXTERNAL_CSS');
    const { verificationChecks: rawChecks, ...restInput } = input;
    const sanitizedChecks = sanitizeAppVerificationChecks(rawChecks);
    const { fixtureDate: pinnedFixtureDate, anchorMs } = resolveFixtureDateAnchor(
      restInput.fixtureDate,
      (this.options.now ?? Date.now)(),
    );
    input = {
      ...restInput,
      fixtureDate: pinnedFixtureDate,
      ...(sanitizedChecks.length ? { verificationChecks: sanitizedChecks } : {}),
      modules: input.modules.map(module => ({
        ...module,
        definition: stripModuleAgentGuidance(module.definition),
        // The host and validator both resolve schemas by URI from module.schemas.
        paths: module.paths.map(({ schema: _inlineSchema, ...path }) => {
          const parent = appPathParent(module, path.path);
          return parent ? { ...path, parentModule: parent.module, parentPath: parent.path } : path;
        }),
      })),
    };
    this.fingerprint ??= (async () => {
      const templateDir = this.options.templateDir ?? MICROAPP_TEMPLATE_DIR;
      const texts = await Promise.all(templateFiles.map(name => readFile(join(templateDir, name), 'utf8')));
      return sha(
        canonicalJson({ templates: texts, lock: await readFile(join(templateDir, 'package-lock.json'), 'utf8') }),
      );
    })();
    const fixtureJson = JSON.stringify(fixtures(input, anchorMs), null, 2);
    const versionId = appVersionId(input, await this.fingerprint, sha(fixtureJson));
    const key = `${input.manifest.appId}/${versionId}`;
    const existing = this.active.get(key);
    if (existing) return existing;
    const promise = this.buildOnce(input, versionId, fixtureJson, buildOptions);
    this.active.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.active.get(key) === promise) this.active.delete(key);
    }
  }
  private async buildOnce(
    input: AppBuildPackage,
    versionId: string,
    fixtureJson: string,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AppArtifact> {
    const expectedCheckIds = (input.verificationChecks ?? []).map(check => check.id);
    const needsVerification = Boolean(this.options.capturePreviews || this.options.remoteBuilderUrl);
    try {
      const cached = await this.read(input.manifest.appId, versionId);
      if (
        !needsVerification ||
        hasCompleteAppVerification(cached.verification, expectedCheckIds, { requireWalletUi: input.requireWalletUi })
      ) {
        return cached;
      }
    } catch (error) {
      if (!(error instanceof MicroAppBuildError) || error.code !== 'APP_ARTIFACT_NOT_FOUND') throw error;
    }
    const root = join(this.options.rootDir, input.manifest.appId, versionId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (this.options.remoteBuilderUrl) {
      const fetchFn = this.options.remoteBuilderFetch ?? fetch;
      const bodyStr = JSON.stringify(input);
      const totalBudgetMs = Math.max(5_000, buildOptions?.timeoutMs ?? this.options.remoteBuilderTimeoutMs ?? 210_000);
      const deadlineAt = Date.now() + totalBudgetMs;
      const retryDelayMs = Math.min(1_500, Math.floor(totalBudgetMs / 10));
      let res!: Response;
      for (let attempt = 1; attempt <= 2; attempt++) {
        buildOptions?.signal?.throwIfAborted();
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 500) {
          throw new MicroAppBuildError(
            'The remote app builder timed out before completing verification.',
            'APP_VERIFICATION_TIMEOUT',
            504,
          );
        }
        const perAttemptMs =
          attempt === 1 ? Math.min(Math.max(2_000, Math.floor(totalBudgetMs * 0.55)), remainingMs) : remainingMs;
        const attemptTimeout = AbortSignal.timeout(perAttemptMs);
        const attemptSignal = buildOptions?.signal
          ? AbortSignal.any([buildOptions.signal, attemptTimeout])
          : attemptTimeout;
        try {
          res = await fetchFn(this.options.remoteBuilderUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: bodyStr,
            signal: attemptSignal,
          });
        } catch (error) {
          if (buildOptions?.signal?.aborted) throw error;
          const isTimeout = attemptTimeout.aborted || (error instanceof Error && error.name === 'TimeoutError');
          const transient = isTimeout || error instanceof TypeError;
          if (attempt === 1 && transient && deadlineAt - Date.now() > retryDelayMs + 2_000) {
            await new Promise(resolve => setTimeout(resolve, retryDelayMs));
            continue;
          }
          if (isTimeout) {
            throw new MicroAppBuildError(
              'The remote app builder did not answer in time.',
              'APP_VERIFICATION_TIMEOUT',
              504,
            );
          }
          throw new MicroAppBuildError('The remote app builder could not be reached.', 'APP_BUILDER_UNAVAILABLE', 503);
        }
        if (attempt === 1 && [500, 502, 503].includes(res.status) && deadlineAt - Date.now() > retryDelayMs + 2_000) {
          await res.body?.cancel().catch(() => {});
          await new Promise(resolve => setTimeout(resolve, retryDelayMs));
          continue;
        }
        break;
      }
      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
        verification?: AppVerificationSummary;
        artifact?: AppArtifact;
      };
      const remoteVerification = sanitizeAppVerificationSummary(payload.verification);
      if (!res.ok || payload.ok === false || !payload.artifact) {
        if (res.status === 422 && payload.code) {
          throw new MicroAppBuildError(payload.error || 'App build failed.', payload.code, 422, remoteVerification);
        }
        if (res.status >= 500) {
          const code =
            typeof payload.code === 'string' && payload.code && payload.code !== 'APP_BUILD_INVALID'
              ? payload.code
              : res.status === 504
                ? 'APP_VERIFICATION_TIMEOUT'
                : 'APP_BUILDER_UNAVAILABLE';
          throw new MicroAppBuildError(
            payload.error || `Remote app builder unavailable (${res.status}).`,
            code,
            res.status,
            remoteVerification,
          );
        }
        throw new MicroAppBuildError(
          payload.error || `Remote app builder failed (${res.status}).`,
          payload.code || 'APP_BUILD_INVALID',
          res.status >= 400 && res.status < 500 ? res.status : 502,
          remoteVerification,
        );
      }
      const artifact = payload.artifact;
      const storedPaths = new Set((artifact.files ?? []).map(f => f.path));
      if (
        artifact.appId !== input.manifest.appId ||
        artifact.versionId !== versionId ||
        !Array.isArray(artifact.files) ||
        artifact.files.length !== distFiles.length ||
        !distFiles.every(path => storedPaths.has(path))
      ) {
        throw new MicroAppBuildError(
          'Remote builder returned an invalid or mismatched artifact.',
          'APP_ARTIFACT_CORRUPT',
          502,
        );
      }
      let remoteTotal = 0;
      for (const file of artifact.files) {
        const bytes = Buffer.from(file.data, 'base64');
        remoteTotal += bytes.length;
        if (
          bytes.length > 8 * 1024 * 1024 ||
          remoteTotal > 20 * 1024 * 1024 ||
          bytes.length !== file.size ||
          sha(bytes) !== file.sha256
        ) {
          throw new MicroAppBuildError(
            'Remote builder artifact failed integrity validation.',
            'APP_ARTIFACT_CORRUPT',
            502,
          );
        }
      }
      if (
        sha(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size })))) !== artifact.digest
      ) {
        throw new MicroAppBuildError('Remote builder artifact digest mismatch.', 'APP_ARTIFACT_CORRUPT', 502);
      }
      if (typeof artifact.sourceArchive !== 'string' || artifact.sourceArchive.length > 400_000) {
        throw new MicroAppBuildError('Remote builder source archive exceeds limits.', 'APP_SOURCE_TOO_LARGE');
      }
      const sanitizedPreviews = sanitizePreviewScreenshots(artifact.previews);
      const artifactVerification = sanitizeAppVerificationSummary(artifact.verification);
      if (!artifactVerification) {
        throw new MicroAppBuildError(
          'Remote app builder returned an artifact without verification evidence.',
          'APP_VERIFIER_UNAVAILABLE',
          503,
        );
      }
      if (artifactVerification.status === 'unavailable' || artifactVerification.timedOut) {
        throw new MicroAppBuildError(
          artifactVerification.infrastructureError?.message || 'Remote app verification did not complete.',
          artifactVerification.infrastructureError?.code ||
            (artifactVerification.timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE'),
          artifactVerification.timedOut ? 504 : 503,
          artifactVerification,
        );
      }
      if (artifactVerification.status === 'skipped') {
        throw new MicroAppBuildError(
          'Remote app builder skipped required runtime verification.',
          'APP_VERIFIER_UNAVAILABLE',
          503,
          artifactVerification,
        );
      }
      if (artifactVerification.status === 'failed' || artifactVerification.status === 'workflow_unverified') {
        throw new MicroAppBuildError(
          artifactVerification.failedChecks[0]?.summary || 'Remote app verification failed.',
          'APP_RUNTIME_INVALID',
          422,
          artifactVerification,
        );
      }
      if (
        !hasCompleteAppVerification(artifactVerification, expectedCheckIds, { requireWalletUi: input.requireWalletUi })
      ) {
        throw new MicroAppBuildError(
          'Remote app builder returned incomplete or mismatched verification evidence.',
          'APP_VERIFIER_UNAVAILABLE',
          503,
          artifactVerification,
        );
      }
      const validatedArtifact: AppArtifact = {
        appId: artifact.appId,
        versionId: artifact.versionId,
        digest: artifact.digest,
        files: artifact.files,
        sourceArchive: artifact.sourceArchive,
        ...(sanitizedPreviews.length ? { previews: sanitizedPreviews } : {}),
        verification: artifactVerification,
      };
      const pending = join(root, `artifact-${randomUUID()}.tmp`);
      await writeFile(pending, JSON.stringify(validatedArtifact), { mode: 0o600 });
      await rename(pending, join(root, 'artifact.json'));
      return validatedArtifact;
    }
    const layout = this.options.sandbox.resolveLotLayout(99, 'did:jwk:generic-app-builder');
    // Each build gets an isolated workspace instead of persistent worker persona state.
    const buildRoot = join(root, `build-${randomUUID()}`);
    const workDir = join(buildRoot, 'work');
    const isolated = {
      ...layout,
      lotRootDir: buildRoot,
      workDir,
      vaultDir: join(buildRoot, 'vault'),
      socketDir: join(buildRoot, 'sockets'),
      coordinatorSocketPath: join(buildRoot, 'sockets', 'coordinator.sock'),
      dwnSocketPath: join(buildRoot, 'sockets', 'dwn.sock'),
      capabilitySocketPath: join(buildRoot, 'sockets', 'capability.sock'),
    };
    await mkdir(join(workDir, 'src'), { recursive: true, mode: 0o700 });
    const templateDir = this.options.templateDir ?? MICROAPP_TEMPLATE_DIR;
    const dependencyDir =
      this.options.dependencyDir ?? fileURLToPath(new URL('../../../node_modules/', import.meta.url));
    const sourceFiles: Record<string, string> = {};
    for (const name of templateFiles) sourceFiles[name] = await readFile(join(templateDir, name), 'utf8');
    const rootPackage = JSON.parse(
      await readFile(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'),
    );
    const lock = JSON.parse(await readFile(join(templateDir, 'package-lock.json'), 'utf8'));
    const version = (name: string) => lock.packages?.[`node_modules/${name}`]?.version ?? 'latest';
    const packageJson = {
      name: `briand-${input.manifest.appId}`,
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: { build: 'node build.mjs', preview: 'node serve.mjs' },
      dependencies: Object.fromEntries(
        [
          '@enbox/react',
          '@enbox/api',
          '@enbox/browser',
          'react',
          'react-dom',
          'react-is',
          'recharts',
          'ajv',
          'ajv-formats',
          'leaflet',
          'lucide-react',
        ].map(name => [name, version(name)]),
      ),
      devDependencies: Object.fromEntries(
        ['esbuild', 'typescript', '@types/react', '@types/react-dom', '@types/leaflet'].map(name => [
          name,
          version(name),
        ]),
      ),
      ...(rootPackage.overrides ? { overrides: rootPackage.overrides } : {}),
    };
    lock.name = packageJson.name;
    lock.version = packageJson.version;
    lock.packages[''] = {
      name: packageJson.name,
      version: packageJson.version,
      dependencies: packageJson.dependencies,
      devDependencies: packageJson.devDependencies,
    };
    sourceFiles['package.json'] = JSON.stringify(packageJson, null, 2);
    sourceFiles['package-lock.json'] = JSON.stringify(lock, null, 2);
    // `types: []` keeps every @types package that happens to be installed (Node's process, require, Buffer) out of a browser app's check.
    sourceFiles['tsconfig.json'] = JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        types: [],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        jsx: 'react-jsx',
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        noEmit: true,
      },
      include: ['src'],
    });
    sourceFiles['src/App.tsx'] = input.source.tsx;
    sourceFiles['styles.css'] = input.source.css;
    sourceFiles['manifest.json'] = JSON.stringify(input.manifest, null, 2);
    sourceFiles['modules.json'] = JSON.stringify(input.modules, null, 2);
    sourceFiles['fixtures.json'] = fixtureJson;
    sourceFiles['README.md'] = [
      '# Personal Briand app',
      '',
      'Run `npm ci`, then `npm run build`. Serve the complete `dist/` directory over HTTPS on the app’s own origin. For local development, `npm run preview` serves it on loopback HTTP.',
      'The published app connects to Enbox Wallet and reads the connected user’s authorized DWN. Open `?demo=1` for synthetic sample data.',
      '',
      '## Browser startup',
      '',
      '`src/bootstrap.ts` awaits `prepareBrowser(new URL("./sw.js", import.meta.url), { registrationOptions: { type: "module", updateViaCache: "none" } })` from `@enbox/browser` before loading the React application bundle (`app.js`). On a fresh visit the service worker takes control and the app starts in the same document.',
      '`src/sw.ts` calls `activatePolyfills()` for DRL fetch handling and first-page control. Its versioned offline cache contains only the fixed public build files. Wallet traffic and private DWN records stay out of Cache Storage. The page owns the wallet session and `@enbox/react` + `ModuleStore` record views.',
      '`app.js` is the standalone `@enbox/react` + `@enbox/api` application bundle mounted by `host.js`. The Enbox service worker is `sw.js`. Deploy all files in `dist/` and preserve the security headers in `_headers`, including `Referrer-Policy: strict-origin` for wallet popups.',
      '',
      'Validate with a fresh browser profile: open the app, approve the wallet, and check that records or an empty collection appear without refreshing.',
      '',
    ].join('\n');
    for (const [path, content] of Object.entries(sourceFiles))
      await writeFile(join(workDir, path), content, { mode: 0o600 });
    const buildArgs = [process.execPath, '--max-old-space-size=512', 'build.mjs'];
    if (input.requiredWrites?.length) {
      await writeFile(join(workDir, 'required-writes.json'), JSON.stringify(input.requiredWrites), { mode: 0o600 });
      buildArgs.push('--check-planned-writes');
    }
    if (input.requireWalletUi) buildArgs.push('--check-wallet-ui');
    await symlink(dependencyDir, join(workDir, 'node_modules'), 'dir');
    try {
      const result = await this.options.sandbox.runLotCommand(isolated, buildArgs, {
        timeoutMs: 60_000,
        maxOutputBytes: 32_000,
        strictMaxOutput: true,
        extraReadOnlyPaths: [dependencyDir],
      });
      if (result.exitCode !== 0)
        throw new MicroAppBuildError(
          `The generated app failed validation:\n${(result.stderr || result.stdout).slice(0, 12000)}`,
          'APP_BUILD_INVALID',
        );
      const files: AppArtifact['files'] = [];
      let total = 0;
      for (const name of distFiles) {
        const bytes = await readFile(join(workDir, 'dist', name));
        total += bytes.length;
        if (bytes.length > 8 * 1024 * 1024 || total > 20 * 1024 * 1024)
          throw new MicroAppBuildError('App artifacts exceed their size limit.', 'APP_ARTIFACT_TOO_LARGE');
        files.push({ path: name, sha256: sha(bytes), size: bytes.length, data: bytes.toString('base64') });
      }
      const sourceArchive = gzipSync(Buffer.from(JSON.stringify(sourceFiles))).toString('base64');
      if (sourceArchive.length > 400_000)
        throw new MicroAppBuildError('The app source archive exceeds DWN storage limits.', 'APP_SOURCE_TOO_LARGE');
      const digest = sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));
      let previews: AppArtifact['previews'] = [];
      let verification: AppVerificationSummary;
      if (this.options.capturePreviews) {
        const report = await captureAppPreviewsWithReport(join(workDir, 'dist'), {
          manifest: input.manifest,
          requireWalletUi: input.requireWalletUi,
          ...(input.verificationChecks?.length ? { verificationChecks: input.verificationChecks } : {}),
        });
        verification = report.verification;
        // Always classify infrastructure/timeout interruptions BEFORE source blocking issues so a partial
        // run that timed out or crashed mid-way never consumes source repair budget.
        if (verification.status === 'unavailable' || verification.timedOut) {
          const code =
            verification.infrastructureError?.code ||
            (verification.timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE');
          const status = code === 'APP_VERIFICATION_TIMEOUT' || verification.timedOut ? 504 : 503;
          throw new MicroAppBuildError(
            verification.infrastructureError?.message || 'Headless app verification is unavailable.',
            code,
            status,
            verification,
          );
        }
        const blocking = report.issues.filter(issue => issue.severity === 'error');
        if (this.options.verifyRuntime !== false && blocking.length > 0) {
          throw new MicroAppBuildError(
            formatRuntimeIssuesForRepair(blocking),
            'APP_RUNTIME_INVALID',
            422,
            verification,
          );
        }
        if (
          this.options.verifyRuntime !== false &&
          !hasCompleteAppVerification(verification, expectedCheckIds, { requireWalletUi: input.requireWalletUi })
        ) {
          throw new MicroAppBuildError(
            'Headless app verification completed without full evidence for all required views and checks.',
            'APP_VERIFIER_UNAVAILABLE',
            503,
            verification,
          );
        }
        previews = sanitizePreviewScreenshots(report.previews);
      } else {
        verification = {
          status: 'skipped',
          structuralPassed: false,
          requiredViews: [],
          requestedCheckIds: (input.verificationChecks ?? []).map(check => check.id),
          executedCheckIds: [],
          passedCheckIds: [],
          failedChecks: [],
          timedOut: false,
        };
      }
      const artifact: AppArtifact = {
        appId: input.manifest.appId,
        versionId,
        digest,
        files,
        sourceArchive,
        ...(previews.length ? { previews } : {}),
        verification,
      };
      const pending = join(root, `artifact-${randomUUID()}.tmp`);
      await writeFile(pending, JSON.stringify(artifact), { mode: 0o600 });
      await rename(pending, join(root, 'artifact.json'));
      return artifact;
    } finally {
      await rm(buildRoot, { recursive: true, force: true });
    }
  }
  async read(appId: string, versionId: string): Promise<AppArtifact> {
    if (!identifier(appId) || !/^v-[a-f0-9]{40}$/.test(versionId))
      throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404);
    let artifact: AppArtifact;
    try {
      artifact = JSON.parse(await readFile(join(this.options.rootDir, appId, versionId, 'artifact.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404);
      throw error;
    }
    // Older signed receipts predate generated app icons or used frame.js + worker.js (with or without sw.js).
    const storedPaths = new Set(artifact.files.map(file => file.path));
    const expectedFiles = storedPaths.has('icon.svg')
      ? distFiles
      : storedPaths.has('app.js')
        ? legacyAppDistFiles
        : storedPaths.has('sw.js')
          ? legacySwDistFiles
          : legacyDistFiles;
    if (
      artifact.appId !== appId ||
      artifact.versionId !== versionId ||
      artifact.files.length !== expectedFiles.length ||
      !expectedFiles.every(path => storedPaths.has(path))
    )
      throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    for (const file of artifact.files) {
      const bytes = Buffer.from(file.data, 'base64');
      if (!expectedFiles.includes(file.path) || bytes.length !== file.size || sha(bytes) !== file.sha256)
        throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    }
    if (
      sha(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size })))) !== artifact.digest
    )
      throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    if (artifact.previews !== undefined) {
      const sanitizedPreviews = sanitizePreviewScreenshots(artifact.previews);
      if (sanitizedPreviews.length) artifact.previews = sanitizedPreviews;
      else delete artifact.previews;
    }
    if (artifact.verification !== undefined) {
      const sanitizedVerification = sanitizeAppVerificationSummary(artifact.verification);
      if (sanitizedVerification) artifact.verification = sanitizedVerification;
      else delete artifact.verification;
    }
    return artifact;
  }
  async deleteApp(appId: string): Promise<void> {
    if (!identifier(appId)) throw new MicroAppBuildError('Invalid app ID.', 'INVALID_APP_ID', 400);
    await rm(join(this.options.rootDir, appId), { recursive: true, force: true });
  }
}

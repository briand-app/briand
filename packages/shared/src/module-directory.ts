import type { ModuleMetadata } from '@enbox/dwn-sdk-js';
import { PROTOCOL_CATALOG } from './protocol-catalog.js';
import captureIndex from '@briand/modules/chat-index.json' with { type: 'json' };
import { canonicalJson, isRecord, protocolPaths, type ProtocolBundle, type ProtocolDefinition } from './record-schema.js';
import { isReservedModule } from './reserved-modules.js';

const MAX_TITLE_CP = 100;
const MAX_DESCRIPTION_CP = 500;
const MAX_AGENT_GUIDANCE_CP = 4000;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001F\u007F\u2028\u2029]+/g;
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g;

function clampCodePoints(value: string, max: number): string {
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join('').trimEnd();
}

/** Defensively sanitize untrusted ModuleDefinition.metadata from DWN records or imports. */
export function sanitizeModuleMetadata(raw: unknown): ModuleMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ModuleMetadata = {};
  if (typeof raw.title === 'string') {
    const cleaned = clampCodePoints(raw.title.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(), MAX_TITLE_CP);
    if (cleaned) out.title = cleaned;
  }
  if (typeof raw.description === 'string') {
    const cleaned = clampCodePoints(raw.description.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(), MAX_DESCRIPTION_CP);
    if (cleaned) out.description = cleaned;
  }
  if (typeof raw.agentGuidance === 'string') {
    const cleaned = clampCodePoints(raw.agentGuidance.replace(MULTILINE_CONTROL_RE, ' ').trim(), MAX_AGENT_GUIDANCE_CP);
    if (cleaned) out.agentGuidance = cleaned;
  }
  return Object.keys(out).length ? out : undefined;
}

function definitionOf(bundleOrDef: ProtocolBundle | ProtocolDefinition): ProtocolDefinition {
  return 'definition' in bundleOrDef ? bundleOrDef.definition : bundleOrDef;
}

/** Single source of truth for a module's human title: definition.metadata.title -> bundle.label -> URI. */
export function moduleTitle(bundleOrDef: ProtocolBundle | ProtocolDefinition): string {
  const def = definitionOf(bundleOrDef);
  const title = sanitizeModuleMetadata(def.metadata)?.title;
  if (title) return title;
  if ('label' in bundleOrDef && typeof bundleOrDef.label === 'string' && bundleOrDef.label.trim()) {
    return clampCodePoints(bundleOrDef.label.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(), MAX_TITLE_CP) || def.module;
  }
  return def.module;
}

/** Single source of truth for a module's short description: definition.metadata.description -> bundle.description. */
export function moduleDescription(bundleOrDef: ProtocolBundle | ProtocolDefinition): string {
  const def = definitionOf(bundleOrDef);
  const description = sanitizeModuleMetadata(def.metadata)?.description;
  if (description) return description;
  if ('description' in bundleOrDef && typeof bundleOrDef.description === 'string' && bundleOrDef.description.trim()) {
    return clampCodePoints(bundleOrDef.description.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(), MAX_DESCRIPTION_CP);
  }
  return '';
}

/** Sanitized, length-bounded AI agent guidance from definition.metadata.agentGuidance (untrusted data). */
export function moduleAgentGuidance(bundleOrDef: ProtocolBundle | ProtocolDefinition, maxCodePoints = MAX_AGENT_GUIDANCE_CP): string | undefined {
  const guidance = sanitizeModuleMetadata(definitionOf(bundleOrDef).metadata)?.agentGuidance;
  if (!guidance) return undefined;
  return maxCodePoints < MAX_AGENT_GUIDANCE_CP ? clampCodePoints(guidance, maxCodePoints) : guidance;
}

/** Return a shallow copy of a module definition without metadata.agentGuidance (keeps title & description). */
export function stripModuleAgentGuidance<T extends { metadata?: unknown }>(definition: T): T {
  if (!isRecord(definition.metadata) || !Object.hasOwn(definition.metadata, 'agentGuidance')) {
    return definition;
  }
  const { agentGuidance: _agentGuidance, ...restMetadata } = definition.metadata;
  const { metadata: _metadata, ...restDefinition } = definition;
  return (Object.keys(restMetadata).length > 0
    ? { ...restDefinition, metadata: restMetadata }
    : restDefinition) as T;
}

export interface ModuleCaptureHints {
  keywords?: readonly string[];
  /** JSON field names for identity matching; every key must be present. */
  identityFields?: Readonly<Record<string, readonly string[]>>;
  sensitive?: boolean;
  sensitiveFields?: readonly string[];
  appViews?: readonly ('table' | 'board' | 'timeline' | 'chart' | 'cards')[];
  publicLookupFields?: readonly string[];
}
export interface DirectoryModule {
  bundle: ProtocolBundle;
  capture: ModuleCaptureHints;
}
export const MAX_DIRECTORY_MODULES = 500;
export function validateCaptureHints(value: unknown): ModuleCaptureHints | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Capture hints must be an object.');
  const hints = value as Record<string, unknown>;
  if (Object.keys(hints).some(key => !['keywords', 'identityFields', 'sensitive', 'sensitiveFields', 'appViews', 'publicLookupFields'].includes(key))) throw new Error('Unsupported capture hint fields.');
  for (const key of ['keywords', 'sensitiveFields', 'appViews', 'publicLookupFields']) if (hints[key] !== undefined && (!Array.isArray(hints[key]) || hints[key].length > 60 || hints[key].some(value => typeof value !== 'string' || !value || value.length > 100))) throw new Error(`Invalid ${key} capture hints.`);
  if (hints.sensitive !== undefined && typeof hints.sensitive !== 'boolean') throw new Error('The sensitive hint must be a boolean.');
  if (hints.appViews && (hints.appViews as string[]).some(view => !['table', 'board', 'timeline', 'chart', 'cards'].includes(view))) throw new Error('Unsupported app view hint.');
  if (hints.identityFields !== undefined) {
    if (!hints.identityFields || typeof hints.identityFields !== 'object' || Array.isArray(hints.identityFields) || Object.keys(hints.identityFields).length > 64) throw new Error('Identity fields must map record paths to field names.');
    for (const [path, fields] of Object.entries(hints.identityFields)) if (path.length > 256 || !Array.isArray(fields) || !fields.length || fields.length > 8 || fields.some(field => typeof field !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(field))) throw new Error('Invalid identity field hints.');
  }
  return structuredClone(hints) as ModuleCaptureHints;
}

export const captureIndexByUri = new Map(captureIndex.modules.map(entry => [entry.module, entry]));

/** Directory categories in display order; a user's own imported modules come last. */
export const MODULE_CATEGORIES = ['Money', 'Home', 'Health', 'Food and shopping', 'Plans and tasks', 'Notes and media',
  'Work and learning', 'Travel', 'People and identity', 'Imported'] as const;
export const moduleCategory = (module: string): string => captureIndexByUri.get(module)?.category ?? 'Imported';
/** Platform modules serve wallets, social and editing apps. They stay resolvable as
 * dependencies but are never offered as a personal collection. */
export const isPlatformModule = (module: string) => moduleCategory(module) === 'Platform';
export const categoryOrder = (category: string) => { const index = MODULE_CATEGORIES.indexOf(category as typeof MODULE_CATEGORIES[number]); return index < 0 ? MODULE_CATEGORIES.length : index; };

/** Generic writes require both a safe concrete path and the published allowlist.
 * Private imports have their own schema and consent workflow. */
export function captureDescriptors(bundle: ProtocolBundle) {
  const allowed = bundle.capturePaths;
  return protocolPaths(bundle).filter(path => path.supported && path.encrypted && !path.role && path.schema &&
    (allowed ? allowed.includes(path.path) : bundle.source === 'imported'));
}

/** Capture paths can live beneath a private container that is read to choose the
 * destination, even when creating that container needs its dedicated app. */
export function captureReadablePaths(bundle: ProtocolBundle) {
  const targets = captureDescriptors(bundle).map(path => path.path);
  return protocolPaths(bundle).filter(path => path.supported && path.encrypted && !path.role && path.schema &&
    targets.some(target => target === path.path || target.startsWith(path.path + '/')));
}

/**
 * Catalog collections that hold genuinely sensitive personal, medical, financial,
 * identity, credential, or private-residence records and therefore always require
 * explicit review before saving. Everyday planning/tracking collections (such as
 * Events, Trips, Workouts, Learning Plans, Subscriptions, Budgets, Time Entries)
 * commit on explicit user save requests with an inline Undo receipt, while
 * field-level `sensitiveFields` and credential/PII field heuristics still guard
 * sensitive fields inside any collection.
 */
export const SENSITIVE_CATALOG_MODULE_IDS = new Set([
  'identity-documents',
  'online-accounts',
  'credentials',
  'contacts',
  'profile',
  'health-profile',
  'medical-records',
  'medications',
  'symptoms',
  'cycle-tracking',
  'measurements',
  'mood',
  'sleep',
  'financial-accounts',
  'transactions',
  'investment-holdings',
  'insurance',
  'debts-loans',
  'bills',
  'cards-passes',
  'housing',
  'vehicles',
  'utilities',
]);

const SENSITIVE_URI_PATTERN = /passport|licen[cs]e|identity.document|government.id|medical|health|bank|payment|tax|insurance/i;

export function moduleDirectory(imported: readonly ProtocolBundle[] = []): DirectoryModule[] {
  const merged = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle]));
  for (const bundle of imported) {
    if (bundle.source === 'imported' && !isReservedModule(bundle.definition.module) && !merged.has(bundle.definition.module)) {
      merged.set(bundle.definition.module, bundle);
    }
  }
  return [...merged.values()].filter(bundle => !isReservedModule(bundle.definition.module)).map(bundle => ({
    bundle,
    capture: {
      ...bundle.capture,
      sensitive:
        (bundle.source === 'imported'
          ? bundle.capture?.sensitive === true
          : SENSITIVE_CATALOG_MODULE_IDS.has(bundle.id)) ||
        SENSITIVE_URI_PATTERN.test(bundle.id + ' ' + bundle.definition.module),
    },
  }));
}

export function findModule(id: string, imported: readonly ProtocolBundle[] = []): DirectoryModule | undefined {
  return moduleDirectory(imported).find(item => item.bundle.id === id || item.bundle.definition.module === id);
}

/** Canonical source used for schema fingerprints in both browser and server (excludes non-normative top-level metadata). */
export function moduleFingerprintSource(bundle: ProtocolBundle): string {
  const { metadata: _metadata, ...policyDefinition } = bundle.definition;
  return canonicalJson({ directoryVersion: 2, capturePaths: bundle.capturePaths ?? null, workflow: bundle.workflow ?? null, definition: policyDefinition, schemas: bundle.schemas, capture: bundle.capture ?? null });
}

const IGNORED_WORDS = new Set(['the', 'and', 'for', 'with', 'my', 'our', 'your', 'this', 'that', 'these', 'those', 'keep', 'track', 'save', 'add',
  'record', 'records', 'list', 'please', 'month', 'monthly', 'per', 'about', 'from', 'into', 'some', 'all', 'want', 'need', 'like']);
/** Lower-cased words with plural and other common endings folded, so "expenses" meets "expense" and "utilities" meets "utility". */
const searchWords = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u)
  .filter(word => word.length > 2 && !IGNORED_WORDS.has(word)).map(word => word.replace(/(?:ies|es|s|e|y)$/, ''));

/** Ranks modules for a free-text request. Any query word counts; a module's name weighs
 * more than its keywords, and its keywords more than its descriptions and examples. */
export function rankModules(query: string, directory: readonly DirectoryModule[]): DirectoryModule[] {
  const terms = [...new Set(searchWords(query))];
  if (!terms.length) return [];
  const hit = (words: string[], term: string) => words.some(word => word.startsWith(term) || (word.length >= 4 && term.startsWith(word)));
  return directory.map(item => {
    const hints = captureIndexByUri.get(item.bundle.definition.module);
    const fields: Array<[weight: number, words: string[]]> = [
      [3, searchWords(moduleTitle(item.bundle))],
      [2, searchWords((item.capture.keywords ?? []).join(' '))],
      [1, searchWords([moduleDescription(item.bundle), ...(hints?.paths ?? []).map(path => `${path.path} ${path.utterance ?? ''}`)].join(' '))],
    ];
    return { item, score: terms.reduce((sum, term) => sum + fields.reduce((total, [weight, words]) => total + (hit(words, term) ? weight : 0), 0), 0) };
  }).filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || moduleTitle(a.item.bundle).localeCompare(moduleTitle(b.item.bundle)))
    .map(entry => entry.item);
}

export function searchModules(query: string, imported: readonly ProtocolBundle[] = [], limit = 8): DirectoryModule[] {
  const directory = moduleDirectory(imported);
  const ranked = rankModules(query, directory);
  return (ranked.length || searchWords(query).length ? ranked : directory).slice(0, limit);
}

/** What a model needs to tell neighbouring modules apart: the published boundary notes. */
export function moduleBoundaries(module: string): { category?: string; notFor?: string; distinguish?: string } {
  const hints = captureIndexByUri.get(module);
  if (!hints) return {};
  const distinguish = [...new Set(hints.paths.map(path => path.distinguish).filter(Boolean))].join(' ');
  return { category: hints.category, ...(hints.exclude?.length ? { notFor: hints.exclude.join(' ').slice(0, 300) } : {}), ...(distinguish ? { distinguish: distinguish.slice(0, 400) } : {}) };
}

export function hasSensitiveFields(data: unknown, hints: ModuleCaptureHints): boolean {
  if (hints.sensitive) return true;
  const sensitive = new Set((hints.sensitiveFields ?? []).map(field => field.toLowerCase()));
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 24) return true;
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([field, child]) =>
      sensitive.has(field.toLowerCase()) || /password|secret|privatekey|recoveryphrase|ssn|socialsecurity|passportnumber|licensenumber|accountnumber|routingnumber|cardnumber|diagnosis/i.test(field.replace(/[_-]/g, '')) || visit(child, depth + 1));
  };
  return visit(data, 0);
}

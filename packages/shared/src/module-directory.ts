import type { ModuleMetadata } from '@enbox/dwn-sdk-js';
import { PreferencesDefinition, ProfileDefinition } from '@enbox/modules';
import {
  BRIAND_MODULE_CATEGORIES,
  BRIAND_MODULE_KEYWORDS,
  BRIAND_MODULE_WORKFLOWS,
  EXTRA_SENSITIVE_FIELDS,
  SENSITIVE_CATALOG_MODULE_IDS,
} from './briand-catalog-meta.js';
import { PROTOCOL_CATALOG } from './protocol-catalog.js';
import {
  canonicalJson,
  isRecord,
  protocolPaths,
  type ProtocolBundle,
  type ProtocolDefinition,
} from './record-schema.js';
import { appPathParent } from './personal-apps.js';
import { isReservedModule } from './reserved-modules.js';

export const PROFILE_PROTOCOL_URI = ProfileDefinition.module;
export const PREFERENCES_PROTOCOL_URI = PreferencesDefinition.module;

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
    const cleaned = clampCodePoints(
      raw.title.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(),
      MAX_TITLE_CP,
    );
    if (cleaned) out.title = cleaned;
  }
  if (typeof raw.description === 'string') {
    const cleaned = clampCodePoints(
      raw.description.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(),
      MAX_DESCRIPTION_CP,
    );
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
    return (
      clampCodePoints(
        bundleOrDef.label.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(),
        MAX_TITLE_CP,
      ) || def.module
    );
  }
  return def.module;
}

/** Single source of truth for a module's short description: definition.metadata.description -> bundle.description. */
export function moduleDescription(bundleOrDef: ProtocolBundle | ProtocolDefinition): string {
  const def = definitionOf(bundleOrDef);
  const description = sanitizeModuleMetadata(def.metadata)?.description;
  if (description) return description;
  if ('description' in bundleOrDef && typeof bundleOrDef.description === 'string' && bundleOrDef.description.trim()) {
    return clampCodePoints(
      bundleOrDef.description.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim(),
      MAX_DESCRIPTION_CP,
    );
  }
  return '';
}

/** Sanitized, length-bounded AI agent guidance from definition.metadata.agentGuidance (untrusted data). */
export function moduleAgentGuidance(
  bundleOrDef: ProtocolBundle | ProtocolDefinition,
  maxCodePoints = MAX_AGENT_GUIDANCE_CP,
): string | undefined {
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
  return (Object.keys(restMetadata).length > 0 ? { ...restDefinition, metadata: restMetadata } : restDefinition) as T;
}

export interface ModuleCaptureHints {
  keywords?: readonly string[];
  /** Internal to Briand-created custom modules for multi-table batch staging; never used for Enbox catalog modules. */
  identityFields?: Readonly<Record<string, readonly string[]>>;
  sensitive?: boolean;
  sensitiveFields?: readonly string[];
  appViews?: readonly ('table' | 'board' | 'timeline' | 'chart' | 'cards')[];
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
  if (
    Object.keys(hints).some(
      key => !['keywords', 'identityFields', 'sensitive', 'sensitiveFields', 'appViews'].includes(key),
    )
  )
    throw new Error('Unsupported capture hint fields.');
  for (const key of ['keywords', 'sensitiveFields', 'appViews'])
    if (
      hints[key] !== undefined &&
      (!Array.isArray(hints[key]) ||
        hints[key].length > 60 ||
        hints[key].some(value => typeof value !== 'string' || !value || value.length > 100))
    )
      throw new Error(`Invalid ${key} capture hints.`);
  if (hints.sensitive !== undefined && typeof hints.sensitive !== 'boolean')
    throw new Error('The sensitive hint must be a boolean.');
  if (
    hints.appViews &&
    (hints.appViews as string[]).some(view => !['table', 'board', 'timeline', 'chart', 'cards'].includes(view))
  )
    throw new Error('Unsupported app view hint.');
  if (hints.identityFields !== undefined) {
    if (
      !hints.identityFields ||
      typeof hints.identityFields !== 'object' ||
      Array.isArray(hints.identityFields) ||
      Object.keys(hints.identityFields).length > 64
    )
      throw new Error('Identity fields must map record paths to field names.');
    for (const [path, fields] of Object.entries(hints.identityFields))
      if (
        path.length > 256 ||
        !Array.isArray(fields) ||
        !fields.length ||
        fields.length > 8 ||
        fields.some(field => typeof field !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(field))
      )
        throw new Error('Invalid identity field hints.');
  }
  return structuredClone(hints) as ModuleCaptureHints;
}

const catalogByUri = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle]));

/** Directory categories in display order; a user's own imported modules come last. */
export const MODULE_CATEGORIES = [
  'Money',
  'Home',
  'Health',
  'Food and shopping',
  'Plans and tasks',
  'Notes and media',
  'Work and learning',
  'Travel',
  'People and identity',
  'Imported',
] as const;
export const moduleCategory = (module: string): string => BRIAND_MODULE_CATEGORIES[module] ?? 'Imported';
/** Platform modules serve wallets, social and editing apps. They stay resolvable as
 * dependencies but are never offered as a personal collection. */
export const isPlatformModule = (module: string) => moduleCategory(module) === 'Platform';
export const categoryOrder = (category: string) => {
  const index = MODULE_CATEGORIES.indexOf(category as (typeof MODULE_CATEGORIES)[number]);
  return index < 0 ? MODULE_CATEGORIES.length : index;
};

/** Briand-owned search keywords for a module (catalog vocabulary or imported capture keywords). */
export function moduleKeywords(
  bundleOrUri: Pick<ProtocolBundle, 'id' | 'source' | 'capture'> | string,
): readonly string[] {
  if (typeof bundleOrUri === 'string') {
    const catalog = catalogByUri.get(bundleOrUri);
    return catalog ? (BRIAND_MODULE_KEYWORDS[catalog.id] ?? []) : [];
  }
  if (bundleOrUri.source === 'imported') {
    return bundleOrUri.capture?.keywords ?? [];
  }
  return BRIAND_MODULE_KEYWORDS[bundleOrUri.id] ?? [];
}

/** Derive eligible encrypted JSON capture paths directly from the DWN definition.
 * Platform modules and dedicated-workflow modules expose no generic JSON targets. */
export function captureDescriptors(bundle: Pick<ProtocolBundle, 'definition' | 'schemas' | 'workflow' | 'source'>) {
  if (
    isPlatformModule(bundle.definition.module) ||
    bundle.workflow ||
    BRIAND_MODULE_WORKFLOWS[bundle.definition.module]
  ) {
    return [];
  }
  return protocolPaths(bundle).filter(
    path =>
      path.supported && path.encrypted && !path.role && path.schema && path.dataFormats.includes('application/json'),
  );
}

/** Capture paths can live beneath a private container that is read to choose the
 * destination, even when creating that container needs its dedicated app. */
export function captureReadablePaths(bundle: ProtocolBundle) {
  const targets = captureDescriptors(bundle).map(path => path.path);
  return protocolPaths(bundle).filter(
    path =>
      path.supported &&
      path.encrypted &&
      !path.role &&
      path.schema &&
      path.dataFormats.includes('application/json') &&
      targets.some(target => target === path.path || target.startsWith(path.path + '/')),
  );
}

export { SENSITIVE_CATALOG_MODULE_IDS };

const SENSITIVE_URI_PATTERN =
  /passport|licen[cs]e|identity.document|government.id|medical|health|bank|payment|tax|insurance/i;

function toDirectoryModule(bundle: ProtocolBundle): DirectoryModule {
  const extraSensitive = bundle.source !== 'imported' ? EXTRA_SENSITIVE_FIELDS[bundle.id] : undefined;
  const mergedSensitiveFields = extraSensitive?.length
    ? [...new Set([...(bundle.capture?.sensitiveFields ?? []), ...extraSensitive])]
    : bundle.capture?.sensitiveFields;
  const keywords = moduleKeywords(bundle);
  return {
    bundle,
    capture: {
      ...bundle.capture,
      ...(keywords.length ? { keywords } : {}),
      ...(mergedSensitiveFields ? { sensitiveFields: mergedSensitiveFields } : {}),
      sensitive:
        (bundle.source === 'imported'
          ? bundle.capture?.sensitive === true
          : SENSITIVE_CATALOG_MODULE_IDS.has(bundle.id)) ||
        SENSITIVE_URI_PATTERN.test(bundle.id + ' ' + bundle.definition.module),
    },
  };
}

const STATIC_CATALOG_DIRECTORY: readonly DirectoryModule[] = PROTOCOL_CATALOG.filter(
  bundle => !isReservedModule(bundle.definition.module),
).map(toDirectoryModule);

const STATIC_CATALOG_BY_KEY = new Map<string, DirectoryModule>();
for (const entry of STATIC_CATALOG_DIRECTORY) {
  STATIC_CATALOG_BY_KEY.set(entry.bundle.definition.module, entry);
  STATIC_CATALOG_BY_KEY.set(entry.bundle.id, entry);
}

export function moduleDirectory(imported: readonly ProtocolBundle[] = []): DirectoryModule[] {
  if (!imported.length) return [...STATIC_CATALOG_DIRECTORY];
  const seenUris = new Set(catalogByUri.keys());
  const extras: DirectoryModule[] = [];
  for (const bundle of imported) {
    const uri = bundle.definition.module;
    if (bundle.source === 'imported' && !isReservedModule(uri) && !seenUris.has(uri)) {
      seenUris.add(uri);
      extras.push(toDirectoryModule(bundle));
    }
  }
  return [...STATIC_CATALOG_DIRECTORY, ...extras];
}

export function findModule(id: string, imported: readonly ProtocolBundle[] = []): DirectoryModule | undefined {
  const staticMatch = STATIC_CATALOG_BY_KEY.get(id);
  if (staticMatch) return staticMatch;
  if (!imported.length) return undefined;
  const seen = new Set<string>();
  for (const bundle of imported) {
    const uri = bundle.definition.module;
    if (bundle.source !== 'imported' || isReservedModule(uri) || catalogByUri.has(uri) || seen.has(uri)) continue;
    seen.add(uri);
    if (bundle.id === id || uri === id) return toDirectoryModule(bundle);
  }
  return undefined;
}

/** Pure schema contract source used for module fingerprints in both browser and server
 * (hashes only the normative DWN definition + JSON Schemas, excluding metadata & Briand UI hints). */
export function moduleFingerprintSource(bundle: Pick<ProtocolBundle, 'definition' | 'schemas'>): string {
  const { metadata: _metadata, ...policyDefinition } = bundle.definition;
  return canonicalJson({ directoryVersion: 3, definition: policyDefinition, schemas: bundle.schemas });
}

const IGNORED_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'my',
  'our',
  'your',
  'this',
  'that',
  'these',
  'those',
  'keep',
  'track',
  'save',
  'add',
  'record',
  'records',
  'list',
  'please',
  'month',
  'monthly',
  'per',
  'about',
  'from',
  'into',
  'some',
  'all',
  'want',
  'need',
  'like',
]);
// Generic conversational words inside multi-word keyword phrases ("today I", "took my dose", "serial number",
// "i had for lunch") must not fire as standalone strong keyword hits for unrelated requests.
const PHRASE_NOISE_WORDS = new Set([
  'today',
  'yesterday',
  'tomorrow',
  'took',
  'take',
  'had',
  'went',
  'got',
  'number',
  'code',
  'new',
  'old',
  'good',
  'bad',
  'time',
  'day',
  'week',
  'year',
  'entry',
  'item',
  'thing',
  'visit',
  'plan',
  'change',
  'state',
  'status',
  'update',
  'check',
  'log',
  'due',
  'window',
]);

/** Data and the app picker share the same user-facing terms. */
export function matchesModuleSearch(
  item: {
    protocol: string;
    label: string;
    description?: string;
    keywords?: readonly string[];
    capture?: Pick<ModuleCaptureHints, 'keywords'>;
  },
  term: string,
  imported?: readonly ProtocolBundle[],
): boolean {
  const query = term.trim().toLowerCase();
  if (!query) return true;
  const importedBundle = imported?.find(bundle => bundle.definition.module === item.protocol);
  return [
    item.label,
    item.description,
    moduleCategory(item.protocol),
    item.protocol,
    ...moduleKeywords(item.protocol),
    ...(item.keywords ?? []),
    ...(item.capture?.keywords ?? []),
    ...(importedBundle ? moduleKeywords(importedBundle) : []),
  ].some(value => value?.toLowerCase().includes(query));
}

// Fold common English plurals, but never turn pay into pa or pass into pas.
function singular(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word !== 'movies') return word.slice(0, -3) + 'y';
  if (/(?:ss|sh|ch|x|z)es$/.test(word)) return word.slice(0, -2);
  return /[^su]s$/.test(word) ? word.slice(0, -1) : word;
}
const searchWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => (word.length > 2 || word === 'ai' || word === 'tv') && !IGNORED_WORDS.has(word))
    .map(singular);

/** Prefer exact labels, then title words and authored keywords, then context.
 * Prefix completion is for a single search fragment, never for each word of a sentence. */
export function rankModules(query: string, directory: readonly DirectoryModule[]): DirectoryModule[] {
  const terms = [...new Set(searchWords(query))];
  if (!terms.length) return [];
  const fragment = terms.length === 1 && terms[0].length >= 4;
  const phrase = (text: string) =>
    ' ' +
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim() +
    ' ';
  const input = phrase(query);
  const hits = (words: string[]) =>
    terms.reduce((score, term) => {
      if (words.includes(term)) return score + 1;
      return fragment && words.some(word => word.startsWith(term)) ? score + 0.5 : score;
    }, 0);
  return directory
    .map(item => {
      const title = moduleTitle(item.bundle);
      const keywords = [...new Set([...(item.capture.keywords ?? []), ...moduleKeywords(item.bundle)])];
      const singleKeywords = keywords.filter(key => !key.includes(' '));
      const multiKeywords = keywords.filter(key => key.includes(' '));
      const singleKeywordWords = searchWords(singleKeywords.join(' '));
      // Non-noise tokens from multi-word phrases contribute modestly, while full phrase matches
      // score strongly — preventing "today I" or "took my dose" from hijacking unrelated prompts.
      const multiSpecificWords = searchWords(multiKeywords.join(' ')).filter(word => !PHRASE_NOISE_WORDS.has(word));
      const paths = captureDescriptors(item.bundle)
        .map(p => p.path)
        .join(' ');
      const context = [moduleDescription(item.bundle), paths].join(' ');
      const phraseMatches = multiKeywords.filter(key => {
        const stripped = key.replace(/^(?:my|i)\s+/i, '').trim();
        if (input.includes(phrase(key))) return true;
        return stripped.includes(' ') && input.includes(phrase(stripped));
      }).length;
      const strong =
        3 * hits(searchWords(title)) + 2 * hits(singleKeywordWords) + 3 * phraseMatches + hits(multiSpecificWords);
      const weak = hits(searchWords(context));
      // A single word in descriptive prose is poor evidence for a long request.
      const score = !strong && terms.length >= 5 && weak < 2 ? 0 : strong + weak;
      const exact = title.toLowerCase() === query.trim().toLowerCase();
      return { item, title, score, exact };
    })
    .filter(entry => entry.exact || entry.score > 0)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || a.title.localeCompare(b.title))
    .map(entry => entry.item);
}

/** What a model needs to tell neighbouring modules apart, derived directly from DWN definition.metadata.agentGuidance. */
export function moduleBoundaries(
  module: string,
  imported?: readonly ProtocolBundle[],
): { category?: string; notFor?: string; distinguish?: string } {
  const bundle = catalogByUri.get(module) ?? imported?.find(item => item.definition.module === module);
  const category = BRIAND_MODULE_CATEGORIES[module];
  if (!bundle) return category ? { category } : {};
  const guidance = moduleAgentGuidance(bundle);
  if (!guidance) return category ? { category } : {};
  const splitIdx = guidance.search(/\bOut of scope:\s*/i);
  const distinguish = (splitIdx >= 0 ? guidance.slice(0, splitIdx) : guidance).trim();
  const notFor =
    splitIdx >= 0
      ? guidance
          .slice(splitIdx)
          .replace(/^Out of scope:\s*/i, '')
          .trim()
      : '';
  return {
    ...(category ? { category } : {}),
    ...(notFor ? { notFor: notFor.slice(0, 300) } : {}),
    ...(distinguish ? { distinguish: distinguish.slice(0, 400) } : {}),
  };
}

export function hasSensitiveFields(data: unknown, hints: ModuleCaptureHints): boolean {
  if (hints.sensitive) return true;
  const sensitive = new Set((hints.sensitiveFields ?? []).map(field => field.toLowerCase()));
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 24) return true;
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(
      ([field, child]) =>
        sensitive.has(field.toLowerCase()) ||
        /password|secret|privatekey|recoveryphrase|ssn|socialsecurity|passportnumber|licensenumber|accountnumber|routingnumber|cardnumber|diagnosis/i.test(
          field.replace(/[_-]/g, ''),
        ) ||
        visit(child, depth + 1),
    );
  };
  return visit(data, 0);
}

export interface ModuleParentRequirement {
  childPath: string;
  parentModule: string;
  parentLabel: string;
  parentPath: string;
  crossModule: boolean;
  canCreateParentFromChat: boolean;
  requiresDedicatedSetup: boolean;
  explanation: string;
}

export interface ModuleParentSetup {
  hasOwnRoot: boolean;
  requirements: ModuleParentRequirement[];
  summary?: string;
}

/** Describe parent collections or containers a module's paths depend on before first use. */
export function moduleParentSetup(
  bundle: Pick<ProtocolBundle, 'definition' | 'schemas' | 'workflow' | 'source' | 'label'>,
  directory: readonly Pick<
    ProtocolBundle,
    'definition' | 'schemas' | 'workflow' | 'source' | 'label'
  >[] = PROTOCOL_CATALOG,
): ModuleParentSetup {
  const byUri = new Map<string, Pick<ProtocolBundle, 'definition' | 'schemas' | 'workflow' | 'source' | 'label'>>(
    directory.map(item => [item.definition.module, item]),
  );
  byUri.set(bundle.definition.module, bundle);
  const paths = captureDescriptors(bundle);
  const ownLabel = moduleTitle(bundle as ProtocolBundle);
  const hasOwnRoot = paths.some(path => !path.parentPath);
  const requirements: ModuleParentRequirement[] = [];
  for (const descriptor of paths) {
    if (!descriptor.parentPath) continue;
    const parent = appPathParent(bundle as ProtocolBundle, descriptor.path);
    if (!parent) continue;
    const parentBundle = byUri.get(parent.module);
    const parentLabel = parentBundle ? moduleTitle(parentBundle as ProtocolBundle) : parent.module;
    const crossModule = parent.module !== bundle.definition.module;
    const parentCapture = parentBundle
      ? captureDescriptors(parentBundle).find(entry => entry.path === parent.path)
      : undefined;
    const canCreateParentFromChat = Boolean(parentCapture);
    const requiresDedicatedSetup = !canCreateParentFromChat && (isPlatformModule(parent.module) || !parentCapture);
    const parentTypeName = parent.path.split('/').at(-1) ?? parent.path;
    const childTypeName = descriptor.path.split('/').at(-1) ?? descriptor.path;
    let explanation: string;
    if (crossModule && isPlatformModule(parent.module)) {
      explanation = `${ownLabel} (${descriptor.path}) requires an existing ${parentTypeName} in ${parentLabel}. Open its shared workspace before saving here.`;
    } else if (crossModule) {
      explanation = `${ownLabel} (${childTypeName}) attaches to an existing ${parentTypeName} in ${parentLabel}. Choose or create a ${parentTypeName} in ${parentLabel} first.`;
    } else if (requiresDedicatedSetup) {
      explanation = `${ownLabel} (${descriptor.path}) needs an existing ${parent.path} container first. Create or choose it in ${ownLabel} before saving ${childTypeName} records.`;
    } else if (parentCapture?.parentPath) {
      explanation = `${ownLabel} (${descriptor.path}) lives inside a ${parentTypeName} in ${ownLabel} (under an existing ${parentCapture.parentPath}). Choose an existing ${parentTypeName} or pass parent to create one under its parent.`;
    } else {
      explanation = `${ownLabel} (${descriptor.path}) lives inside a ${parentTypeName} in ${ownLabel}. Choose an existing ${parentTypeName} or create one first.`;
    }
    requirements.push({
      childPath: descriptor.path,
      parentModule: parent.module,
      parentLabel,
      parentPath: parent.path,
      crossModule,
      canCreateParentFromChat,
      requiresDedicatedSetup,
      explanation,
    });
  }
  let summary: string | undefined;
  if (!hasOwnRoot && requirements.length) {
    const distinctParents = [...new Set(requirements.map(req => `${req.parentLabel} (${req.parentPath})`))];
    const first = requirements[0];
    if (first.crossModule && !isPlatformModule(first.parentModule)) {
      summary = `${ownLabel} records live under an existing item in ${distinctParents.join(' or ')}. Create or choose the parent first.`;
    } else if (first.requiresDedicatedSetup) {
      summary = `${ownLabel} needs an existing ${first.parentPath} container before saving records.`;
    } else {
      summary = first.explanation;
    }
  }
  return { hasOwnRoot, requirements, ...(summary ? { summary } : {}) };
}

export interface BuiltInChatCollectionEntry {
  uri: string;
  label: string;
  category: string;
  dedicatedEditorOnly: boolean;
}

let cachedBuiltInChatEntries: readonly BuiltInChatCollectionEntry[] | undefined;
let cachedBuiltInChatIndexText: string | undefined;

/**
 * Runtime-derived list of built-in collections exposed to chat (excluding platform modules,
 * matching `chatModuleDirectory` exactly). Preserves canonical URIs and versions verbatim.
 */
export function builtInChatCollectionEntries(): readonly BuiltInChatCollectionEntry[] {
  if (cachedBuiltInChatEntries) return cachedBuiltInChatEntries;
  const order = (category: string): number => {
    const idx = MODULE_CATEGORIES.indexOf(category as (typeof MODULE_CATEGORIES)[number]);
    return idx >= 0 ? idx : MODULE_CATEGORIES.length;
  };
  const entries: BuiltInChatCollectionEntry[] = moduleDirectory()
    .filter(item => !isPlatformModule(item.bundle.definition.module))
    .map(item => ({
      uri: item.bundle.definition.module,
      label: moduleTitle(item.bundle),
      category: moduleCategory(item.bundle.definition.module),
      dedicatedEditorOnly: captureDescriptors(item.bundle).length === 0,
    }))
    .sort(
      (a, b) => order(a.category) - order(b.category) || a.label.localeCompare(b.label) || a.uri.localeCompare(b.uri),
    );
  cachedBuiltInChatEntries = entries;
  return entries;
}

/**
 * Compact, 100% static Markdown index of built-in collections for Tier 1 (prefix-cached)
 * chat system prompts. Never includes owner-specific grants or imported modules.
 */
export function builtInChatCollectionsIndex(): string {
  if (cachedBuiltInChatIndexText !== undefined) return cachedBuiltInChatIndexText;
  const entries = builtInChatCollectionEntries();
  const byCategory = new Map<string, BuiltInChatCollectionEntry[]>();
  for (const entry of entries) {
    const list = byCategory.get(entry.category) ?? [];
    list.push(entry);
    byCategory.set(entry.category, list);
  }
  const lines: string[] = [
    'Built-in collections (canonical URIs; call module_directory with the exact module URI for authoritative schemas and parent rules; entries marked [dedicated editor] are browse-only from chat):',
  ];
  for (const [category, items] of byCategory) {
    const formatted = items
      .map(item => `${item.label} (${item.uri})${item.dedicatedEditorOnly ? ' [dedicated editor]' : ''}`)
      .join(', ');
    lines.push(`- ${category}: ${formatted}`);
  }
  cachedBuiltInChatIndexText = lines.join('\n');
  return cachedBuiltInChatIndexText;
}

import { PROTOCOL_CATALOG } from './protocol-catalog.js';
import captureIndex from '@briand/modules/chat-index.json' with { type: 'json' };
import { canonicalJson, protocolPaths, type ProtocolBundle } from './record-schema.js';
import { isReservedModule } from './reserved-modules.js';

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

export function moduleDirectory(imported: readonly ProtocolBundle[] = []): DirectoryModule[] {
  const merged = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle]));
  for (const bundle of imported) {
    if (bundle.source === 'imported' && !isReservedModule(bundle.definition.module) && !merged.has(bundle.definition.module)) {
      merged.set(bundle.definition.module, bundle);
    }
  }
  return [...merged.values()].filter(bundle => !isReservedModule(bundle.definition.module)).map(bundle => ({
    bundle,
    capture: { ...bundle.capture, sensitive: bundle.capture?.sensitive === true ||
      /passport|licen[cs]e|identity.document|government.id|medical|health|bank|payment|tax|insurance/i.test(bundle.id + ' ' + bundle.definition.module) },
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
      [3, searchWords(item.bundle.label)],
      [2, searchWords((item.capture.keywords ?? []).join(' '))],
      [1, searchWords([item.bundle.description, hints?.summary, ...(hints?.paths ?? []).map(path => `${path.path} ${path.utterance ?? ''}`)].join(' '))],
    ];
    return { item, score: terms.reduce((sum, term) => sum + fields.reduce((total, [weight, words]) => total + (hit(words, term) ? weight : 0), 0), 0) };
  }).filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.bundle.label.localeCompare(b.item.bundle.label))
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

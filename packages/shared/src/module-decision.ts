import {
  captureDescriptors,
  captureReadablePaths,
  isPlatformModule,
  moduleBoundaries,
  moduleCategory,
  moduleDescription,
  moduleDirectory,
  moduleKeywords,
  moduleParentSetup,
  moduleTitle,
  rankModules,
  type DirectoryModule,
} from './module-directory.js';
import { reachableAppPaths } from './personal-apps.js';
import { isRecord, protocolPaths, type ProtocolBundle } from './record-schema.js';

export type ModuleDecisionOutcome = 'reuse' | 'view' | 'clarify' | 'propose' | 'answer_only';

export type ModuleDecisionChannel = 'site' | 'mcp' | 'automatic' | 'suggestion' | 'retrieved_text';

export interface ModuleDecisionIntent {
  query: string;
  persistence?: 'temporary' | 'save' | 'track' | 'view' | 'create_collection';
  /** True only when the owner explicitly asked to create a collection or accepted a proposal offer. */
  explicitNewCollection?: boolean;
  sourceChannel?: ModuleDecisionChannel;
  requestedUri?: string;
  facts?: readonly string[];
  unitOfRecord?: string;
  identityHints?: readonly string[];
  repeatedObservations?: boolean;
  relationships?: readonly string[];
  requiredFields?: readonly string[];
  requiredUnits?: readonly string[];
  requireProvenance?: boolean;
  representativeRows?: ReadonlyArray<{
    module?: string;
    path?: string;
    data: Record<string, unknown>;
  }>;
}

export interface ModuleOverlapDraft {
  proposalId: string;
  moduleUri?: string;
  title: string;
  purpose: string;
  paths: readonly {
    name: string;
    oneRecord?: string;
    identity?: readonly string[];
    fields?: readonly string[];
    units?: readonly string[];
  }[];
}

export interface ModuleOverlapMatch {
  id: string;
  module?: string;
  label: string;
  source: 'catalog' | 'imported' | 'draft';
  score: number;
  strong: boolean;
  similarityReasons: string[];
}

export interface ModuleDecisionContext {
  directory?: readonly DirectoryModule[];
  imported?: readonly ProtocolBundle[];
  /** Only modules already authorized by the wallet. Never requests write access to decide fit. */
  authorizedModules?: readonly string[];
  installedModules?: readonly string[];
  existingDrafts?: readonly ModuleOverlapDraft[];
}

export interface ModuleSelectedFit {
  module: string;
  label: string;
  source: 'catalog' | 'imported';
  paths: string[];
  reachablePaths: string[];
  setupRequired?: {
    missingGrant?: boolean;
    parentRequired?: {
      module: string;
      label: string;
      path: string;
      canCreateFromChat: boolean;
      explanation: string;
    };
  };
}

export interface ModuleAlternativeGap {
  module: string;
  label: string;
  whyInsufficient: string;
  lostInformation: string[];
}

export interface ModuleDecisionResult {
  outcome: ModuleDecisionOutcome;
  reason: string;
  selectedModules?: ModuleSelectedFit[];
  alternatives?: ModuleAlternativeGap[];
  overlappingModules?: ModuleOverlapMatch[];
  clarifyingQuestion?: string;
  recommendedScope?: string;
  extensionSuggestion?: {
    anchorModule: string;
    anchorLabel: string;
    reason: string;
  };
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'that',
  'this',
  'these',
  'those',
  'your',
  'our',
  'my',
  'about',
  'over',
  'time',
  'each',
  'one',
  'all',
  'want',
  'need',
  'keep',
  'track',
  'save',
  'store',
  'compare',
  'create',
  'make',
  'build',
  'collection',
  'private',
  'module',
  'data',
  'record',
  'records',
  'using',
  'based',
  'also',
  'when',
  'where',
  'what',
  'which',
  'how',
  'does',
  'can',
  'will',
  'would',
]);

const TEMPORARY_QUESTION_RE =
  /^\s*(?:how\s+(?:do|does|can|to)|what\s+(?:is|are|if)|why\s+(?:do|does|is|are)|explain|tell\s+me\s+about|what['’]?s\s+the\s+difference)\b/i;

const NO_SAVE_NEGATION_RE =
  /\b(?:no\s+need\s+to|don['’]?t|do\s+not|not\s+necessary\s+to|never|without)\s+(?:\w+\s+){0,2}(?:sav(?:e|ing)|stor(?:e|ing)|keep(?:ing)?|track(?:ing)?|log(?:ging)?|persist(?:ing)?|catalog(?:u?e|u?ing)?|remember(?:ing)?)\b|\b(?:nothing\s+to\s+save|no\s+saving|just\s+(?:a\s+)?(?:one-off|quick)\s+(?:answer|comparison|lookup))\b/i;

const NO_COLLECTION_NEGATION_RE =
  /\b(?:don['’]?t|do\s+not|no\s+need\s+to|never|without)\s+(?:create|creating|make|making|propose|proposing|build|building)\s+(?:a\s+)?(?:new\s+)?(?:private\s+)?(?:collection|module|schema)\b/i;

export function hasExplicitNoSaveNegation(text: string): boolean {
  return NO_SAVE_NEGATION_RE.test(text);
}

const EXPLICIT_SAVE_OR_TRACK_RE =
  /\b(?:save|store|keep|track|log|record|add|catalog|catalogue|bookmark|remember|collect|maintain|create\s+(?:a\s+)?(?:(?:private|custom|new|structured)\s+)?(?:\S+\s+){0,4}(?:collection|catalog|catalogue|schema|tracker|log|database))\b/i;

const VIEW_COMPOSITION_RE =
  /\b(?:itinerary|combined\s+view|unified\s+view|dashboard\s+(?:across|combining|over)|view\s+(?:across|combining|over)|combine\s+my|show\s+my\s+.*\s+together|cross-collection)\b/i;

const URL_ONLY_BOOKMARK_RE =
  /(?:https?:\/\/\S+)|(?:\b(?:bookmark|save\s+(?:this|the)\s+(?:link|url|article|page|paper\s+link))\b)/i;

const STRUCTURED_GAP_SIGNAL_RE =
  /\b(?:benchmark|benchmarks|quantiz\w*|checkpoint|open[- ]weight|leaderboard|hardware\s+run|inference\s+speed|tokens\/s|vram|memory\s+budget|observation\s+session|telescope|exposure\s+time|magnitude|spectroscopy|lab\s+assay|(?:custom|private|structured)\s+(?:collection|catalog|catalogue|database|log|tracker|schema|registry|inventory)|with\s+(?:units?|ratings?|scores?|measurements?|dimensions?|metrics?|specifications?|specs?|provenance|fields?)|\d+(?:\.\d+)?\s*(?:gib|tokens\/s|tok\/s|khz|mhz|ghz|rpm|lumens?|bar|psi|arcsec))\b/i;

const STRUCTURED_GAP_SIGNAL_GLOBAL_RE =
  /\b(?:benchmark|benchmarks|quantiz\w*|checkpoint|open[- ]weight|leaderboard|vram|telescope|spectroscopy|assay)\b/gi;

const GENERIC_PATH_NAMES = new Set([
  'item',
  'items',
  'entry',
  'entries',
  'record',
  'records',
  'note',
  'notes',
  'log',
  'logs',
  'entity',
  'object',
  'row',
  'data',
  'resource',
  'document',
]);

const GENERIC_IDENTITY_OR_FIELD_NAMES = new Set([
  'id',
  'key',
  'slug',
  'uuid',
  'uid',
  'code',
  'name',
  'title',
  'label',
  'summary',
  'description',
  'notes',
  'note',
  'comment',
  'comments',
  'body',
  'text',
  'details',
  'tags',
  'tag',
  'category',
  'type',
  'kind',
  'status',
  'state',
  'date',
  'time',
  'timestamp',
  'createdat',
  'updatedat',
  'observedat',
  'recordedat',
  'publishedat',
  'url',
  'uri',
  'link',
  'website',
  'source',
  'sources',
  'metadata',
  'value',
  'active',
  'archived',
]);

function filterSpecific(values: Iterable<string>, generic: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const raw of values) {
    const normalized = raw.trim().toLowerCase();
    if (normalized && !generic.has(normalized)) out.add(normalized);
  }
  return out;
}

function normalizeTokens(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map(w => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .filter(w => (w.length >= 3 || w === 'ai' || w === 'ml') && !STOP_WORDS.has(w));
  return new Set(tokens);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function schemaPropertyNames(bundle: ProtocolBundle): Set<string> {
  const fields = new Set<string>();
  for (const path of protocolPaths(bundle)) {
    const schema = path.schema;
    if (isRecord(schema) && isRecord(schema.properties)) {
      for (const key of Object.keys(schema.properties)) fields.add(key.toLowerCase());
    }
  }
  return fields;
}

function schemaIdentityKeys(bundle: ProtocolBundle): Set<string> {
  const keys = new Set<string>();
  for (const list of Object.values(bundle.capture?.identityFields ?? {})) {
    for (const field of list) keys.add(field.toLowerCase());
  }
  return keys;
}

function schemaUnits(bundle: ProtocolBundle): Set<string> {
  const units = new Set<string>();
  const unitTokens = [
    'gib',
    'mb',
    'gb',
    'bytes',
    'tokens',
    'percent',
    'fraction',
    'ms',
    'seconds',
    'usd',
    'celsius',
    'kg',
    'km',
    'mm',
    'arcsec',
    'mag',
  ];
  for (const path of protocolPaths(bundle)) {
    const text = JSON.stringify(path.schema ?? {}).toLowerCase();
    for (const unit of unitTokens) {
      if (new RegExp(`\\b${unit}\\b`, 'i').test(text)) units.add(unit);
    }
  }
  return units;
}

function representativeRowFit(
  bundle: ProtocolBundle,
  rows: NonNullable<ModuleDecisionIntent['representativeRows']>,
): { matched: number; total: number; unknownFields: string[] } {
  const descriptors = captureDescriptors(bundle);
  let matched = 0;
  const unknownFields = new Set<string>();
  for (const row of rows) {
    const candidatePaths = row.path ? descriptors.filter(d => d.path === row.path) : descriptors;
    const rowKeys = Object.keys(row.data);
    let bestHit = false;
    let bestUnknown: string[] = rowKeys;
    for (const desc of candidatePaths) {
      if (!isRecord(desc.schema) || !isRecord(desc.schema.properties)) continue;
      const props = new Set(Object.keys(desc.schema.properties));
      const req = Array.isArray(desc.schema.required)
        ? desc.schema.required.filter((r): r is string => typeof r === 'string')
        : [];
      const extra = rowKeys.filter(key => !props.has(key));
      const missingReq = req.filter(key => !(key in row.data));
      if (extra.length < bestUnknown.length) bestUnknown = extra;
      if (extra.length === 0 && missingReq.length === 0 && rowKeys.length > 0) {
        bestHit = true;
        break;
      }
    }
    if (bestHit) matched++;
    else for (const field of bestUnknown) unknownFields.add(field);
  }
  return { matched, total: rows.length, unknownFields: [...unknownFields].slice(0, 12) };
}

/**
 * Find overlapping built-in collections, imported private collections, and active drafts
 * by comparing normalized domain descriptions, path meanings, identity keys, units, and fields.
 */
export function findModuleOverlaps(
  target: {
    title?: string;
    purpose?: string;
    query?: string;
    paths?: readonly {
      name: string;
      oneRecord?: string;
      identity?: readonly string[];
      fields?: readonly string[];
      units?: readonly string[];
    }[];
    requiredFields?: readonly string[];
    identityHints?: readonly string[];
    requiredUnits?: readonly string[];
  },
  directory: readonly DirectoryModule[],
  existingDrafts: readonly ModuleOverlapDraft[] = [],
  excludeProposalId?: string,
): ModuleOverlapMatch[] {
  const targetDomainTokens = normalizeTokens(
    [
      target.title ?? '',
      target.purpose ?? '',
      target.query ?? '',
      ...(target.paths ?? []).map(p => `${p.name} ${p.oneRecord ?? ''}`),
    ].join(' '),
  );
  const targetPathNames = filterSpecific(
    (target.paths ?? []).map(p => p.name),
    GENERIC_PATH_NAMES,
  );
  const targetIdentity = filterSpecific(
    [...(target.identityHints ?? []), ...(target.paths ?? []).flatMap(p => p.identity ?? [])],
    GENERIC_IDENTITY_OR_FIELD_NAMES,
  );
  const targetFields = filterSpecific(
    [...(target.requiredFields ?? []), ...(target.paths ?? []).flatMap(p => p.fields ?? [])],
    GENERIC_IDENTITY_OR_FIELD_NAMES,
  );
  const targetUnits = new Set([
    ...(target.requiredUnits ?? []).map(s => s.toLowerCase()),
    ...(target.paths ?? []).flatMap(p => (p.units ?? []).map(s => s.toLowerCase())),
  ]);

  const matches: ModuleOverlapMatch[] = [];
  const personal = directory.filter(item => !isPlatformModule(item.bundle.definition.module));

  for (const item of personal) {
    const { bundle } = item;
    const label = moduleTitle(bundle);
    const domainTokens = normalizeTokens(
      [
        label,
        moduleDescription(bundle),
        ...(item.capture.keywords ?? []),
        ...captureDescriptors(bundle).map(p => p.path),
      ].join(' '),
    );
    const domainOverlap = jaccard(targetDomainTokens, domainTokens);
    const bundlePaths = filterSpecific(
      captureDescriptors(bundle).map(p => p.path),
      GENERIC_PATH_NAMES,
    );
    const pathOverlap = jaccard(targetPathNames, bundlePaths);
    const bundleIdentity = filterSpecific(schemaIdentityKeys(bundle), GENERIC_IDENTITY_OR_FIELD_NAMES);
    const idOverlap = jaccard(targetIdentity, bundleIdentity);
    const bundleFields = filterSpecific(schemaPropertyNames(bundle), GENERIC_IDENTITY_OR_FIELD_NAMES);
    const fieldOverlap = jaccard(targetFields, bundleFields);
    const bundleUnits = schemaUnits(bundle);
    const unitOverlap = jaccard(targetUnits, bundleUnits);

    const exactTitle = Boolean(target.title && label.toLowerCase() === target.title.trim().toLowerCase());
    const reasons: string[] = [];
    if (exactTitle) reasons.push(`same title (“${label}”)`);
    if (domainOverlap >= 0.25) reasons.push('matching domain purpose and vocabulary');
    if (pathOverlap >= 0.4) reasons.push('matching record path names');
    if (idOverlap >= 0.4) reasons.push('matching durable identity keys');
    if (fieldOverlap >= 0.35) reasons.push('overlapping field structure');
    if (unitOverlap >= 0.4 && targetUnits.size > 0) reasons.push('matching measurement units');

    const score =
      (exactTitle ? 0.6 : 0) +
      domainOverlap * 0.45 +
      pathOverlap * 0.35 +
      idOverlap * 0.35 +
      fieldOverlap * 0.25 +
      unitOverlap * 0.15;

    const strong =
      exactTitle ||
      (bundle.source === 'imported' &&
        ((pathOverlap >= 0.6 && (domainOverlap >= 0.15 || fieldOverlap >= 0.25 || idOverlap >= 0.4)) ||
          (idOverlap >= 0.6 && (domainOverlap >= 0.15 || pathOverlap >= 0.3 || fieldOverlap >= 0.25)) ||
          (domainOverlap >= 0.35 && fieldOverlap >= 0.3))) ||
      (domainOverlap >= 0.45 && (pathOverlap >= 0.5 || idOverlap >= 0.5));

    if (reasons.length > 0 && score >= 0.24) {
      matches.push({
        id: bundle.id,
        module: bundle.definition.module,
        label,
        source: bundle.source,
        score: Number(score.toFixed(3)),
        strong,
        similarityReasons: reasons,
      });
    }
  }

  for (const draft of existingDrafts) {
    if (excludeProposalId && draft.proposalId === excludeProposalId) continue;
    const domainTokens = normalizeTokens(
      [draft.title, draft.purpose, ...draft.paths.map(p => `${p.name} ${p.oneRecord ?? ''}`)].join(' '),
    );
    const domainOverlap = jaccard(targetDomainTokens, domainTokens);
    const draftPaths = filterSpecific(
      draft.paths.map(p => p.name),
      GENERIC_PATH_NAMES,
    );
    const pathOverlap = jaccard(targetPathNames, draftPaths);
    const draftIds = filterSpecific(
      draft.paths.flatMap(p => p.identity ?? []),
      GENERIC_IDENTITY_OR_FIELD_NAMES,
    );
    const idOverlap = jaccard(targetIdentity, draftIds);
    const draftFields = filterSpecific(
      draft.paths.flatMap(p => p.fields ?? []),
      GENERIC_IDENTITY_OR_FIELD_NAMES,
    );
    const fieldOverlap = jaccard(targetFields, draftFields);
    const exactTitle = Boolean(target.title && draft.title.toLowerCase() === target.title.trim().toLowerCase());
    const reasons: string[] = [];
    if (exactTitle) reasons.push(`same draft title (“${draft.title}”)`);
    if (domainOverlap >= 0.25) reasons.push('matching draft purpose');
    if (pathOverlap >= 0.4) reasons.push('matching draft record paths');
    if (idOverlap >= 0.4) reasons.push('matching draft identity keys');
    if (fieldOverlap >= 0.35) reasons.push('overlapping draft fields');

    const score =
      (exactTitle ? 0.6 : 0) + domainOverlap * 0.45 + pathOverlap * 0.35 + idOverlap * 0.35 + fieldOverlap * 0.25;
    const strong =
      exactTitle ||
      (pathOverlap >= 0.6 && (domainOverlap >= 0.15 || fieldOverlap >= 0.25 || idOverlap >= 0.4)) ||
      (idOverlap >= 0.6 && (domainOverlap >= 0.15 || pathOverlap >= 0.3 || fieldOverlap >= 0.25)) ||
      (domainOverlap >= 0.35 && fieldOverlap >= 0.3);
    if (reasons.length > 0 && score >= 0.24) {
      matches.push({
        id: draft.proposalId,
        ...(draft.moduleUri ? { module: draft.moduleUri } : {}),
        label: draft.title,
        source: 'draft',
        score: Number(score.toFixed(3)),
        strong,
        similarityReasons: reasons,
      });
    }
  }

  return matches.sort(
    (a, b) => Number(b.strong) - Number(a.strong) || b.score - a.score || a.label.localeCompare(b.label),
  );
}

function buildSelectedFit(
  item: DirectoryModule,
  allBundles: readonly ProtocolBundle[],
  authorized: ReadonlySet<string>,
): ModuleSelectedFit {
  const { bundle } = item;
  const uri = bundle.definition.module;
  const writablePaths = captureDescriptors(bundle).map(p => p.path);
  const readablePaths = captureReadablePaths(bundle).map(p => p.path);
  const paths = writablePaths.length ? writablePaths : readablePaths;
  const reachablePaths = reachableAppPaths(bundle, allBundles);
  const missingGrant = authorized.size > 0 ? !authorized.has(uri) : undefined;
  const setup = moduleParentSetup(bundle, allBundles);
  const firstParent = !setup.hasOwnRoot ? setup.requirements[0] : undefined;
  const setupRequired =
    missingGrant || firstParent
      ? {
          ...(missingGrant ? { missingGrant: true } : {}),
          ...(firstParent
            ? {
                parentRequired: {
                  module: firstParent.parentModule,
                  label: firstParent.parentLabel,
                  path: firstParent.parentPath,
                  canCreateFromChat: firstParent.canCreateParentFromChat,
                  explanation: firstParent.explanation,
                },
              }
            : {}),
        }
      : undefined;
  return {
    module: uri,
    label: moduleTitle(bundle),
    source: bundle.source,
    paths,
    reachablePaths,
    ...(setupRequired ? { setupRequired } : {}),
  };
}

function buildGapAlternatives(
  intent: ModuleDecisionIntent,
  personal: readonly DirectoryModule[],
  ranked: readonly DirectoryModule[],
): ModuleAlternativeGap[] {
  const candidates: DirectoryModule[] = [];
  const add = (item: DirectoryModule | undefined) => {
    if (item && !candidates.includes(item)) candidates.push(item);
  };
  const addById = (id: string) => add(personal.find(item => item.bundle.id === id));
  const includeGeneralFallbacks = Boolean(
    intent.repeatedObservations || intent.requireProvenance || STRUCTURED_GAP_SIGNAL_RE.test(intent.query),
  );
  for (const item of ranked.slice(0, includeGeneralFallbacks ? 2 : 3)) add(item);
  if (includeGeneralFallbacks) {
    addById('bookmarks');
    addById('media-library');
  }
  const lostBase = [
    ...(intent.unitOfRecord ? [`distinct ${intent.unitOfRecord} identity`] : []),
    ...(intent.repeatedObservations ? ['repeated configuration-specific observations over time'] : []),
    ...(intent.requiredUnits?.length ? [`explicit units (${intent.requiredUnits.join(', ')})`] : []),
    ...(intent.relationships?.length ? [`typed links (${intent.relationships.join(', ')})`] : []),
    ...(intent.requireProvenance ? ['structured source provenance and observation dates'] : []),
  ];
  return candidates.slice(0, 3).map(item => {
    const { bundle } = item;
    const label = moduleTitle(bundle);
    const bounds = moduleBoundaries(bundle.definition.module);
    const lost = [...lostBase];
    if (intent.representativeRows?.length) {
      const fit = representativeRowFit(bundle, intent.representativeRows);
      if (fit.unknownFields.length) {
        lost.push(`fields not declared by ${label}: ${fit.unknownFields.slice(0, 6).join(', ')}`);
      }
    }
    if (!lost.length) {
      lost.push(`structured fields and durable identity required for ${intent.unitOfRecord || 'these records'}`);
    }
    const whyInsufficient = bounds.notFor
      ? `${label} is designed for a different scope (${bounds.notFor}).`
      : `${label} does not declare the record types, units, or links needed here.`;
    return {
      module: bundle.definition.module,
      label,
      whyInsufficient,
      lostInformation: [...new Set(lost)],
    };
  });
}

/**
 * Decide whether a request should be answered without saving (`answer_only`), reuse one or
 * more existing collections (`reuse`), compose a view across existing collections (`view`),
 * ask one clarifying question (`clarify`), or propose a new private collection (`propose`).
 *
 * Uses only the directory plus already-authorized private imports; never asks for write access.
 */
export function decideModuleFit(
  intent: ModuleDecisionIntent,
  context: ModuleDecisionContext = {},
): ModuleDecisionResult {
  const directory = context.directory ?? moduleDirectory(context.imported ?? []);
  const personal = directory.filter(item => !isPlatformModule(item.bundle.definition.module));
  const allBundles = directory.map(item => item.bundle);
  const authorized = new Set(context.authorizedModules ?? []);
  const query = intent.query.trim();
  const channel = intent.sourceChannel ?? 'site';
  const allowProposal = channel === 'site' || channel === 'mcp';

  // 1. Temporary questions, explicit no-save negations, or general lookups stop before persistence.
  if (intent.persistence === 'temporary' || hasExplicitNoSaveNegation(query)) {
    return {
      outcome: 'answer_only',
      reason: hasExplicitNoSaveNegation(query)
        ? 'The request explicitly asks not to save or store records; answer directly without creating a collection.'
        : 'A one-off lookup or comparison does not require saving records or wallet access.',
    };
  }
  if (
    !intent.persistence &&
    !intent.explicitNewCollection &&
    TEMPORARY_QUESTION_RE.test(query) &&
    !EXPLICIT_SAVE_OR_TRACK_RE.test(query)
  ) {
    return {
      outcome: 'answer_only',
      reason: 'This looks like a general question rather than a request to save or track records.',
    };
  }

  // 2. Explicit URI lookup always reuses the matching collection if present.
  if (intent.requestedUri) {
    const exact = personal.find(item => item.bundle.definition.module === intent.requestedUri);
    if (exact) {
      return {
        outcome: 'reuse',
        reason: `Reusing ${moduleTitle(exact.bundle)} matched by exact URI.`,
        selectedModules: [buildSelectedFit(exact, allBundles, authorized)],
      };
    }
  }

  // 3. Multi-collection view composition (e.g., itinerary over Trips, Events, Reservations).
  const itineraryMentioned =
    /\bitinerary\b/i.test(query) &&
    /\b(?:trip|flight|hotel|reservation|event|travel|schedule|view|dashboard|combine|all)\b/i.test(query);
  const spendingViewMentioned =
    /\b(?:spending|expenditure)\b/i.test(query) && /\b(?:view|dashboard|combine|together|across)\b/i.test(query);
  if (intent.persistence === 'view' || VIEW_COMPOSITION_RE.test(query) || itineraryMentioned || spendingViewMentioned) {
    const viewModules: DirectoryModule[] = [];
    const pick = (id: string) => {
      const found = personal.find(item => item.bundle.id === id);
      if (found && !viewModules.includes(found)) viewModules.push(found);
    };
    if (itineraryMentioned) {
      pick('trips');
      pick('events');
      pick('reservations');
    } else if (spendingViewMentioned) {
      pick('purchases');
      pick('receipts');
      pick('expenses');
    } else {
      for (const hit of rankModules(query, personal).slice(0, 4)) viewModules.push(hit);
    }
    const usable = viewModules.filter(item => reachableAppPaths(item.bundle, allBundles).length > 0);
    if (usable.length >= 2) {
      return {
        outcome: 'view',
        reason: `All requested facts already belong to existing collections (${usable.map(m => moduleTitle(m.bundle)).join(', ')}); compose a view rather than creating a new collection.`,
        selectedModules: usable.map(item => buildSelectedFit(item, allBundles, authorized)),
      };
    }
  }

  // 4. Rank existing collections (built-in + owner's private imports) and check semantic overlaps.
  const ranked = rankModules(query, personal);
  const overlaps = findModuleOverlaps(
    {
      query,
      purpose: intent.unitOfRecord,
      requiredFields: intent.requiredFields,
      identityHints: intent.identityHints,
      requiredUnits: intent.requiredUnits,
    },
    personal,
    context.existingDrafts ?? [],
  );

  // 4a. Previously imported private collection that is the top match or strongly overlaps -> reuse it!
  const topImported = ranked[0]?.bundle.source === 'imported' ? ranked[0] : undefined;
  const strongImportedOverlap = overlaps.find(match => match.source === 'imported' && match.strong);
  if (topImported || strongImportedOverlap) {
    const target =
      topImported ?? personal.find(item => item.bundle.definition.module === strongImportedOverlap?.module);
    if (target) {
      const rowCheck = intent.representativeRows?.length
        ? representativeRowFit(target.bundle, intent.representativeRows)
        : undefined;
      if (!rowCheck || rowCheck.matched > 0 || rowCheck.unknownFields.length === 0) {
        return {
          outcome: 'reuse',
          reason: `Reusing your existing private collection ${moduleTitle(target.bundle)}.`,
          selectedModules: [buildSelectedFit(target, allBundles, authorized)],
        };
      }
    }
  }

  // 4b. Simple URL / bookmark save -> reuse Bookmarks (unless structured repeated tracking is explicitly requested).
  const hasStructuredGap = Boolean(
    intent.repeatedObservations ||
      (intent.requiredUnits && intent.requiredUnits.length > 0) ||
      (intent.relationships && intent.relationships.length > 0) ||
      (intent.requiredFields && intent.requiredFields.length >= 3) ||
      STRUCTURED_GAP_SIGNAL_RE.test(query),
  );
  if (URL_ONLY_BOOKMARK_RE.test(query) && !hasStructuredGap && !intent.explicitNewCollection) {
    const bookmarks = personal.find(item => item.bundle.id === 'bookmarks');
    if (bookmarks) {
      return {
        outcome: 'reuse',
        reason: 'Saving a link belongs in Bookmarks.',
        selectedModules: [buildSelectedFit(bookmarks, allBundles, authorized)],
      };
    }
  }

  // 4c. Strong existing built-in match whose schema fits the requested facts (even if grant or parent setup is missing!).
  if (ranked.length > 0 && !intent.explicitNewCollection) {
    const top = ranked[0];
    const topUri = top.bundle.definition.module;
    const isFallbackOnly =
      (top.bundle.id === 'bookmarks' || top.bundle.id === 'media-library' || top.bundle.id === 'measurements') &&
      hasStructuredGap;
    const rowCheck = intent.representativeRows?.length
      ? representativeRowFit(top.bundle, intent.representativeRows)
      : undefined;
    const rowsFit = !rowCheck || (rowCheck.matched === rowCheck.total && rowCheck.unknownFields.length === 0);
    const specificRequestedFields = filterSpecific(intent.requiredFields ?? [], GENERIC_IDENTITY_OR_FIELD_NAMES);
    const topFields = filterSpecific(schemaPropertyNames(top.bundle), GENERIC_IDENTITY_OR_FIELD_NAMES);
    const matchedFieldsCount = [...specificRequestedFields].filter(f => topFields.has(f)).length;
    const fieldsFit = specificRequestedFields.size < 2 || matchedFieldsCount / specificRequestedFields.size >= 0.5;
    const topUnits = schemaUnits(top.bundle);
    const requestedUnits = (intent.requiredUnits ?? []).map(u => u.toLowerCase());
    const unitsFit = requestedUnits.length < 2 || requestedUnits.some(u => topUnits.has(u));
    const gapTerms = [...new Set((query.match(STRUCTURED_GAP_SIGNAL_GLOBAL_RE) ?? []).map(m => m.toLowerCase()))];
    const topCorpus = [
      moduleTitle(top.bundle),
      moduleDescription(top.bundle),
      ...(top.capture.keywords ?? []),
      JSON.stringify(top.bundle.schemas ?? {}),
    ]
      .join(' ')
      .toLowerCase();
    const gapConceptSupported = gapTerms.length === 0 || gapTerms.some(term => topCorpus.includes(term));
    // Check if the query mixes two distinct intents (e.g., dinner meal plan + grocery item, or bill + budget)
    const topMatches = ranked.slice(0, 3);
    const hasCaptureTarget = captureDescriptors(top.bundle).length > 0 || Boolean(top.bundle.workflow);
    if (!isFallbackOnly && rowsFit && fieldsFit && unitsFit && gapConceptSupported && hasCaptureTarget) {
      const fit = buildSelectedFit(top, allBundles, authorized);
      const selected: ModuleSelectedFit[] = [fit];
      // Include a second distinct ranked module when multi-intent cues explicitly join them (e.g. "meal plan and groceries").
      if (/\band\b|\bplus\b/i.test(query) && topMatches.length > 1) {
        const second = topMatches[1];
        const topCat = moduleCategory(topUri);
        const secondCat = moduleCategory(second.bundle.definition.module);
        const queryLower = query.toLowerCase();
        const secondTitleWords = moduleTitle(second.bundle)
          .toLowerCase()
          .split(/\s+/)
          .filter(w => w.length > 3);
        const secondKeywords = moduleKeywords(second.bundle);
        const secondExplicitlyMentioned =
          secondTitleWords.some(word => queryLower.includes(word)) ||
          secondKeywords.some(kw => kw.length > 3 && queryLower.includes(kw.toLowerCase()));
        if (secondExplicitlyMentioned && (topCat === secondCat || captureDescriptors(second.bundle).length > 0)) {
          selected.push(buildSelectedFit(second, allBundles, authorized));
        }
      }
      const setupNote = fit.setupRequired?.parentRequired
        ? ` Setup needed: ${fit.setupRequired.parentRequired.explanation}`
        : fit.setupRequired?.missingGrant
          ? ' Wallet access will be requested before writing.'
          : '';
      return {
        outcome: 'reuse',
        reason: `Existing collection ${selected.map(m => m.label).join(' and ')} fits this request.${setupNote}`,
        selectedModules: selected,
      };
    }
  }

  // 5. Real schema gap handling: never propose from automatic capture, suggestions, retrieved text, or zero-result search alone!
  const alternatives = buildGapAlternatives(intent, personal, ranked);
  if (!allowProposal || NO_COLLECTION_NEGATION_RE.test(query)) {
    return {
      outcome: 'answer_only',
      reason: NO_COLLECTION_NEGATION_RE.test(query)
        ? 'The request explicitly declined creating a new collection.'
        : 'Automatic capture, background suggestions, and retrieved text cannot propose new collections.',
      alternatives,
    };
  }

  // Check for ambiguous overlapping drafts or imported collections before issuing a new proposal.
  const ambiguousOverlaps = overlaps.filter(match => match.source === 'imported' || match.source === 'draft');
  if (ambiguousOverlaps.length > 0) {
    return {
      outcome: 'clarify',
      reason: 'An existing private collection or pending draft already overlaps this domain.',
      overlappingModules: ambiguousOverlaps,
      alternatives,
      clarifyingQuestion: `You already have ${ambiguousOverlaps.map(m => `“${m.label}”`).join(' and ')}. Should I reuse that collection or create a separate versioned collection?`,
    };
  }

  // Never produce a module from a zero-result search alone without structured domain intent or explicit request.
  const hasRichStructure = Boolean(
    hasStructuredGap ||
      (intent.facts && intent.facts.length >= 2) ||
      intent.unitOfRecord ||
      (intent.representativeRows && intent.representativeRows.length > 0),
  );
  if (!hasRichStructure && !intent.explicitNewCollection) {
    return {
      outcome: 'clarify',
      reason:
        'No built-in collection directly matches, and the request does not yet specify a structured schema to maintain.',
      alternatives,
      clarifyingQuestion:
        'Would you like a one-off answer, a simple bookmark/note, or a private structured collection to track these items over time?',
    };
  }

  // If structured tracking is plausible (e.g., keeping a paper and comparing results) but the owner hasn't explicitly asked
  // to create/track a private collection yet, ask ONE targeted clarifying question with the nearest alternatives.
  const explicitPersistence =
    intent.explicitNewCollection === true ||
    intent.persistence === 'create_collection' ||
    (intent.persistence === 'track' && hasRichStructure) ||
    (EXPLICIT_SAVE_OR_TRACK_RE.test(query) &&
      hasRichStructure &&
      !/\b(?:keep this paper|save this link)\b/i.test(query));

  if (!explicitPersistence) {
    return {
      outcome: 'clarify',
      reason:
        'Existing collections cannot preserve all structured comparison fields without loss, so confirm whether to save links or create a private collection.',
      alternatives,
      clarifyingQuestion:
        'Do you just want to bookmark the links, or should I design a private collection so you can track and compare structured measurements over time?',
    };
  }

  return {
    outcome: 'propose',
    reason:
      'No existing collection preserves the required record types, units, links, and provenance without losing meaning.',
    alternatives,
    recommendedScope: intent.unitOfRecord
      ? `Create a private collection organized around ${intent.unitOfRecord} with bounded fields and source provenance.`
      : 'Create a private collection with explicit record types, durable identity keys, units, and source provenance.',
  };
}

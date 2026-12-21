import type { DraftConditionalRule, DraftField, ModuleDraft } from './module-compiler.js';
import { canonicalJson, isRecord } from './record-schema.js';

type DraftType = ModuleDraft['types'][number];

export const MAX_INGESTION_CHUNK_SIZE = 50;

export type IngestionRowStatus = 'new' | 'changed' | 'unchanged' | 'unlinked' | 'rejected';

export interface FieldDiff {
  field: string;
  before: unknown;
  after: unknown;
}

export interface IngestionRowIssue {
  code:
    | 'INVALID_ROW'
    | 'MISSING_REQUIRED_FIELD'
    | 'INVALID_FIELD_TYPE'
    | 'INVALID_FIELD_FORMAT'
    | 'OUT_OF_BOUNDS'
    | 'INVALID_ENUM'
    | 'CONDITIONAL_RULE_FAILED'
    | 'RANK_EXCEEDS_COHORT'
    | 'CONFLICTING_DUPLICATE_ID'
    | 'DANGLING_REFERENCE'
    | 'CROSS_PARENT_MISMATCH'
    | 'BLOCKED_BY_FAILED_DEPENDENCY';
  field?: string;
  message: string;
}

export interface ExistingIngestionRecord {
  recordId?: string;
  updatedAt?: string;
  data: Record<string, unknown>;
}

export interface EvaluatedIngestionRow {
  type: string;
  layer: number;
  index: number;
  identityKey?: string;
  /** Stable per-row identifier across chunk retries (`<type>:<identityKey>`). */
  rowKey?: string;
  status: IngestionRowStatus;
  sourceBacked: boolean;
  normalized?: Record<string, unknown>;
  existingRecordId?: string;
  existingUpdatedAt?: string;
  fieldDiffs?: FieldDiff[];
  conflictCheckRequired?: boolean;
  issues: IngestionRowIssue[];
}

export interface StaleRecordNotice {
  type: string;
  identityKey: string;
  recordId?: string;
  sourceUri?: string;
  staleDetectedAt: string;
  reason: string;
  /** Existing private record preserved untouched (stale state is tracked in refresh metadata, not injected into closed schemas). */
  preservedData: Record<string, unknown>;
}

export interface IngestionChunk {
  chunkId: string;
  layer: number;
  type: string;
  chunkIndex: number;
  rows: EvaluatedIngestionRow[];
}

export interface IngestionBatchCheckpoint {
  snapshotId: string;
  sourceScope?: string[];
  layerOrder: string[];
  rollbackOrder: string[];
  counts: Record<IngestionRowStatus, number> & { stale: number; deduplicated: number };
  unresolvedKeys: string[];
}

export interface PrepareModuleIngestionInput {
  draft: ModuleDraft;
  incomingByType: Record<string, ReadonlyArray<Record<string, unknown>>>;
  existingByType?: Record<string, ReadonlyArray<ExistingIngestionRecord | Record<string, unknown>>>;
  /** Preserve these owner-local top-level keys on existing records during provider refreshes. */
  ownerLocalFields?: readonly string[];
  /**
   * Optional list of source URLs or source prefixes refreshed in this run. Existing rows whose
   * `source.url` matches this scope and no longer appear in `incomingByType` are marked stale
   * instead of deleted.
   */
  activeSourceScope?: readonly string[];
  /**
   * Optional map of `type -> Set<identityKey>` for rows that failed during execution of an earlier
   * layer, enabling partial-failure blocking of dependents and retry of unresolved work only.
   */
  failedKeysByType?: Record<string, ReadonlySet<string> | readonly string[]>;
  /** Optional keys already committed in an earlier attempt (skipped when retrying unresolved work). */
  completedKeysByType?: Record<string, ReadonlySet<string> | readonly string[]>;
  /** Maximum rows per dependency layer chunk (clamped to 1..50). */
  maxChunkSize?: number;
  /**
   * When true, adapts edge provider source shapes (`{ url, retrievedAt, sourceKind }`) into the
   * compiler's closed `{ kind, uri, observedAt }` provenance object. Disabled by default so
   * compiled-schema inputs enforce the exact closed source contract.
   */
  adaptProviderSource?: boolean;
  /**
   * Optional flag to ignore `source.observedAt` timestamp differences when re-checking an
   * unchanged provider source. Defaults to false (exact observation equality).
   */
  ignoreObservedAtChanges?: boolean;
  /** Optional snapshot identifier for durable checkpointing. */
  snapshotId?: string;
  /** Optional timestamp used for stale-detection annotations. */
  nowIso?: string;
}

export interface PreparedModuleIngestionBatch {
  layerOrder: string[];
  rollbackOrder: string[];
  unknownTypes: string[];
  rowsByType: Record<string, EvaluatedIngestionRow[]>;
  chunks: IngestionChunk[];
  staleRecords: StaleRecordNotice[];
  deduplicatedCount: number;
  counts: Record<IngestionRowStatus, number> & { stale: number; deduplicated: number };
  checkpoint: IngestionBatchCheckpoint;
}

const DEFAULT_OWNER_LOCAL_FIELDS = new Set([
  'ownerNotes',
  'ownerTags',
  'tags',
  'notes',
  'localNotes',
  'localMeasurements',
  'personalRating',
  'pinned',
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;

function isValidCalendarDate(ymd: string): boolean {
  if (!DATE_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function normalizeExistingEntry(entry: ExistingIngestionRecord | Record<string, unknown>): ExistingIngestionRecord {
  if ('data' in entry && isRecord(entry.data) && (entry.recordId === undefined || typeof entry.recordId === 'string')) {
    return {
      ...(typeof entry.recordId === 'string' ? { recordId: entry.recordId } : {}),
      ...(typeof entry.updatedAt === 'string' ? { updatedAt: entry.updatedAt } : {}),
      data: entry.data,
    };
  }
  return { data: entry as Record<string, unknown> };
}

/** Computes topological layers for a ModuleDraft from typed same-module references. */
export function computeDraftLayerOrder(draft: ModuleDraft): { order: string[]; layerOf: Map<string, number> } {
  const byName = new Map(draft.types.map(t => [t.name, t]));
  const deps = new Map<string, Set<string>>();
  for (const type of draft.types) {
    const set = new Set<string>();
    for (const field of type.fields) {
      if (field.references && field.references.type !== type.name && byName.has(field.references.type)) {
        set.add(field.references.type);
      }
    }
    deps.set(type.name, set);
  }

  const layerOf = new Map<string, number>();
  const visiting = new Set<string>();
  const resolveLayer = (name: string): number => {
    const existing = layerOf.get(name);
    if (existing !== undefined) return existing;
    if (visiting.has(name)) return 0; // Guard against malformed cycles
    visiting.add(name);
    let maxParent = -1;
    for (const dep of deps.get(name) ?? []) {
      maxParent = Math.max(maxParent, resolveLayer(dep));
    }
    visiting.delete(name);
    const layer = maxParent + 1;
    layerOf.set(name, layer);
    return layer;
  };
  for (const type of draft.types) resolveLayer(type.name);

  const order = [...draft.types]
    .map((t, index) => ({ name: t.name, layer: layerOf.get(t.name) ?? 0, index }))
    .sort((a, b) => a.layer - b.layer || a.index - b.index)
    .map(item => item.name);

  return { order, layerOf };
}

export function buildIdentityKey(type: DraftType, data: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  for (const key of type.identity) {
    const val = data[key];
    if (val === undefined || val === null || val === '') return undefined;
    parts.push(`${key}=${String(val)}`);
  }
  return parts.length ? parts.join('\u001f') : undefined;
}

function normalizeScalarField(field: DraftField, raw: unknown, issues: IngestionRowIssue[]): unknown {
  switch (field.kind) {
    case 'id':
    case 'text': {
      if (typeof raw !== 'string') {
        issues.push({ code: 'INVALID_FIELD_TYPE', field: field.name, message: `${field.name} must be a string.` });
        return undefined;
      }
      const trimmed = raw.trim();
      if (field.minLength !== undefined && trimmed.length < field.minLength) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} is shorter than minimum length ${field.minLength}.`,
        });
      }
      if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} exceeds maximum length ${field.maxLength}.`,
        });
      }
      if (!trimmed && field.required) {
        issues.push({ code: 'MISSING_REQUIRED_FIELD', field: field.name, message: `${field.name} cannot be blank.` });
      }
      return trimmed;
    }
    case 'enum': {
      if (typeof raw !== 'string') {
        issues.push({ code: 'INVALID_FIELD_TYPE', field: field.name, message: `${field.name} must be a string.` });
        return undefined;
      }
      const trimmed = raw.trim();
      if (field.enum?.length) {
        if (field.enum.includes(trimmed)) return trimmed;
        const ciMatches = field.enum.filter(option => option.toLowerCase() === trimmed.toLowerCase());
        if (ciMatches.length === 1) return ciMatches[0];
        issues.push({
          code: 'INVALID_ENUM',
          field: field.name,
          message: `${field.name} value "${trimmed}" is not one of: ${field.enum.join(', ')}.`,
        });
      }
      return trimmed;
    }
    case 'integer':
    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be a finite number.`,
        });
        return undefined;
      }
      if (field.kind === 'integer' && !Number.isInteger(raw)) {
        issues.push({ code: 'INVALID_FIELD_TYPE', field: field.name, message: `${field.name} must be an integer.` });
      }
      if (field.minimum !== undefined && raw < field.minimum) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} (${raw}) is below minimum ${field.minimum}.`,
        });
      }
      if (field.maximum !== undefined && raw > field.maximum) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} (${raw}) exceeds maximum ${field.maximum}.`,
        });
      }
      if (field.exclusiveMinimum !== undefined && raw <= field.exclusiveMinimum) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} (${raw}) must be greater than ${field.exclusiveMinimum}.`,
        });
      }
      if (field.exclusiveMaximum !== undefined && raw >= field.exclusiveMaximum) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} (${raw}) must be less than ${field.exclusiveMaximum}.`,
        });
      }
      return raw;
    }
    case 'boolean': {
      if (typeof raw !== 'boolean') {
        issues.push({ code: 'INVALID_FIELD_TYPE', field: field.name, message: `${field.name} must be a boolean.` });
        return undefined;
      }
      return raw;
    }
    case 'date': {
      if (typeof raw !== 'string') {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be an ISO date string (YYYY-MM-DD).`,
        });
        return undefined;
      }
      const trimmed = raw.trim();
      if (!isValidCalendarDate(trimmed)) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: field.name,
          message: `${field.name} must be a valid YYYY-MM-DD date.`,
        });
      }
      return trimmed;
    }
    case 'date-time': {
      if (typeof raw !== 'string') {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be an ISO date-time string with offset.`,
        });
        return undefined;
      }
      const trimmed = raw.trim();
      if (!DATETIME_OFFSET_RE.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: field.name,
          message: `${field.name} must be a valid ISO date-time with timezone offset.`,
        });
      }
      return trimmed;
    }
    case 'https-url': {
      if (typeof raw !== 'string') {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be an https:// URL.`,
        });
        return undefined;
      }
      const trimmed = raw.trim();
      if (!isValidHttpsUrl(trimmed)) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: field.name,
          message: `${field.name} must be a valid https:// URL.`,
        });
      }
      return trimmed;
    }
    case 'sha256': {
      if (typeof raw !== 'string') {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be a 64-character hex SHA-256 digest.`,
        });
        return undefined;
      }
      const trimmed = raw.trim().toLowerCase();
      if (!SHA256_RE.test(trimmed)) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: field.name,
          message: `${field.name} must be a 64-character hex SHA-256 digest.`,
        });
      }
      return trimmed;
    }
    case 'string-array':
    case 'id-array': {
      if (!Array.isArray(raw)) {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be an array of strings.`,
        });
        return undefined;
      }
      const cleaned: string[] = [];
      for (const item of raw) {
        if (typeof item !== 'string' || !item.trim()) {
          issues.push({
            code: 'INVALID_FIELD_TYPE',
            field: field.name,
            message: `${field.name} entries must be non-empty strings.`,
          });
          continue;
        }
        cleaned.push(item.trim());
      }
      if (field.minItems !== undefined && cleaned.length < field.minItems) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} requires at least ${field.minItems} items.`,
        });
      }
      if (field.maxItems !== undefined && cleaned.length > field.maxItems) {
        issues.push({
          code: 'OUT_OF_BOUNDS',
          field: field.name,
          message: `${field.name} accepts at most ${field.maxItems} items.`,
        });
      }
      return cleaned;
    }
    case 'money': {
      if (!isRecord(raw)) {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be a money object ({ amount, currency }).`,
        });
        return undefined;
      }
      const extraKeys = Object.keys(raw).filter(k => k !== 'amount' && k !== 'currency');
      if (extraKeys.length) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: field.name,
          message: `${field.name} contains unsupported keys (${extraKeys.join(', ')}).`,
        });
      }
      const amount = typeof raw.amount === 'number' ? raw.amount : Number.NaN;
      if (!Number.isFinite(amount)) {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: `${field.name}.amount`,
          message: `${field.name}.amount must be a finite number.`,
        });
      } else {
        if (field.minimum !== undefined && amount < field.minimum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.amount`,
            message: `${field.name}.amount is below minimum ${field.minimum}.`,
          });
        if (field.maximum !== undefined && amount > field.maximum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.amount`,
            message: `${field.name}.amount exceeds maximum ${field.maximum}.`,
          });
        if (field.exclusiveMinimum !== undefined && amount <= field.exclusiveMinimum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.amount`,
            message: `${field.name}.amount must exceed ${field.exclusiveMinimum}.`,
          });
        if (field.exclusiveMaximum !== undefined && amount >= field.exclusiveMaximum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.amount`,
            message: `${field.name}.amount must be less than ${field.exclusiveMaximum}.`,
          });
      }
      const currency = typeof raw.currency === 'string' ? raw.currency.trim().toUpperCase() : '';
      if (!/^[A-Z]{3}$/.test(currency)) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: `${field.name}.currency`,
          message: `${field.name}.currency must be a 3-letter ISO currency code (e.g. USD).`,
        });
      }
      return { amount, currency };
    }
    case 'quantity': {
      if (!isRecord(raw)) {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be a quantity object ({ value, unit }).`,
        });
        return undefined;
      }
      const extraKeys = Object.keys(raw).filter(k => k !== 'value' && k !== 'unit');
      if (extraKeys.length) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: field.name,
          message: `${field.name} contains unsupported keys (${extraKeys.join(', ')}).`,
        });
      }
      const value = typeof raw.value === 'number' ? raw.value : Number.NaN;
      if (!Number.isFinite(value)) {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: `${field.name}.value`,
          message: `${field.name}.value must be a finite number.`,
        });
      } else {
        if (field.minimum !== undefined && value < field.minimum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.value`,
            message: `${field.name}.value is below minimum ${field.minimum}.`,
          });
        if (field.maximum !== undefined && value > field.maximum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.value`,
            message: `${field.name}.value exceeds maximum ${field.maximum}.`,
          });
        if (field.exclusiveMinimum !== undefined && value <= field.exclusiveMinimum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.value`,
            message: `${field.name}.value must exceed ${field.exclusiveMinimum}.`,
          });
        if (field.exclusiveMaximum !== undefined && value >= field.exclusiveMaximum)
          issues.push({
            code: 'OUT_OF_BOUNDS',
            field: `${field.name}.value`,
            message: `${field.name}.value must be less than ${field.exclusiveMaximum}.`,
          });
      }
      const unit = typeof raw.unit === 'string' ? raw.unit.trim() : '';
      if (!unit || unit.length > 32) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: `${field.name}.unit`,
          message: `${field.name}.unit must be a non-empty string (at most 32 chars).`,
        });
      }
      return { value, unit };
    }
    case 'record-ref': {
      if (!isRecord(raw)) {
        issues.push({
          code: 'INVALID_FIELD_TYPE',
          field: field.name,
          message: `${field.name} must be a record reference ({ recordId, moduleUri, modulePath }).`,
        });
        return undefined;
      }
      const allowedRefKeys = new Set(['recordId', 'moduleUri', 'modulePath', 'contextId']);
      const extraKeys = Object.keys(raw).filter(k => !allowedRefKeys.has(k));
      if (extraKeys.length) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: field.name,
          message: `${field.name} contains unsupported keys (${extraKeys.join(', ')}).`,
        });
      }
      const recordId = typeof raw.recordId === 'string' ? raw.recordId.trim() : '';
      const moduleUri = typeof raw.moduleUri === 'string' ? raw.moduleUri.trim() : '';
      const modulePath = typeof raw.modulePath === 'string' ? raw.modulePath.trim() : '';
      const contextId = typeof raw.contextId === 'string' && raw.contextId.trim() ? raw.contextId.trim() : undefined;
      if (!recordId || /\s/.test(recordId))
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: `${field.name}.recordId`,
          message: `${field.name}.recordId must be a non-empty identifier without whitespace.`,
        });
      if (!moduleUri || !isValidHttpsUrl(moduleUri))
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: `${field.name}.moduleUri`,
          message: `${field.name}.moduleUri must be a valid https:// module URI.`,
        });
      if (field.targetModule && moduleUri !== field.targetModule) {
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: `${field.name}.moduleUri`,
          message: `${field.name}.moduleUri must match target module ${field.targetModule}.`,
        });
      }
      if (!modulePath || /\s/.test(modulePath))
        issues.push({
          code: 'INVALID_FIELD_FORMAT',
          field: `${field.name}.modulePath`,
          message: `${field.name}.modulePath must be a non-empty record path.`,
        });
      return { recordId, moduleUri, modulePath, ...(contextId ? { contextId } : {}) };
    }
  }
}

function checkConditionalRules(
  rules: readonly DraftConditionalRule[] | undefined,
  normalized: Record<string, unknown>,
  issues: IngestionRowIssue[],
): void {
  for (const rule of rules ?? []) {
    if (rule.kind === 'unit_bounds') {
      const unitVal = normalized[rule.unitField];
      const numVal = normalized[rule.valueField];
      if (typeof unitVal !== 'string' || typeof numVal !== 'number') continue;
      const match = rule.cases.find(c => c.unit === unitVal);
      if (!match) continue;
      if (match.minimum !== undefined && numVal < match.minimum) {
        issues.push({
          code: 'CONDITIONAL_RULE_FAILED',
          field: rule.valueField,
          message: `${rule.valueField} (${numVal}) is below minimum ${match.minimum} for unit "${unitVal}".`,
        });
      }
      if (match.maximum !== undefined && numVal > match.maximum) {
        issues.push({
          code: 'CONDITIONAL_RULE_FAILED',
          field: rule.valueField,
          message: `${rule.valueField} (${numVal}) exceeds maximum ${match.maximum} for unit "${unitVal}".`,
        });
      }
      if (match.exclusiveMinimum !== undefined && numVal <= match.exclusiveMinimum) {
        issues.push({
          code: 'CONDITIONAL_RULE_FAILED',
          field: rule.valueField,
          message: `${rule.valueField} (${numVal}) must be greater than ${match.exclusiveMinimum} for unit "${unitVal}".`,
        });
      }
      if (match.exclusiveMaximum !== undefined && numVal >= match.exclusiveMaximum) {
        issues.push({
          code: 'CONDITIONAL_RULE_FAILED',
          field: rule.valueField,
          message: `${rule.valueField} (${numVal}) must be less than ${match.exclusiveMaximum} for unit "${unitVal}".`,
        });
      }
    } else if (rule.kind === 'require_any_of') {
      const whenMissing = rule.whenAllMissing ?? [];
      const conditionApplies = whenMissing.length === 0 || whenMissing.every(f => normalized[f] === undefined);
      if (!conditionApplies) continue;
      const hasAny = rule.fields.some(
        f => normalized[f] !== undefined && normalized[f] !== null && normalized[f] !== '',
      );
      if (!hasAny) {
        issues.push({
          code: 'CONDITIONAL_RULE_FAILED',
          field: rule.fields[0],
          message: `At least one of (${rule.fields.join(', ')}) must be provided.`,
        });
      }
    }
  }
}

const PROVENANCE_KINDS = new Set(['user-statement', 'import', 'measurement', 'derived']);
const ALLOWED_PROVENANCE_KEYS = new Set(['kind', 'uri', 'observedAt']);

/** Explicit edge adapter converting legacy provider source metadata into the closed compiler provenance contract. */
export function adaptProviderSourceObject(
  raw: Record<string, unknown>,
  nowIso: string,
): { adapted: Record<string, unknown>; isSuggestion: boolean } {
  const rawKind =
    typeof raw.kind === 'string' ? raw.kind.trim() : typeof raw.sourceKind === 'string' ? raw.sourceKind.trim() : '';
  const isSuggestion = rawKind === 'suggestion' || rawKind === 'model_generated';
  const kind = PROVENANCE_KINDS.has(rawKind) ? rawKind : isSuggestion ? 'derived' : 'import';
  const uri = typeof raw.uri === 'string' ? raw.uri.trim() : typeof raw.url === 'string' ? raw.url.trim() : '';
  const observedAt =
    typeof raw.observedAt === 'string'
      ? raw.observedAt.trim()
      : typeof raw.retrievedAt === 'string'
        ? raw.retrievedAt.trim()
        : nowIso;
  return {
    adapted: {
      ...(kind ? { kind } : {}),
      ...(uri ? { uri } : {}),
      ...(observedAt ? { observedAt } : {}),
    },
    isSuggestion,
  };
}

function normalizeProvenance(
  raw: unknown,
  provenanceMode: ModuleDraft['provenance'],
  adaptProviderSource: boolean,
  nowIso: string,
  issues: IngestionRowIssue[],
): { value?: Record<string, unknown>; sourceBacked: boolean } {
  if (raw === undefined || raw === null) {
    if (provenanceMode === 'required') {
      issues.push({
        code: 'MISSING_REQUIRED_FIELD',
        field: 'source',
        message: 'Missing required source provenance ({ kind, uri, observedAt }).',
      });
    }
    return { value: undefined, sourceBacked: false };
  }
  if (!isRecord(raw)) {
    issues.push({ code: 'INVALID_FIELD_TYPE', field: 'source', message: 'source provenance must be an object.' });
    return { value: undefined, sourceBacked: false };
  }

  let candidate = raw;
  let isSuggestion = false;
  if (adaptProviderSource) {
    const adapted = adaptProviderSourceObject(raw, nowIso);
    candidate = adapted.adapted;
    isSuggestion = adapted.isSuggestion;
  } else {
    const extraKeys = Object.keys(raw).filter(key => !ALLOWED_PROVENANCE_KEYS.has(key));
    if (extraKeys.length) {
      issues.push({
        code: 'INVALID_FIELD_FORMAT',
        field: 'source',
        message: `source provenance contains unsupported properties (${extraKeys.join(', ')}); allowed keys are kind, uri, observedAt.`,
      });
    }
  }

  const out: Record<string, unknown> = {};
  if (typeof candidate.kind !== 'string' || !PROVENANCE_KINDS.has(candidate.kind.trim())) {
    issues.push({
      code: 'INVALID_ENUM',
      field: 'source.kind',
      message: 'source.kind must be one of: user-statement, import, measurement, derived.',
    });
  } else {
    out.kind = candidate.kind.trim();
  }
  const requiresUri = out.kind !== 'user-statement';
  if (candidate.uri === undefined || candidate.uri === null || candidate.uri === '') {
    if (requiresUri) {
      issues.push({
        code: 'INVALID_FIELD_FORMAT',
        field: 'source.uri',
        message: 'source.uri must be a valid https:// URL.',
      });
    }
  } else if (typeof candidate.uri !== 'string' || !isValidHttpsUrl(candidate.uri.trim())) {
    issues.push({
      code: 'INVALID_FIELD_FORMAT',
      field: 'source.uri',
      message: 'source.uri must be a valid https:// URL.',
    });
  } else {
    out.uri = candidate.uri.trim();
  }
  if (
    typeof candidate.observedAt !== 'string' ||
    !DATETIME_OFFSET_RE.test(candidate.observedAt.trim()) ||
    Number.isNaN(Date.parse(candidate.observedAt.trim()))
  ) {
    issues.push({
      code: 'INVALID_FIELD_FORMAT',
      field: 'source.observedAt',
      message: 'source.observedAt must be a valid ISO date-time with timezone offset.',
    });
  } else {
    out.observedAt = candidate.observedAt.trim();
  }

  const complete =
    typeof out.kind === 'string' && typeof out.observedAt === 'string' && (!requiresUri || typeof out.uri === 'string');
  return {
    value: Object.keys(out).length ? out : undefined,
    sourceBacked: complete && !isSuggestion,
  };
}

/** Builds a comparable snapshot for semantic equality diffing. */
function comparableSnapshot(row: Record<string, unknown>, ignoreObservedAt = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(row)) {
    if (key === 'source' && isRecord(val)) {
      const cleanedSource = { ...val };
      if (ignoreObservedAt) delete cleanedSource.observedAt;
      if (Object.keys(cleanedSource).length > 0) out.source = cleanedSource;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function computeFieldDiffs(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  ignoreObservedAt = false,
): FieldDiff[] {
  const a = comparableSnapshot(before, ignoreObservedAt);
  const b = comparableSnapshot(after, ignoreObservedAt);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const diffs: FieldDiff[] = [];
  for (const field of keys) {
    if (canonicalJson(a[field] ?? null) !== canonicalJson(b[field] ?? null)) {
      diffs.push({ field, before: a[field], after: b[field] });
    }
  }
  return diffs;
}

function toSet(input: ReadonlySet<string> | readonly string[] | undefined): Set<string> {
  if (!input) return new Set();
  return input instanceof Set ? new Set(input) : new Set(input);
}

function matchesSourceScope(url: unknown, scope: readonly string[]): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  const normalized = url.trim();
  return scope.some(entry => normalized === entry || normalized.startsWith(entry));
}

/**
 * Deterministically normalizes, validates, cross-checks, diffs, preserves owner-local data,
 * flags stale sources, and chunks a multi-type ingestion batch for any compiled `ModuleDraft`.
 */
export function prepareModuleIngestionBatch(input: PrepareModuleIngestionInput): PreparedModuleIngestionBatch {
  const { draft, incomingByType } = input;
  const maxChunkSize = Math.max(
    1,
    Math.min(MAX_INGESTION_CHUNK_SIZE, Math.floor(input.maxChunkSize ?? MAX_INGESTION_CHUNK_SIZE)),
  );
  const ownerLocalFields = new Set([...DEFAULT_OWNER_LOCAL_FIELDS, ...(input.ownerLocalFields ?? [])]);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const snapshotId = input.snapshotId ?? `snap_${nowIso.replace(/[^0-9]/g, '').slice(0, 14)}`;

  const typeByName = new Map(draft.types.map(t => [t.name, t]));
  const unknownTypes = Object.keys(incomingByType).filter(name => !typeByName.has(name));
  const { order: layerOrder, layerOf } = computeDraftLayerOrder(draft);
  const rollbackOrder = [...layerOrder].reverse();
  const adaptProviderSource = input.adaptProviderSource === true;
  const ignoreObservedAt = input.ignoreObservedAtChanges === true;

  // Index existing stored rows by type and identityKey, AND by any referenced field value.
  const existingByTypeAndId = new Map<string, Map<string, ExistingIngestionRecord>>();
  const existingValueIndex = new Map<string, Map<string, Map<string, Record<string, unknown>>>>();
  for (const type of draft.types) {
    const idMap = new Map<string, ExistingIngestionRecord>();
    const fieldIndex = new Map<string, Map<string, Record<string, unknown>>>();
    for (const rawEntry of input.existingByType?.[type.name] ?? []) {
      const entry = normalizeExistingEntry(rawEntry);
      const idKey = buildIdentityKey(type, entry.data);
      if (idKey) idMap.set(idKey, entry);
      for (const field of type.fields) {
        const val = entry.data[field.name];
        if (typeof val === 'string' && val.trim()) {
          let valMap = fieldIndex.get(field.name);
          if (!valMap) fieldIndex.set(field.name, (valMap = new Map()));
          valMap.set(val.trim(), entry.data);
        }
      }
    }
    existingByTypeAndId.set(type.name, idMap);
    existingValueIndex.set(type.name, fieldIndex);
  }

  // Track accepted incoming rows and failed keys across layers for referential integrity & cascading blocks.
  const acceptedValueIndex = new Map<string, Map<string, Map<string, Record<string, unknown>>>>();
  const failedValueIndex = new Map<string, Map<string, Set<string>>>();
  const seenIncomingKeysByType = new Map<string, Set<string>>();

  const markFailedRow = (type: DraftType, row: Record<string, unknown> | undefined) => {
    if (!row) return;
    let fieldMap = failedValueIndex.get(type.name);
    if (!fieldMap) failedValueIndex.set(type.name, (fieldMap = new Map()));
    for (const idField of type.identity) {
      const val = row[idField];
      if (typeof val === 'string' && val.trim()) {
        let set = fieldMap.get(idField);
        if (!set) fieldMap.set(idField, (set = new Set()));
        set.add(val.trim());
      }
    }
  };

  // Seed externally-reported failed parent keys (e.g., from an earlier failed layer write).
  for (const type of draft.types) {
    const externalFailed = toSet(input.failedKeysByType?.[type.name]);
    if (!externalFailed.size) continue;
    let fieldMap = failedValueIndex.get(type.name);
    if (!fieldMap) failedValueIndex.set(type.name, (fieldMap = new Map()));
    for (const idField of type.identity) {
      let set = fieldMap.get(idField);
      if (!set) fieldMap.set(idField, (set = new Set()));
      for (const key of externalFailed) {
        set.add(key);
        const match = key.split('\u001f').find(part => part.startsWith(`${idField}=`));
        if (match) set.add(match.slice(idField.length + 1));
      }
    }
  }

  const rowsByType: Record<string, EvaluatedIngestionRow[]> = {};
  const counts: Record<IngestionRowStatus, number> & { stale: number; deduplicated: number } = {
    new: 0,
    changed: 0,
    unchanged: 0,
    unlinked: 0,
    rejected: 0,
    stale: 0,
    deduplicated: 0,
  };

  for (const typeName of layerOrder) {
    const type = typeByName.get(typeName)!;
    const layer = layerOf.get(typeName) ?? 0;
    const incomingRows = incomingByType[typeName] ?? [];
    const completedKeys = toSet(input.completedKeysByType?.[typeName]);
    const externallyFailedKeys = toSet(input.failedKeysByType?.[typeName]);
    const existingMap = existingByTypeAndId.get(typeName) ?? new Map<string, ExistingIngestionRecord>();
    const evaluated: EvaluatedIngestionRow[] = [];
    const seenKeys = new Set<string>();
    seenIncomingKeysByType.set(typeName, seenKeys);

    // Phase 1: Normalize and validate individual rows within this type.
    const normalizedCandidates: Array<{
      index: number;
      raw: Record<string, unknown>;
      normalized?: Record<string, unknown>;
      identityKey?: string;
      sourceBacked: boolean;
      issues: IngestionRowIssue[];
    }> = [];

    for (let index = 0; index < incomingRows.length; index++) {
      const raw = incomingRows[index];
      const issues: IngestionRowIssue[] = [];
      if (!isRecord(raw)) {
        issues.push({ code: 'INVALID_ROW', message: 'Row must be a JSON object.' });
        normalizedCandidates.push({ index, raw: {}, sourceBacked: false, issues });
        continue;
      }

      const normalized: Record<string, unknown> = {};
      const requiredNames = new Set([...type.identity, ...type.fields.filter(f => f.required).map(f => f.name)]);

      for (const field of type.fields) {
        const val = raw[field.name];
        if (val === undefined || val === null) {
          if (requiredNames.has(field.name)) {
            issues.push({
              code: 'MISSING_REQUIRED_FIELD',
              field: field.name,
              message: `Missing required field "${field.name}".`,
            });
          }
          continue;
        }
        const cleaned = normalizeScalarField(field, val, issues);
        if (cleaned !== undefined) normalized[field.name] = cleaned;
      }

      // Preserve provenance using the compiler's closed { kind, uri, observedAt } contract.
      const prov = normalizeProvenance(raw.source, draft.provenance, adaptProviderSource, nowIso, issues);
      if (prov.value) normalized.source = prov.value;

      // Only preserve declared owner-local fields so normalized records never violate additionalProperties: false.
      const declaredFieldNames = new Set(type.fields.map(f => f.name));
      for (const localKey of ownerLocalFields) {
        if (declaredFieldNames.has(localKey) && raw[localKey] !== undefined && normalized[localKey] === undefined) {
          normalized[localKey] = raw[localKey];
        }
      }

      // Enforce conditional draft rules (unit_bounds, require_any_of).
      checkConditionalRules(type.rules, normalized, issues);

      // Enforce leaderboard cohort invariant: rank cannot exceed known cohortSize.
      if (
        typeof normalized.rank === 'number' &&
        typeof normalized.cohortSize === 'number' &&
        normalized.rank > normalized.cohortSize
      ) {
        issues.push({
          code: 'RANK_EXCEEDS_COHORT',
          field: 'rank',
          message: `Rank (${normalized.rank}) cannot exceed cohortSize (${normalized.cohortSize}).`,
        });
      }

      const identityKey = buildIdentityKey(type, normalized);
      if (!identityKey) {
        issues.push({
          code: 'MISSING_REQUIRED_FIELD',
          field: type.identity[0],
          message: `Incomplete identity key (${type.identity.join(', ')}).`,
        });
      }

      normalizedCandidates.push({
        index,
        raw,
        normalized,
        identityKey,
        sourceBacked: prov.sourceBacked,
        issues,
      });
    }

    // Phase 2: Detect duplicate identity keys within this batch (deduplicate identical, reject conflicting!).
    const byIdentity = new Map<string, typeof normalizedCandidates>();
    for (const item of normalizedCandidates) {
      if (!item.identityKey) continue;
      const list = byIdentity.get(item.identityKey) ?? [];
      list.push(item);
      byIdentity.set(item.identityKey, list);
    }

    const skipDuplicateIndices = new Set<number>();
    for (const [idKey, group] of byIdentity.entries()) {
      if (group.length <= 1) continue;
      const canonicalSnapshots = group.map(item =>
        canonicalJson(comparableSnapshot(item.normalized ?? {}, ignoreObservedAt)),
      );
      const allEqual = canonicalSnapshots.every(snap => snap === canonicalSnapshots[0]);
      if (allEqual) {
        for (let i = 1; i < group.length; i++) {
          skipDuplicateIndices.add(group[i].index);
          counts.deduplicated += 1;
        }
      } else {
        for (const item of group) {
          item.issues.push({
            code: 'CONFLICTING_DUPLICATE_ID',
            field: type.identity[0],
            message: `Conflicting duplicate rows in the same batch for identity "${idKey}".`,
          });
        }
      }
    }

    // Phase 3: Cross-layer referential integrity, order-independent same-type self-references,
    // cascading failure blocks, and existing-row diffing.
    let acceptedFieldMap = acceptedValueIndex.get(typeName);
    if (!acceptedFieldMap) acceptedValueIndex.set(typeName, (acceptedFieldMap = new Map()));
    const declaredFieldNames = new Set(type.fields.map(f => f.name));
    const selfRefFields = type.fields.filter(f => f.references && f.references.type === typeName);

    const tentative = new Map<number, (typeof normalizedCandidates)[number]>();
    const evaluatedByIndex = new Map<number, EvaluatedIngestionRow>();

    // Phase 3a: Validate non-self references and cross-parent links first.
    for (const item of normalizedCandidates) {
      if (skipDuplicateIndices.has(item.index)) continue;

      if (item.issues.length > 0 || !item.normalized || !item.identityKey) {
        markFailedRow(type, item.normalized ?? item.raw);
        evaluatedByIndex.set(item.index, {
          type: typeName,
          layer,
          index: item.index,
          identityKey: item.identityKey,
          ...(item.identityKey ? { rowKey: `${typeName}:${item.identityKey}` } : {}),
          status: 'rejected',
          sourceBacked: item.sourceBacked,
          normalized: item.normalized,
          issues: item.issues,
        });
        counts.rejected += 1;
        continue;
      }

      if (externallyFailedKeys.has(item.identityKey)) {
        markFailedRow(type, item.normalized);
        evaluatedByIndex.set(item.index, {
          type: typeName,
          layer,
          index: item.index,
          identityKey: item.identityKey,
          rowKey: `${typeName}:${item.identityKey}`,
          status: 'rejected',
          sourceBacked: item.sourceBacked,
          normalized: item.normalized,
          issues: [
            { code: 'BLOCKED_BY_FAILED_DEPENDENCY', message: 'Row was dismissed or failed in an earlier step.' },
          ],
        });
        counts.rejected += 1;
        continue;
      }

      const refIssues: IngestionRowIssue[] = [];
      const resolvedTargets = new Map<string, Record<string, unknown>>();

      for (const field of type.fields) {
        if (!field.references || field.references.type === typeName) continue;
        const val = item.normalized[field.name];
        if (val === undefined) continue;
        const targetType = field.references.type;
        const targetField = field.references.field;
        const values = Array.isArray(val) ? val.map(String) : [String(val)];

        for (const refVal of values) {
          const failedTargets = failedValueIndex.get(targetType)?.get(targetField);
          const acceptedTarget = acceptedValueIndex.get(targetType)?.get(targetField)?.get(refVal);
          const existingTarget = existingValueIndex.get(targetType)?.get(targetField)?.get(refVal);

          if (failedTargets?.has(refVal) && !acceptedTarget) {
            refIssues.push({
              code: 'BLOCKED_BY_FAILED_DEPENDENCY',
              field: field.name,
              message: `Blocked because referenced ${targetType}.${targetField} in "${field.name}" failed in this batch.`,
            });
            continue;
          }
          const resolved = acceptedTarget ?? existingTarget;
          if (!resolved) {
            refIssues.push({
              code: 'DANGLING_REFERENCE',
              field: field.name,
              message: `Referenced ${targetType}.${targetField} in "${field.name}" does not exist in stored records or this batch.`,
            });
            continue;
          }
          if (!Array.isArray(val)) resolvedTargets.set(field.name, resolved);
        }
      }

      // Cross-parent integrity check (e.g., benchmark.artifactId must belong to benchmark.releaseId).
      if (refIssues.length === 0) {
        for (const fieldA of type.fields) {
          if (!fieldA.references || fieldA.references.type === typeName || fieldA.kind === 'id-array') continue;
          const targetRowA = resolvedTargets.get(fieldA.name);
          const targetTypeA = typeByName.get(fieldA.references.type);
          if (!targetRowA || !targetTypeA) continue;
          for (const parentRefOfA of targetTypeA.fields) {
            if (!parentRefOfA.references || parentRefOfA.kind === 'id-array') continue;
            const directAncestorField = type.fields.find(
              f =>
                f.references &&
                f.references.type === parentRefOfA.references!.type &&
                f.references.field === parentRefOfA.references!.field,
            );
            if (!directAncestorField) continue;
            const ourAncestorVal = item.normalized[directAncestorField.name];
            const midAncestorVal = targetRowA[parentRefOfA.name];
            if (
              ourAncestorVal !== undefined &&
              midAncestorVal !== undefined &&
              String(ourAncestorVal) !== String(midAncestorVal)
            ) {
              refIssues.push({
                code: 'CROSS_PARENT_MISMATCH',
                field: fieldA.name,
                message: `Selected "${fieldA.name}" belongs to a different "${parentRefOfA.name}" than declared on this record.`,
              });
            }
          }
        }
      }

      if (refIssues.length > 0) {
        markFailedRow(type, item.normalized);
        const isDanglingOrBlocked = refIssues.every(
          i => i.code === 'DANGLING_REFERENCE' || i.code === 'BLOCKED_BY_FAILED_DEPENDENCY',
        );
        const status: IngestionRowStatus = isDanglingOrBlocked ? 'unlinked' : 'rejected';
        evaluatedByIndex.set(item.index, {
          type: typeName,
          layer,
          index: item.index,
          identityKey: item.identityKey,
          rowKey: `${typeName}:${item.identityKey}`,
          status,
          sourceBacked: item.sourceBacked,
          normalized: item.normalized,
          issues: refIssues,
        });
        counts[status] += 1;
        continue;
      }

      tentative.set(item.index, item);
    }

    // Phase 3b: Order-independent fixed-point resolution for same-type self-references
    // (e.g., derived release placed before its base release in the same batch).
    if (selfRefFields.length > 0 && tentative.size > 0) {
      let changed = true;
      while (changed) {
        changed = false;
        const liveSelfValues = new Map<string, Set<string>>();
        for (const item of tentative.values()) {
          if (item.identityKey && completedKeys.has(item.identityKey) && input.existingByType !== undefined) continue;
          for (const field of type.fields) {
            const val = item.normalized?.[field.name];
            if (typeof val === 'string' && val.trim()) {
              let set = liveSelfValues.get(field.name);
              if (!set) liveSelfValues.set(field.name, (set = new Set()));
              set.add(val.trim());
            }
          }
        }
        for (const [idx, item] of [...tentative.entries()]) {
          if (item.identityKey && completedKeys.has(item.identityKey)) continue;
          const selfIssues: IngestionRowIssue[] = [];
          for (const field of selfRefFields) {
            const val = item.normalized![field.name];
            if (val === undefined) continue;
            const targetField = field.references!.field;
            const values = Array.isArray(val) ? val.map(String) : [String(val)];
            const selfIdVal =
              typeof item.normalized![targetField] === 'string'
                ? String(item.normalized![targetField]).trim()
                : undefined;
            for (const refVal of values) {
              if (selfIdVal && refVal === selfIdVal) {
                selfIssues.push({
                  code: 'DANGLING_REFERENCE',
                  field: field.name,
                  message: `Field "${field.name}" cannot reference the same record.`,
                });
                continue;
              }
              const inTentative = liveSelfValues.get(targetField)?.has(refVal) ?? false;
              const inExisting = existingValueIndex.get(typeName)?.get(targetField)?.has(refVal) ?? false;
              const inFailed = failedValueIndex.get(typeName)?.get(targetField)?.has(refVal) ?? false;
              if (inFailed && !inTentative && !inExisting) {
                selfIssues.push({
                  code: 'BLOCKED_BY_FAILED_DEPENDENCY',
                  field: field.name,
                  message: `Blocked because referenced ${typeName}.${targetField} in "${field.name}" failed in this batch.`,
                });
              } else if (!inTentative && !inExisting) {
                selfIssues.push({
                  code: 'DANGLING_REFERENCE',
                  field: field.name,
                  message: `Referenced ${typeName}.${targetField} in "${field.name}" does not exist in stored records or this batch.`,
                });
              }
            }
          }
          if (selfIssues.length > 0) {
            tentative.delete(idx);
            markFailedRow(type, item.normalized);
            evaluatedByIndex.set(idx, {
              type: typeName,
              layer,
              index: idx,
              identityKey: item.identityKey,
              rowKey: `${typeName}:${item.identityKey}`,
              status: 'unlinked',
              sourceBacked: item.sourceBacked,
              normalized: item.normalized,
              issues: selfIssues,
            });
            counts.unlinked += 1;
            changed = true;
          }
        }
      }
    }

    // Phase 3c: Register surviving tentative rows and classify against existing records.
    for (const item of normalizedCandidates) {
      if (skipDuplicateIndices.has(item.index)) continue;
      if (evaluatedByIndex.has(item.index)) {
        evaluated.push(evaluatedByIndex.get(item.index)!);
        continue;
      }
      if (!tentative.has(item.index) || !item.normalized || !item.identityKey) continue;

      seenKeys.add(item.identityKey);

      if (completedKeys.has(item.identityKey)) {
        // When live existing records were supplied, only index the verified live record's fields
        // (never a pre-edit staged identity that was renamed during review!).
        const liveRow = input.existingByType !== undefined ? existingMap.get(item.identityKey)?.data : item.normalized;
        if (liveRow) {
          for (const field of type.fields) {
            const val = liveRow[field.name];
            if (typeof val === 'string' && val.trim()) {
              let valMap = acceptedFieldMap.get(field.name);
              if (!valMap) acceptedFieldMap.set(field.name, (valMap = new Map()));
              valMap.set(val.trim(), liveRow);
            }
          }
        }
        evaluated.push({
          type: typeName,
          layer,
          index: item.index,
          identityKey: item.identityKey,
          rowKey: `${typeName}:${item.identityKey}`,
          status: 'unchanged',
          sourceBacked: item.sourceBacked,
          normalized: liveRow ?? item.normalized,
          issues: [],
        });
        counts.unchanged += 1;
        continue;
      }

      for (const field of type.fields) {
        const val = item.normalized[field.name];
        if (typeof val === 'string' && val.trim()) {
          let valMap = acceptedFieldMap.get(field.name);
          if (!valMap) acceptedFieldMap.set(field.name, (valMap = new Map()));
          valMap.set(val.trim(), item.normalized);
        }
      }

      const existing = existingMap.get(item.identityKey);
      if (!existing) {
        evaluated.push({
          type: typeName,
          layer,
          index: item.index,
          identityKey: item.identityKey,
          rowKey: `${typeName}:${item.identityKey}`,
          status: 'new',
          sourceBacked: item.sourceBacked,
          normalized: item.normalized,
          issues: [],
        });
        counts.new += 1;
        continue;
      }

      // Preserve declared owner-local fields from existing stored record so provider refresh never erases them.
      const merged: Record<string, unknown> = { ...item.normalized };
      for (const localKey of ownerLocalFields) {
        if (
          declaredFieldNames.has(localKey) &&
          existing.data[localKey] !== undefined &&
          item.raw[localKey] === undefined
        ) {
          merged[localKey] = existing.data[localKey];
        }
      }

      const diffs = computeFieldDiffs(existing.data, merged, ignoreObservedAt);
      if (diffs.length === 0) {
        evaluated.push({
          type: typeName,
          layer,
          index: item.index,
          identityKey: item.identityKey,
          rowKey: `${typeName}:${item.identityKey}`,
          status: 'unchanged',
          sourceBacked: item.sourceBacked,
          normalized: merged,
          existingRecordId: existing.recordId,
          existingUpdatedAt: existing.updatedAt,
          issues: [],
        });
        counts.unchanged += 1;
      } else {
        evaluated.push({
          type: typeName,
          layer,
          index: item.index,
          identityKey: item.identityKey,
          rowKey: `${typeName}:${item.identityKey}`,
          status: 'changed',
          sourceBacked: item.sourceBacked,
          normalized: merged,
          existingRecordId: existing.recordId,
          existingUpdatedAt: existing.updatedAt,
          fieldDiffs: diffs,
          conflictCheckRequired: true,
          issues: [],
        });
        counts.changed += 1;
      }
    }

    rowsByType[typeName] = evaluated;
  }

  // Phase 4: Stale-source preservation — report stale source notices separately without mutating closed schemas or deleting rows.
  const staleRecords: StaleRecordNotice[] = [];
  if (input.activeSourceScope && input.activeSourceScope.length > 0) {
    for (const typeName of layerOrder) {
      const existingMap = existingByTypeAndId.get(typeName) ?? new Map<string, ExistingIngestionRecord>();
      const seenKeys = seenIncomingKeysByType.get(typeName) ?? new Set<string>();
      for (const [identityKey, existing] of existingMap.entries()) {
        if (seenKeys.has(identityKey)) continue;
        const sourceObj = isRecord(existing.data.source) ? existing.data.source : undefined;
        const sourceUri =
          typeof sourceObj?.uri === 'string'
            ? sourceObj.uri
            : typeof sourceObj?.url === 'string'
              ? sourceObj.url
              : undefined;
        if (!matchesSourceScope(sourceUri, input.activeSourceScope)) continue;
        staleRecords.push({
          type: typeName,
          identityKey,
          recordId: existing.recordId,
          sourceUri,
          staleDetectedAt: nowIso,
          reason: 'Disappeared from refreshed source; preserved privately and flagged stale in refresh metadata.',
          preservedData: structuredClone(existing.data),
        });
      }
    }
    counts.stale = staleRecords.length;
  }

  // Phase 5: Emit stable, non-renumbering dependency-layer chunks (<= maxChunkSize, max 50).
  // Partition over ALL evaluated rows (preserving rejected/unlinked slots in their original
  // positions) so dismissing row 0 of 51 never shifts row 51 into chunk 0!
  const chunks: IngestionChunk[] = [];
  for (const typeName of layerOrder) {
    const layer = layerOf.get(typeName) ?? 0;
    const allOrdered = rowsByType[typeName] ?? [];
    for (let offset = 0, chunkIndex = 0; offset < allOrdered.length; offset += maxChunkSize, chunkIndex += 1) {
      const slice = allOrdered.slice(offset, offset + maxChunkSize);
      const pendingWritable = slice.filter(row => row.status === 'new' || row.status === 'changed');
      if (!pendingWritable.length) continue;
      chunks.push({
        chunkId: `${snapshotId}:${typeName}:${chunkIndex}`,
        layer,
        type: typeName,
        chunkIndex,
        rows: pendingWritable,
      });
    }
  }

  const unresolvedKeys = layerOrder.flatMap(typeName =>
    (rowsByType[typeName] ?? [])
      .filter(r => r.status === 'new' || r.status === 'changed' || r.status === 'unlinked')
      .map(r => `${typeName}:${r.identityKey ?? `idx:${r.index}`}`),
  );

  return {
    layerOrder,
    rollbackOrder,
    unknownTypes,
    rowsByType,
    chunks,
    staleRecords,
    deduplicatedCount: counts.deduplicated,
    counts,
    checkpoint: {
      snapshotId,
      ...(input.activeSourceScope?.length ? { sourceScope: [...input.activeSourceScope] } : {}),
      layerOrder,
      rollbackOrder,
      counts,
      unresolvedKeys,
    },
  };
}

// ---------------------------------------------------------------------------
// Trustworthy like-with-like comparison engine (non-mutating derived view)
// ---------------------------------------------------------------------------

export interface ModelCatalogRecords {
  releases: ReadonlyArray<Record<string, unknown>>;
  artifacts: ReadonlyArray<Record<string, unknown>>;
  benchmarks: ReadonlyArray<Record<string, unknown>>;
  runtimes: ReadonlyArray<Record<string, unknown>>;
  rankings: ReadonlyArray<Record<string, unknown>>;
}

export interface ModelComparisonFilter {
  /** Select a specific artifact per release (map of releaseId -> artifactId). */
  selectedArtifactByRelease?: Readonly<Record<string, string>>;
  /** Optional artifact format/quantization filter. */
  artifactFormat?: string;
  /** Optional device / hardware filters. */
  device?: string;
  accelerator?: string;
  maxDeviceMemoryGiB?: number;
  evidence?: ReadonlyArray<'measured' | 'estimated' | 'recommended'>;
  /** Optional benchmark suite filter (still strictly partitioned by exact protocol!). */
  suite?: string;
  /** Optional leaderboard filters. */
  board?: string;
  category?: string;
  asOf?: string;
}

export interface BenchmarkProtocolGroup {
  protocolKey: string;
  suite: string;
  suiteVersion: string;
  split: string;
  protocol: string;
  metric: string;
  unit: string;
  direction: 'higher' | 'lower';
  evaluator: string;
  /** Artifact-matched benchmark entries (or all entries when no artifact filter is active). */
  entries: Array<{
    resultId?: string;
    releaseId: string;
    releaseName: string;
    artifactId?: string;
    artifactScope: 'artifact' | 'release';
    score: number;
    observedAt?: string;
    evaluator: string;
    reportKind?: string;
    sourceUrl?: string;
    stale?: boolean;
  }>;
  /** Release-level benchmark results (no artifactId) kept separate when a release has an explicit artifact selection. */
  releaseOnlyEntries: Array<{
    resultId?: string;
    releaseId: string;
    releaseName: string;
    score: number;
    observedAt?: string;
    evaluator: string;
    reportKind?: string;
    sourceUrl?: string;
    stale?: boolean;
  }>;
  missingReleaseIds: string[];
  missingCount: number;
}

export interface RuntimeComparisonRow {
  runId?: string;
  releaseId: string;
  releaseName: string;
  artifactId: string;
  artifactLabel: string;
  device: string;
  accelerator?: string;
  engine?: string;
  engineVersion?: string;
  deviceCount?: number;
  contextTokens?: number;
  batchSize?: number;
  evidence: 'measured' | 'estimated' | 'recommended' | 'unknown';
  /** Effective DEVICE/GPU memory in GiB (strictly excludes host/system RAM). */
  effectiveDeviceMemoryGiB?: number;
  /** Back-compat alias equal to effectiveDeviceMemoryGiB (never populated from host RAM). */
  effectiveMemoryGiB?: number;
  peakDeviceMemoryGiB?: number;
  deviceMemoryGiB?: number;
  peakSystemMemoryGiB?: number;
  systemMemoryGiB?: number;
  minMemoryGiB?: number;
  recommendedMemoryGiB?: number;
  peakMemoryGiB?: number;
  memoryBasis: 'measured_peak_device' | 'device_capacity' | 'recommended_device' | 'host_only' | 'none';
  prefillTokPerSec?: number;
  decodeTokPerSec?: number;
  observedAt?: string;
  sourceUrl?: string;
  stale?: boolean;
  memoryStatus: 'qualifying' | 'over_budget' | 'insufficient_data';
}

export interface RankingSnapshotGroup {
  snapshotKey: string;
  board: string;
  category: string;
  asOf: string;
  entries: Array<{
    releaseId: string;
    releaseName: string;
    rank: number;
    cohortSize?: number;
    score?: number;
    sourceUrl?: string;
    stale?: boolean;
  }>;
}

export interface GroupedReleaseView {
  releaseId: string;
  name: string;
  publisher?: string;
  license?: string;
  parametersB?: number;
  contextTokens?: number;
  artifacts: Array<{
    artifactId: string;
    format?: string;
    quantization?: string;
    sizeGiB?: number;
    selected: boolean;
  }>;
  selectedArtifactId?: string;
  sourceUrl?: string;
  stale?: boolean;
}

export interface ModelComparisonView {
  releases: GroupedReleaseView[];
  /** Strictly grouped by exact (suite, suiteVersion, split, protocol, metric, unit, direction, evaluator). */
  benchmarkProtocols: BenchmarkProtocolGroup[];
  /** Runtime comparison with explicit "Insufficient data" group for unknown device memory. */
  runtimes: {
    maxDeviceMemoryGiB?: number;
    qualifying: RuntimeComparisonRow[];
    overBudget: RuntimeComparisonRow[];
    insufficientData: RuntimeComparisonRow[];
    insufficientDataLabel: 'Insufficient data';
    excludedIncompleteCount: number;
  };
  /** Dated ranking snapshots kept distinct per (board, category, asOf). */
  rankingSnapshots: RankingSnapshotGroup[];
}

function asStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sourceMeta(row: Record<string, unknown>): { sourceUrl?: string; sourceObservedAt?: string; stale?: boolean } {
  if (!isRecord(row.source)) return {};
  const uri =
    typeof row.source.uri === 'string'
      ? row.source.uri
      : typeof row.source.url === 'string'
        ? row.source.url
        : undefined;
  return {
    ...(uri ? { sourceUrl: uri } : {}),
    ...(typeof row.source.observedAt === 'string' ? { sourceObservedAt: row.source.observedAt } : {}),
    ...(row.source.stale === true ? { stale: true } : {}),
  };
}

/**
 * Builds a deterministic, non-mutating comparison view over model catalog records.
 * - Never averages or blends incompatible benchmark protocols/versions/units.
 * - Never treats missing benchmark scores as zero; reports missing releases explicitly.
 * - Never fabricates device memory; isolates unknown memory into the `"Insufficient data"` group.
 * - Keeps estimated vs measured vs recommended runs explicitly labeled.
 * - Changing `maxDeviceMemoryGiB` dynamically recomputes qualifying rows without altering stored records.
 */
export function compareModelCatalog(
  records: ModelCatalogRecords,
  filter: ModelComparisonFilter = {},
): ModelComparisonView {
  const releaseById = new Map<string, Record<string, unknown>>();
  for (const rel of records.releases) {
    const id = asStr(rel.releaseId);
    if (id) releaseById.set(id, rel);
  }

  const artifactsByRelease = new Map<string, Record<string, unknown>[]>();
  const allArtifactById = new Map<string, Record<string, unknown>>();
  const artifactById = new Map<string, Record<string, unknown>>();
  for (const art of records.artifacts) {
    const artId = asStr(art.artifactId);
    const relId = asStr(art.releaseId);
    if (!artId || !relId || !releaseById.has(relId)) continue;
    allArtifactById.set(artId, art);
    if (filter.artifactFormat && asStr(art.format)?.toLowerCase() !== filter.artifactFormat.toLowerCase()) continue;
    artifactById.set(artId, art);
    const list = artifactsByRelease.get(relId) ?? [];
    list.push(art);
    artifactsByRelease.set(relId, list);
  }

  const selectedArtifactByRelease = new Map<string, string>();
  const releases: GroupedReleaseView[] = [];
  for (const [releaseId, rel] of releaseById.entries()) {
    const arts = artifactsByRelease.get(releaseId) ?? [];
    const requestedArt = filter.selectedArtifactByRelease?.[releaseId];
    const selectedId =
      requestedArt && arts.some(a => asStr(a.artifactId) === requestedArt) ? requestedArt : asStr(arts[0]?.artifactId);
    if (selectedId) selectedArtifactByRelease.set(releaseId, selectedId);

    const meta = sourceMeta(rel);
    releases.push({
      releaseId,
      name: asStr(rel.name) ?? releaseId,
      publisher: asStr(rel.publisher),
      license: asStr(rel.license),
      parametersB:
        asNum(rel.parametersB) ??
        (asNum(rel.parameters) !== undefined ? Number((asNum(rel.parameters)! / 1e9).toFixed(3)) : undefined),
      contextTokens: asNum(rel.contextTokens),
      artifacts: arts.map(a => {
        const artifactId = asStr(a.artifactId)!;
        const sizeBytes = asNum(a.sizeBytes);
        return {
          artifactId,
          format: asStr(a.format),
          quantization: asStr(a.quantization) ?? asStr(a.precision),
          sizeGiB:
            asNum(a.sizeGiB) ?? (sizeBytes !== undefined ? Number((sizeBytes / 1024 ** 3).toFixed(2)) : undefined),
          selected: artifactId === selectedId,
        };
      }),
      selectedArtifactId: selectedId,
      ...meta,
    });
  }
  releases.sort((a, b) => a.name.localeCompare(b.name) || a.releaseId.localeCompare(b.releaseId));
  const allReleaseIds = releases.map(r => r.releaseId);

  // 1. Like-with-like benchmark protocol grouping.
  // Strict key includes evaluator (never collapsed into reportKind), filters artifact-specific
  // results by selected artifact, and keeps release-only benchmarks clearly separated.
  const protocolGroups = new Map<string, BenchmarkProtocolGroup>();
  for (const bench of records.benchmarks) {
    const releaseId = asStr(bench.releaseId);
    if (!releaseId || !releaseById.has(releaseId)) continue;
    const score = asNum(bench.score);
    if (score === undefined) continue;
    const suite = asStr(bench.suite);
    if (!suite) continue;
    if (filter.suite && suite.toLowerCase() !== filter.suite.toLowerCase()) continue;

    const benchArtifactId = asStr(bench.artifactId);
    if (benchArtifactId) {
      // Exclude benchmarks tied to an artifact filtered out by artifactFormat or belonging to another release.
      if (filter.artifactFormat && !artifactById.has(benchArtifactId)) continue;
      const knownArt = allArtifactById.get(benchArtifactId);
      if (knownArt && asStr(knownArt.releaseId) !== releaseId) continue;
    }
    const explicitSelectedArtifact = filter.selectedArtifactByRelease?.[releaseId];
    // When an explicit artifact is selected for this release, exclude scores tied to a different artifact!
    if (explicitSelectedArtifact && benchArtifactId && benchArtifactId !== explicitSelectedArtifact) {
      continue;
    }

    const suiteVersion = asStr(bench.suiteVersion) ?? 'unspecified';
    const split = asStr(bench.split) ?? 'default';
    const protocol = asStr(bench.protocol) ?? 'unspecified';
    const metric = asStr(bench.metric) ?? 'score';
    const unit = asStr(bench.unit) ?? 'score';
    const direction: 'higher' | 'lower' = bench.direction === 'lower' ? 'lower' : 'higher';
    const evaluator = asStr(bench.evaluator) ?? 'unspecified';
    const reportKind = asStr(bench.reportKind);

    // Strict like-with-like key: never mix versions, splits, protocols, metrics, units, directions, or evaluators.
    const protocolKey = [suite, suiteVersion, split, protocol, metric, unit, direction, evaluator].join('|');
    let group = protocolGroups.get(protocolKey);
    if (!group) {
      group = {
        protocolKey,
        suite,
        suiteVersion,
        split,
        protocol,
        metric,
        unit,
        direction,
        evaluator,
        entries: [],
        releaseOnlyEntries: [],
        missingReleaseIds: [],
        missingCount: 0,
      };
      protocolGroups.set(protocolKey, group);
    }

    const meta = sourceMeta(bench);
    const resultId = asStr(bench.resultId);
    const entryBase = {
      ...(resultId ? { resultId } : {}),
      releaseId,
      releaseName: asStr(releaseById.get(releaseId)?.name) ?? releaseId,
      score,
      observedAt: asStr(bench.observedAt) ?? asStr(bench.evaluatedOn) ?? asStr(bench.asOf),
      evaluator,
      ...(reportKind ? { reportKind } : {}),
      ...meta,
    };

    if (explicitSelectedArtifact && !benchArtifactId) {
      // Keep release-level benchmarks separate from artifact-specific benchmarks when an artifact is selected.
      group.releaseOnlyEntries.push(entryBase);
    } else {
      group.entries.push({
        ...entryBase,
        ...(benchArtifactId ? { artifactId: benchArtifactId } : {}),
        artifactScope: benchArtifactId ? 'artifact' : 'release',
      });
    }
  }

  const benchmarkProtocols: BenchmarkProtocolGroup[] = [];
  for (const group of protocolGroups.values()) {
    const sortEntries = <T extends { score: number }>(list: T[]) =>
      list.sort((a, b) => (group.direction === 'lower' ? a.score - b.score : b.score - a.score));
    sortEntries(group.entries);
    sortEntries(group.releaseOnlyEntries);
    const present = new Set(group.entries.map(e => e.releaseId));
    group.missingReleaseIds = allReleaseIds.filter(id => !present.has(id));
    group.missingCount = group.missingReleaseIds.length;
    benchmarkProtocols.push(group);
  }
  benchmarkProtocols.sort((a, b) => a.protocolKey.localeCompare(b.protocolKey));

  // 2. Runtime comparison: keep device/GPU memory, host RAM, measured peak, and recommendations
  // strictly separated. Host-only RAM NEVER satisfies a device memory budget!
  const qualifying: RuntimeComparisonRow[] = [];
  const overBudget: RuntimeComparisonRow[] = [];
  const insufficientData: RuntimeComparisonRow[] = [];
  let excludedIncompleteCount = 0;

  for (const rt of records.runtimes) {
    const artifactId = asStr(rt.artifactId);
    if (!artifactId) continue;
    const artifact = artifactById.get(artifactId);
    const artifactReleaseId = artifact ? asStr(artifact.releaseId) : undefined;
    const explicitReleaseId = asStr(rt.releaseId);
    const releaseId = explicitReleaseId ?? artifactReleaseId;
    if (!releaseId || !releaseById.has(releaseId)) continue;
    if (!artifact || artifactReleaseId !== releaseId) continue;

    const explicitArt = filter.selectedArtifactByRelease?.[releaseId];
    if (explicitArt && artifactId !== explicitArt) continue;

    const device = asStr(rt.device) ?? 'Unknown device';
    const engine = asStr(rt.engine);
    const engineVersion = asStr(rt.engineVersion);
    const accelerator = asStr(rt.accelerator) ?? engine;
    if (filter.device && !device.toLowerCase().includes(filter.device.toLowerCase())) continue;
    if (filter.accelerator && !(accelerator ?? '').toLowerCase().includes(filter.accelerator.toLowerCase())) continue;

    const rawEvidence = asStr(rt.evidence) ?? asStr(rt.kind);
    const evidence: RuntimeComparisonRow['evidence'] =
      rawEvidence === 'measured' || rawEvidence === 'estimated' || rawEvidence === 'recommended'
        ? rawEvidence
        : 'unknown';
    if (filter.evidence?.length && (evidence === 'unknown' || !filter.evidence.includes(evidence))) continue;

    // Separate device/GPU memory from host/system RAM!
    const peakDeviceMemoryGiB = asNum(rt.peakDeviceMemoryGiB) ?? asNum(rt.peakMemoryGiB);
    const deviceMemoryGiB = asNum(rt.deviceMemoryGiB);
    const recommendedMemoryGiB = asNum(rt.recommendedMemoryGiB);
    const minMemoryGiB = asNum(rt.minMemoryGiB);
    const peakSystemMemoryGiB = asNum(rt.peakSystemMemoryGiB);
    const systemMemoryGiB = asNum(rt.systemMemoryGiB);
    const prefillTokPerSec = asNum(rt.prefillTokPerSec) ?? asNum(rt.prefillTokensPerSecond);
    const decodeTokPerSec = asNum(rt.decodeTokPerSec) ?? asNum(rt.decodeTokensPerSecond);
    const timeToFirstTokenMs = asNum(rt.timeToFirstTokenMs);

    const hasQuantity =
      peakDeviceMemoryGiB !== undefined ||
      deviceMemoryGiB !== undefined ||
      recommendedMemoryGiB !== undefined ||
      minMemoryGiB !== undefined ||
      peakSystemMemoryGiB !== undefined ||
      systemMemoryGiB !== undefined ||
      prefillTokPerSec !== undefined ||
      decodeTokPerSec !== undefined ||
      timeToFirstTokenMs !== undefined;
    if (!hasQuantity) {
      excludedIncompleteCount += 1;
      continue;
    }

    // ONLY device memory metrics qualify against maxDeviceMemoryGiB (NEVER host system RAM!).
    const effectiveDeviceMemoryGiB = peakDeviceMemoryGiB ?? deviceMemoryGiB ?? recommendedMemoryGiB ?? minMemoryGiB;
    const memoryBasis: RuntimeComparisonRow['memoryBasis'] =
      peakDeviceMemoryGiB !== undefined
        ? 'measured_peak_device'
        : deviceMemoryGiB !== undefined
          ? 'device_capacity'
          : recommendedMemoryGiB !== undefined || minMemoryGiB !== undefined
            ? 'recommended_device'
            : peakSystemMemoryGiB !== undefined || systemMemoryGiB !== undefined
              ? 'host_only'
              : 'none';

    let memoryStatus: RuntimeComparisonRow['memoryStatus'];
    if (effectiveDeviceMemoryGiB === undefined) {
      memoryStatus = 'insufficient_data';
    } else if (filter.maxDeviceMemoryGiB !== undefined && effectiveDeviceMemoryGiB > filter.maxDeviceMemoryGiB) {
      memoryStatus = 'over_budget';
    } else {
      memoryStatus = 'qualifying';
    }

    const artParts = [asStr(artifact.format), asStr(artifact.quantization) ?? asStr(artifact.precision)].filter(
      Boolean,
    );
    const meta = sourceMeta(rt);
    const runId = asStr(rt.runId);
    const row: RuntimeComparisonRow = {
      ...(runId ? { runId } : {}),
      releaseId,
      releaseName: asStr(releaseById.get(releaseId)?.name) ?? releaseId,
      artifactId,
      artifactLabel: artParts.length ? artParts.join(' · ') : artifactId,
      device,
      accelerator,
      ...(engine ? { engine } : {}),
      ...(engineVersion ? { engineVersion } : {}),
      ...(asNum(rt.deviceCount) !== undefined ? { deviceCount: asNum(rt.deviceCount) } : {}),
      ...(asNum(rt.contextTokens) !== undefined ? { contextTokens: asNum(rt.contextTokens) } : {}),
      ...(asNum(rt.batchSize) !== undefined ? { batchSize: asNum(rt.batchSize) } : {}),
      evidence,
      effectiveDeviceMemoryGiB,
      effectiveMemoryGiB: effectiveDeviceMemoryGiB,
      peakDeviceMemoryGiB,
      deviceMemoryGiB,
      peakSystemMemoryGiB,
      systemMemoryGiB,
      minMemoryGiB,
      recommendedMemoryGiB,
      peakMemoryGiB: peakDeviceMemoryGiB,
      memoryBasis,
      prefillTokPerSec,
      decodeTokPerSec,
      observedAt: asStr(rt.observedAt) ?? meta.sourceObservedAt,
      ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
      ...(meta.stale ? { stale: meta.stale } : {}),
      memoryStatus,
    };

    if (memoryStatus === 'insufficient_data') insufficientData.push(row);
    else if (memoryStatus === 'over_budget') overBudget.push(row);
    else qualifying.push(row);
  }

  const sortRuntime = (a: RuntimeComparisonRow, b: RuntimeComparisonRow) =>
    (b.decodeTokPerSec ?? -1) - (a.decodeTokPerSec ?? -1) ||
    (a.effectiveMemoryGiB ?? Number.POSITIVE_INFINITY) - (b.effectiveMemoryGiB ?? Number.POSITIVE_INFINITY) ||
    a.releaseName.localeCompare(b.releaseName);
  qualifying.sort(sortRuntime);
  overBudget.sort(sortRuntime);
  insufficientData.sort(sortRuntime);

  // 3. Dated ranking snapshots kept distinct per (board, category, asOf).
  const snapshotMap = new Map<string, RankingSnapshotGroup>();
  for (const rk of records.rankings) {
    const releaseId = asStr(rk.releaseId);
    if (!releaseId || !releaseById.has(releaseId)) continue;
    const rank = asNum(rk.rank);
    if (rank === undefined) continue;
    const cohortSize = asNum(rk.cohortSize);
    if (cohortSize !== undefined && rank > cohortSize) continue;

    const board = asStr(rk.board) ?? asStr(rk.leaderboard) ?? 'unspecified';
    const category = asStr(rk.category) ?? 'overall';
    const asOf = asStr(rk.asOf) ?? asStr(rk.snapshot) ?? 'undated';
    if (filter.board && board.toLowerCase() !== filter.board.toLowerCase()) continue;
    if (filter.category && category.toLowerCase() !== filter.category.toLowerCase()) continue;
    if (filter.asOf && asOf !== filter.asOf) continue;

    const snapshotKey = `${board}|${category}|${asOf}`;
    let snap = snapshotMap.get(snapshotKey);
    if (!snap) {
      snap = { snapshotKey, board, category, asOf, entries: [] };
      snapshotMap.set(snapshotKey, snap);
    }
    const meta = sourceMeta(rk);
    snap.entries.push({
      releaseId,
      releaseName: asStr(releaseById.get(releaseId)?.name) ?? releaseId,
      rank,
      cohortSize,
      score: asNum(rk.score) ?? asNum(rk.rating),
      ...meta,
    });
  }

  const rankingSnapshots = [...snapshotMap.values()]
    .map(snap => ({
      ...snap,
      entries: snap.entries.sort((a, b) => a.rank - b.rank || a.releaseName.localeCompare(b.releaseName)),
    }))
    .sort(
      (a, b) => b.asOf.localeCompare(a.asOf) || a.board.localeCompare(b.board) || a.category.localeCompare(b.category),
    );

  return {
    releases,
    benchmarkProtocols,
    runtimes: {
      ...(filter.maxDeviceMemoryGiB !== undefined ? { maxDeviceMemoryGiB: filter.maxDeviceMemoryGiB } : {}),
      qualifying,
      overBudget,
      insufficientData,
      insufficientDataLabel: 'Insufficient data',
      excludedIncompleteCount,
    },
    rankingSnapshots,
  };
}

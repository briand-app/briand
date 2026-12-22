import { sha256Hex } from './capability-contract.js';
import {
  captureDescriptors,
  moduleFingerprintSource,
  sanitizeModuleMetadata,
  validateCaptureHints,
  type ModuleCaptureHints,
} from './module-directory.js';
import { reachableAppPaths } from './personal-apps.js';
import {
  canonicalJson,
  isRecord,
  protocolPaths,
  syntheticRecordCid,
  type JsonSchema,
  type ProtocolBundle,
  type ProtocolDefinition,
} from './record-schema.js';
import { isReservedModule } from './reserved-modules.js';

export const MODULE_DRAFT_VERSION = 1;
export const PRIVATE_MODULE_URI_PREFIX = 'https://briand.app/modules/private/';

export const MAX_DRAFT_TYPES = 16;
export const MAX_DRAFT_FIELDS_PER_TYPE = 40;
export const MAX_DRAFT_RECORD_SIZE_BYTES = 65_536;
export const MAX_BUNDLE_JSON_BYTES = 131_072; // Matches BrowserProtocolService 128 KiB ceiling
export const MAX_BUNDLE_NODES = 10_000;
export const MAX_BUNDLE_DEPTH = 24;

export const DRAFT_FIELD_KINDS = [
  'id',
  'text',
  'enum',
  'integer',
  'number',
  'boolean',
  'date',
  'date-time',
  'https-url',
  'sha256',
  'string-array',
  'id-array',
  'money',
  'quantity',
  'record-ref',
] as const;
export type DraftFieldKind = (typeof DRAFT_FIELD_KINDS)[number];

const SCALAR_IDENTITY_KINDS = new Set<DraftFieldKind>(['id', 'text', 'enum', 'integer', 'date', 'sha256']);
const NUMERIC_KINDS = new Set<DraftFieldKind>(['integer', 'number', 'money', 'quantity']);
const SCALAR_NUMERIC_KINDS = new Set<DraftFieldKind>(['integer', 'number']);
const STRING_KINDS = new Set<DraftFieldKind>(['id', 'text', 'enum', 'date', 'date-time', 'https-url', 'sha256']);
const ARRAY_KINDS = new Set<DraftFieldKind>(['string-array', 'id-array']);

const TYPE_NAME_RE = /^[a-z][a-zA-Z0-9]{0,47}$/;
const FIELD_NAME_RE = /^[a-z][a-zA-Z0-9]{0,63}$/;
const OPAQUE_ID_RE = /^[a-z0-9][a-z0-9_-]{11,47}$/;
const FORBIDDEN_FIELD_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'source',
]);
const FORBIDDEN_TYPE_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
const SECRET_FIELD_RE =
  /^(?:password|passphrase|secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|seed[_-]?phrase|recovery[_-]?phrase|ssn|social[_-]?security)$/i;
const FORBIDDEN_DRAFT_KEYS = new Set([
  'permissions',
  'sharing',
  'sharingRules',
  'publicLookupFields',
  'automatic',
  'published',
  'moduleUri',
  'uri',
  '$ref',
  '$actions',
  '$role',
  '$encryption',
  '$keyAgreement',
]);

export interface DraftFieldReference {
  type: string;
  field: string;
}

export interface DraftField {
  name: string;
  kind: DraftFieldKind;
  description: string;
  required?: boolean;
  unit?: string;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  example?: unknown;
  missingBehavior?: string;
  sensitive?: boolean;
  references?: DraftFieldReference;
  /** Optional target Enbox module URI for `record-ref` fields (e.g. `https://enbox.id/modules/places/v1`). */
  targetModule?: string;
}

export type DraftConditionalRule =
  | {
      kind: 'unit_bounds';
      unitField: string;
      valueField: string;
      cases: ReadonlyArray<{
        unit: string;
        minimum?: number;
        maximum?: number;
        exclusiveMinimum?: number;
        exclusiveMaximum?: number;
      }>;
    }
  | {
      kind: 'require_any_of';
      fields: readonly string[];
      whenAllMissing?: readonly string[];
    };

export interface DraftNegativeExample {
  description: string;
  data: Record<string, unknown>;
  expectedInvalidPath?: string;
}

export interface DraftRecordType {
  name: string;
  oneRecord: string;
  description: string;
  identityKind: 'entity' | 'observation';
  identity: readonly string[];
  updateRule: string;
  missingValueRule: string;
  fields: readonly DraftField[];
  rules?: readonly DraftConditionalRule[];
  immutable?: boolean;
  maxSizeBytes?: number;
  examples?: {
    valid?: readonly Record<string, unknown>[];
    invalid?: readonly DraftNegativeExample[];
  };
}

export interface ModuleDraft {
  version: 1;
  title: string;
  purpose: string;
  notFor: string;
  agentGuidance?: string;
  keywords?: readonly string[];
  appViews?: readonly ('table' | 'board' | 'timeline' | 'chart' | 'cards')[];
  sensitive?: boolean;
  provenance?: 'required' | 'optional';
  types: readonly DraftRecordType[];
}

export interface ModuleDraftDiagnostic {
  path: string;
  message: string;
}

export interface ModuleDraftDiff {
  metadataChanged: boolean;
  contractChanged: boolean;
  addedTypes: string[];
  removedTypes: string[];
  changedTypes: Array<{
    name: string;
    addedFields: string[];
    removedFields: string[];
    changedFields: string[];
    identityChanged: boolean;
    rulesChanged: boolean;
  }>;
}

export interface CompiledModuleProposal {
  opaqueId: string;
  schemaVersion: number;
  moduleUri: string;
  draft: ModuleDraft;
  bundle: ProtocolBundle;
  proposalHash: string;
  contractHash: string;
  previewRows: Record<string, Record<string, unknown>[]>;
  negativeExamples: Array<{ type: string } & DraftNegativeExample>;
  links: Array<{ fromType: string; fromField: string; toType: string; toField: string; array: boolean }>;
  diffFromPrevious?: ModuleDraftDiff;
}

export type ModuleCompileResult =
  { ok: true; compiled: CompiledModuleProposal } | { ok: false; diagnostics: ModuleDraftDiagnostic[] };

const cleanSingleLine = (value: string, max: number) =>
  value
    .replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const cleanMultiline = (value: string, max: number) =>
  value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, ' ')
    .trim()
    .slice(0, max);

/** Generate a random opaque ID independent of owner DID and private title. */
export function generateOpaqueModuleId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return 'm' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Derive a private module URI under Briand's controlled private namespace.
 * New collections use a versionless URI (`https://briand.app/modules/private/<opaqueId>`)
 * so strictly additive schema evolution updates in place; breaking changes that require
 * migrating records allocate an explicit `/v<N>` URI (`schemaVersion >= 2`).
 */
export function derivePrivateModuleUri(opaqueId: string, schemaVersion = 1): string {
  if (!OPAQUE_ID_RE.test(opaqueId)) throw new Error('Invalid opaque module ID.');
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > 999) {
    throw new Error('Invalid module schema version.');
  }
  return schemaVersion === 1
    ? `${PRIVATE_MODULE_URI_PREFIX}${opaqueId}`
    : `${PRIVATE_MODULE_URI_PREFIX}${opaqueId}/v${schemaVersion}`;
}

export function isPrivateModuleUri(uri: string): boolean {
  return uri.startsWith(PRIVATE_MODULE_URI_PREFIX);
}

/** Maintained provenance object injected by the compiler (never open-ended). */
export function buildProvenanceSchema(): JsonSchema {
  return {
    type: 'object',
    additionalProperties: false,
    description:
      'Source provenance and observation timestamp. Web/import sources require an https:// URI; personal user-statement entries may omit uri.',
    properties: {
      kind: {
        type: 'string',
        enum: ['user-statement', 'import', 'measurement', 'derived'],
      },
      uri: {
        type: 'string',
        minLength: 1,
        maxLength: 2048,
        format: 'uri',
        pattern: '^https://',
      },
      observedAt: {
        type: 'string',
        minLength: 1,
        maxLength: 48,
        format: 'date-time',
      },
    },
    required: ['kind', 'observedAt'],
    if: {
      properties: {
        kind: { enum: ['import', 'measurement', 'derived'] },
      },
      required: ['kind'],
    },
    then: {
      required: ['uri'],
    },
  };
}

function measureJsonBounds(value: unknown): { bytes: number; nodes: number; maxDepth: number } {
  const encoded = JSON.stringify(value);
  const bytes = new TextEncoder().encode(encoded ?? '').byteLength;
  let nodes = 0;
  let maxDepth = 0;
  const walk = (item: unknown, depth: number) => {
    nodes++;
    if (depth > maxDepth) maxDepth = depth;
    if (nodes > MAX_BUNDLE_NODES + 1 || depth > MAX_BUNDLE_DEPTH + 1) return;
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) walk(child, depth + 1);
    }
  };
  walk(value, 0);
  return { bytes, nodes, maxDepth };
}

function compileFieldSchema(field: DraftField): JsonSchema {
  const desc = field.unit ? `${field.description} (unit: ${field.unit})` : field.description;
  switch (field.kind) {
    case 'id':
      return {
        type: 'string',
        description: desc,
        minLength: Math.max(1, field.minLength ?? 1),
        maxLength: Math.min(512, field.maxLength ?? 512),
        pattern: '^\\S+$',
      };
    case 'text':
      return {
        type: 'string',
        description: desc,
        minLength: Math.max(1, field.minLength ?? 1),
        maxLength: Math.min(2000, field.maxLength ?? 300),
      };
    case 'enum':
      return {
        type: 'string',
        description: desc,
        enum: [...field.enum!],
      };
    case 'integer':
      return {
        type: 'integer',
        description: desc,
        ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
        ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
        ...(field.exclusiveMinimum !== undefined ? { exclusiveMinimum: field.exclusiveMinimum } : {}),
        ...(field.exclusiveMaximum !== undefined ? { exclusiveMaximum: field.exclusiveMaximum } : {}),
      };
    case 'number':
      return {
        type: 'number',
        description: desc,
        ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
        ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
        ...(field.exclusiveMinimum !== undefined ? { exclusiveMinimum: field.exclusiveMinimum } : {}),
        ...(field.exclusiveMaximum !== undefined ? { exclusiveMaximum: field.exclusiveMaximum } : {}),
      };
    case 'boolean':
      return { type: 'boolean', description: desc };
    case 'date':
      return {
        type: 'string',
        description: desc,
        minLength: 10,
        maxLength: 10,
        format: 'date',
      };
    case 'date-time':
      return {
        type: 'string',
        description: desc,
        minLength: 1,
        maxLength: 48,
        format: 'date-time',
      };
    case 'https-url':
      return {
        type: 'string',
        description: desc,
        minLength: 1,
        maxLength: Math.min(2048, field.maxLength ?? 2048),
        format: 'uri',
        pattern: '^https://',
      };
    case 'sha256':
      return {
        type: 'string',
        description: desc,
        minLength: 64,
        maxLength: 64,
        pattern: '^[0-9a-f]{64}$',
      };
    case 'string-array':
      return {
        type: 'array',
        description: desc,
        items: {
          type: 'string',
          minLength: Math.max(1, field.minLength ?? 1),
          maxLength: Math.min(200, field.maxLength ?? 80),
        },
        uniqueItems: true,
        minItems: Math.max(1, field.minItems ?? 1),
        maxItems: Math.min(64, field.maxItems ?? 64),
      };
    case 'id-array':
      return {
        type: 'array',
        description: desc,
        items: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          pattern: '^\\S+$',
        },
        uniqueItems: true,
        minItems: Math.max(1, field.minItems ?? 1),
        maxItems: Math.min(32, field.maxItems ?? 16),
      };
    case 'money':
      return {
        type: 'object',
        additionalProperties: false,
        description: desc,
        properties: {
          amount: {
            type: 'number',
            ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
            ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
            ...(field.exclusiveMinimum !== undefined ? { exclusiveMinimum: field.exclusiveMinimum } : {}),
            ...(field.exclusiveMaximum !== undefined ? { exclusiveMaximum: field.exclusiveMaximum } : {}),
          },
          currency: {
            type: 'string',
            minLength: 3,
            maxLength: 3,
            pattern: '^[A-Z]{3}$',
            description: 'ISO 4217 3-letter uppercase currency code (e.g. USD, EUR).',
          },
        },
        required: ['amount', 'currency'],
      };
    case 'quantity':
      return {
        type: 'object',
        additionalProperties: false,
        description: desc,
        properties: {
          value: {
            type: 'number',
            ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
            ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
            ...(field.exclusiveMinimum !== undefined ? { exclusiveMinimum: field.exclusiveMinimum } : {}),
            ...(field.exclusiveMaximum !== undefined ? { exclusiveMaximum: field.exclusiveMaximum } : {}),
          },
          unit: {
            type: 'string',
            minLength: 1,
            maxLength: 32,
            description: field.unit
              ? `Explicit measurement unit (default: ${field.unit}).`
              : 'Explicit measurement unit (e.g. g, ml, km).',
          },
        },
        required: ['value', 'unit'],
      };
    case 'record-ref':
      return {
        type: 'object',
        additionalProperties: false,
        description: desc,
        properties: {
          recordId: { type: 'string', minLength: 1, maxLength: 512, pattern: '^\\S+$' },
          moduleUri: field.targetModule
            ? { type: 'string', const: field.targetModule }
            : { type: 'string', minLength: 1, maxLength: 512, format: 'uri', pattern: '^https://' },
          modulePath: { type: 'string', minLength: 1, maxLength: 256, pattern: '^\\S+$' },
          contextId: { type: 'string', minLength: 1, maxLength: 1024, pattern: '^\\S+$' },
        },
        required: ['recordId', 'moduleUri', 'modulePath'],
      };
  }
}

function compileRuleBranch(rule: DraftConditionalRule): Record<string, unknown> {
  if (rule.kind === 'unit_bounds') {
    const buildChain = (index: number): Record<string, unknown> => {
      const c = rule.cases[index];
      const valueConstraint: Record<string, unknown> = {};
      if (c.minimum !== undefined) valueConstraint.minimum = c.minimum;
      if (c.maximum !== undefined) valueConstraint.maximum = c.maximum;
      if (c.exclusiveMinimum !== undefined) valueConstraint.exclusiveMinimum = c.exclusiveMinimum;
      if (c.exclusiveMaximum !== undefined) valueConstraint.exclusiveMaximum = c.exclusiveMaximum;
      const node: Record<string, unknown> = {
        if: {
          properties: { [rule.unitField]: { const: c.unit } },
          required: [rule.unitField],
        },
        then: {
          properties: { [rule.valueField]: valueConstraint },
        },
      };
      if (index + 1 < rule.cases.length) {
        node.else = buildChain(index + 1);
      }
      return node;
    };
    return buildChain(0);
  }
  // require_any_of
  const requiredChoices = rule.fields.map(field => ({ required: [field] }));
  if (rule.whenAllMissing?.length) {
    return {
      if: {
        not: {
          anyOf: rule.whenAllMissing.map(field => ({ required: [field] })),
        },
      },
      then: {
        anyOf: requiredChoices,
      },
    };
  }
  return { anyOf: requiredChoices };
}

function defaultExampleValue(
  type: DraftRecordType,
  field: DraftField,
  rowIndex: number,
  generatedIds: Map<string, string[]>,
): unknown {
  if (field.references) {
    const targetIds = generatedIds.get(`${field.references.type}.${field.references.field}`) ?? [];
    if (targetIds.length) {
      const chosen = targetIds[rowIndex % targetIds.length];
      return field.kind === 'id-array' ? [chosen] : chosen;
    }
  }
  // Always generate independent synthetic values (never echo model- or owner-supplied
  // example text verbatim into the review card's synthetic preview).
  switch (field.kind) {
    case 'id':
      return `${type.name}-${rowIndex + 1}`;
    case 'text':
      return `Sample ${field.name} ${rowIndex + 1}`;
    case 'enum':
      return field.enum![rowIndex % field.enum!.length];
    case 'integer': {
      const min = field.minimum ?? (field.exclusiveMinimum !== undefined ? Math.floor(field.exclusiveMinimum) + 1 : 1);
      const max =
        field.maximum ?? (field.exclusiveMaximum !== undefined ? Math.ceil(field.exclusiveMaximum) - 1 : min + 100);
      return Math.min(max, Math.max(min, min + rowIndex));
    }
    case 'number': {
      const min = field.minimum ?? (field.exclusiveMinimum !== undefined ? field.exclusiveMinimum + 0.5 : 1);
      const max = field.maximum ?? (field.exclusiveMaximum !== undefined ? field.exclusiveMaximum - 0.5 : min + 50);
      return Math.min(max, Number((min + rowIndex * 0.5).toFixed(2)));
    }
    case 'boolean':
      return rowIndex % 2 === 0;
    case 'date':
      return `2026-0${Math.min(9, rowIndex + 1)}-15`;
    case 'date-time':
      return `2026-0${Math.min(9, rowIndex + 1)}-15T12:00:00Z`;
    case 'https-url':
      return `https://example.org/${type.name}/${rowIndex + 1}`;
    case 'sha256':
      return String(rowIndex + 1)
        .repeat(64)
        .slice(0, 64);
    case 'string-array':
      return [`sample-${rowIndex + 1}`];
    case 'id-array':
      return [`${type.name}-ref-${rowIndex + 1}`];
    case 'money': {
      const min = field.minimum ?? (field.exclusiveMinimum !== undefined ? field.exclusiveMinimum + 1 : 10);
      const max = field.maximum ?? (field.exclusiveMaximum !== undefined ? field.exclusiveMaximum - 1 : min + 100);
      const amount = Math.min(max, Number((min + rowIndex * 5).toFixed(2)));
      return { amount, currency: 'USD' };
    }
    case 'quantity': {
      const min = field.minimum ?? (field.exclusiveMinimum !== undefined ? field.exclusiveMinimum + 0.5 : 1);
      const max = field.maximum ?? (field.exclusiveMaximum !== undefined ? field.exclusiveMaximum - 0.5 : min + 50);
      const value = Math.min(max, Number((min + rowIndex * 1.5).toFixed(2)));
      return { value, unit: field.unit?.slice(0, 32) || 'units' };
    }
    case 'record-ref':
      return {
        recordId: syntheticRecordCid(`preview-ref:${type.name}:${field.name}:${rowIndex + 1}`),
        moduleUri: field.targetModule ?? 'https://enbox.id/modules/places/v1',
        modulePath: 'item',
      };
  }
}

function generatePreviewRowsAndNegatives(draft: ModuleDraft): {
  previewRows: Record<string, Record<string, unknown>[]>;
  negativeExamples: Array<{ type: string } & DraftNegativeExample>;
} {
  // Topological order by references so target entity IDs exist before referencing types generate rows.
  const remaining = [...draft.types];
  const ordered: DraftRecordType[] = [];
  const placed = new Set<string>();
  while (remaining.length) {
    const idx = remaining.findIndex(type =>
      type.fields.every(
        field => !field.references || field.references.type === type.name || placed.has(field.references.type),
      ),
    );
    const next = remaining.splice(idx >= 0 ? idx : 0, 1)[0];
    ordered.push(next);
    placed.add(next.name);
  }

  const previewRows: Record<string, Record<string, unknown>[]> = {};
  const negativeExamples: Array<{ type: string } & DraftNegativeExample> = [];
  const generatedIds = new Map<string, string[]>();

  for (const type of ordered) {
    // Always synthesize independent preview rows so private owner examples never leak onto
    // review cards or app previews. Supplied `type.examples.valid` are still validated separately.
    const count = 2; // Always >=2 rows (shows distinct entities or repeated observations)
    const rows: Record<string, unknown>[] = [];
    const anyOfFields = new Set(
      (type.rules ?? [])
        .filter((r): r is Extract<DraftConditionalRule, { kind: 'require_any_of' }> => r.kind === 'require_any_of')
        .flatMap(r => [r.fields[0], ...(r.whenAllMissing ? [r.whenAllMissing[0]] : [])])
        .filter(Boolean),
    );
    const unitRuleMap = new Map<string, Extract<DraftConditionalRule, { kind: 'unit_bounds' }>>();
    for (const rule of type.rules ?? []) {
      if (rule.kind === 'unit_bounds') unitRuleMap.set(rule.valueField, rule);
    }

    for (let i = 0; i < count; i++) {
      const row: Record<string, unknown> = {};
      for (const field of type.fields) {
        if (field.required || type.identity.includes(field.name) || anyOfFields.has(field.name)) {
          row[field.name] = defaultExampleValue(type, field, i, generatedIds);
        }
      }
      // Respect unit_bounds when synthesizing values.
      for (const [valueField, rule] of unitRuleMap) {
        const matchedCase = rule.cases.find(c => c.unit === row[rule.unitField]) ?? rule.cases[0];
        if (matchedCase) {
          row[rule.unitField] = matchedCase.unit;
          const lo =
            matchedCase.minimum ??
            (matchedCase.exclusiveMinimum !== undefined ? matchedCase.exclusiveMinimum + 0.1 : 0);
          const hi =
            matchedCase.maximum ??
            (matchedCase.exclusiveMaximum !== undefined ? matchedCase.exclusiveMaximum - 0.1 : lo + 10);
          const val = Number((lo + (hi - lo) * (i === 0 ? 0.6 : 0.8)).toFixed(2));
          const targetField = type.fields.find(f => f.name === valueField);
          row[valueField] = targetField?.kind === 'integer' ? Math.round(val) : val;
        }
      }
      if (draft.provenance !== 'optional') {
        row.source = {
          kind: type.identityKind === 'observation' ? 'measurement' : 'import',
          uri: `https://example.org/sources/${type.name}/${i + 1}`,
          observedAt: `2026-0${i + 1}-15T12:00:00Z`,
        };
      }
      rows.push(row);
    }
    previewRows[type.name] = rows;

    for (const idField of type.identity) {
      generatedIds.set(
        `${type.name}.${idField}`,
        previewRows[type.name]
          .map(row => row[idField])
          .filter((val): val is string => typeof val === 'string' && val.length > 0),
      );
    }

    if (type.examples?.invalid?.length) {
      for (const neg of type.examples.invalid.slice(0, 5)) {
        negativeExamples.push({ type: type.name, ...structuredClone(neg) });
      }
    } else if (previewRows[type.name][0]) {
      const base = structuredClone(previewRows[type.name][0]);
      // Generate a deterministic negative example: missing required identity field OR out-of-bounds rule violation.
      const unitRule = (type.rules ?? []).find(
        (r): r is Extract<DraftConditionalRule, { kind: 'unit_bounds' }> =>
          r.kind === 'unit_bounds' && r.cases.some(c => c.maximum !== undefined),
      );
      if (unitRule) {
        const boundedCase = unitRule.cases.find(c => c.maximum !== undefined)!;
        negativeExamples.push({
          type: type.name,
          description: `${unitRule.valueField} exceeds maximum for unit "${boundedCase.unit}"`,
          data: { ...base, [unitRule.unitField]: boundedCase.unit, [unitRule.valueField]: boundedCase.maximum! + 1 },
          expectedInvalidPath: `/${unitRule.valueField}`,
        });
      } else {
        const missingField = type.identity[0];
        const invalidCopy = structuredClone(base);
        delete invalidCopy[missingField];
        negativeExamples.push({
          type: type.name,
          description: `Missing required identity field "${missingField}"`,
          data: invalidCopy,
        });
      }
    }
  }

  return { previewRows, negativeExamples };
}

/** Compare two normalized ModuleDrafts and summarize material schema vs metadata changes. */
export function diffModuleDrafts(previous: ModuleDraft, next: ModuleDraft): ModuleDraftDiff {
  const prevByName = new Map(previous.types.map(t => [t.name, t]));
  const nextByName = new Map(next.types.map(t => [t.name, t]));
  const addedTypes = next.types.filter(t => !prevByName.has(t.name)).map(t => t.name);
  const removedTypes = previous.types.filter(t => !nextByName.has(t.name)).map(t => t.name);
  const changedTypes: ModuleDraftDiff['changedTypes'] = [];

  for (const nextType of next.types) {
    const prevType = prevByName.get(nextType.name);
    if (!prevType) continue;
    const prevFields = new Map(prevType.fields.map(f => [f.name, f]));
    const nextFields = new Map(nextType.fields.map(f => [f.name, f]));
    const addedFields = nextType.fields.filter(f => !prevFields.has(f.name)).map(f => f.name);
    const removedFields = prevType.fields.filter(f => !nextFields.has(f.name)).map(f => f.name);
    const changedFields: string[] = [];
    for (const f of nextType.fields) {
      const pf = prevFields.get(f.name);
      if (pf && canonicalJson(pf) !== canonicalJson(f)) changedFields.push(f.name);
    }
    const identityChanged = canonicalJson(prevType.identity) !== canonicalJson(nextType.identity);
    const sizeChanged =
      (prevType.maxSizeBytes ?? MAX_DRAFT_RECORD_SIZE_BYTES) !== (nextType.maxSizeBytes ?? MAX_DRAFT_RECORD_SIZE_BYTES);
    const descriptionChanged =
      prevType.description !== nextType.description || prevType.oneRecord !== nextType.oneRecord;
    const rulesChanged =
      canonicalJson(prevType.rules ?? []) !== canonicalJson(nextType.rules ?? []) ||
      Boolean(prevType.immutable) !== Boolean(nextType.immutable) ||
      sizeChanged ||
      descriptionChanged;
    if (addedFields.length || removedFields.length || changedFields.length || identityChanged || rulesChanged) {
      changedTypes.push({
        name: nextType.name,
        addedFields,
        removedFields,
        changedFields,
        identityChanged,
        rulesChanged,
      });
    }
  }

  const metadataChanged =
    previous.title !== next.title ||
    previous.purpose !== next.purpose ||
    previous.notFor !== next.notFor ||
    (previous.agentGuidance ?? '') !== (next.agentGuidance ?? '');
  const contractChanged =
    addedTypes.length > 0 ||
    removedTypes.length > 0 ||
    changedTypes.length > 0 ||
    (previous.provenance ?? 'required') !== (next.provenance ?? 'required') ||
    Boolean(previous.sensitive) !== Boolean(next.sensitive);

  return { metadataChanged, contractChanged, addedTypes, removedTypes, changedTypes };
}

/**
 * Validate a versioned `ModuleDraft` and deterministically compile it into an encrypted,
 * unpublished `ProtocolBundle` with closed Draft-07 schemas, maintained provenance,
 * identity hints, preview rows, negative examples, and dual hashes.
 */
export async function compileModuleDraft(
  raw: unknown,
  options: {
    opaqueId?: string;
    schemaVersion?: number;
    moduleUriOverride?: string;
    previousDraft?: ModuleDraft;
  } = {},
): Promise<ModuleCompileResult> {
  const diagnostics: ModuleDraftDiagnostic[] = [];
  const fail = (path: string, message: string) => diagnostics.push({ path, message });

  if (!isRecord(raw)) {
    return { ok: false, diagnostics: [{ path: '', message: 'Module draft must be a JSON object.' }] };
  }

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_DRAFT_KEYS.has(key)) {
      fail(
        `/${key}`,
        `Draft cannot specify "${key}"; maintained compiler controls permissions, sharing, URIs, and capture policy.`,
      );
    }
  }

  if (raw.version !== MODULE_DRAFT_VERSION) {
    fail('/version', `Module draft version must be ${MODULE_DRAFT_VERSION}.`);
  }

  const title = typeof raw.title === 'string' ? cleanSingleLine(raw.title, 100) : '';
  if (!title || title.length < 2) fail('/title', 'Provide a clear collection title (2–100 characters).');

  const purpose = typeof raw.purpose === 'string' ? cleanSingleLine(raw.purpose, 500) : '';
  if (!purpose || purpose.length < 10) fail('/purpose', 'Provide a clear collection purpose (10–500 characters).');

  const notFor = typeof raw.notFor === 'string' ? cleanSingleLine(raw.notFor, 500) : '';
  if (!notFor || notFor.length < 10)
    fail('/notFor', 'Provide boundary notes describing what does not belong in this collection.');

  const provenance: 'required' | 'optional' =
    raw.provenance === undefined
      ? 'required'
      : raw.provenance === 'required' || raw.provenance === 'optional'
        ? raw.provenance
        : 'required';
  if (raw.provenance !== undefined && raw.provenance !== 'required' && raw.provenance !== 'optional') {
    fail('/provenance', 'Provenance must be "required" or "optional".');
  }

  const keywords = Array.isArray(raw.keywords)
    ? [
        ...new Set(
          raw.keywords
            .filter((k): k is string => typeof k === 'string')
            .map(k => cleanSingleLine(k, 80))
            .filter(Boolean),
        ),
      ].slice(0, 30)
    : [];
  if (raw.keywords !== undefined && !Array.isArray(raw.keywords)) {
    fail('/keywords', 'Keywords must be an array of strings.');
  }

  const allowedAppViews = new Set(['table', 'board', 'timeline', 'chart', 'cards']);
  let appViews: ModuleCaptureHints['appViews'];
  if (raw.appViews !== undefined) {
    if (!Array.isArray(raw.appViews) || raw.appViews.some(v => typeof v !== 'string' || !allowedAppViews.has(v))) {
      fail('/appViews', 'appViews must only use table, board, timeline, chart, or cards.');
    } else {
      appViews = [...new Set(raw.appViews)] as ModuleCaptureHints['appViews'];
    }
  }

  if (raw.sensitive !== undefined && typeof raw.sensitive !== 'boolean') {
    fail('/sensitive', 'sensitive must be a boolean.');
  }

  if (!Array.isArray(raw.types) || raw.types.length < 1 || raw.types.length > MAX_DRAFT_TYPES) {
    fail('/types', `Provide between 1 and ${MAX_DRAFT_TYPES} record types.`);
  }

  const normalizedTypes: DraftRecordType[] = [];
  const seenTypeNames = new Set<string>();

  if (Array.isArray(raw.types)) {
    for (const [tIndex, rawType] of raw.types.entries()) {
      const tPath = `/types/${tIndex}`;
      if (!isRecord(rawType)) {
        fail(tPath, 'Each record type must be an object.');
        continue;
      }
      for (const key of Object.keys(rawType)) {
        if (FORBIDDEN_DRAFT_KEYS.has(key)) {
          fail(`${tPath}/${key}`, `Record type cannot specify "${key}".`);
        }
      }
      const name = typeof rawType.name === 'string' ? rawType.name.trim() : '';
      if (!TYPE_NAME_RE.test(name)) {
        fail(
          `${tPath}/name`,
          'Type name must start with a lowercase letter and contain only letters and digits (1–48 chars).',
        );
      } else if (FORBIDDEN_TYPE_NAMES.has(name)) {
        fail(`${tPath}/name`, `Type name "${name}" is forbidden.`);
      } else if (seenTypeNames.has(name)) {
        fail(`${tPath}/name`, `Duplicate record type "${name}".`);
      } else {
        seenTypeNames.add(name);
      }

      const oneRecord = typeof rawType.oneRecord === 'string' ? cleanSingleLine(rawType.oneRecord, 240) : '';
      if (!oneRecord || oneRecord.length < 5)
        fail(`${tPath}/oneRecord`, 'Explain what one record of this type represents.');

      const description = typeof rawType.description === 'string' ? cleanSingleLine(rawType.description, 400) : '';
      if (!description || description.length < 5)
        fail(`${tPath}/description`, 'Provide a description for this record type.');

      const identityKind = rawType.identityKind;
      if (identityKind !== 'entity' && identityKind !== 'observation') {
        fail(`${tPath}/identityKind`, 'identityKind must be "entity" or "observation".');
      }

      const updateRule = typeof rawType.updateRule === 'string' ? cleanSingleLine(rawType.updateRule, 300) : '';
      if (!updateRule || updateRule.length < 5)
        fail(`${tPath}/updateRule`, 'Specify how updates vs new history work for this type.');

      const missingValueRule =
        typeof rawType.missingValueRule === 'string' ? cleanSingleLine(rawType.missingValueRule, 300) : '';
      if (!missingValueRule || missingValueRule.length < 5)
        fail(`${tPath}/missingValueRule`, 'Specify explicit missing-value behavior for optional fields.');

      if (
        !Array.isArray(rawType.fields) ||
        rawType.fields.length < 1 ||
        rawType.fields.length > MAX_DRAFT_FIELDS_PER_TYPE
      ) {
        fail(`${tPath}/fields`, `Provide between 1 and ${MAX_DRAFT_FIELDS_PER_TYPE} fields.`);
        continue;
      }

      const seenFields = new Set<string>();
      const normalizedFields: DraftField[] = [];
      for (const [fIndex, rawField] of rawType.fields.entries()) {
        const fPath = `${tPath}/fields/${fIndex}`;
        if (!isRecord(rawField)) {
          fail(fPath, 'Each field must be an object.');
          continue;
        }
        const fName = typeof rawField.name === 'string' ? rawField.name.trim() : '';
        if (!FIELD_NAME_RE.test(fName)) {
          fail(`${fPath}/name`, 'Field name must be camelCase starting with a lowercase letter (1–64 chars).');
        } else if (FORBIDDEN_FIELD_NAMES.has(fName)) {
          fail(
            `${fPath}/name`,
            fName === 'source'
              ? 'Field "source" is automatically supplied by the compiler for provenance.'
              : `Field name "${fName}" is forbidden.`,
          );
        } else if (SECRET_FIELD_RE.test(fName)) {
          fail(`${fPath}/name`, `Credential or secret field "${fName}" is not allowed in collection schemas.`);
        } else if (seenFields.has(fName)) {
          fail(`${fPath}/name`, `Duplicate field "${fName}" in type "${name}".`);
        } else {
          seenFields.add(fName);
        }

        const kind = rawField.kind as DraftFieldKind;
        if (!DRAFT_FIELD_KINDS.includes(kind)) {
          fail(`${fPath}/kind`, `Unsupported field kind "${String(rawField.kind)}".`);
          continue;
        }

        const fDesc = typeof rawField.description === 'string' ? cleanSingleLine(rawField.description, 300) : '';
        if (!fDesc || fDesc.length < 3)
          fail(`${fPath}/description`, `Field "${fName || fIndex}" requires a clear description.`);

        let enumValues: string[] | undefined;
        if (kind === 'enum') {
          if (
            !Array.isArray(rawField.enum) ||
            rawField.enum.length < 2 ||
            rawField.enum.length > 64 ||
            rawField.enum.some(v => typeof v !== 'string' || !v.trim() || v.length > 100)
          ) {
            fail(`${fPath}/enum`, `Enum field "${fName}" must list 2–64 non-empty string values.`);
          } else {
            const cleaned = rawField.enum.map(v => v.trim());
            if (new Set(cleaned).size !== cleaned.length) {
              fail(`${fPath}/enum`, `Enum field "${fName}" contains duplicate values.`);
            } else {
              enumValues = cleaned;
            }
          }
        } else if (rawField.enum !== undefined) {
          fail(`${fPath}/enum`, `Only enum fields may declare enum values.`);
        }

        for (const boundKey of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
          if (rawField[boundKey] !== undefined) {
            if (!NUMERIC_KINDS.has(kind))
              fail(`${fPath}/${boundKey}`, `${boundKey} is only valid on integer or number fields.`);
            else if (typeof rawField[boundKey] !== 'number' || !Number.isFinite(rawField[boundKey]))
              fail(`${fPath}/${boundKey}`, `${boundKey} must be a finite number.`);
          }
        }
        if (
          typeof rawField.minimum === 'number' &&
          typeof rawField.maximum === 'number' &&
          rawField.minimum > rawField.maximum
        ) {
          fail(`${fPath}/minimum`, 'minimum cannot exceed maximum.');
        }
        if (
          typeof rawField.exclusiveMinimum === 'number' &&
          typeof rawField.exclusiveMaximum === 'number' &&
          rawField.exclusiveMinimum >= rawField.exclusiveMaximum
        ) {
          fail(`${fPath}/exclusiveMinimum`, 'exclusiveMinimum must be less than exclusiveMaximum.');
        }

        for (const lenKey of ['minLength', 'maxLength'] as const) {
          if (rawField[lenKey] !== undefined) {
            if (!STRING_KINDS.has(kind) && !ARRAY_KINDS.has(kind))
              fail(`${fPath}/${lenKey}`, `${lenKey} is only valid on string or string-array fields.`);
            else if (!Number.isInteger(rawField[lenKey]) || rawField[lenKey] < 1 || rawField[lenKey] > 2048)
              fail(`${fPath}/${lenKey}`, `${lenKey} must be an integer between 1 and 2048.`);
          }
        }
        if (
          typeof rawField.minLength === 'number' &&
          typeof rawField.maxLength === 'number' &&
          rawField.minLength > rawField.maxLength
        ) {
          fail(`${fPath}/minLength`, 'minLength cannot exceed maxLength.');
        }

        for (const itemKey of ['minItems', 'maxItems'] as const) {
          if (rawField[itemKey] !== undefined) {
            if (!ARRAY_KINDS.has(kind)) fail(`${fPath}/${itemKey}`, `${itemKey} is only valid on array fields.`);
            else if (!Number.isInteger(rawField[itemKey]) || rawField[itemKey] < 1 || rawField[itemKey] > 64)
              fail(`${fPath}/${itemKey}`, `${itemKey} must be an integer between 1 and 64.`);
          }
        }
        if (
          typeof rawField.minItems === 'number' &&
          typeof rawField.maxItems === 'number' &&
          rawField.minItems > rawField.maxItems
        ) {
          fail(`${fPath}/minItems`, 'minItems cannot exceed maxItems.');
        }

        let unit: string | undefined;
        if (rawField.unit !== undefined) {
          if (typeof rawField.unit !== 'string' || !cleanSingleLine(rawField.unit, 64)) {
            fail(`${fPath}/unit`, 'unit must be a non-empty string (at most 64 chars).');
          } else {
            unit = cleanSingleLine(rawField.unit, 64);
          }
        }

        let references: DraftFieldReference | undefined;
        if (rawField.references !== undefined) {
          if (kind !== 'id' && kind !== 'id-array') {
            fail(`${fPath}/references`, 'Only "id" or "id-array" fields may reference another record type.');
          } else if (
            !isRecord(rawField.references) ||
            typeof rawField.references.type !== 'string' ||
            typeof rawField.references.field !== 'string'
          ) {
            fail(`${fPath}/references`, 'references must specify { type, field } in this module.');
          } else {
            references = { type: rawField.references.type.trim(), field: rawField.references.field.trim() };
          }
        }

        let targetModule: string | undefined;
        if (rawField.targetModule !== undefined) {
          if (kind !== 'record-ref') {
            fail(`${fPath}/targetModule`, 'targetModule is only valid on "record-ref" fields.');
          } else if (
            typeof rawField.targetModule !== 'string' ||
            !/^https:\/\/\S+$/.test(rawField.targetModule.trim()) ||
            rawField.targetModule.trim().length > 512
          ) {
            fail(`${fPath}/targetModule`, 'targetModule must be a valid https:// module URI (at most 512 chars).');
          } else if (isReservedModule(rawField.targetModule.trim())) {
            fail(`${fPath}/targetModule`, 'targetModule cannot point to a reserved internal workspace module.');
          } else {
            targetModule = rawField.targetModule.trim();
          }
        }

        normalizedFields.push({
          name: fName,
          kind,
          description: fDesc,
          ...(rawField.required === true ? { required: true } : {}),
          ...(unit ? { unit } : {}),
          ...(enumValues ? { enum: enumValues } : {}),
          ...(typeof rawField.minimum === 'number' ? { minimum: rawField.minimum } : {}),
          ...(typeof rawField.maximum === 'number' ? { maximum: rawField.maximum } : {}),
          ...(typeof rawField.exclusiveMinimum === 'number' ? { exclusiveMinimum: rawField.exclusiveMinimum } : {}),
          ...(typeof rawField.exclusiveMaximum === 'number' ? { exclusiveMaximum: rawField.exclusiveMaximum } : {}),
          ...(typeof rawField.minLength === 'number' ? { minLength: rawField.minLength } : {}),
          ...(typeof rawField.maxLength === 'number' ? { maxLength: rawField.maxLength } : {}),
          ...(typeof rawField.minItems === 'number' ? { minItems: rawField.minItems } : {}),
          ...(typeof rawField.maxItems === 'number' ? { maxItems: rawField.maxItems } : {}),
          ...(rawField.example !== undefined ? { example: structuredClone(rawField.example) } : {}),
          ...(typeof rawField.missingBehavior === 'string' && cleanSingleLine(rawField.missingBehavior, 160)
            ? { missingBehavior: cleanSingleLine(rawField.missingBehavior, 160) }
            : {}),
          ...(rawField.sensitive === true ? { sensitive: true } : {}),
          ...(references ? { references } : {}),
          ...(targetModule ? { targetModule } : {}),
        });
      }

      // Validate identity keys against real required scalar fields!
      const identity: string[] = [];
      if (!Array.isArray(rawType.identity) || rawType.identity.length < 1 || rawType.identity.length > 4) {
        fail(`${tPath}/identity`, 'Declare 1–4 durable identity field names for this type.');
      } else {
        const fieldMap = new Map(normalizedFields.map(f => [f.name, f]));
        const seenId = new Set<string>();
        for (const idField of rawType.identity) {
          if (typeof idField !== 'string' || !idField.trim()) {
            fail(`${tPath}/identity`, 'Identity entries must be field name strings.');
            continue;
          }
          const cleanId = idField.trim();
          if (seenId.has(cleanId)) {
            fail(`${tPath}/identity`, `Duplicate identity field "${cleanId}".`);
            continue;
          }
          seenId.add(cleanId);
          const declared = fieldMap.get(cleanId);
          if (!declared) {
            fail(`${tPath}/identity`, `Identity field "${cleanId}" is not declared in "${name}.fields".`);
          } else if (!declared.required) {
            fail(`${tPath}/identity`, `Identity field "${cleanId}" must be marked required: true.`);
          } else if (!SCALAR_IDENTITY_KINDS.has(declared.kind)) {
            fail(
              `${tPath}/identity`,
              `Identity field "${cleanId}" must be a scalar kind (id, text, enum, integer, date, or sha256), not "${declared.kind}".`,
            );
          } else {
            identity.push(cleanId);
          }
        }
      }

      // Validate conditional rules (bounded, no arbitrary expressions).
      const normalizedRules: DraftConditionalRule[] = [];
      if (rawType.rules !== undefined) {
        if (!Array.isArray(rawType.rules) || rawType.rules.length > 4) {
          fail(`${tPath}/rules`, 'Provide at most 4 conditional rules per type.');
        } else {
          const fieldMap = new Map(normalizedFields.map(f => [f.name, f]));
          for (const [rIndex, rawRule] of rawType.rules.entries()) {
            const rPath = `${tPath}/rules/${rIndex}`;
            if (!isRecord(rawRule)) {
              fail(rPath, 'Rule must be an object.');
              continue;
            }
            if (rawRule.kind === 'unit_bounds') {
              const unitField = typeof rawRule.unitField === 'string' ? rawRule.unitField : '';
              const valueField = typeof rawRule.valueField === 'string' ? rawRule.valueField : '';
              const uf = fieldMap.get(unitField);
              const vf = fieldMap.get(valueField);
              if (!uf || !STRING_KINDS.has(uf.kind))
                fail(`${rPath}/unitField`, `unitField "${unitField}" must name a string/enum field in "${name}".`);
              if (!vf || !SCALAR_NUMERIC_KINDS.has(vf.kind))
                fail(`${rPath}/valueField`, `valueField "${valueField}" must name a numeric field in "${name}".`);
              if (!Array.isArray(rawRule.cases) || !rawRule.cases.length || rawRule.cases.length > 8) {
                fail(`${rPath}/cases`, 'unit_bounds requires 1–8 unit cases.');
                continue;
              }
              const cases: Array<{
                unit: string;
                minimum?: number;
                maximum?: number;
                exclusiveMinimum?: number;
                exclusiveMaximum?: number;
              }> = [];
              for (const [cIdx, rawCase] of rawRule.cases.entries()) {
                if (!isRecord(rawCase) || typeof rawCase.unit !== 'string' || !rawCase.unit.trim()) {
                  fail(`${rPath}/cases/${cIdx}`, 'Each unit_bounds case requires a non-empty unit string.');
                  continue;
                }
                const unitVal = rawCase.unit.trim();
                if (uf?.kind === 'enum' && uf.enum && !uf.enum.includes(unitVal)) {
                  fail(`${rPath}/cases/${cIdx}/unit`, `Unit "${unitVal}" is not in ${unitField}'s declared enum.`);
                }
                if (
                  rawCase.minimum === undefined &&
                  rawCase.maximum === undefined &&
                  rawCase.exclusiveMinimum === undefined &&
                  rawCase.exclusiveMaximum === undefined
                ) {
                  fail(`${rPath}/cases/${cIdx}`, 'Each unit_bounds case must specify at least one numeric bound.');
                }
                if (
                  typeof rawCase.minimum === 'number' &&
                  typeof rawCase.maximum === 'number' &&
                  rawCase.minimum > rawCase.maximum
                ) {
                  fail(`${rPath}/cases/${cIdx}`, 'minimum cannot exceed maximum.');
                }
                cases.push({
                  unit: unitVal,
                  ...(typeof rawCase.minimum === 'number' ? { minimum: rawCase.minimum } : {}),
                  ...(typeof rawCase.maximum === 'number' ? { maximum: rawCase.maximum } : {}),
                  ...(typeof rawCase.exclusiveMinimum === 'number'
                    ? { exclusiveMinimum: rawCase.exclusiveMinimum }
                    : {}),
                  ...(typeof rawCase.exclusiveMaximum === 'number'
                    ? { exclusiveMaximum: rawCase.exclusiveMaximum }
                    : {}),
                });
              }
              normalizedRules.push({ kind: 'unit_bounds', unitField, valueField, cases });
            } else if (rawRule.kind === 'require_any_of') {
              const fields = Array.isArray(rawRule.fields)
                ? rawRule.fields.filter((f): f is string => typeof f === 'string')
                : [];
              if (!fields.length || fields.some(f => !fieldMap.has(f))) {
                fail(`${rPath}/fields`, 'require_any_of.fields must reference declared fields on this type.');
                continue;
              }
              let whenAllMissing: string[] | undefined;
              if (rawRule.whenAllMissing !== undefined) {
                if (
                  !Array.isArray(rawRule.whenAllMissing) ||
                  !rawRule.whenAllMissing.length ||
                  rawRule.whenAllMissing.some(f => typeof f !== 'string' || !fieldMap.has(f))
                ) {
                  fail(`${rPath}/whenAllMissing`, 'whenAllMissing must reference declared fields on this type.');
                  continue;
                }
                whenAllMissing = [...rawRule.whenAllMissing];
              }
              normalizedRules.push({ kind: 'require_any_of', fields, ...(whenAllMissing ? { whenAllMissing } : {}) });
            } else {
              fail(`${rPath}/kind`, `Unsupported conditional rule kind "${String(rawRule.kind)}".`);
            }
          }
        }
      }

      const maxSizeBytes =
        rawType.maxSizeBytes === undefined
          ? MAX_DRAFT_RECORD_SIZE_BYTES
          : Number.isInteger(rawType.maxSizeBytes) &&
              rawType.maxSizeBytes >= 1024 &&
              rawType.maxSizeBytes <= MAX_DRAFT_RECORD_SIZE_BYTES
            ? rawType.maxSizeBytes
            : (() => {
                fail(
                  `${tPath}/maxSizeBytes`,
                  `maxSizeBytes must be an integer between 1024 and ${MAX_DRAFT_RECORD_SIZE_BYTES}.`,
                );
                return MAX_DRAFT_RECORD_SIZE_BYTES;
              })();

      normalizedTypes.push({
        name,
        oneRecord,
        description,
        identityKind: identityKind === 'observation' ? 'observation' : 'entity',
        identity,
        updateRule,
        missingValueRule,
        fields: normalizedFields,
        ...(normalizedRules.length ? { rules: normalizedRules } : {}),
        ...(rawType.immutable === true ? { immutable: true } : {}),
        maxSizeBytes,
        ...(isRecord(rawType.examples)
          ? {
              examples: {
                ...(Array.isArray(rawType.examples.valid)
                  ? { valid: rawType.examples.valid.filter(isRecord).slice(0, 5) }
                  : {}),
                ...(Array.isArray(rawType.examples.invalid)
                  ? {
                      invalid: rawType.examples.invalid
                        .filter(
                          (item): item is DraftNegativeExample =>
                            isRecord(item) && typeof item.description === 'string' && isRecord(item.data),
                        )
                        .slice(0, 5),
                    }
                  : {}),
              },
            }
          : {}),
      });
    }
  }

  // Validate typed links across types in the same module (reject dangling links!).
  const typeByName = new Map(normalizedTypes.map(t => [t.name, t]));
  const links: CompiledModuleProposal['links'] = [];
  for (const [tIndex, type] of normalizedTypes.entries()) {
    for (const [fIndex, field] of type.fields.entries()) {
      if (!field.references) continue;
      const targetType = typeByName.get(field.references.type);
      if (!targetType) {
        fail(
          `/types/${tIndex}/fields/${fIndex}/references`,
          `Dangling link: target type "${field.references.type}" does not exist in this module.`,
        );
        continue;
      }
      const targetField = targetType.fields.find(f => f.name === field.references!.field);
      if (!targetField) {
        fail(
          `/types/${tIndex}/fields/${fIndex}/references`,
          `Dangling link: target field "${field.references.type}.${field.references.field}" does not exist.`,
        );
        continue;
      }
      if (!targetType.identity.includes(targetField.name) || targetField.kind !== 'id') {
        fail(
          `/types/${tIndex}/fields/${fIndex}/references`,
          `Link target "${field.references.type}.${field.references.field}" must be a required scalar "id" identity field on "${targetType.name}".`,
        );
        continue;
      }
      if (targetType.name === type.name && targetField.name === field.name) {
        fail(
          `/types/${tIndex}/fields/${fIndex}/references`,
          `Field "${type.name}.${field.name}" cannot reference itself.`,
        );
        continue;
      }
      links.push({
        fromType: type.name,
        fromField: field.name,
        toType: targetType.name,
        toField: targetField.name,
        array: field.kind === 'id-array',
      });
    }
  }

  // Reject duplicate identity keys across supplied valid examples.
  for (const type of normalizedTypes) {
    if (!type.examples?.valid?.length) continue;
    const seenExampleIds = new Set<string>();
    for (const [eIdx, row] of type.examples.valid.entries()) {
      const idParts = type.identity.map(k => row[k]);
      if (idParts.every(v => v !== undefined && v !== null && v !== '')) {
        const key = idParts.map(String).join('\u001f');
        if (seenExampleIds.has(key)) {
          fail(
            `/types/${type.name}/examples/valid/${eIdx}`,
            `Duplicate identity key "${key}" in valid examples for "${type.name}".`,
          );
        }
        seenExampleIds.add(key);
      }
    }
  }

  if (diagnostics.length) {
    return { ok: false, diagnostics };
  }

  const opaqueId = options.opaqueId ?? generateOpaqueModuleId();
  if (!OPAQUE_ID_RE.test(opaqueId)) {
    return { ok: false, diagnostics: [{ path: '/opaqueId', message: 'Invalid opaque module ID.' }] };
  }
  const schemaVersion = options.schemaVersion ?? 1;
  const moduleUri =
    options.moduleUriOverride && isPrivateModuleUri(options.moduleUriOverride)
      ? options.moduleUriOverride
      : derivePrivateModuleUri(opaqueId, schemaVersion);
  if (isReservedModule(moduleUri)) {
    return {
      ok: false,
      diagnostics: [{ path: '/moduleUri', message: 'Derived URI collides with a reserved workspace module.' }],
    };
  }

  // Keep user-editable guidance separate from derived per-type guidance so recompiling a normalized draft is strictly idempotent.
  const editableGuidance =
    typeof raw.agentGuidance === 'string' && raw.agentGuidance.trim()
      ? cleanMultiline(raw.agentGuidance.trim(), 2000)
      : undefined;
  const composedGuidance = cleanMultiline(
    [
      editableGuidance ?? `${purpose} Not for: ${notFor}`,
      ...normalizedTypes.map(
        t =>
          `${t.name}: ${t.oneRecord}. Identity: ${t.identity.join(', ')} (${t.identityKind}). Updates: ${t.updateRule}. Missing values: ${t.missingValueRule}.`,
      ),
    ].join(' '),
    4000,
  );

  const normalizedDraft: ModuleDraft = {
    version: MODULE_DRAFT_VERSION,
    title,
    purpose,
    notFor,
    ...(editableGuidance ? { agentGuidance: editableGuidance } : {}),
    ...(keywords.length ? { keywords } : {}),
    ...(appViews?.length ? { appViews } : {}),
    ...(raw.sensitive === true ? { sensitive: true } : {}),
    provenance,
    types: normalizedTypes,
  };

  // Build deterministic ProtocolDefinition & closed Draft-07 JSON Schemas.
  const typesDef: ProtocolDefinition['types'] = {};
  const structureDef: ProtocolDefinition['structure'] = {};
  const schemas: Record<string, JsonSchema> = {};
  const identityFields: Record<string, string[]> = {};
  const sensitiveFields = new Set<string>();
  const compiledPaths: string[] = [];

  for (const type of normalizedTypes) {
    const schemaUri = `${moduleUri}/schemas/${type.name}`;
    typesDef[type.name] = {
      dataFormats: ['application/json'],
      encryptionRequired: true,
      schema: schemaUri,
    };
    structureDef[type.name] = {
      $size: { max: type.maxSizeBytes ?? MAX_DRAFT_RECORD_SIZE_BYTES },
      ...(type.immutable ? { $immutable: true } : {}),
    };
    compiledPaths.push(type.name);
    identityFields[type.name] = [...type.identity];

    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const field of type.fields) {
      const fieldSchema = compileFieldSchema(field);
      // Persist the normalized relationship contract in standard Draft-07 `$comment` so
      // contractHash changes when a typed reference is edited/removed and previews join accurately.
      if (field.references && isRecord(fieldSchema)) {
        fieldSchema.$comment = `briand-ref:${field.references.type}.${field.references.field}`;
      }
      properties[field.name] = fieldSchema;
      if (field.required) required.push(field.name);
      if (field.sensitive) sensitiveFields.add(field.name);
    }
    properties.source = buildProvenanceSchema();
    if (provenance === 'required') required.push('source');

    const schemaObj: Record<string, unknown> = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: schemaUri,
      type: 'object',
      additionalProperties: false,
      description: `${type.description} (${type.oneRecord})`,
      properties,
      required,
    };

    if (type.rules?.length === 1) {
      Object.assign(schemaObj, compileRuleBranch(type.rules[0]));
    } else if (type.rules && type.rules.length > 1) {
      schemaObj.allOf = type.rules.map(compileRuleBranch);
    }

    schemas[schemaUri] = schemaObj;
  }

  const metadata = sanitizeModuleMetadata({
    title: normalizedDraft.title,
    description: normalizedDraft.purpose,
    agentGuidance: composedGuidance,
  });

  const definition: ProtocolDefinition = {
    module: moduleUri,
    published: false,
    ...(metadata ? { metadata } : {}),
    types: typesDef,
    structure: structureDef,
  };

  // Model never sets publicLookupFields!
  const captureHints: ModuleCaptureHints = validateCaptureHints({
    ...(keywords.length ? { keywords } : {}),
    identityFields,
    ...(normalizedDraft.sensitive ? { sensitive: true } : {}),
    ...(sensitiveFields.size ? { sensitiveFields: [...sensitiveFields].sort() } : {}),
    ...(appViews?.length ? { appViews } : {}),
  })!;

  const bundleId = 'custom_' + (await sha256Hex(moduleUri)).slice(0, 20);
  const bundle: ProtocolBundle = {
    id: bundleId,
    label: normalizedDraft.title,
    description: normalizedDraft.purpose,
    source: 'imported',
    definition,
    schemas,
    capture: captureHints,
  };

  // Enforce BrowserProtocolService upper bounds BEFORE offering approval!
  const bounds = measureJsonBounds({
    definition,
    schemas,
    capture: captureHints,
    label: bundle.label,
    description: bundle.description,
  });
  if (bounds.bytes > MAX_BUNDLE_JSON_BYTES) {
    fail(
      '',
      `Compiled module bundle is ${bounds.bytes} bytes, exceeding the ${MAX_BUNDLE_JSON_BYTES}-byte browser ceiling.`,
    );
  }
  if (bounds.nodes > MAX_BUNDLE_NODES || bounds.maxDepth > MAX_BUNDLE_DEPTH) {
    fail(
      '',
      `Compiled module bundle exceeds complexity limits (nodes: ${bounds.nodes}/${MAX_BUNDLE_NODES}, depth: ${bounds.maxDepth}/${MAX_BUNDLE_DEPTH}).`,
    );
  }
  if (Object.keys(definition.types).length > 64 || Object.keys(schemas).length > 64) {
    fail('', 'Compiled module exceeds the 64-type / 64-schema limit.');
  }

  // Verify every compiled path is capture-eligible and app-reachable.
  const actualCapturePaths = captureDescriptors(bundle)
    .map(p => p.path)
    .sort();
  const expectedCapturePaths = [...compiledPaths].sort();
  if (canonicalJson(actualCapturePaths) !== canonicalJson(expectedCapturePaths)) {
    fail('/types', 'Not all compiled paths are eligible for encrypted JSON capture.');
  }
  const actualAppPaths = reachableAppPaths(bundle, [bundle]).sort();
  if (canonicalJson(actualAppPaths) !== canonicalJson(expectedCapturePaths)) {
    fail('/types', 'Not all compiled paths are reachable by the personal app bridge.');
  }
  if (protocolPaths(bundle).length !== normalizedTypes.length) {
    fail('/types', 'Compiled module structure paths do not match declared draft types.');
  }

  if (diagnostics.length) {
    return { ok: false, diagnostics };
  }

  const { previewRows, negativeExamples } = generatePreviewRowsAndNegatives(normalizedDraft);
  const contractHash = await sha256Hex(moduleFingerprintSource(bundle));
  const proposalHash = await sha256Hex(
    canonicalJson({
      draft: normalizedDraft,
      bundle,
      previewRows,
      negativeExamples,
    }),
  );
  const diffFromPrevious = options.previousDraft ? diffModuleDrafts(options.previousDraft, normalizedDraft) : undefined;

  return {
    ok: true,
    compiled: {
      opaqueId,
      schemaVersion,
      moduleUri,
      draft: normalizedDraft,
      bundle,
      proposalHash,
      contractHash,
      previewRows,
      negativeExamples,
      links,
      ...(diffFromPrevious ? { diffFromPrevious } : {}),
    },
  };
}

/**
 * Verify a compiled proposal's schemas, preview rows, and negative examples using a real
 * JSON Schema validator (Ajv in server or browser validation worker).
 */
export async function verifyCompiledModule(
  compiled: CompiledModuleProposal,
  validateSchema: (
    schema: JsonSchema,
    schemas: Record<string, JsonSchema>,
    value: unknown,
    compileOnly?: boolean,
  ) => Promise<{
    valid: boolean;
    errors: ReadonlyArray<{ instancePath?: string; message?: string; keyword?: string }>;
  }>,
): Promise<{ valid: boolean; diagnostics: ModuleDraftDiagnostic[] }> {
  const diagnostics: ModuleDraftDiagnostic[] = [];
  const { bundle, previewRows, negativeExamples } = compiled;

  // 1. Compile every schema document.
  for (const [uri, schema] of Object.entries(bundle.schemas)) {
    try {
      await validateSchema(schema, bundle.schemas, undefined, true);
    } catch (error) {
      diagnostics.push({ path: uri, message: error instanceof Error ? error.message : 'Schema failed to compile.' });
    }
  }
  if (diagnostics.length) return { valid: false, diagnostics };

  // 2. Every positive preview row AND any supplied draft valid examples must validate cleanly.
  const descriptors = new Map(captureDescriptors(bundle).map(d => [d.path, d]));
  for (const [typeName, rows] of Object.entries(previewRows)) {
    const desc = descriptors.get(typeName);
    if (!desc?.schema) {
      diagnostics.push({ path: `/${typeName}`, message: `Missing compiled schema for "${typeName}".` });
      continue;
    }
    for (const [idx, row] of rows.entries()) {
      const res = await validateSchema(desc.schema, bundle.schemas, row);
      if (!res.valid) {
        const msg = res.errors.map(e => `${e.instancePath || '(record)'} ${e.message ?? e.keyword}`).join('; ');
        diagnostics.push({
          path: `/${typeName}/examples/valid/${idx}`,
          message: `Preview row failed schema validation: ${msg}`,
        });
      }
    }
  }
  for (const type of compiled.draft.types) {
    const desc = descriptors.get(type.name);
    if (!desc?.schema || !type.examples?.valid?.length) continue;
    for (const [idx, row] of type.examples.valid.entries()) {
      const res = await validateSchema(desc.schema, bundle.schemas, row);
      if (!res.valid) {
        const msg = res.errors.map(e => `${e.instancePath || '(record)'} ${e.message ?? e.keyword}`).join('; ');
        diagnostics.push({
          path: `/${type.name}/examples/valid/${idx}`,
          message: `Supplied example failed schema validation: ${msg}`,
        });
      }
    }
  }

  // 3. Every negative example must fail validation!
  for (const [idx, neg] of negativeExamples.entries()) {
    const desc = descriptors.get(neg.type);
    if (!desc?.schema) continue;
    const res = await validateSchema(desc.schema, bundle.schemas, neg.data);
    if (res.valid) {
      diagnostics.push({
        path: `/${neg.type}/examples/invalid/${idx}`,
        message: `Negative example ("${neg.description}") unexpectedly passed schema validation.`,
      });
    } else if (neg.expectedInvalidPath && !res.errors.some(e => e.instancePath === neg.expectedInvalidPath)) {
      diagnostics.push({
        path: `/${neg.type}/examples/invalid/${idx}`,
        message: `Negative example failed, but not at expected path "${neg.expectedInvalidPath}".`,
      });
    }
  }

  return { valid: diagnostics.length === 0, diagnostics };
}

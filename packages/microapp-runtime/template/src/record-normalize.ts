export type SchemaNode = {
  $ref?: string;
  $comment?: string;
  type?: string | string[];
  format?: string;
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, SchemaNode>;
  additionalProperties?: boolean | SchemaNode;
  patternProperties?: Record<string, SchemaNode>;
  definitions?: Record<string, SchemaNode>;
  $defs?: Record<string, SchemaNode>;
  items?: SchemaNode;
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  allOf?: SchemaNode[];
  [key: string]: unknown;
};

type SchemaMap = Record<string, Record<string, unknown>>;

interface BriandTypedRef {
  field: string;
  targetType: string;
  targetField: string;
  array: boolean;
}

export const BRIAND_REF_COMMENT_RE = /^briand-ref:([a-z][a-zA-Z0-9]{0,47})\.([a-z][a-zA-Z0-9]{0,63})$/;

/** Resolve local `#/definitions/...`, `#/$defs/...`, and external bundled `$ref` pointers safely without cycles. */
export function resolveSchemaNode(
  node: Record<string, unknown> | undefined,
  rootSchema?: Record<string, unknown>,
  schemas?: SchemaMap,
  seen = new Set<string>(),
): SchemaNode | undefined {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node as SchemaNode | undefined;
  const schemaNode = node as SchemaNode;
  if (typeof schemaNode.$ref !== 'string' || !schemaNode.$ref) return schemaNode;
  const ref = schemaNode.$ref;
  if (seen.has(ref)) return schemaNode;
  const nextSeen = new Set(seen);
  nextSeen.add(ref);

  let target: unknown;
  let nextRoot = rootSchema;
  const localMatch = /^#\/(definitions|\$defs)\/([^/]+)$/.exec(ref);
  if (localMatch && rootSchema && typeof rootSchema === 'object' && !Array.isArray(rootSchema)) {
    const bucket = (localMatch[1] === '$defs' ? rootSchema.$defs : rootSchema.definitions) as
      | Record<string, unknown>
      | undefined;
    if (bucket && typeof bucket === 'object') target = bucket[decodeURIComponent(localMatch[2])];
  } else if (schemas) {
    const [baseUri, fragment] = ref.split('#');
    const externalRoot = baseUri ? schemas[baseUri] : rootSchema;
    if (externalRoot && typeof externalRoot === 'object' && !Array.isArray(externalRoot)) {
      nextRoot = externalRoot;
      if (!fragment) {
        target = externalRoot;
      } else {
        const fragMatch = /^\/(definitions|\$defs)\/([^/]+)$/.exec(fragment);
        if (fragMatch) {
          const bucket = (fragMatch[1] === '$defs' ? externalRoot.$defs : externalRoot.definitions) as
            | Record<string, unknown>
            | undefined;
          if (bucket && typeof bucket === 'object') target = bucket[decodeURIComponent(fragMatch[2])];
        }
      }
    }
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)) return schemaNode;
  const resolvedTarget =
    resolveSchemaNode(target as Record<string, unknown>, nextRoot, schemas, nextSeen) ?? (target as SchemaNode);
  // Preserve sibling keywords alongside the resolved target (Draft 2020-12 semantics).
  const { $ref: _ignoredRef, ...siblings } = schemaNode;
  return Object.keys(siblings).length ? { ...resolvedTarget, ...siblings } : resolvedTarget;
}

function collectObjectShape(
  node: SchemaNode | undefined,
  rootSchema?: SchemaNode,
  schemas?: SchemaMap,
  seen = new Set<SchemaNode>(),
): { properties: Record<string, SchemaNode>; required: Set<string>; allowsAdditional: boolean } {
  const properties: Record<string, SchemaNode> = {};
  const required = new Set<string>();
  let allowsAdditional = true;

  const visit = (current: SchemaNode | undefined) => {
    const resolved = resolveSchemaNode(current, rootSchema, schemas);
    if (!resolved || typeof resolved !== 'object' || seen.has(resolved)) return;
    seen.add(resolved);
    if (resolved.additionalProperties === false && !resolved.patternProperties) {
      allowsAdditional = false;
    }
    if (resolved.properties && typeof resolved.properties === 'object') {
      for (const [k, v] of Object.entries(resolved.properties)) {
        if (!(k in properties)) properties[k] = v;
      }
    }
    if (Array.isArray(resolved.required)) {
      for (const key of resolved.required) required.add(key);
    }
    if (Array.isArray(resolved.allOf)) {
      for (const branch of resolved.allOf) visit(branch);
    }
  };

  visit(node);
  return { properties, required, allowsAdditional };
}

function schemaTypes(node: SchemaNode | undefined, rootSchema?: SchemaNode, schemas?: SchemaMap): string[] {
  const resolved = resolveSchemaNode(node, rootSchema, schemas);
  if (!resolved) return [];
  const raw = Array.isArray(resolved.type) ? [...resolved.type] : resolved.type ? [resolved.type] : [];
  for (const branch of [...(resolved.oneOf ?? []), ...(resolved.anyOf ?? []), ...(resolved.allOf ?? [])]) {
    const sub = resolveSchemaNode(branch, rootSchema, schemas);
    if (typeof sub?.type === 'string') raw.push(sub.type);
    else if (Array.isArray(sub?.type)) raw.push(...sub.type);
  }
  return raw;
}

function schemaFormat(node: SchemaNode | undefined, rootSchema?: SchemaNode, schemas?: SchemaMap): string | undefined {
  const resolved = resolveSchemaNode(node, rootSchema, schemas);
  if (!resolved) return undefined;
  if (typeof resolved.format === 'string') return resolved.format;
  for (const branch of [...(resolved.oneOf ?? []), ...(resolved.anyOf ?? []), ...(resolved.allOf ?? [])]) {
    const sub = resolveSchemaNode(branch, rootSchema, schemas);
    if (typeof sub?.format === 'string') return sub.format;
  }
  return undefined;
}

/** True when a nested form value contains only blank strings, null, undefined, or empty objects/arrays. */
function isBlankFormValue(value: unknown, depth = 0): boolean {
  if (depth > 10) return false;
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0 || value.every(item => isBlankFormValue(item, depth + 1));
  if (typeof value === 'object') {
    const entries = Object.values(value as Record<string, unknown>);
    return entries.length === 0 || entries.every(entry => isBlankFormValue(entry, depth + 1));
  }
  return false;
}

function buildDefaultUserStatementSource(
  sourceNode: SchemaNode | undefined,
  rootSchema?: SchemaNode,
  schemas?: SchemaMap,
  nowIso?: string,
): Record<string, unknown> | undefined {
  const resolved = resolveSchemaNode(sourceNode, rootSchema, schemas);
  if (!resolved || typeof resolved !== 'object') return undefined;
  const shape = collectObjectShape(resolved, rootSchema, schemas);
  const kindSchema = resolveSchemaNode(shape.properties.kind, rootSchema, schemas);
  if (!kindSchema) return undefined;
  const allowsUserStatement =
    kindSchema.const === 'user-statement' ||
    (Array.isArray(kindSchema.enum) && kindSchema.enum.includes('user-statement'));
  if (!allowsUserStatement) return undefined;
  const out: Record<string, unknown> = { kind: 'user-statement' };
  if ('observedAt' in shape.properties || shape.allowsAdditional) {
    out.observedAt = nowIso ?? new Date().toISOString();
  }
  return out;
}

function localOffsetIso(localDateTime: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/.exec(localDateTime.trim());
  if (!match) return localDateTime;
  const [, day, hm, sec] = match;
  const base = `${day}T${hm}:${sec ?? '00'}`;
  const parsed = new Date(base);
  if (Number.isNaN(parsed.getTime())) return localDateTime;
  const offsetMin = -parsed.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${base}${sign}${hh}:${mm}`;
}

function normalizeValue(
  value: unknown,
  schema: SchemaNode | undefined,
  depth = 0,
  rootSchema?: SchemaNode,
  schemas?: SchemaMap,
  nowIso?: string,
): unknown {
  if (depth > 12 || !schema) return value;
  const resolved = resolveSchemaNode(schema, rootSchema, schemas) ?? schema;
  const types = schemaTypes(resolved, rootSchema, schemas);
  const format = schemaFormat(resolved, rootSchema, schemas);

  if (value === null) {
    return types.includes('null') ? null : undefined;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (types.includes('number') || types.includes('integer')) {
      if (trimmed !== '' && Number.isFinite(Number(trimmed))) return Number(trimmed);
    }
    if (types.includes('boolean') && !types.includes('string')) {
      if (trimmed === 'true') return true;
      if (trimmed === 'false') return false;
    }
    if (format === 'date' && /^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    if (format === 'date-time') {
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return localOffsetIso(`${trimmed}T09:00:00`);
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) return localOffsetIso(trimmed);
    }
    return value;
  }

  if (Array.isArray(value)) {
    const itemSchema = resolveSchemaNode(resolved.items, rootSchema, schemas);
    const itemTypes = schemaTypes(itemSchema, rootSchema, schemas);
    const allowNullItem = itemTypes.includes('null');
    const next: unknown[] = [];
    for (const item of value) {
      if (item === undefined || item === '') continue;
      if (item === null && !allowNullItem) continue;
      const normalizedItem = normalizeValue(item, itemSchema, depth + 1, rootSchema, schemas, nowIso);
      if (normalizedItem === undefined) continue;
      if (normalizedItem === '' && !itemTypes.includes('string')) continue;
      if (
        normalizedItem &&
        typeof normalizedItem === 'object' &&
        !Array.isArray(normalizedItem) &&
        Object.keys(normalizedItem).length === 0 &&
        itemSchema &&
        Object.keys(collectObjectShape(itemSchema, rootSchema, schemas).properties).length > 0
      ) {
        continue;
      }
      next.push(normalizedItem);
    }
    return next;
  }

  if (value && typeof value === 'object') {
    const shape = collectObjectShape(resolved, rootSchema, schemas);
    const { required, properties: props } = shape;
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (raw === undefined) continue;
      const childSchema = resolveSchemaNode(props[key], rootSchema, schemas);
      const childTypes = schemaTypes(childSchema, rootSchema, schemas);
      const isRequired = required.has(key);

      if (raw === null && !childTypes.includes('null')) continue;
      if (raw === '' && !isRequired) continue;

      // Drop completely blank optional sub-objects (e.g. an untouched form section `{ value: '', unit: '' }`).
      if (!isRequired && raw && typeof raw === 'object' && !Array.isArray(raw) && isBlankFormValue(raw)) {
        const childShape = collectObjectShape(childSchema, rootSchema, schemas);
        if (Object.keys(childShape.properties).length > 0 || childShape.required.size > 0 || !childSchema) {
          continue;
        }
      }

      const normalized = normalizeValue(raw, childSchema, depth + 1, rootSchema, schemas, nowIso);
      if (normalized === undefined) continue;
      if (normalized === '' && !isRequired) continue;
      if (
        !isRequired &&
        normalized &&
        typeof normalized === 'object' &&
        !Array.isArray(normalized) &&
        Object.keys(normalized).length === 0
      ) {
        const childShape = collectObjectShape(childSchema, rootSchema, schemas);
        if (Object.keys(childShape.properties).length > 0 || childShape.required.size > 0) {
          continue;
        }
      }
      out[key] = normalized;
    }

    if (depth === 0 && required.has('source') && out.source === undefined) {
      const defaultSource = buildDefaultUserStatementSource(props.source, rootSchema, schemas, nowIso);
      if (defaultSource) out.source = defaultSource;
    }
    return out;
  }

  return value;
}

/**
 * Normalize browser form inputs (datetime-local strings, blank optional fields/objects,
 * nulls, numeric text, local/external `$ref` schemas, and required `user-statement` source
 * provenance) against a module JSON schema.
 */
export function normalizeRecordForSchema(
  data: Record<string, unknown>,
  schema?: Record<string, unknown>,
  schemas?: Record<string, Record<string, unknown>>,
  nowIso?: string,
): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return data;
  const root = schema as SchemaNode;
  const schemaMap = schemas as SchemaMap | undefined;
  const normalized = normalizeValue(data, root, 0, root, schemaMap, nowIso);
  return normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? (normalized as Record<string, unknown>)
    : data;
}

function collectKnownPropertyKeys(
  node: SchemaNode | undefined,
  rootSchema?: SchemaNode,
  schemas?: SchemaMap,
  seen = new Set<SchemaNode>(),
): Map<string, SchemaNode> {
  const result = new Map<string, SchemaNode>();
  const visit = (current: SchemaNode | undefined) => {
    const resolved = resolveSchemaNode(current, rootSchema, schemas);
    if (!resolved || typeof resolved !== 'object' || seen.has(resolved)) return;
    seen.add(resolved);
    if (resolved.properties && typeof resolved.properties === 'object') {
      for (const [k, v] of Object.entries(resolved.properties)) {
        if (!result.has(k)) result.set(k, v);
      }
    }
    for (const group of [resolved.allOf, resolved.anyOf, resolved.oneOf]) {
      if (Array.isArray(group)) {
        for (const branch of group) visit(branch);
      }
    }
  };
  visit(node);
  return result;
}

function splitKnownAndUnknown(
  value: Record<string, unknown>,
  schema: SchemaNode | undefined,
  rootSchema?: SchemaNode,
  schemas?: SchemaMap,
  depth = 0,
): { known: Record<string, unknown>; unknown: Record<string, unknown> } {
  const knownProps = collectKnownPropertyKeys(schema, rootSchema, schemas);
  if (depth > 10 || knownProps.size === 0) {
    return { known: { ...value }, unknown: {} };
  }
  const known: Record<string, unknown> = {};
  const unknown: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const childSchema = knownProps.get(key);
    if (!childSchema) {
      unknown[key] = entry;
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const nested = splitKnownAndUnknown(
        entry as Record<string, unknown>,
        childSchema,
        rootSchema,
        schemas,
        depth + 1,
      );
      known[key] = nested.known;
      if (Object.keys(nested.unknown).length > 0) unknown[key] = nested.unknown;
    } else {
      known[key] = entry;
    }
  }
  return { known, unknown };
}

function reattachUnknownFields(
  validatedKnown: Record<string, unknown>,
  preservedUnknown: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > 10 || Object.keys(preservedUnknown).length === 0) return validatedKnown;
  const merged: Record<string, unknown> = { ...validatedKnown };
  for (const [key, extra] of Object.entries(preservedUnknown)) {
    if (!(key in merged)) {
      merged[key] = extra;
    } else if (
      merged[key] &&
      typeof merged[key] === 'object' &&
      !Array.isArray(merged[key]) &&
      extra &&
      typeof extra === 'object' &&
      !Array.isArray(extra)
    ) {
      merged[key] = reattachUnknownFields(
        merged[key] as Record<string, unknown>,
        extra as Record<string, unknown>,
        depth + 1,
      );
    }
  }
  return merged;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function deepEqualUnknown(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 20 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualUnknown(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqualUnknown((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], depth + 1)) {
      return false;
    }
  }
  return true;
}

function stripInheritedUnknownFields(
  value: Record<string, unknown>,
  existingUnknown: Record<string, unknown>,
  schema: SchemaNode | undefined,
  rootSchema?: SchemaNode,
  schemas?: SchemaMap,
  depth = 0,
): Record<string, unknown> {
  if (depth > 10 || Object.keys(existingUnknown).length === 0) return value;
  const knownProps = collectKnownPropertyKeys(schema, rootSchema, schemas);
  if (knownProps.size === 0) return value;
  const out: Record<string, unknown> = { ...value };
  for (const [key, unknownEntry] of Object.entries(existingUnknown)) {
    if (!(key in out)) continue;
    const childSchema = knownProps.get(key);
    if (!childSchema) {
      if (deepEqualUnknown(out[key], unknownEntry)) {
        delete out[key];
      }
    } else if (isPlainObject(out[key]) && isPlainObject(unknownEntry)) {
      out[key] = stripInheritedUnknownFields(out[key], unknownEntry, childSchema, rootSchema, schemas, depth + 1);
    }
  }
  return out;
}

/**
 * Forward-compatible patch preparation for strictly additive in-place module upgrades.
 *
 * - `toValidate`: the app's known fields merged with `patch` (strictly validated against the app's bundled schema).
 * - `toWrite`: `toValidate` with untouched unknown fields from `existing` (added by newer additive schema versions) re-attached.
 *
 * If the caller supplied a patch with keys unknown to the app's schema that were NOT already present
 * on `existing`, those keys stay in `toValidate` so schema validation rejects hallucinated fields.
 */
export function prepareForwardCompatiblePatch(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
  schema?: Record<string, unknown>,
  schemas?: Record<string, Record<string, unknown>>,
  options?: { mode?: 'merge' | 'replace'; nowIso?: string },
): { toValidate: Record<string, unknown>; toWrite: Record<string, unknown> } {
  const mode = options?.mode ?? 'merge';
  const root = schema as SchemaNode | undefined;
  const schemaMap = schemas as SchemaMap | undefined;
  const { known: existingKnown, unknown: existingUnknown } = splitKnownAndUnknown(existing, root, root, schemaMap);

  let combined: Record<string, unknown>;
  if (mode === 'replace') {
    combined = { ...patch };
  } else {
    combined = { ...existingKnown };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete combined[key];
      } else {
        combined[key] = value;
      }
    }
  }
  // If an app copied `...record.data` including unknown fields from an additive upgrade (including
  // non-primitive objects/arrays and nested unknown fields), strip ONLY deep-equal inherited unknown
  // fields from `toValidate` (they are re-attached into `toWrite`), while keeping any brand-new or
  // modified unknown fields the app invented so Ajv rejects typos.
  combined = stripInheritedUnknownFields(combined, existingUnknown, root, root, schemaMap);

  const toValidate = normalizeRecordForSchema(combined, schema, schemas, options?.nowIso);
  const toWrite = reattachUnknownFields(toValidate, existingUnknown);
  return { toValidate, toWrite };
}

/** Extract compiled `briand-ref:<targetType>.<targetField>` constraints from a custom module JSON schema. */
function extractBriandRefs(
  schema?: Record<string, unknown>,
  schemas?: Record<string, Record<string, unknown>>,
): BriandTypedRef[] {
  if (!schema || typeof schema !== 'object') return [];
  const root = schema as SchemaNode;
  const schemaMap = schemas as SchemaMap | undefined;
  const shape = collectObjectShape(root, root, schemaMap);
  const refs: BriandTypedRef[] = [];
  for (const [field, rawProp] of Object.entries(shape.properties)) {
    const prop = resolveSchemaNode(rawProp, root, schemaMap);
    if (!prop || typeof prop.$comment !== 'string') continue;
    const match = BRIAND_REF_COMMENT_RE.exec(prop.$comment.trim());
    if (!match) continue;
    refs.push({
      field,
      targetType: match[1],
      targetField: match[2],
      array: schemaTypes(prop, root, schemaMap).includes('array'),
    });
  }
  return refs;
}

/**
 * Validate compiled `briand-ref:<targetType>.<targetField>` foreign-key references on writable
 * custom-module mutations against live (or demo) target records before writing.
 */
export async function validateBriandRefs(
  data: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
  lookupTargetValues: (targetType: string, targetField: string) => Promise<ReadonlySet<string>>,
  schemas?: Record<string, Record<string, unknown>>,
  currentPath?: string,
): Promise<void> {
  const refs = extractBriandRefs(schema, schemas);
  if (!refs.length) return;
  const cache = new Map<string, ReadonlySet<string>>();
  for (const ref of refs) {
    const raw = data[ref.field];
    if (raw === undefined || raw === null) continue;
    const values = ref.array
      ? (Array.isArray(raw) ? raw : []).filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : typeof raw === 'string' && raw.trim().length > 0
        ? [raw]
        : [];
    if (!values.length) continue;

    // Prevent trivial self-reference to the exact record being written when targetType === currentPath.
    const selfId =
      currentPath && ref.targetType === currentPath && typeof data[ref.targetField] === 'string'
        ? String(data[ref.targetField])
        : undefined;

    const cacheKey = `${ref.targetType}.${ref.targetField}`;
    let existing = cache.get(cacheKey);
    if (!existing) {
      existing = await lookupTargetValues(ref.targetType, ref.targetField);
      cache.set(cacheKey, existing);
    }
    for (const val of values) {
      if (selfId && val === selfId) {
        throw new Error(`Field "${ref.field}" cannot reference this record itself ("${val}").`);
      }
      if (!existing.has(val)) {
        throw new Error(`Referenced ${ref.targetType}.${ref.targetField} "${val}" was not found.`);
      }
    }
  }
}

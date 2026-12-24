export type SchemaNode = {
  $ref?: string;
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

  const [baseUri, fragment] = ref.split('#');
  const nextRoot = baseUri ? schemas?.[baseUri] : rootSchema;
  let target: unknown;
  if (nextRoot && typeof nextRoot === 'object' && !Array.isArray(nextRoot)) {
    const m = fragment ? /^\/(definitions|\$defs)\/([^/]+)$/.exec(fragment) : null;
    const bucket = m ? (nextRoot[m[1]] as Record<string, unknown> | undefined) : undefined;
    target = !fragment
      ? nextRoot
      : bucket && typeof bucket === 'object'
        ? bucket[decodeURIComponent(m![2])]
        : undefined;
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

type SchemaNode = {
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
};

function schemaTypes(node: SchemaNode | undefined): string[] {
  if (!node) return [];
  const raw = Array.isArray(node.type) ? node.type : node.type ? [node.type] : [];
  for (const branch of [...(node.oneOf ?? []), ...(node.anyOf ?? [])]) {
    if (typeof branch?.type === 'string') raw.push(branch.type);
    else if (Array.isArray(branch?.type)) raw.push(...branch.type);
  }
  return raw;
}

function schemaFormat(node: SchemaNode | undefined): string | undefined {
  if (!node) return undefined;
  if (typeof node.format === 'string') return node.format;
  for (const branch of [...(node.oneOf ?? []), ...(node.anyOf ?? [])]) {
    if (typeof branch?.format === 'string') return branch.format;
  }
  return undefined;
}

export function localOffsetIso(localDateTime: string): string {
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

export function normalizeValue(value: unknown, schema: SchemaNode | undefined, depth = 0): unknown {
  if (depth > 12 || !schema) return value;
  const types = schemaTypes(schema);
  const format = schemaFormat(schema);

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
    return value
      .filter(item => item !== undefined && item !== '')
      .map(item => normalizeValue(item, schema.items, depth + 1));
  }

  if (value && typeof value === 'object') {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const props = schema.properties ?? {};
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (raw === undefined) continue;
      if (raw === '' && !required.has(key)) continue;
      const childSchema = props[key];
      const normalized = normalizeValue(raw, childSchema, depth + 1);
      if (normalized === '' && !required.has(key)) continue;
      out[key] = normalized;
    }
    return out;
  }

  return value;
}

/** Normalize browser form inputs (datetime-local strings, blank optional fields, numeric text) against a module JSON schema. */
export function normalizeRecordForSchema(data: Record<string, unknown>, schema?: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return data;
  const normalized = normalizeValue(data, schema as SchemaNode, 0);
  return normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? (normalized as Record<string, unknown>)
    : data;
}

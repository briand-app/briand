import { createHash } from 'node:crypto';
import { resolveSchemaNode } from '@briand/microapp-runtime/record-normalize';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { canonicalJson, cidFromDigest32, isRecord } from '@briand/shared/record-schema';

export { resolveSchemaNode as resolveFixtureSchemaRef };

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const demoCid = (seed: string) => cidFromDigest32(createHash('sha256').update(seed).digest());
const SYNTHETIC_CID_RE = /^bafyrei[a-z2-7]{52}$/;
const HISTORICAL_DATE_RE =
  /(?:birth|born|created|updated|recorded|occurred|published|purchased|acquired|completed|finished|paid|signed|logged|observed|measured|issued|readAt|listenedAt|watchedAt)/i;
const SCHEDULE_DATE_RE =
  /^(?:starts|ends|due|scheduled|start|end|checkIn|checkOut|departure|arrival|date|remind|deadline)/i;

// Shared synthetic Miami demo venues used for both fixture synthesis and offline geocoding mocks.
export const SAMPLE_DEMO_GEO_POINTS = [
  {
    lon: -80.1918,
    lat: 25.7743,
    name: 'Downtown Arts District',
    address: 'Downtown Arts District, 200 E Flagler St, Miami, FL',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1335,
    lat: 25.7955,
    name: 'Waterfront Pavilion',
    address: 'Waterfront Pavilion, 1901 Convention Center Dr, Miami Beach, FL',
    city: 'Miami Beach',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1993,
    lat: 25.8011,
    name: 'Wynwood Walls Plaza',
    address: 'Wynwood Walls Plaza, 2516 NW 2nd Ave, Miami, FL',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1929,
    lat: 25.8132,
    name: 'Design District Gallery',
    address: 'Design District Gallery, 140 NE 39th St, Miami, FL',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.2374,
    lat: 25.7271,
    name: 'Bayfront Terrace',
    address: 'Bayfront Terrace, 3385 Pan American Dr, Coconut Grove, FL',
    city: 'Coconut Grove',
    state: 'Florida',
    country: 'United States',
  },
] as const;

const catalogByModule = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle]));

export function utcDateString(dayOffset = 0, nowMs = Date.now()): string {
  const dt = new Date(nowMs);
  return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() + dayOffset))
    .toISOString()
    .slice(0, 10);
}

function parseIsoDayMs(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value);
  if (!m) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : undefined;
}

export function resolveFixtureDateAnchor(
  fixtureDate?: string,
  nowMs = Date.now(),
): { fixtureDate: string; anchorMs: number } {
  if (typeof fixtureDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fixtureDate)) {
    const ms = parseIsoDayMs(fixtureDate);
    if (ms !== undefined && new Date(ms).toISOString().slice(0, 10) === fixtureDate) {
      return { fixtureDate, anchorMs: ms };
    }
  }
  const resolved = utcDateString(0, nowMs);
  return { fixtureDate: resolved, anchorMs: parseIsoDayMs(resolved)! };
}

function shiftIsoDate(value: string, dayOffset: number): string | undefined {
  if (dayOffset === 0) return value;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const dt = new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]) + dayOffset));
    return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString().slice(0, 10);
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
    return Number.isNaN(dt.getTime()) ? undefined : `${dt.toISOString().slice(0, 19)}${dateTime[7] || 'Z'}`;
  }
  return undefined;
}

interface RecordRefInfo {
  isArray: boolean;
  targetModuleConst?: string;
  allowModuleUri: boolean;
  allowModulePath: boolean;
  allowContextId: boolean;
}

function inspectRecordRef(node: any, rootSchema?: any, schemas?: Record<string, any>): RecordRefInfo | undefined {
  const resolved = resolveSchemaNode(node, rootSchema, schemas);
  if (!isRecord(resolved)) return undefined;
  if (resolved.type === 'array' && isRecord(resolved.items)) {
    const inner = inspectRecordRef(resolved.items, rootSchema, schemas);
    return inner ? { ...inner, isArray: true } : undefined;
  }
  if (!isRecord(resolved.properties)) return undefined;
  const props = resolved.properties as Record<string, any>;
  const req = Array.isArray(resolved.required) ? resolved.required : [];
  if (!isRecord(props.recordId) || !req.includes('recordId')) return undefined;
  const allowModuleUri = isRecord(props.moduleUri);
  const allowModulePath = isRecord(props.modulePath);
  if (!allowModuleUri && !allowModulePath) return undefined;
  const uriProp = allowModuleUri ? resolveSchemaNode(props.moduleUri, rootSchema, schemas) : undefined;
  return {
    isArray: false,
    ...(typeof uriProp?.const === 'string' ? { targetModuleConst: uriProp.const } : {}),
    allowModuleUri,
    allowModulePath,
    allowContextId: isRecord(props.contextId),
  };
}

/** Only catalog schemas shipped with Briand contribute examples (never private imports). */
function catalogExampleRows(
  module: AppBuildPackage['modules'][number],
  schemaUri: string | undefined,
  anchorMs: number,
): Record<string, unknown>[] | undefined {
  if (module.source !== 'catalog' || !schemaUri) return undefined;
  const catalogSchema = catalogByModule.get(module.definition.module)?.schemas[schemaUri];
  if (!isRecord(catalogSchema) || canonicalJson(catalogSchema) !== canonicalJson(module.schemas[schemaUri])) {
    return undefined;
  }
  const examples = Array.isArray(catalogSchema.examples) ? catalogSchema.examples.filter(isRecord) : [];
  if (!examples.length) return undefined;

  const targetStartMs = parseIsoDayMs(utcDateString(2, anchorMs))!;
  const safeStateCycle = !catalogSchema.allOf && !catalogSchema.if;

  return Array.from({ length: 3 }, (_, i) => {
    const row = structuredClone(examples[i % examples.length]!);
    if (safeStateCycle) {
      for (const key of ['status', 'state']) {
        const prop = catalogSchema.properties?.[key];
        if (isRecord(prop) && Array.isArray(prop.enum) && prop.enum.length) {
          row[key] = prop.enum[i % prop.enum.length];
        }
      }
    }
    const labelKey = ['title', 'name', 'headline', 'label'].find(k => typeof row[k] === 'string');
    if (labelKey && i > 0) row[labelKey] = `${row[labelKey]} ${i + 1}`;
    if (typeof row.symbol === 'string') row.symbol = `DEMO${i + 1}`;
    if (isRecord(row.instrument) && typeof row.instrument.symbol === 'string') row.instrument.symbol = `DEMO${i + 1}`;

    let earliestMs: number | undefined;
    const scheduleKeys: string[] = [];
    for (const [k, v] of Object.entries(row)) {
      if (typeof v !== 'string' || HISTORICAL_DATE_RE.test(k)) continue;
      if (!SCHEDULE_DATE_RE.test(k) && !/(?:At|On|Date)$/.test(k)) continue;
      const ms = parseIsoDayMs(v);
      if (ms === undefined) continue;
      scheduleKeys.push(k);
      if (earliestMs === undefined || ms < earliestMs) earliestMs = ms;
    }
    const reanchorDays =
      earliestMs !== undefined && earliestMs < targetStartMs
        ? Math.round((targetStartMs - earliestMs) / 86_400_000)
        : 0;
    for (const k of scheduleKeys) {
      const shifted = shiftIsoDate(row[k] as string, reanchorDays + i * 2);
      if (shifted) row[k] = shifted;
    }
    return row;
  });
}

function synthValue(
  rawSchema: any,
  field: string,
  depth: number,
  rowIndex: number,
  rootSchema: any,
  schemas: Record<string, any> | undefined,
  anchorMs: number,
): unknown {
  if (!rawSchema || depth > 8) return null;
  const schema: any = resolveSchemaNode(rawSchema, rootSchema, schemas);
  if (!schema) return null;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[rowIndex % schema.enum.length];

  if (depth > 0) {
    const refInfo = inspectRecordRef(schema, rootSchema, schemas);
    if (refInfo && !refInfo.isArray) {
      return {
        recordId: demoCid(`fixture-ref:${field}:${rowIndex + 1}`),
        ...(refInfo.allowModuleUri
          ? { moduleUri: refInfo.targetModuleConst ?? 'https://enbox.id/modules/places/v1' }
          : {}),
        ...(refInfo.allowModulePath ? { modulePath: 'item' } : {}),
      };
    }
  }

  const type = Array.isArray(schema.type)
    ? schema.type.includes('integer')
      ? 'integer'
      : schema.type.includes('number')
        ? 'number'
        : (schema.type.find((t: string) => t !== 'null') ?? schema.type[0])
    : schema.type;

  if (type === 'object' || schema.properties) {
    const props = isRecord(schema.properties) ? (schema.properties as Record<string, any>) : {};
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
    const constrained = Boolean(schema.allOf || schema.oneOf || schema.anyOf || schema.if);
    const selectedKeys = [
      ...Object.keys(props).filter(k => required.has(k)),
      ...(constrained
        ? []
        : Object.keys(props)
            .filter(
              k =>
                !required.has(k) &&
                !/password|secret|license|passport|number|address/i.test(k) &&
                !inspectRecordRef(props[k], rootSchema, schemas),
            )
            .slice(0, 8)),
    ];
    const obj: Record<string, unknown> = {};
    for (const k of selectedKeys) {
      obj[k] = synthValue(props[k], k, depth + 1, rowIndex, rootSchema, schemas, anchorMs);
    }
    if (Array.isArray(schema.allOf)) {
      for (const clause of schema.allOf) {
        if (!isRecord(clause) || !isRecord(clause.if) || !isRecord(clause.then) || !isRecord(clause.if.properties)) {
          continue;
        }
        const matched = Object.entries(clause.if.properties).every(
          ([k, cond]) => isRecord(cond) && 'const' in cond && obj[k] === cond.const,
        );
        if (!matched) continue;
        const needed: string[] = Array.isArray(clause.then.required)
          ? clause.then.required
          : Array.isArray(clause.then.anyOf) &&
              isRecord(clause.then.anyOf[0]) &&
              Array.isArray(clause.then.anyOf[0].required)
            ? clause.then.anyOf[0].required
            : [];
        for (const reqKey of needed) {
          if (!(reqKey in obj) && props[reqKey]) {
            obj[reqKey] = synthValue(props[reqKey], reqKey, depth + 1, rowIndex, rootSchema, schemas, anchorMs);
          }
        }
      }
    }
    return obj;
  }

  if (schema.anyOf || schema.oneOf) {
    return synthValue((schema.anyOf ?? schema.oneOf)[0], field, depth + 1, rowIndex, rootSchema, schemas, anchorMs);
  }
  if (type === 'array') {
    const count = Math.min(8, Math.max(1, Number.isInteger(schema.minItems) ? Number(schema.minItems) : 1));
    return Array.from({ length: count }, (_, idx) =>
      synthValue(schema.items, field, depth + 1, rowIndex * count + idx, rootSchema, schemas, anchorMs),
    );
  }
  if (type === 'boolean') return rowIndex % 2 === 1;
  if (type === 'number' || type === 'integer') {
    const isInt = type === 'integer';
    const min =
      typeof schema.exclusiveMinimum === 'number'
        ? isInt
          ? Math.floor(schema.exclusiveMinimum) + 1
          : schema.exclusiveMinimum + 0.25
        : typeof schema.minimum === 'number'
          ? schema.minimum
          : undefined;
    const max =
      typeof schema.exclusiveMaximum === 'number'
        ? isInt
          ? Math.ceil(schema.exclusiveMaximum) - 1
          : schema.exclusiveMaximum - 0.25
        : typeof schema.maximum === 'number'
          ? schema.maximum
          : undefined;
    if (min !== undefined && max !== undefined) {
      const raw = min + (Math.max(0, max - min) * ((rowIndex % 3) + 1)) / 4;
      return Math.min(max, Math.max(min, isInt ? Math.round(raw) : Math.round(raw * 100) / 100));
    }
    const candidate = Math.max(min ?? 0, min !== undefined && min > 3 ? min : isInt ? 3 : 3.5) + rowIndex * 2;
    return max !== undefined ? Math.min(candidate, max) : candidate;
  }
  if (schema.format === 'date' || /date$/i.test(field)) {
    const base = HISTORICAL_DATE_RE.test(field) ? utcDateString(-3, anchorMs) : utcDateString(2, anchorMs);
    const isEnd = /(?:^end|ends(?:At|On|Date)?$|checkOut|arrival|until)/i.test(field);
    return shiftIsoDate(base, rowIndex * 2 + (isEnd ? 1 : 0)) ?? base;
  }
  if (schema.format === 'date-time') {
    const base = HISTORICAL_DATE_RE.test(field) ? utcDateString(-3, anchorMs) : utcDateString(2, anchorMs);
    const isEnd = /(?:^end|ends(?:At|On|Date)?$|checkOut|arrival|until)/i.test(field);
    const ts = `${base}T${isEnd ? '12:00:00Z' : '10:00:00Z'}`;
    return shiftIsoDate(ts, rowIndex * 2) ?? ts;
  }
  if (schema.format === 'email') return `sample${rowIndex + 1}@example.com`;
  if (schema.format === 'uri' || schema.pattern === '^https://' || /url|website/i.test(field)) {
    return `https://example.com/item-${rowIndex + 1}`;
  }
  if (/symbol|ticker/i.test(field)) return `DEMO${rowIndex + 1}`;
  if (/currency|country/i.test(field)) return field.toLowerCase().includes('country') ? 'US' : 'USD';
  if (/location|venue/i.test(field)) {
    return SAMPLE_DEMO_GEO_POINTS[rowIndex % 3]!.address.slice(0, Math.max(1, schema.maxLength ?? 100));
  }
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

export function generateAppFixtures(
  input: Pick<AppBuildPackage, 'manifest' | 'modules'>,
  anchorMs = Date.now(),
): Record<string, unknown[]> {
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
  const rowsByKey = new Map<string, EmittedFixtureRow[]>();

  const lineageKeys = (key: string): string[] => {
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
  };

  for (const { module, path, key } of selected) {
    const ancestorKeys = lineageKeys(key);
    if (!ancestorKeys.length) {
      rowsByKey.set(key, []);
      continue;
    }
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    const examples = catalogExampleRows(module, path.schemaUri, anchorMs);
    const createdBase = `${utcDateString(0, anchorMs)}T10:00:00Z`;
    const rows: EmittedFixtureRow[] = [];

    for (let i = 0; i < 3; i++) {
      const parts = ancestorKeys.map(ancestorKey => demoCid(`${ancestorKey}#row-${i + 1}`));
      const synth = examples ? undefined : synthValue(schema, 'value', 0, i, schema, module.schemas, anchorMs);
      const data: Record<string, unknown> = examples?.[i] ?? (isRecord(synth) ? synth : {});
      rows.push({
        id: parts.at(-1)!,
        contextId: parts.join('/'),
        ...(parts.length > 1 ? { parentContextId: parts.slice(0, -1).join('/') } : {}),
        data,
        dataCid: demoCid(`${key}#data-${i + 1}#${canonicalJson(data)}`),
        createdAt: shiftIsoDate(createdBase, i) ?? createdBase,
        updatedAt: shiftIsoDate(createdBase, i) ?? createdBase,
      });
    }
    rowsByKey.set(key, rows);
  }

  // Pass 2: connect RecordReference fields to real emitted CIDs across intra- and co-selected modules.
  const populated = selected.filter(item => (rowsByKey.get(item.key)?.length ?? 0) > 0);
  const pickModulePath = (moduleUri: string, preferredPath?: string) => {
    const cands = populated.filter(item => item.module.definition.module === moduleUri);
    return (
      (preferredPath ? cands.find(item => item.path.path === preferredPath) : undefined) ??
      cands.find(item => !item.path.parentPath) ??
      cands[0]
    );
  };
  const resolveRefTarget = (
    source: (typeof selected)[number],
    fieldName: string,
    info: RecordRefInfo,
    existingRef: unknown,
    allowGenericFallback: boolean,
  ) => {
    const obj = Array.isArray(existingRef) ? existingRef[0] : existingRef;
    const existingUri = isRecord(obj) && typeof obj.moduleUri === 'string' ? obj.moduleUri : undefined;
    const existingPath = isRecord(obj) && typeof obj.modulePath === 'string' ? obj.modulePath : undefined;
    if (info.targetModuleConst) return pickModulePath(info.targetModuleConst, existingPath);
    if (existingUri) {
      const matched = pickModulePath(existingUri, existingPath);
      if (matched) return matched;
    }
    const singular = fieldName.replace(/s$/, '').toLowerCase();
    const sameMod = populated.find(
      item =>
        item.module.definition.module === source.module.definition.module &&
        (item.path.path.toLowerCase() === fieldName.toLowerCase() ||
          item.path.path.toLowerCase() === singular ||
          item.path.path.split('/').at(-1)?.toLowerCase() === singular),
    );
    if (sameMod) return sameMod;
    const normField = singular.replace(/[^a-z0-9]/g, '');
    const otherMod = populated.find(
      item =>
        item.module.definition.module !== source.module.definition.module &&
        !item.path.parentPath &&
        (item.module.id.replace(/[^a-z0-9]/g, '').toLowerCase() === normField ||
          item.path.path.toLowerCase() === singular),
    );
    if (otherMod) return otherMod;
    if (allowGenericFallback && info.allowModuleUri && info.allowModulePath) {
      return populated.find(
        item => item.module.definition.module !== source.module.definition.module && !item.path.parentPath,
      );
    }
    return undefined;
  };

  for (const item of populated) {
    const { module, path, key } = item;
    const rows = rowsByKey.get(key)!;
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    if (!isRecord(schema) || !isRecord(schema.properties)) continue;
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
    const safeOptionalCrossLink = !schema.oneOf && !schema.allOf;
    const refFields = Object.entries(schema.properties)
      .map(([fieldName, prop]) => ({
        fieldName,
        info: inspectRecordRef(prop, schema, module.schemas),
        required: required.has(fieldName),
      }))
      .filter((entry): entry is { fieldName: string; info: RecordRefInfo; required: boolean } => Boolean(entry.info));
    if (!refFields.length) continue;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      let changed = false;
      for (const { fieldName, info, required: isReq } of refFields) {
        const hasField = Object.hasOwn(row.data, fieldName);
        const target = resolveRefTarget(
          item,
          fieldName,
          info,
          hasField ? row.data[fieldName] : undefined,
          safeOptionalCrossLink && !hasField,
        );
        if (target) {
          const isCross = target.module.definition.module !== module.definition.module;
          if (!hasField && (!isCross || !safeOptionalCrossLink)) continue;
          const targetRows = rowsByKey.get(target.key)!;
          const targetRow =
            target.key === key ? targetRows[(i + 1) % targetRows.length]! : targetRows[i % targetRows.length]!;
          const refObj: Record<string, string> = { recordId: targetRow.id };
          if (info.allowModuleUri) refObj.moduleUri = target.module.definition.module;
          if (info.allowModulePath) refObj.modulePath = target.path.path;
          if (info.allowContextId) refObj.contextId = targetRow.contextId;
          row.data[fieldName] = info.isArray ? [refObj] : refObj;
          changed = true;
        } else if (hasField) {
          if (!isReq) {
            delete row.data[fieldName];
            changed = true;
          } else {
            const patchCid = (entry: unknown, idx: number): unknown => {
              if (!isRecord(entry) || typeof entry.recordId !== 'string' || SYNTHETIC_CID_RE.test(entry.recordId)) {
                return entry;
              }
              changed = true;
              return { ...entry, recordId: demoCid(`${key}:${fieldName}:${i + 1}:${idx}`) };
            };
            row.data[fieldName] = Array.isArray(row.data[fieldName])
              ? row.data[fieldName].map(patchCid)
              : patchCid(row.data[fieldName], 0);
          }
        }
      }
      if (changed) row.dataCid = demoCid(`${key}#data-${i + 1}#${canonicalJson(row.data)}`);
    }
  }

  return Object.fromEntries(selected.map(({ key }) => [key, rowsByKey.get(key) ?? []]));
}

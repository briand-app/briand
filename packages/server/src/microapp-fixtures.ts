import { createHash } from 'node:crypto';
import { resolveSchemaNode } from '@briand/microapp-runtime/record-normalize';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { canonicalJson, cidFromDigest32, isRecord } from '@briand/shared/record-schema';

export { resolveSchemaNode as resolveFixtureSchemaRef };

const demoCid = (seed: string) => cidFromDigest32(createHash('sha256').update(seed).digest());
const SYNTHETIC_CID_RE = /^bafyrei[a-z2-7]{52}$/;
const HISTORICAL_DATE_RE =
  /(?:birth|born|created|updated|recorded|occurred|published|purchased|acquired|completed|finished|paid|signed|logged|observed|measured|issued|readAt|listenedAt|watchedAt)/i;
const SCHEDULE_DATE_RE =
  /^(?:starts|ends|due|scheduled|start|end|checkIn|checkOut|departure|arrival|date|remind|deadline)/i;

// Shared synthetic Miami demo venues used for both fixture synthesis and offline geocoding mocks.
const DEMO_GEO_SEEDS = [
  [-80.1918, 25.7743, 'Downtown Arts District', '200 E Flagler St', 'Miami'],
  [-80.1335, 25.7955, 'Waterfront Pavilion', '1901 Convention Center Dr', 'Miami Beach'],
  [-80.1993, 25.8011, 'Wynwood Walls Plaza', '2516 NW 2nd Ave', 'Miami'],
  [-80.1929, 25.8132, 'Design District Gallery', '140 NE 39th St', 'Miami'],
  [-80.2374, 25.7271, 'Bayfront Terrace', '3385 Pan American Dr', 'Coconut Grove'],
] as const;

export const SAMPLE_DEMO_GEO_POINTS = DEMO_GEO_SEEDS.map(([lon, lat, name, street, city]) => ({
  lon,
  lat,
  name,
  address: `${name}, ${street}, ${city}, FL`,
  city,
  state: 'Florida',
  country: 'United States',
}));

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
    if (ms !== undefined && new Date(ms).toISOString().slice(0, 10) === fixtureDate)
      return { fixtureDate, anchorMs: ms };
  }
  const resolved = utcDateString(0, nowMs);
  return { fixtureDate: resolved, anchorMs: parseIsoDayMs(resolved)! };
}

function shiftIsoDate(value: string, dayOffset: number): string | undefined {
  if (dayOffset === 0) return value;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(.*))?$/.exec(value);
  if (!m) return undefined;
  const hasTime = m[4] !== undefined;
  const dt = new Date(
    Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]) + dayOffset,
      hasTime ? (Number(m[4]) + dayOffset * 2) % 24 : 0,
      hasTime ? Number(m[5]) : 0,
      hasTime ? Number(m[6]) : 0,
    ),
  );
  if (Number.isNaN(dt.getTime())) return undefined;
  return hasTime ? `${dt.toISOString().slice(0, 19)}${m[7] || 'Z'}` : dt.toISOString().slice(0, 10);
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
  const props = isRecord(resolved.properties) ? (resolved.properties as Record<string, any>) : undefined;
  if (
    !props ||
    !isRecord(props.recordId) ||
    !Array.isArray(resolved.required) ||
    !resolved.required.includes('recordId')
  ) {
    return undefined;
  }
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
  if (!isRecord(catalogSchema) || canonicalJson(catalogSchema) !== canonicalJson(module.schemas[schemaUri]))
    return undefined;
  const examples = Array.isArray(catalogSchema.examples) ? catalogSchema.examples.filter(isRecord) : [];
  if (!examples.length) return undefined;

  const targetStartMs = parseIsoDayMs(utcDateString(2, anchorMs))!;
  const safeStateCycle = !catalogSchema.allOf && !catalogSchema.if;
  return Array.from({ length: 3 }, (_, i) => {
    const row = structuredClone(examples[i % examples.length]!);
    if (safeStateCycle) {
      for (const key of ['status', 'state']) {
        const prop = catalogSchema.properties?.[key];
        if (isRecord(prop) && Array.isArray(prop.enum) && prop.enum.length) row[key] = prop.enum[i % prop.enum.length];
      }
    }
    const labelKey = ['title', 'name', 'headline', 'label'].find(k => typeof row[k] === 'string');
    if (labelKey && i > 0) row[labelKey] = `${row[labelKey]} ${i + 1}`;
    if (typeof row.symbol === 'string') row.symbol = `DEMO${i + 1}`;
    if (isRecord(row.instrument) && typeof row.instrument.symbol === 'string') row.instrument.symbol = `DEMO${i + 1}`;

    let earliestMs: number | undefined;
    const scheduleKeys: string[] = [];
    for (const [k, v] of Object.entries(row)) {
      if (
        typeof v !== 'string' ||
        HISTORICAL_DATE_RE.test(k) ||
        (!SCHEDULE_DATE_RE.test(k) && !/(?:At|On|Date)$/.test(k))
      ) {
        continue;
      }
      const ms = parseIsoDayMs(v);
      if (ms === undefined) continue;
      scheduleKeys.push(k);
      if (earliestMs === undefined || ms < earliestMs) earliestMs = ms;
    }
    const reanchorDays =
      earliestMs !== undefined && earliestMs < targetStartMs
        ? Math.round((targetStartMs - earliestMs) / 86_400_000)
        : 0;
    for (const k of scheduleKeys) row[k] = shiftIsoDate(row[k] as string, reanchorDays + i * 2) ?? row[k];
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
        ...(refInfo.targetModuleConst ? { moduleUri: refInfo.targetModuleConst } : {}),
      };
    }
  }

  const type = Array.isArray(schema.type)
    ? (schema.type.find((t: string) => t === 'integer' || t === 'number') ??
      schema.type.find((t: string) => t !== 'null') ??
      schema.type[0])
    : schema.type;

  if (type === 'object' || schema.properties) {
    const props = isRecord(schema.properties) ? (schema.properties as Record<string, any>) : {};
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
    const constrained = Boolean(schema.allOf || schema.oneOf || schema.anyOf || schema.if);
    const keys = [
      ...Object.keys(props).filter(k => required.has(k)),
      ...(constrained
        ? []
        : Object.keys(props)
            .filter(
              k =>
                !required.has(k) &&
                (!isRecord(props[k]) || !props[k].pattern) &&
                !inspectRecordRef(props[k], rootSchema, schemas),
            )
            .slice(0, 6)),
    ];
    const obj: Record<string, unknown> = {};
    for (const k of keys) obj[k] = synthValue(props[k], k, depth + 1, rowIndex, rootSchema, schemas, anchorMs);
    for (const clause of Array.isArray(schema.allOf) ? schema.allOf : []) {
      const ifProps = isRecord(clause?.if) && isRecord(clause.if.properties) ? clause.if.properties : undefined;
      if (!ifProps || !isRecord(clause.then)) continue;
      if (!Object.entries(ifProps).every(([k, c]) => isRecord(c) && 'const' in c && obj[k] === c.const)) continue;
      const needed: string[] = clause.then.required ?? clause.then.anyOf?.[0]?.required ?? [];
      for (const reqKey of needed)
        if (!(reqKey in obj) && props[reqKey])
          obj[reqKey] = synthValue(props[reqKey], reqKey, depth + 1, rowIndex, rootSchema, schemas, anchorMs);
    }
    return obj;
  }

  if (schema.anyOf || schema.oneOf)
    return synthValue((schema.anyOf ?? schema.oneOf)[0], field, depth + 1, rowIndex, rootSchema, schemas, anchorMs);
  if (type === 'array') {
    const count = Math.min(4, Math.max(1, Number.isInteger(schema.minItems) ? Number(schema.minItems) : 1));
    return Array.from({ length: count }, (_, idx) =>
      synthValue(schema.items, field, depth + 1, rowIndex * count + idx, rootSchema, schemas, anchorMs),
    );
  }
  if (type === 'boolean') return rowIndex % 2 === 1;
  if (type === 'number' || type === 'integer') {
    const candidate =
      Math.max(typeof schema.minimum === 'number' ? schema.minimum : 0, type === 'integer' ? 3 : 3.5) + rowIndex;
    return typeof schema.maximum === 'number' ? Math.min(candidate, schema.maximum) : candidate;
  }
  if (schema.format === 'date') return utcDateString(2 + rowIndex * 2, anchorMs);
  if (schema.format === 'date-time') return `${utcDateString(2 + rowIndex * 2, anchorMs)}T10:00:00Z`;
  if (schema.format === 'email') return `sample${rowIndex + 1}@example.com`;
  if (schema.format === 'uri') return `https://example.com/item-${rowIndex + 1}`;
  let value = `Sample ${field} ${rowIndex + 1}`;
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
        input.manifest.bindings.some(b => b.module === module.definition.module && b.paths.includes(path.path)),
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

  const createdBase = `${utcDateString(0, anchorMs)}T10:00:00Z`;
  for (const { module, path, key } of selected) {
    const ancestorKeys = lineageKeys(key);
    if (!ancestorKeys.length) {
      rowsByKey.set(key, []);
      continue;
    }
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    const examples = catalogExampleRows(module, path.schemaUri, anchorMs);
    rowsByKey.set(
      key,
      Array.from({ length: 3 }, (_, i) => {
        const parts = ancestorKeys.map(ancestorKey => demoCid(`${ancestorKey}#row-${i + 1}`));
        const synth = examples ? undefined : synthValue(schema, 'value', 0, i, schema, module.schemas, anchorMs);
        const data: Record<string, unknown> = examples?.[i] ?? (isRecord(synth) ? synth : {});
        const ts = shiftIsoDate(createdBase, i) ?? createdBase;
        return {
          id: parts.at(-1)!,
          contextId: parts.join('/'),
          ...(parts.length > 1 ? { parentContextId: parts.slice(0, -1).join('/') } : {}),
          data,
          dataCid: demoCid(`${key}#data-${i + 1}#${canonicalJson(data)}`),
          createdAt: ts,
          updatedAt: ts,
        };
      }),
    );
  }

  // Pass 2: link explicit RecordReference fields (const moduleUri or existing moduleUri) to emitted CIDs.
  const populated = selected.filter(item => (rowsByKey.get(item.key)?.length ?? 0) > 0);
  const pickModulePath = (moduleUri: string, preferredPath?: string) => {
    const cands = populated.filter(item => item.module.definition.module === moduleUri);
    return (
      (preferredPath ? cands.find(item => item.path.path === preferredPath) : undefined) ??
      cands.find(item => !item.path.parentPath) ??
      cands[0]
    );
  };

  for (const { module, path, key } of populated) {
    const rows = rowsByKey.get(key)!;
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    if (!isRecord(schema) || !isRecord(schema.properties)) continue;
    const refFields = Object.entries(schema.properties)
      .map(([fieldName, prop]) => ({ fieldName, info: inspectRecordRef(prop, schema, module.schemas) }))
      .filter((entry): entry is { fieldName: string; info: RecordRefInfo } => Boolean(entry.info));
    if (!refFields.length) continue;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      let changed = false;
      for (const { fieldName, info } of refFields) {
        const existing = Object.hasOwn(row.data, fieldName) ? row.data[fieldName] : undefined;
        const firstRef = Array.isArray(existing) ? existing[0] : existing;
        const targetUri =
          info.targetModuleConst ??
          (isRecord(firstRef) && typeof firstRef.moduleUri === 'string' ? firstRef.moduleUri : undefined);
        const preferredPath =
          isRecord(firstRef) && typeof firstRef.modulePath === 'string' ? firstRef.modulePath : undefined;
        const target = targetUri ? pickModulePath(targetUri, preferredPath) : undefined;
        if (target && (existing !== undefined || info.targetModuleConst)) {
          const targetRows = rowsByKey.get(target.key)!;
          const targetRow = targetRows[(target.key === key ? i + 1 : i) % targetRows.length]!;
          const refObj: Record<string, string> = {
            recordId: targetRow.id,
            ...(info.allowModuleUri ? { moduleUri: target.module.definition.module } : {}),
            ...(info.allowModulePath ? { modulePath: target.path.path } : {}),
            ...(info.allowContextId ? { contextId: targetRow.contextId } : {}),
          };
          row.data[fieldName] = info.isArray ? [refObj] : refObj;
          changed = true;
        } else if (existing !== undefined) {
          const patchCid = (entry: unknown, idx: number): unknown => {
            if (!isRecord(entry) || typeof entry.recordId !== 'string' || SYNTHETIC_CID_RE.test(entry.recordId))
              return entry;
            changed = true;
            return { ...entry, recordId: demoCid(`${key}:${fieldName}:${i + 1}:${idx}`) };
          };
          row.data[fieldName] = Array.isArray(existing) ? existing.map(patchCid) : patchCid(existing, 0);
        }
      }
      if (changed) row.dataCid = demoCid(`${key}#data-${i + 1}#${canonicalJson(row.data)}`);
    }
  }

  return Object.fromEntries(selected.map(({ key }) => [key, rowsByKey.get(key) ?? []]));
}

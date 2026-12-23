import { resolveSchemaNode } from '@briand/microapp-runtime/record-normalize';
import { isRecord } from '@briand/shared/record-schema';
import {
  demoCid,
  HISTORICAL_DATE_FIELD_RE,
  SAMPLE_DEMO_LOCATIONS,
  sha,
  shiftIsoCalendarString,
  utcDateString,
} from './dates.js';
import { inspectRecordRefSchema, type FixtureLinkContext } from './refs.js';

function applyConditionalFixtureRules(
  schema: any,
  obj: Record<string, unknown>,
  rowIndex: number,
  rootSchema?: any,
  schemas?: Record<string, any>,
  anchorMs = Date.now(),
): void {
  if (!isRecord(schema)) return;
  const props = isRecord(schema.properties) ? (schema.properties as Record<string, any>) : {};

  const applyBranch = (branch: any): void => {
    if (!isRecord(branch)) return;
    if (Array.isArray(branch.allOf)) {
      for (const sub of branch.allOf) applyBranch(sub);
    }
    if (isRecord(branch.if) && isRecord(branch.then)) {
      if (isRecord(branch.if.properties)) {
        let matched = true;
        for (const [k, cond] of Object.entries(branch.if.properties)) {
          if (isRecord(cond) && 'const' in cond) {
            if (obj[k] !== cond.const) {
              matched = false;
              break;
            }
          }
        }
        if (matched) {
          if (isRecord(branch.then.properties)) {
            for (const [k, subSchema] of Object.entries(branch.then.properties)) {
              if (k in obj && isRecord(subSchema)) {
                obj[k] = fixtureValue(
                  { ...(props[k] ?? {}), ...subSchema },
                  k,
                  1,
                  rowIndex,
                  undefined,
                  rootSchema,
                  schemas,
                  anchorMs,
                );
              }
            }
          }
          return;
        }
        if (isRecord(branch.else)) {
          applyBranch(branch.else);
          return;
        }
      }
      if (isRecord(branch.if.not) && Array.isArray(branch.if.not.anyOf) && Array.isArray(branch.then.anyOf)) {
        const missingList = branch.if.not.anyOf
          .flatMap((entry: any) => (isRecord(entry) && Array.isArray(entry.required) ? entry.required : []))
          .filter((k: unknown): k is string => typeof k === 'string');
        const allMissing = missingList.length > 0 && missingList.every((k: string) => !(k in obj));
        if (allMissing) {
          const choices = branch.then.anyOf
            .flatMap((entry: any) => (isRecord(entry) && Array.isArray(entry.required) ? entry.required : []))
            .filter((k: unknown): k is string => typeof k === 'string');
          if (choices.length && !choices.some((k: string) => k in obj)) {
            const first = choices[0]!;
            if (props[first])
              obj[first] = fixtureValue(props[first], first, 1, rowIndex, undefined, rootSchema, schemas, anchorMs);
          }
        }
      }
    } else if (Array.isArray(branch.anyOf)) {
      const choices = branch.anyOf
        .flatMap((entry: any) => (isRecord(entry) && Array.isArray(entry.required) ? entry.required : []))
        .filter((k: unknown): k is string => typeof k === 'string');
      if (choices.length && !choices.some((k: string) => k in obj)) {
        const first = choices[0]!;
        if (props[first])
          obj[first] = fixtureValue(props[first], first, 1, rowIndex, undefined, rootSchema, schemas, anchorMs);
      }
    }
  };

  applyBranch(schema);
}

export function fixtureValue(
  rawSchema: any,
  field = 'value',
  depth = 0,
  rowIndex = 0,
  linkContext?: FixtureLinkContext,
  rootSchema?: any,
  schemas?: Record<string, any>,
  anchorMs = Date.now(),
): unknown {
  if (!rawSchema || depth > 8) return null;
  const root = rootSchema ?? rawSchema;
  const schema: any = resolveSchemaNode(rawSchema, root, schemas);
  if (!schema) return null;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[rowIndex % schema.enum.length];
  if (depth > 0) {
    const refInfo = inspectRecordRefSchema(schema, root, schemas);
    if (refInfo && !refInfo.isArray) {
      const obj: Record<string, string> = {
        recordId: demoCid(`fixture-ref:${linkContext?.moduleUri ?? ''}:${field}:${rowIndex + 1}`),
      };
      if (refInfo.allowModuleUri) obj.moduleUri = refInfo.targetModuleConst ?? 'https://enbox.id/modules/places/v1';
      if (refInfo.allowModulePath) obj.modulePath = 'item';
      return obj;
    }
  }
  // Check object shape BEFORE schema.anyOf / schema.oneOf so root `require_any_of` rules
  // (`anyOf: [{ required: [...] }, ...]`) preserve the object schema instead of collapsing.
  if (schema.type === 'object' || schema.properties) {
    const entries = Object.entries(schema.properties ?? {});
    const requiredSet = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
    const requiredEntries = entries.filter(([key]) => requiredSet.has(key));
    const optionalEntries = entries
      .filter(([key]) => !requiredSet.has(key) && !/password|secret|license|passport|number|address/i.test(key))
      .slice(0, 16);
    const selectedEntries = [...requiredEntries, ...optionalEntries];
    const obj: Record<string, unknown> = {};
    for (const [key, value] of selectedEntries) {
      if (!requiredSet.has(key) && inspectRecordRefSchema(value, root, schemas)) {
        continue;
      }
      if (depth === 0 && linkContext) {
        const ref = linkContext.refs.get(key);
        if (ref) {
          const targetKey = `${linkContext.moduleUri}#${ref.targetType}.${ref.targetField}`;
          const targetVals = linkContext.generatedValues.get(targetKey);
          if (ref.targetType === linkContext.currentPath) {
            if (rowIndex === 0 && !requiredSet.has(key)) continue;
            if (targetVals?.length) {
              const chosen = targetVals[0];
              obj[key] = ref.array ? [chosen] : chosen;
              continue;
            }
          } else if (targetVals?.length) {
            const chosen = targetVals[rowIndex % targetVals.length];
            obj[key] = ref.array ? [chosen] : chosen;
            continue;
          }
        }
      }
      obj[key] = fixtureValue(value, key, depth + 1, rowIndex, linkContext, root, schemas, anchorMs);
    }
    if (depth === 0) applyConditionalFixtureRules(schema, obj, rowIndex, root, schemas, anchorMs);
    return obj;
  }
  if (schema.anyOf || schema.oneOf)
    return fixtureValue(
      (schema.anyOf ?? schema.oneOf)[0],
      field,
      depth + 1,
      rowIndex,
      linkContext,
      root,
      schemas,
      anchorMs,
    );
  if (schema.type === 'array') {
    const count = Math.min(8, Math.max(1, Number.isInteger(schema.minItems) ? Number(schema.minItems) : 1));
    return Array.from({ length: count }, (_, idx) =>
      fixtureValue(schema.items, field, depth + 1, rowIndex * count + idx, linkContext, root, schemas, anchorMs),
    );
  }
  if (schema.type === 'boolean') return rowIndex % 2 === 1;
  if (schema.type === 'number' || schema.type === 'integer') {
    const isInt = schema.type === 'integer';
    const minFloor =
      typeof schema.exclusiveMinimum === 'number'
        ? isInt
          ? Math.floor(schema.exclusiveMinimum) + 1
          : schema.exclusiveMinimum + 0.25
        : typeof schema.minimum === 'number'
          ? schema.minimum
          : undefined;
    const maxCeil =
      typeof schema.exclusiveMaximum === 'number'
        ? isInt
          ? Math.ceil(schema.exclusiveMaximum) - 1
          : schema.exclusiveMaximum - 0.25
        : typeof schema.maximum === 'number'
          ? schema.maximum
          : undefined;
    if (minFloor !== undefined && maxCeil !== undefined) {
      const span = Math.max(0, maxCeil - minFloor);
      const raw = minFloor + (span * ((rowIndex % 3) + 1)) / 4;
      return Math.min(maxCeil, Math.max(minFloor, isInt ? Math.round(raw) : Math.round(raw * 100) / 100));
    }
    const base = Math.max(minFloor ?? 0, minFloor !== undefined && minFloor > 3 ? minFloor : isInt ? 3 : 3.5);
    const candidate = base + rowIndex * 2;
    return maxCeil !== undefined ? Math.min(candidate, maxCeil) : candidate;
  }
  if (schema.format === 'date' || /date$/i.test(field)) {
    const baseDate = HISTORICAL_DATE_FIELD_RE.test(field) ? utcDateString(-3, anchorMs) : utcDateString(2, anchorMs);
    const isEndField = /(?:^end|ends(?:At|On|Date)?$|checkOut|arrival|until)/i.test(field);
    return shiftIsoCalendarString(baseDate, rowIndex * 2 + (isEndField ? 1 : 0)) ?? baseDate;
  }
  if (schema.format === 'date-time') {
    const baseDate = HISTORICAL_DATE_FIELD_RE.test(field) ? utcDateString(-3, anchorMs) : utcDateString(2, anchorMs);
    const isEndField = /(?:^end|ends(?:At|On|Date)?$|checkOut|arrival|until)/i.test(field);
    const baseTs = `${baseDate}T${isEndField ? '12:00:00Z' : '10:00:00Z'}`;
    return shiftIsoCalendarString(baseTs, rowIndex * 2) ?? baseTs;
  }
  if (schema.format === 'email') return `sample${rowIndex + 1}@example.com`;
  if (schema.format === 'uri' || schema.pattern === '^https://' || /url|website/i.test(field))
    return `https://example.com/item-${rowIndex + 1}`;
  if (/symbol|ticker/i.test(field)) return `DEMO${rowIndex + 1}`;
  if (/currency|country/i.test(field)) return field.toLowerCase().includes('country') ? 'US' : 'USD';
  if (/location|venue/i.test(field))
    return SAMPLE_DEMO_LOCATIONS[rowIndex % SAMPLE_DEMO_LOCATIONS.length]!.slice(
      0,
      Math.max(1, schema.maxLength ?? 100),
    );
  if (schema.pattern === '^[0-9a-f]{64}$') return sha(`demo-${field}-${rowIndex + 1}`);
  let value = schema.pattern === '^\\S+$' ? `demo-${field}-${rowIndex + 1}` : `Sample ${field} ${rowIndex + 1}`;
  const minLen = typeof schema.minLength === 'number' ? schema.minLength : 0;
  const maxLen = Math.max(1, typeof schema.maxLength === 'number' ? schema.maxLength : 100);
  if (value.length < minLen) value = value.padEnd(Math.min(minLen, maxLen), 'x');
  return value.slice(0, maxLen);
}

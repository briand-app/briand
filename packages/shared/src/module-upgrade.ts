import { canonicalJson, isRecord, type JsonSchema, type ProtocolBundle } from './record-schema.js';

export interface AdditiveUpgradeResult {
  additive: boolean;
  reasons: string[];
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function asTypeList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return asStringArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

function checkSchemaAdditive(
  prev: JsonSchema | undefined,
  next: JsonSchema | undefined,
  path: string,
  reasons: string[],
  depth = 0,
): void {
  if (depth > 16) return;
  if (prev === undefined) return;
  if (next === undefined) {
    reasons.push(`Removed schema at ${path}.`);
    return;
  }
  if (typeof prev === 'boolean' || typeof next === 'boolean') {
    if (prev !== next) reasons.push(`Changed boolean schema at ${path}.`);
    return;
  }
  if (!isRecord(prev) || !isRecord(next)) {
    reasons.push(`Incompatible schema change at ${path}.`);
    return;
  }

  // Type compatibility: every previously accepted JSON type must still be accepted.
  const prevTypes = asTypeList(prev.type);
  const nextTypes = asTypeList(next.type);
  if (prevTypes.length && nextTypes.length) {
    for (const t of prevTypes) {
      const widened = t === 'integer' && nextTypes.includes('number');
      if (!nextTypes.includes(t) && !widened) {
        reasons.push(`Changed field type at ${path} from ${t} to ${nextTypes.join('|')}.`);
      }
    }
  } else if (prevTypes.length !== nextTypes.length && nextTypes.length > 0) {
    reasons.push(`Narrowed type constraint at ${path}.`);
  }

  // Const / typed reference comments cannot change on existing fields.
  if (Object.hasOwn(prev, 'const') && !sameJson(prev.const, next.const)) {
    reasons.push(`Changed const value at ${path}.`);
  }
  if (typeof prev.$comment === 'string' && prev.$comment !== next.$comment) {
    reasons.push(`Changed reference constraint at ${path}.`);
  }

  // Enum values can only expand (never drop existing values or newly restrict an open string).
  if (Array.isArray(prev.enum)) {
    if (Array.isArray(next.enum)) {
      const nextSet = new Set(next.enum.map(v => canonicalJson(v)));
      for (const v of prev.enum) {
        if (!nextSet.has(canonicalJson(v))) {
          reasons.push(`Removed enum value ${JSON.stringify(v)} at ${path}.`);
        }
      }
    }
  } else if (Array.isArray(next.enum)) {
    reasons.push(`Added enum restriction to previously open field at ${path}.`);
  }

  // Numeric & length bounds: tightening is breaking; loosening is additive.
  if (typeof next.minimum === 'number' && (typeof prev.minimum !== 'number' || next.minimum > prev.minimum)) {
    reasons.push(`Tightened minimum at ${path}.`);
  }
  if (
    typeof next.exclusiveMinimum === 'number' &&
    (typeof prev.exclusiveMinimum !== 'number' || next.exclusiveMinimum > prev.exclusiveMinimum)
  ) {
    reasons.push(`Tightened exclusiveMinimum at ${path}.`);
  }
  if (typeof next.maximum === 'number' && (typeof prev.maximum !== 'number' || next.maximum < prev.maximum)) {
    reasons.push(`Tightened maximum at ${path}.`);
  }
  if (
    typeof next.exclusiveMaximum === 'number' &&
    (typeof prev.exclusiveMaximum !== 'number' || next.exclusiveMaximum < prev.exclusiveMaximum)
  ) {
    reasons.push(`Tightened exclusiveMaximum at ${path}.`);
  }
  if (typeof next.minLength === 'number' && (typeof prev.minLength !== 'number' || next.minLength > prev.minLength)) {
    reasons.push(`Tightened minLength at ${path}.`);
  }
  if (typeof next.maxLength === 'number' && (typeof prev.maxLength !== 'number' || next.maxLength < prev.maxLength)) {
    reasons.push(`Tightened maxLength at ${path}.`);
  }
  if (typeof next.minItems === 'number' && (typeof prev.minItems !== 'number' || next.minItems > prev.minItems)) {
    reasons.push(`Tightened minItems at ${path}.`);
  }
  if (typeof next.maxItems === 'number' && (typeof prev.maxItems !== 'number' || next.maxItems < prev.maxItems)) {
    reasons.push(`Tightened maxItems at ${path}.`);
  }
  if (typeof next.format === 'string' && prev.format !== next.format) {
    reasons.push(`Changed format at ${path}.`);
  }
  if (typeof next.pattern === 'string' && prev.pattern !== next.pattern) {
    reasons.push(`Changed pattern at ${path}.`);
  }

  // Required fields on an existing object cannot add new required keys (new fields MUST be optional).
  const prevReq = new Set(asStringArray(prev.required));
  const nextReq = asStringArray(next.required);
  for (const req of nextReq) {
    if (!prevReq.has(req)) {
      reasons.push(`Made "${req}" required on existing object at ${path}.`);
    }
  }

  // Conditional rules (`if`/`then`/`allOf`/`oneOf`/`anyOf`) cannot be newly tightened on existing types.
  for (const kw of ['if', 'then', 'else', 'allOf', 'oneOf', 'anyOf'] as const) {
    if (Object.hasOwn(prev, kw) || Object.hasOwn(next, kw)) {
      if (!sameJson(prev[kw], next[kw])) {
        reasons.push(`Changed conditional/combinator rule (${kw}) at ${path}.`);
      }
    }
  }

  // Existing properties must be kept and remain compatible; brand-new optional properties are allowed!
  if (isRecord(prev.properties)) {
    const nextProps = isRecord(next.properties) ? next.properties : {};
    for (const [propName, prevProp] of Object.entries(prev.properties)) {
      if (!Object.hasOwn(nextProps, propName)) {
        reasons.push(`Removed property "${propName}" at ${path}.`);
        continue;
      }
      checkSchemaAdditive(
        prevProp as JsonSchema,
        nextProps[propName] as JsonSchema,
        `${path}.${propName}`,
        reasons,
        depth + 1,
      );
    }
  }

  // Array items schema compatibility.
  if (prev.items !== undefined || next.items !== undefined) {
    if (Array.isArray(prev.items) || Array.isArray(next.items)) {
      if (!sameJson(prev.items, next.items)) reasons.push(`Changed tuple items at ${path}.`);
    } else if (prev.items !== undefined) {
      checkSchemaAdditive(prev.items as JsonSchema, next.items as JsonSchema, `${path}[]`, reasons, depth + 1);
    } else if (next.items !== undefined) {
      reasons.push(`Added array item restriction at ${path}.`);
    }
  }
}

function checkStructureAdditive(
  prevNode: Record<string, unknown>,
  nextNode: Record<string, unknown>,
  prefix: string,
  reasons: string[],
  depth = 0,
): void {
  if (depth > 16) return;
  for (const [key, prevVal] of Object.entries(prevNode)) {
    const path = prefix ? `${prefix}/${key}` : key;
    if (key.startsWith('$')) {
      if (key === '$size' && isRecord(prevVal)) {
        const nextVal = isRecord(nextNode.$size) ? nextNode.$size : undefined;
        if (typeof nextVal?.max === 'number' && (typeof prevVal.max !== 'number' || nextVal.max < prevVal.max)) {
          reasons.push(`Reduced $size.max at ${prefix || '/'}.`);
        }
        if (typeof nextVal?.min === 'number' && (typeof prevVal.min !== 'number' || nextVal.min > prevVal.min)) {
          reasons.push(`Raised $size.min at ${prefix || '/'}.`);
        }
        continue;
      }
      if (!sameJson(prevVal, nextNode[key])) {
        reasons.push(`Changed protocol rule ${key} at ${prefix || '/'}.`);
      }
      continue;
    }
    if (!Object.hasOwn(nextNode, key) || !isRecord(nextNode[key])) {
      reasons.push(`Removed structure path "${path}".`);
      continue;
    }
    if (isRecord(prevVal)) {
      checkStructureAdditive(prevVal, nextNode[key] as Record<string, unknown>, path, reasons, depth + 1);
    }
  }
  // Reject introducing $immutable on an existing node that was previously mutable.
  if (nextNode.$immutable === true && prevNode.$immutable !== true) {
    reasons.push(`Made existing path "${prefix || '/'}" immutable.`);
  }
}

/**
 * Determine whether `incoming` is a strictly additive in-place upgrade of `previous`
 * (matching DWN's native `validateModuleUpgrade` plus backward-compatible JSON Schema rules).
 *
 * Strictly additive upgrades keep the exact same module URI with zero record migration:
 * - Adding new optional fields to existing types
 * - Adding new record types / structure paths
 * - Expanding enum values or loosening numeric/length bounds
 *
 * Breaking changes (removing types/fields, changing field types, adding required fields on
 * existing types, removing enum values, weakening encryption) return `additive: false` so
 * Briand allocates a new URI for explicit migration.
 */
export function isStrictlyAdditiveUpgrade(
  previous: Pick<ProtocolBundle, 'definition' | 'schemas'>,
  incoming: Pick<ProtocolBundle, 'definition' | 'schemas'>,
): AdditiveUpgradeResult {
  const reasons: string[] = [];
  if (previous.definition.module !== incoming.definition.module) {
    reasons.push('Module URI differs.');
  }
  if (Boolean(previous.definition.published) !== Boolean(incoming.definition.published)) {
    reasons.push('Changed published visibility.');
  }

  // Existing `uses` aliases cannot be renamed or retargeted.
  const prevUses = previous.definition.uses ?? {};
  const nextUses = incoming.definition.uses ?? {};
  for (const [alias, uri] of Object.entries(prevUses)) {
    if (nextUses[alias] !== uri) {
      reasons.push(`Changed or removed uses alias "${alias}".`);
    }
  }

  // Existing DWN types must remain with compatible schema URI, encryption, and dataFormats.
  for (const [typeName, prevType] of Object.entries(previous.definition.types)) {
    const nextType = incoming.definition.types[typeName];
    if (!nextType) {
      reasons.push(`Removed record type "${typeName}".`);
      continue;
    }
    if (prevType.schema !== nextType.schema) {
      reasons.push(`Changed schema URI for type "${typeName}".`);
    }
    if (prevType.encryptionRequired === true && nextType.encryptionRequired !== true) {
      reasons.push(`Weakened encryptionRequired on type "${typeName}".`);
    }
    if (Array.isArray(prevType.dataFormats)) {
      const nextFormats = new Set(nextType.dataFormats ?? []);
      for (const fmt of prevType.dataFormats) {
        if (!nextFormats.has(fmt)) {
          reasons.push(`Removed dataFormat "${fmt}" from type "${typeName}".`);
        }
      }
    }
  }

  // Existing structure tree paths & directives must remain compatible.
  checkStructureAdditive(
    previous.definition.structure as Record<string, unknown>,
    incoming.definition.structure as Record<string, unknown>,
    '',
    reasons,
  );

  // Every existing JSON Schema must remain backward-compatible with already-stored records.
  for (const [schemaUri, prevSchema] of Object.entries(previous.schemas)) {
    const nextSchema = incoming.schemas[schemaUri];
    if (nextSchema === undefined) {
      reasons.push(`Removed schema "${schemaUri}".`);
      continue;
    }
    checkSchemaAdditive(prevSchema, nextSchema, schemaUri.split('/').at(-1) || schemaUri, reasons);
  }

  return { additive: reasons.length === 0, reasons: [...new Set(reasons)].slice(0, 12) };
}

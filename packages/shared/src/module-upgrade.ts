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

function resolveLocalRef(root: JsonSchema | undefined, ref: string): JsonSchema | undefined {
  if (!isRecord(root) || !ref.startsWith('#/')) return undefined;
  const parts = ref
    .slice(2)
    .split('/')
    .map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current: unknown = root;
  for (const part of parts) {
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current as JsonSchema;
}

function derefLocalSchema(
  schema: JsonSchema,
  root: JsonSchema | undefined,
): { resolved: JsonSchema; terminalRef?: string; unresolvedRef?: string; cycle?: boolean } {
  let current: JsonSchema = schema;
  const seen = new Set<string>();
  let terminalRef: string | undefined;
  while (isRecord(current) && typeof current.$ref === 'string') {
    const ref = current.$ref;
    if (seen.has(ref)) {
      return { resolved: current, terminalRef: ref, cycle: true };
    }
    seen.add(ref);
    const target = resolveLocalRef(root, ref);
    if (target === undefined) {
      return { resolved: current, unresolvedRef: ref };
    }
    terminalRef = ref;
    if (typeof target === 'boolean' || !isRecord(target)) {
      return { resolved: target, terminalRef };
    }
    const { $ref: _drop, ...siblings } = current;
    current = Object.keys(siblings).length > 0 ? { ...target, ...siblings } : target;
  }
  return { resolved: current, terminalRef };
}

function checkSchemaAdditive(
  prevRaw: JsonSchema | undefined,
  nextRaw: JsonSchema | undefined,
  path: string,
  reasons: string[],
  depth = 0,
  prevRoot: JsonSchema | undefined = prevRaw,
  nextRoot: JsonSchema | undefined = nextRaw,
  visitedRefs: ReadonlySet<string> = new Set(),
): void {
  if (depth > 16) return;
  if (prevRaw === undefined) return;
  if (nextRaw === undefined) {
    reasons.push(`Removed schema at ${path}.`);
    return;
  }

  const prevDeref = derefLocalSchema(prevRaw, prevRoot);
  const nextDeref = derefLocalSchema(nextRaw, nextRoot);
  if (prevDeref.unresolvedRef !== undefined || nextDeref.unresolvedRef !== undefined) {
    if (prevDeref.unresolvedRef !== nextDeref.unresolvedRef) {
      reasons.push(`Changed unresolved $ref at ${path}.`);
    }
    return;
  }
  if (prevDeref.cycle || nextDeref.cycle) {
    if (prevDeref.terminalRef !== nextDeref.terminalRef) {
      reasons.push(`Changed cyclic $ref at ${path}.`);
    }
    return;
  }

  let nextVisitedRefs = visitedRefs;
  if (prevDeref.terminalRef || nextDeref.terminalRef) {
    const refKey = `${prevDeref.terminalRef ?? ''}\0${nextDeref.terminalRef ?? ''}`;
    if (visitedRefs.has(refKey)) return;
    nextVisitedRefs = new Set(visitedRefs);
    (nextVisitedRefs as Set<string>).add(refKey);
  }

  const prev = prevDeref.resolved;
  const next = nextDeref.resolved;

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

  // Const / typed reference comments cannot change or be newly added on existing fields.
  if (Object.hasOwn(prev, 'const')) {
    if (!sameJson(prev.const, next.const)) {
      reasons.push(`Changed const value at ${path}.`);
    }
  } else if (Object.hasOwn(next, 'const')) {
    reasons.push(`Added const restriction to previously open field at ${path}.`);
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

  // Tightening `additionalProperties` (e.g. adding `additionalProperties: false` or a restrictive schema) is breaking.
  const prevAp = prev.additionalProperties;
  const nextAp = next.additionalProperties;
  if (nextAp === false && prevAp !== false) {
    reasons.push(`Restricted additionalProperties to false at ${path}.`);
  } else if (isRecord(nextAp)) {
    if (prevAp === undefined || prevAp === true) {
      reasons.push(`Added additionalProperties schema restriction at ${path}.`);
    } else if (isRecord(prevAp)) {
      checkSchemaAdditive(
        prevAp as JsonSchema,
        nextAp as JsonSchema,
        `${path}.additionalProperties`,
        reasons,
        depth + 1,
        prevRoot,
        nextRoot,
        nextVisitedRefs,
      );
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

  // Existing definitions / $defs entries must remain backward-compatible.
  for (const defsKey of ['$defs', 'definitions'] as const) {
    const prevDefs = isRecord(prev[defsKey]) ? prev[defsKey] : undefined;
    if (!prevDefs) continue;
    const nextDefs = isRecord(next[defsKey]) ? next[defsKey] : undefined;
    for (const [defName, prevDef] of Object.entries(prevDefs)) {
      if (!nextDefs || !Object.hasOwn(nextDefs, defName)) {
        reasons.push(`Removed ${defsKey} entry "${defName}" at ${path}.`);
        continue;
      }
      checkSchemaAdditive(
        prevDef as JsonSchema,
        nextDefs[defName] as JsonSchema,
        `${path}.${defsKey}.${defName}`,
        reasons,
        depth + 1,
        prevRoot,
        nextRoot,
        nextVisitedRefs,
      );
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
        prevRoot,
        nextRoot,
        nextVisitedRefs,
      );
    }
  }

  // Array items schema compatibility.
  if (prev.items !== undefined || next.items !== undefined) {
    if (Array.isArray(prev.items) || Array.isArray(next.items)) {
      if (!sameJson(prev.items, next.items)) reasons.push(`Changed tuple items at ${path}.`);
    } else if (prev.items !== undefined) {
      checkSchemaAdditive(
        prev.items as JsonSchema,
        next.items as JsonSchema,
        `${path}[]`,
        reasons,
        depth + 1,
        prevRoot,
        nextRoot,
        nextVisitedRefs,
      );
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
  // Reject introducing restrictive/auth protocol directives on an existing structure path.
  for (const [key, nextVal] of Object.entries(nextNode)) {
    if (!key.startsWith('$') || Object.hasOwn(prevNode, key) || nextVal === undefined) continue;
    if (key === '$immutable') {
      if (nextVal === true) {
        reasons.push(`Made existing path "${prefix || '/'}" immutable.`);
      }
      continue;
    }
    if (key === '$role') {
      if (nextVal === true) {
        reasons.push(`Added protocol rule $role on existing path "${prefix || '/'}".`);
      }
      continue;
    }
    if (key === '$size' || key === '$tags' || key === '$actions' || key === '$recordLimit') {
      reasons.push(`Added protocol rule ${key} on existing path "${prefix || '/'}".`);
    }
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

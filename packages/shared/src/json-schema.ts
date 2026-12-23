/** JSON Schema shapes and `$ref` resolution shared by forms, record views and the server. */
export type JsonSchema =
  | boolean
  | {
      [key: string]: unknown;
      $id?: string;
      $schema?: string;
      type?: string | string[];
      title?: string;
      description?: string;
      format?: string;
      properties?: Record<string, JsonSchema>;
      required?: string[];
      items?: JsonSchema;
      enum?: unknown[];
      const?: unknown;
      default?: unknown;
      $ref?: string;
      $defs?: Record<string, JsonSchema>;
      definitions?: Record<string, JsonSchema>;
      anyOf?: JsonSchema[];
      oneOf?: JsonSchema[];
      allOf?: JsonSchema[];
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      minimum?: number;
      maximum?: number;
      exclusiveMinimum?: number;
      exclusiveMaximum?: number;
      multipleOf?: number;
      minItems?: number;
      maxItems?: number;
      additionalProperties?: JsonSchema;
      readOnly?: boolean;
    };
const BLOCKED_POINTER_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_REF_HOPS = 16;

function lookupLocalPointer(root: JsonSchema, ref: string): unknown {
  if (!ref.startsWith('#/') || typeof root === 'boolean') return undefined;
  let current: unknown = root;
  for (const rawPart of ref.slice(2).split('/')) {
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    if (BLOCKED_POINTER_SEGMENTS.has(part)) return undefined;
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Follows local `#/...` references (bounded multi-hop with cycle and prototype guards), keeping referring keywords. */
export function resolveSchema(schema: JsonSchema, root: JsonSchema): JsonSchema {
  if (typeof schema === 'boolean' || !schema.$ref?.startsWith('#/')) return schema;
  const layers: Array<Record<string, unknown>> = [schema];
  const seen = new Set<string>();
  let ref: string | undefined = schema.$ref;
  for (let hop = 0; hop < MAX_REF_HOPS && typeof ref === 'string' && ref.startsWith('#/'); hop++) {
    if (seen.has(ref)) break;
    seen.add(ref);
    const target = lookupLocalPointer(root, ref);
    if (typeof target === 'boolean') {
      return layers.length === 1 && Object.keys(schema).every(key => key === '$ref') ? target : schema;
    }
    if (!target || typeof target !== 'object' || Array.isArray(target)) break;
    const targetObj = target as Record<string, unknown>;
    layers.push(targetObj);
    ref = typeof targetObj.$ref === 'string' ? targetObj.$ref : undefined;
  }
  if (layers.length === 1) return schema;
  const merged: Record<string, unknown> = {};
  for (let i = layers.length - 1; i >= 0; i--) {
    Object.assign(merged, layers[i]);
  }
  merged.$ref = undefined;
  return merged as JsonSchema;
}

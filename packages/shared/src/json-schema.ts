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

/** Follows local `#/...` references (bounded multi-hop with cycle and prototype guards), keeping referring keywords. */
export function resolveSchema(schema: JsonSchema, root: JsonSchema): JsonSchema {
  if (typeof schema === 'boolean' || !schema.$ref?.startsWith('#/') || typeof root === 'boolean') return schema;
  const layers: Array<Record<string, unknown>> = [schema];
  const seen = new Set<string>();
  let ref: string | undefined = schema.$ref;
  for (let hop = 0; hop < 16 && ref?.startsWith('#/') && !seen.has(ref); hop++) {
    seen.add(ref);
    let target: unknown = root;
    for (const raw of ref.slice(2).split('/')) {
      const part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      if (BLOCKED_POINTER_SEGMENTS.has(part) || !target || typeof target !== 'object' || !Object.hasOwn(target, part)) {
        target = undefined;
        break;
      }
      target = (target as Record<string, unknown>)[part];
    }
    if (typeof target === 'boolean')
      return layers.length === 1 && Object.keys(schema).every(k => k === '$ref') ? target : schema;
    if (!target || typeof target !== 'object' || Array.isArray(target)) break;
    layers.push(target as Record<string, unknown>);
    ref =
      typeof (target as Record<string, unknown>).$ref === 'string'
        ? ((target as Record<string, unknown>).$ref as string)
        : undefined;
  }
  return layers.length === 1 ? schema : (Object.assign({}, ...layers.reverse(), { $ref: undefined }) as JsonSchema);
}

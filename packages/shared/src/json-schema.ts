/** JSON Schema shapes and `$ref` resolution shared by forms, record views and the server. */
export type JsonSchema =
  | boolean
  | {
      [key: string]: unknown;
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
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Follows a local `#/...` reference, keeping the referring schema's own keywords. */
export function resolveSchema(schema: JsonSchema, root: JsonSchema): JsonSchema {
  if (typeof schema === 'boolean' || !schema.$ref?.startsWith('#/')) return schema;
  let current: unknown = root;
  for (const part of schema.$ref.slice(2).split('/'))
    current = record(current)[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  return current && typeof current === 'object'
    ? ({ ...record(current), ...schema, $ref: undefined } as JsonSchema)
    : schema;
}

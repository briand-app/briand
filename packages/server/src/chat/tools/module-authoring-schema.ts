export const MODULE_PROPOSE_DESCRIPTION =
  'Propose a new private Enbox collection ONLY when the owner explicitly asked to track or catalog structured data that no existing collection can store without losing units, identity, links, or provenance. Describe versioned types, fields, units, identity keys, update rules, missing-value rules, and typed foreign-key references; maintained code compiles schemas, IDs, closed source provenance ({ kind: "import"|"measurement"|"derived", uri: "https://...", observedAt: "<ISO-8601>" }), and wallet rules. Never call this for one-off answers, explicit no-save requests, bookmarks, or views over existing collections.';

export const MODULE_PROPOSE_PROPERTIES: Record<string, unknown> = {
  draft: {
    type: 'object',
    description:
      'Versioned ModuleDraft (version: 1). Never declare a "source" field; maintained code compiles closed provenance { kind, uri, observedAt } onto each record.',
    properties: {
      version: { type: 'integer', enum: [1] },
      title: { type: 'string', minLength: 2, maxLength: 80 },
      purpose: { type: 'string', minLength: 10, maxLength: 400 },
      notFor: { type: 'string', minLength: 10, maxLength: 400 },
      agentGuidance: { type: 'string', maxLength: 800 },
      keywords: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 40 } },
      appViews: {
        type: 'array',
        maxItems: 5,
        items: { type: 'string', enum: ['table', 'board', 'timeline', 'chart', 'cards'] },
      },
      sensitive: { type: 'boolean' },
      provenance: { type: 'string', enum: ['required', 'optional'] },
      types: {
        type: 'array',
        minItems: 1,
        maxItems: 16,
        items: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'camelCase record type name (e.g. "release", "artifact", "benchmark").',
            },
            oneRecord: { type: 'string', description: 'What one record of this type represents.' },
            description: { type: 'string' },
            identityKind: { type: 'string', enum: ['entity', 'observation'] },
            identity: {
              type: 'array',
              minItems: 1,
              maxItems: 4,
              items: { type: 'string' },
              description: 'Required scalar field names forming the durable identity key.',
            },
            updateRule: {
              type: 'string',
              description: 'How repeat imports update vs append observations.',
            },
            missingValueRule: {
              type: 'string',
              description: 'Omit unknown optional values instead of inventing zeroes.',
            },
            immutable: { type: 'boolean' },
            maxSizeBytes: { type: 'integer', minimum: 1024, maximum: 65536 },
            fields: {
              type: 'array',
              minItems: 1,
              maxItems: 40,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'camelCase field name (never "source").' },
                  kind: {
                    type: 'string',
                    enum: [
                      'id',
                      'text',
                      'enum',
                      'integer',
                      'number',
                      'boolean',
                      'date',
                      'date-time',
                      'https-url',
                      'sha256',
                      'string-array',
                      'id-array',
                      'money',
                      'quantity',
                      'record-ref',
                    ],
                  },
                  description: { type: 'string' },
                  required: { type: 'boolean' },
                  unit: {
                    type: 'string',
                    description:
                      'Explicit unit for numeric/quantity measurements (e.g. "GiB", "percent", "g", "tokens/s").',
                  },
                  enum: { type: 'array', minItems: 2, maxItems: 64, items: { type: 'string' } },
                  minimum: { type: 'number' },
                  maximum: { type: 'number' },
                  exclusiveMinimum: { type: 'number' },
                  exclusiveMaximum: { type: 'number' },
                  minLength: { type: 'integer', minimum: 1 },
                  maxLength: { type: 'integer', minimum: 1 },
                  minItems: { type: 'integer', minimum: 1 },
                  maxItems: { type: 'integer', minimum: 1 },
                  missingBehavior: { type: 'string' },
                  sensitive: { type: 'boolean' },
                  targetModule: {
                    type: 'string',
                    maxLength: 512,
                    description:
                      'Optional target Enbox module URI for record-ref fields (e.g. https://enbox.id/modules/places/v1).',
                  },
                  references: {
                    type: 'object',
                    description: 'Typed foreign-key reference to a target type identity field.',
                    properties: {
                      type: { type: 'string' },
                      field: { type: 'string' },
                    },
                    required: ['type', 'field'],
                    additionalProperties: false,
                  },
                },
                required: ['name', 'kind', 'description'],
                additionalProperties: false,
              },
            },
            rules: {
              type: 'array',
              maxItems: 4,
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['unit_bounds', 'require_any_of'] },
                  unitField: { type: 'string' },
                  valueField: { type: 'string' },
                  cases: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        unit: { type: 'string' },
                        minimum: { type: 'number' },
                        maximum: { type: 'number' },
                        exclusiveMinimum: { type: 'number' },
                        exclusiveMaximum: { type: 'number' },
                      },
                      required: ['unit'],
                      additionalProperties: false,
                    },
                  },
                  fields: { type: 'array', items: { type: 'string' } },
                  whenAllMissing: { type: 'array', items: { type: 'string' } },
                },
                required: ['kind'],
                additionalProperties: false,
              },
            },
            examples: {
              type: 'object',
              properties: {
                valid: { type: 'array', items: { type: 'object' } },
                invalid: { type: 'array', items: { type: 'object' } },
              },
            },
          },
          required: [
            'name',
            'oneRecord',
            'description',
            'identityKind',
            'identity',
            'updateRule',
            'missingValueRule',
            'fields',
          ],
          additionalProperties: false,
        },
      },
    },
    required: ['version', 'title', 'purpose', 'notFor', 'types'],
    additionalProperties: false,
  },
  whyExistingFallShort: {
    type: 'string',
    minLength: 10,
    maxLength: 600,
    description: 'Plain explanation of what existing collections would lose.',
  },
  alternatives: {
    type: 'array',
    minItems: 1,
    maxItems: 5,
    items: {
      type: 'object',
      properties: {
        module: { type: 'string', maxLength: 512 },
        label: { type: 'string', maxLength: 120 },
        whyInsufficient: { type: 'string', maxLength: 400 },
        lostInformation: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: { type: 'string', maxLength: 200 },
        },
      },
      required: ['module', 'label', 'whyInsufficient', 'lostInformation'],
      additionalProperties: false,
    },
  },
  evolveModuleUri: {
    type: 'string',
    maxLength: 512,
    description:
      'Optional URI of an existing private collection (https://briand.app/modules/private/<id>/v<N>) to evolve to v<N+1> when the owner asks to extend or revise its schema.',
  },
  origins: {
    type: 'array',
    maxItems: 12,
    items: { type: 'string', maxLength: 512 },
  },
  expectedSizeNote: { type: 'string', maxLength: 240 },
  stagedRows: {
    type: 'object',
    description:
      'Optional bounded map (<=250 rows total) of typeName -> rows[] staged privately for explicit owner confirmation after collection creation. Each row MUST match its schema and include closed source: { kind: "import" | "measurement" | "derived", uri: "https://...", observedAt: "<ISO-8601 date-time>" }.',
    additionalProperties: {
      type: 'array',
      items: { type: 'object' },
    },
  },
};

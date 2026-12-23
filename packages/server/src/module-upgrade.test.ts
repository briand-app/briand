import assert from 'node:assert/strict';
import test from 'node:test';
import { isStrictlyAdditiveUpgrade } from '@briand/shared/module-upgrade';
import type { ProtocolBundle } from '@briand/shared/record-schema';

function makeBundle(
  overrides?: Partial<Pick<ProtocolBundle, 'definition' | 'schemas'>>,
): Pick<ProtocolBundle, 'definition' | 'schemas'> {
  return {
    definition: {
      module: 'https://example.test/modules/notes/v1',
      published: false,
      types: {
        note: {
          schema: 'https://example.test/schemas/note',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        note: {},
      },
      ...overrides?.definition,
    },
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        properties: {
          title: { type: 'string' },
          status: { type: 'string', enum: ['open', 'closed'] },
        },
        required: ['title'],
      },
      ...overrides?.schemas,
    },
  };
}

test('allows strictly additive field, enum, bound, and new-path upgrades', () => {
  const prev = makeBundle();
  const next = makeBundle({
    definition: {
      ...prev.definition,
      types: {
        ...prev.definition.types,
        comment: {
          schema: 'https://example.test/schemas/comment',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        note: {
          comment: {
            $size: { max: 4096 },
            $actions: [{ who: 'anyone', can: ['read'] }],
          },
        },
      },
    },
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        properties: {
          title: { type: 'string' },
          status: { type: 'string', enum: ['open', 'closed', 'archived'] },
          summary: { type: 'string' },
        },
        required: ['title'],
      },
      'https://example.test/schemas/comment': {
        type: 'object',
        properties: { body: { type: 'string' } },
        required: ['body'],
      },
    },
  });

  const result = isStrictlyAdditiveUpgrade(prev, next);
  assert.equal(result.additive, true, `Expected additive, got: ${result.reasons.join('; ')}`);
});

test('detects newly added const and additionalProperties restrictions as non-additive', () => {
  const prev = makeBundle();

  const addedConst = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        properties: {
          title: { type: 'string', const: 'fixed' },
          status: { type: 'string', enum: ['open', 'closed'] },
        },
        required: ['title'],
      },
    },
  });
  const constRes = isStrictlyAdditiveUpgrade(prev, addedConst);
  assert.equal(constRes.additive, false);
  assert.ok(constRes.reasons.some(r => /const/i.test(r)));

  const addedAdditionalFalse = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          status: { type: 'string', enum: ['open', 'closed'] },
        },
        required: ['title'],
      },
    },
  });
  const apRes = isStrictlyAdditiveUpgrade(prev, addedAdditionalFalse);
  assert.equal(apRes.additive, false);
  assert.ok(apRes.reasons.some(r => /additionalProperties/i.test(r)));

  // Already closed (`additionalProperties: false`) + adding an optional property stays additive.
  const prevClosed = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
        },
        required: ['title'],
      },
    },
  });
  const nextClosedWithOptional = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          subtitle: { type: 'string' },
        },
        required: ['title'],
      },
    },
  });
  assert.equal(isStrictlyAdditiveUpgrade(prevClosed, nextClosedWithOptional).additive, true);
});

test('compares $defs/definitions and dereferences $ref with cycle guard', () => {
  const prevWithDefs = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        $defs: {
          Tag: {
            type: 'object',
            properties: { name: { type: 'string' } },
          },
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              child: { $ref: '#/$defs/Node' },
            },
          },
        },
        definitions: {
          Meta: {
            type: 'object',
            properties: { version: { type: 'integer' } },
          },
        },
        properties: {
          tag: { $ref: '#/$defs/Tag' },
          tree: { $ref: '#/$defs/Node' },
          meta: { $ref: '#/definitions/Meta' },
        },
      },
    },
  });

  // Additive update inside recursive $defs and definitions terminates cleanly and passes.
  const nextAdditive = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        $defs: {
          Tag: {
            type: 'object',
            properties: { name: { type: 'string' }, color: { type: 'string' } },
          },
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              weight: { type: 'number' },
              child: { $ref: '#/$defs/Node' },
            },
          },
        },
        definitions: {
          Meta: {
            type: 'object',
            properties: { version: { type: 'number' } },
          },
        },
        properties: {
          tag: { $ref: '#/$defs/Tag' },
          tree: { $ref: '#/$defs/Node' },
          meta: { $ref: '#/definitions/Meta' },
        },
      },
    },
  });
  const ok = isStrictlyAdditiveUpgrade(prevWithDefs, nextAdditive);
  assert.equal(ok.additive, true, `Expected additive cyclic $ref upgrade, got: ${ok.reasons.join('; ')}`);

  // Narrowing a property inside $defs (referenced via $ref) is caught.
  const narrowedDef = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        $defs: {
          Tag: {
            type: 'object',
            properties: { name: { type: 'string' }, slug: { type: 'string' } },
            required: ['slug'],
          },
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              child: { $ref: '#/$defs/Node' },
            },
          },
        },
        definitions: {
          Meta: {
            type: 'object',
            properties: { version: { type: 'integer' } },
          },
        },
        properties: {
          tag: { $ref: '#/$defs/Tag' },
          tree: { $ref: '#/$defs/Node' },
          meta: { $ref: '#/definitions/Meta' },
        },
      },
    },
  });
  const narrowedRes = isStrictlyAdditiveUpgrade(prevWithDefs, narrowedDef);
  assert.equal(narrowedRes.additive, false);
  assert.ok(narrowedRes.reasons.some(r => /required/i.test(r)));

  // Retargeting a $ref to an incompatible definition is caught.
  const retargetedRef = makeBundle({
    schemas: {
      'https://example.test/schemas/note': {
        type: 'object',
        $defs: {
          Tag: {
            type: 'object',
            properties: { name: { type: 'string' } },
          },
          StrictTag: {
            type: 'string',
          },
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              child: { $ref: '#/$defs/Node' },
            },
          },
        },
        definitions: {
          Meta: {
            type: 'object',
            properties: { version: { type: 'integer' } },
          },
        },
        properties: {
          tag: { $ref: '#/$defs/StrictTag' },
          tree: { $ref: '#/$defs/Node' },
          meta: { $ref: '#/definitions/Meta' },
        },
      },
    },
  });
  const retargetedRes = isStrictlyAdditiveUpgrade(prevWithDefs, retargetedRef);
  assert.equal(retargetedRes.additive, false);
  assert.ok(retargetedRes.reasons.some(r => /Changed field type/i.test(r)));
});

test('rejects newly added $size, $tags, $role, $actions, and $recordLimit on existing structure paths', () => {
  const prev = makeBundle();
  type RuleNode = ProtocolBundle['definition']['structure'][string];

  const cases: Array<[string, RuleNode]> = [
    ['$size', { $size: { max: 1024 } }],
    ['$tags', { $tags: { $requiredTags: ['category'], category: { type: 'string' } } }],
    ['$role', { $role: true }],
    ['$actions', { $actions: [{ who: 'anyone', can: ['read'] }] }],
    ['$recordLimit', { $recordLimit: { max: 1 } }],
  ];
  for (const [label, extraRule] of cases) {
    const next = makeBundle({
      definition: {
        ...prev.definition,
        structure: {
          note: { ...extraRule },
        },
      },
    });
    const res = isStrictlyAdditiveUpgrade(prev, next);
    assert.equal(res.additive, false, `Adding ${label} on existing path must be non-additive`);
    assert.ok(
      res.reasons.some(r => r.includes(label)),
      `Expected reason mentioning ${label}, got: ${res.reasons.join('; ')}`,
    );
  }
});

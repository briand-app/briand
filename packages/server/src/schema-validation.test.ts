import assert from 'node:assert/strict';
import test from 'node:test';
import modulesIndex from '@briand/modules/index.json' with { type: 'json' };
import { schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { displayValue, recordTitle } from '@briand/shared/record-display';
import { validateImportedSchema } from './schema-validation.js';

test('imported schema validation enforces constraints and rejects unresolved or async schemas', async () => {
  const schema = {
    type: 'object',
    required: ['amount'],
    properties: { amount: { type: 'integer', minimum: 1 } },
    additionalProperties: false,
  };
  assert.equal((await validateImportedSchema(schema, {}, { amount: 2 })).valid, true);
  assert.equal((await validateImportedSchema(schema, {}, { amount: 0 })).valid, false);
  await assert.rejects(
    validateImportedSchema({ $ref: 'https://unprovided.example/schema' }, {}, {}, true),
    /unsupported|Invalid/,
  );
  await assert.rejects(validateImportedSchema({ $async: true, type: 'string' }, {}, 'text'), /Async/);
});

test('concurrent burst against real places/v1 schema uses compiled validator cache', async () => {
  const index: any = modulesIndex;
  const entries = Array.isArray(index) ? index : index.modules || Object.values(index);
  const places = entries.find((item: any) => item?.definition?.module === 'https://enbox.id/modules/places/v1');
  assert.ok(places);
  const placeSchema = places.schemas['https://enbox.id/modules/places/v1/schemas/place'];
  assert.ok(placeSchema);

  const payloads = Array.from({ length: 10 }, (_, idx) => ({
    validExpected: idx % 2 === 0,
    data:
      idx % 2 === 0
        ? { name: `Place ${idx}`, category: 'Shopping mall', address: { countryCode: 'US' } }
        : { name: `Invalid ${idx}`, address: { countryCode: 'USA' } },
  }));

  const results = await Promise.all(
    payloads.map(item => validateImportedSchema(placeSchema, places.schemas, item.data)),
  );
  results.forEach((res, idx) => {
    assert.equal(res.valid, payloads[idx].validExpected);
  });

  const warmStart = performance.now();
  const warm = await validateImportedSchema(placeSchema, places.schemas, payloads[0].data);
  const warmMs = performance.now() - warmStart;
  assert.equal(warm.valid, true);
  assert.ok(warmMs < 500, `expected cached warm check < 500ms, got ${Math.round(warmMs)}ms`);
});

test('an adversarial imported pattern is terminated without blocking the HTTP event loop and recovers cleanly', {
  timeout: 5000,
}, async () => {
  let responsive = false;
  const timer = setTimeout(() => {
    responsive = true;
  }, 30);
  try {
    await assert.rejects(
      validateImportedSchema({ type: 'string', pattern: '^(a+)+$' }, {}, 'a'.repeat(50000) + '!'),
      /time limit/,
    );
    assert.equal(responsive, true);
    const recovered = await validateImportedSchema(
      { type: 'object', required: ['amount'], properties: { amount: { type: 'integer', minimum: 1 } } },
      {},
      { amount: 3 },
    );
    assert.equal(recovered.valid, true);
  } finally {
    clearTimeout(timer);
  }
});

test('synchronous DataCloneError on a queued task never swallows the prior task resolution or wedges the worker slot', async () => {
  const schema = {
    type: 'object',
    required: ['amount'],
    properties: { amount: { type: 'integer', minimum: 1 } },
  };
  // Warm up a worker slot first so task 1 occupies it and task 2 queues behind it.
  assert.equal((await validateImportedSchema(schema, {}, { amount: 1 })).valid, true);

  // Fire task 1 (valid) and task 2 (uncloneable function -> DataCloneError in postMessage) back-to-back,
  // followed by task 3 (valid) to prove the worker slot recovers cleanly without wedging.
  const t1 = validateImportedSchema(schema, {}, { amount: 2 });
  const t2 = validateImportedSchema(schema, {}, { amount: () => 42 });
  const t3 = validateImportedSchema(schema, {}, { amount: 5 });

  const [r1, r2, r3] = await Promise.allSettled([t1, t2, t3]);
  assert.equal(r1.status, 'fulfilled', 'task 1 resolution must never be swallowed by task 2 DataCloneError');
  if (r1.status === 'fulfilled') assert.equal(r1.value.valid, true);

  assert.equal(r2.status, 'rejected', 'uncloneable task 2 must reject cleanly');
  if (r2.status === 'rejected') {
    assert.equal((r2.reason as { status?: number }).status, 400);
    assert.match(String(r2.reason?.message ?? r2.reason), /Invalid or unsupported schema payload/);
  }

  assert.equal(r3.status, 'fulfilled', 'task 3 must succeed without the worker slot wedging');
  if (r3.status === 'fulfilled') assert.equal(r3.value.valid, true);
});

test('resolveSchema, schemaAllowsFileReference, and record-display guard against cycles, prototype refs, and deep nesting', () => {
  const $defs: Record<string, JsonSchema> = {
    A: { $ref: '#/$defs/B', title: 'Mid', description: 'MidDesc' },
    B: { type: 'string', minLength: 3, title: 'Inner' },
    C1: { $ref: '#/$defs/C2', title: 'C1' },
    C2: { $ref: '#/$defs/C1', type: 'number' },
    Self: { $ref: '#/$defs/Self', type: 'boolean' },
  };
  const root: JsonSchema = { $defs };
  assert.deepEqual(resolveSchema({ $ref: '#/$defs/A', description: 'Out' }, root), {
    type: 'string',
    minLength: 3,
    title: 'Mid',
    description: 'Out',
    $ref: undefined,
  });
  assert.deepEqual(resolveSchema({ $ref: '#/$defs/C1' }, root), { type: 'number', title: 'C1', $ref: undefined });
  assert.deepEqual(resolveSchema({ $ref: '#/$defs/Self' }, root), { type: 'boolean', $ref: undefined });
  for (const $ref of ['#/__proto__/toString', '#/constructor/prototype', '#/prototype/valueOf']) {
    const input: JsonSchema = { $ref };
    assert.strictEqual(resolveSchema(input, root), input);
  }

  const [cycS, cycA, cycO]: [any, any[], any] = [{ anyOf: [] }, [], {}];
  [cycS.anyOf[0], cycA[0], cycO.self] = [cycS, cycA, cycO];
  let [deepA, deepO]: [any, any] = ['leaf', { title: 'TooDeep' }];
  for (let i = 0; i < 15; i++) [deepA, deepO] = [[deepA], { child: deepO }];
  assert.deepEqual(schemaAllowsFileReference({ properties: { file: cycS } }, 'file'), {
    allowed: false,
    isArray: false,
  });
  assert.deepEqual(
    [displayValue(cycA), displayValue(deepA), recordTitle(cycO), recordTitle(deepO)],
    [undefined, undefined, undefined, undefined],
  );
});

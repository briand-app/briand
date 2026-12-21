import assert from 'node:assert/strict';
import test from 'node:test';
import modulesIndex from '@briand/modules/index.json' with { type: 'json' };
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

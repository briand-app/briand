const { parentPort } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const Ajv = require('ajv').default;
const Ajv2020 = require('ajv/dist/2020.js').default;
const addFormats = require('ajv-formats').default;

const MAX_CACHE_ENTRIES = 32;
const compiledCache = new Map();

function checkAsync(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 64) return;
  if (node.$async === true) throw new Error('Async schemas are not supported.');
  for (const child of Object.values(node)) checkAsync(child, depth + 1);
}

function getCompiledValidator(schema, schemas) {
  const key = createHash('sha256')
    .update(JSON.stringify([schema, schemas || {}]))
    .digest('hex');
  const cached = compiledCache.get(key);
  if (cached) {
    compiledCache.delete(key);
    compiledCache.set(key, cached);
    return cached;
  }
  checkAsync(schema);
  checkAsync(schemas);
  const dialect = typeof schema === 'object' && schema ? schema.$schema : undefined;
  const engine =
    dialect && !dialect.includes('2020-12')
      ? new Ajv({ strict: false, allErrors: true, ownProperties: true })
      : new Ajv2020({ strict: false, allErrors: true, ownProperties: true });
  addFormats(engine);
  for (const [uri, item] of Object.entries(schemas || {})) engine.addSchema(item, uri);
  const check =
    engine.getSchema(typeof schema === 'object' && schema ? schema.$id || '' : '') ||
    engine.compile(schema);
  compiledCache.set(key, check);
  if (compiledCache.size > MAX_CACHE_ENTRIES) {
    const oldest = compiledCache.keys().next().value;
    if (oldest !== undefined) compiledCache.delete(oldest);
  }
  return check;
}

parentPort.on('message', payload => {
  const { id, schema, schemas, value, validateOnly } = payload || {};
  try {
    const check = getCompiledValidator(schema, schemas);
    const valid = validateOnly || Boolean(check(value));
    parentPort.postMessage({
      type: 'result',
      id,
      valid,
      errors: valid ? [] : (check.errors || []).slice(0, 25),
    });
  } catch (error) {
    parentPort.postMessage({
      type: 'result',
      id,
      failure: String((error && error.message) || 'Invalid schema').slice(0, 300),
    });
  }
});

parentPort.postMessage({ type: 'ready' });

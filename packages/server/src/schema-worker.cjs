const { parentPort } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const Ajv = require('ajv').default;
const Ajv2020 = require('ajv/dist/2020.js').default;
const addFormats = require('ajv-formats').default;

const compiled = new Map();

function checkAsync(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 64) return;
  if (node.$async === true) throw new Error('Async schemas are not supported.');
  for (const child of Object.values(node)) checkAsync(child, depth + 1);
}

function getValidator(schema, schemas) {
  const key = createHash('sha256')
    .update(JSON.stringify([schema, schemas || {}]))
    .digest('hex');
  if (compiled.has(key)) return compiled.get(key);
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
    engine.getSchema(typeof schema === 'object' && schema ? schema.$id || '' : '') || engine.compile(schema);
  if (compiled.size >= 32) compiled.delete(compiled.keys().next().value);
  compiled.set(key, check);
  return check;
}

parentPort.on('message', ({ schema, schemas, value, validateOnly } = {}) => {
  try {
    const check = getValidator(schema, schemas);
    const valid = validateOnly || Boolean(check(value));
    parentPort.postMessage({ valid, errors: valid ? [] : (check.errors || []).slice(0, 25) });
  } catch (error) {
    parentPort.postMessage({ failure: String(error?.message || 'Invalid schema').slice(0, 300) });
  }
});

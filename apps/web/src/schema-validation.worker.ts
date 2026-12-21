import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { JsonSchema } from '@briand/shared/record-schema';

type Input = { schema: JsonSchema; schemas: Record<string, JsonSchema>; value?: unknown; validateOnly?: boolean };
const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<Input>) => void) | null;
  postMessage(value: unknown): void;
};
worker.onmessage = ({ data }) => {
  try {
    const { schema, schemas, value, validateOnly } = data;
    const dialect = typeof schema === 'object' && schema ? schema.$schema : undefined;
    const engine =
      dialect && !dialect.includes('2020-12')
        ? new Ajv({ strict: false, allErrors: true, ownProperties: true })
        : new Ajv2020({ strict: false, allErrors: true, ownProperties: true });
    addFormats(engine);
    let nodes = 0;
    const inspect = (node: unknown, depth = 0) => {
      if (++nodes > 10000 || depth > 24) throw new Error('Schema is too complex.');
      if (!node || typeof node !== 'object') return;
      if ((node as Record<string, unknown>).$async === true) throw new Error('Async schemas are unsupported.');
      for (const child of Object.values(node)) inspect(child, depth + 1);
    };
    inspect(schema);
    inspect(schemas);
    for (const [uri, item] of Object.entries(schemas || {})) engine.addSchema(item, uri);
    const validate = engine.getSchema(typeof schema === 'object' ? schema.$id || '' : '') || engine.compile(schema);
    const valid = validateOnly || validate(value);
    worker.postMessage({ valid: !!valid, errors: valid ? [] : (validate.errors || []).slice(0, 25) });
  } catch {
    worker.postMessage({ failure: 'The schema is invalid or uses unsupported references or constraints.' });
  }
};
worker.postMessage({ ready: true });

import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import Ajv, { type ValidateFunction } from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import type { JsonSchema } from '@briand/shared/record-schema';

export interface SchemaValidationResult {
  valid: boolean;
  errors: { instancePath: string; keyword: string; params: Record<string, any>; message?: string }[];
}

const MAX_QUEUE = 64;
const VALIDATE_TIMEOUT_MS = 1_500;
const IDLE_TTL_MS = 60_000;

const schemaHash = (schema: JsonSchema, schemas: Record<string, JsonSchema>) =>
  createHash('sha256')
    .update(JSON.stringify([schema, schemas]))
    .digest('hex');

let builtinKeys: Set<string> | undefined;
const builtinValidators = new Map<string, ValidateFunction>();

function getBuiltinKeys(): Set<string> {
  if (!builtinKeys) {
    builtinKeys = new Set();
    for (const bundle of PROTOCOL_CATALOG) {
      for (const schema of Object.values(bundle.schemas)) {
        builtinKeys.add(schemaHash(schema, bundle.schemas));
        builtinKeys.add(schemaHash(schema, {}));
      }
    }
  }
  return builtinKeys;
}

function validateBuiltin(
  key: string,
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>,
  value: unknown,
  validateOnly: boolean,
): SchemaValidationResult {
  let check = builtinValidators.get(key);
  if (!check) {
    const dialect = typeof schema === 'object' && schema ? (schema as { $schema?: string }).$schema : undefined;
    const engine =
      dialect && !dialect.includes('2020-12')
        ? new Ajv({ strict: false, allErrors: true, ownProperties: true })
        : new Ajv2020({ strict: false, allErrors: true, ownProperties: true });
    addFormats(engine);
    for (const [uri, item] of Object.entries(schemas)) engine.addSchema(item, uri);
    const id = typeof schema === 'object' && schema ? (schema as { $id?: string }).$id || '' : '';
    check = engine.getSchema(id) || engine.compile(schema);
    builtinValidators.set(key, check);
  }
  const valid = validateOnly || Boolean(check(value));
  return {
    valid,
    errors: valid
      ? []
      : (check.errors ?? []).slice(0, 25).map(({ instancePath, keyword, params, message }) => ({
          instancePath,
          keyword,
          params: params as Record<string, any>,
          ...(message !== undefined ? { message } : {}),
        })),
  };
}

let worker: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let pending = 0;
let tail: Promise<unknown> = Promise.resolve();

function dropWorker(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  const prev = worker;
  worker = undefined;
  void prev?.terminate().catch(() => {});
}

function runInWorker(
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>,
  value: unknown,
  validateOnly: boolean,
): Promise<SchemaValidationResult> {
  return new Promise((resolve, reject) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
    const w =
      worker ??
      (worker = new Worker(new URL('./schema-worker.cjs', import.meta.url), {
        resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 2 },
      }));
    w.ref();
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      w.off('message', onMsg);
      w.off('error', onErr);
      w.off('exit', onExit);
      fn();
      if (worker === w) {
        w.unref();
        idleTimer = setTimeout(() => {
          if (pending === 0 && worker === w) dropWorker();
        }, IDLE_TTL_MS);
        idleTimer.unref?.();
      }
    };
    const fail = (message: string, drop = true) =>
      done(() => {
        if (drop && worker === w) dropWorker();
        reject(Object.assign(new Error(message), { status: 400 }));
      });
    const onMsg = (msg: any) => {
      if (msg?.failure) fail(`Invalid or unsupported JSON Schema: ${msg.failure}`, false);
      else done(() => resolve({ valid: Boolean(msg?.valid), errors: Array.isArray(msg?.errors) ? msg.errors : [] }));
    };
    const onErr = () => fail('This schema exceeded the validation resource limits.');
    const onExit = () => fail('Schema validation stopped before completion.');
    const timer = setTimeout(
      () => fail('This schema exceeded the validation time limit. Simplify its patterns or constraints.'),
      VALIDATE_TIMEOUT_MS,
    );
    w.on('message', onMsg);
    w.on('error', onErr);
    w.on('exit', onExit);
    try {
      w.postMessage({ schema, schemas, value, validateOnly });
    } catch (error) {
      fail(
        error instanceof Error && error.message
          ? `Invalid or unsupported schema payload: ${error.message}`
          : 'Invalid or unsupported schema payload.',
        false,
      );
    }
  });
}

/** Built-in catalog schemas validate synchronously in-process; imported schemas run in a timeout-guarded worker. */
export function validateImportedSchema(
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>,
  value?: unknown,
  validateOnly = false,
): Promise<SchemaValidationResult> {
  try {
    const key = schemaHash(schema, schemas);
    if (getBuiltinKeys().has(key)) return Promise.resolve(validateBuiltin(key, schema, schemas, value, validateOnly));
  } catch {
    // Non-JSON-serializable schema falls through to worker/rejection.
  }
  if (pending >= MAX_QUEUE) {
    return Promise.reject(Object.assign(new Error('Schema validation is busy. Please retry.'), { status: 503 }));
  }
  pending++;
  const run = tail.then(() => runInWorker(schema, schemas, value, validateOnly));
  tail = run.catch(() => {});
  return run.finally(() => {
    pending--;
  });
}

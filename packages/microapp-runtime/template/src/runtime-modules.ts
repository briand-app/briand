import { defineModule, type RecordCodec, type TypedModule } from '@enbox/browser';
import { normalizeRecordForSchema, prepareForwardCompatiblePatch, validateBriandRefs } from './record-normalize';
import type { AppBootData, AppModuleBundle } from './runtime-types';

let sharedValidator: Worker | undefined;
let sharedValidatorUrl: string | undefined;
let validatorQueue: Promise<void> = Promise.resolve();
let abortInFlightValidation: (() => void) | undefined;

/** Terminate the lazily reused schema validator Worker (e.g. on dispose/disconnect or worker error). */
export function disposeValidatorWorker(): void {
  const abort = abortInFlightValidation;
  abortInFlightValidation = undefined;
  const worker = sharedValidator;
  sharedValidator = undefined;
  sharedValidatorUrl = undefined;
  if (worker) {
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
  }
  abort?.();
}

function getValidatorWorker(): Worker {
  const customValidatorUrl = (globalThis as { __BRIAND_VALIDATOR_URL__?: string }).__BRIAND_VALIDATOR_URL__;
  const url = customValidatorUrl || new URL('./validator.js', location.href).href;
  if (sharedValidator && sharedValidatorUrl !== url) {
    disposeValidatorWorker();
  }
  if (!sharedValidator) {
    sharedValidator = new Worker(url);
    sharedValidatorUrl = url;
  }
  return sharedValidator;
}

/** Run the compiled standalone Ajv validator in its lazily reused Web Worker. */
export function validateRecordWithWorker(moduleUri: string, path: string, data: unknown): Promise<void> {
  const run = async (): Promise<void> => {
    const validator = getValidatorWorker();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timeout);
        if (abortInFlightValidation === onDispose) abortInFlightValidation = undefined;
        validator.onmessage = null;
        validator.onerror = null;
      };
      const failAndReset = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (sharedValidator === validator) {
          disposeValidatorWorker();
        } else {
          try {
            validator.terminate();
          } catch {
            /* ignore */
          }
        }
        reject(err);
      };
      const onDispose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Record validation was cancelled.'));
      };
      abortInFlightValidation = onDispose;
      const timeout = setTimeout(() => {
        failAndReset(new Error('Record validation timed out.'));
      }, 1500);
      validator.onmessage = event => {
        if (settled) return;
        settled = true;
        cleanup();
        if (event.data?.valid) resolve();
        else reject(new Error(event.data?.errors?.join('; ') || 'The record does not match its module.'));
      };
      validator.onerror = () => {
        failAndReset(new Error('Record validation failed.'));
      };
      try {
        validator.postMessage({ module: moduleUri, path, data });
      } catch {
        failAndReset(new Error('Record validation failed.'));
      }
    });
  };
  const next = validatorQueue.then(run, run);
  validatorQueue = next.catch(() => {});
  return next;
}

// Track the last decoded snapshot per recordId (bounded LRU) so forward-compatible `patch`
// preserves untouched unknown fields added by newer additive in-place module upgrades.
const MAX_DECODED_SNAPSHOTS = 2000;
const decodedSnapshots = new Map<string, Record<string, unknown>>();
const snapshotCacheKey = (moduleUri: string, path: string, recordId: string) => `${moduleUri}#${path}#${recordId}`;

function setDecodedSnapshot(key: string, value: Record<string, unknown>): void {
  if (decodedSnapshots.has(key)) decodedSnapshots.delete(key);
  decodedSnapshots.set(key, value);
  while (decodedSnapshots.size > MAX_DECODED_SNAPSHOTS) {
    const oldestKey = decodedSnapshots.keys().next().value;
    if (oldestKey === undefined) break;
    decodedSnapshots.delete(oldestKey);
  }
}

function getDecodedSnapshot(key: string): Record<string, unknown> | undefined {
  const value = decodedSnapshots.get(key);
  if (value !== undefined) {
    decodedSnapshots.delete(key);
    decodedSnapshots.set(key, value);
  }
  return value;
}

/** Clear cached decoded record snapshots (called on wallet disconnect/dispose). */
export function clearDecodedSnapshots(): void {
  decodedSnapshots.clear();
}

export function buildTypedModulesMap(boot: AppBootData, getEnbox: () => any): Map<string, TypedModule<any, any>> {
  const built = new Map<string, TypedModule<any, any>>();

  const buildOne = (bundle: AppModuleBundle, visiting = new Set<string>()): TypedModule<any, any> => {
    const uri = bundle.definition.module as string;
    const cached = built.get(uri);
    if (cached) return cached;
    if (visiting.has(uri)) throw new Error('Invalid module dependencies.');
    const nextVisiting = new Set(visiting).add(uri);

    const dependencies: Record<string, TypedModule<any, any>> = {};
    for (const [alias, depUri] of Object.entries<string>(bundle.definition.uses ?? {})) {
      const depBundle = boot.modules.find(item => item.definition.module === depUri);
      if (!depBundle) throw new Error('A required module is missing.');
      dependencies[alias] = buildOne(depBundle, nextVisiting);
    }

    const codecs: Record<string, RecordCodec<any>> = {};
    for (const [typeName, typeDef] of Object.entries<any>(bundle.definition.types ?? {})) {
      const formats: string[] = Array.isArray(typeDef?.dataFormats) ? typeDef.dataFormats : ['application/json'];
      if (formats.includes('application/json')) {
        codecs[typeName] = {
          async encode(value: unknown, context) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
              throw new Error('Invalid record fields.');
            }
            const rawObj = value as Record<string, unknown>;
            if (JSON.stringify(rawObj).length > 65_536) {
              throw new Error('Invalid record fields.');
            }
            const modulePath = context?.modulePath ?? typeName;
            const descriptor = bundle.paths.find(p => p.path === modulePath);
            const schemaUri = context?.schema ?? descriptor?.schemaUri ?? typeDef?.schema;
            const schema = schemaUri ? bundle.schemas[schemaUri] : undefined;

            let toValidate: Record<string, unknown>;
            let toWrite: Record<string, unknown>;
            if (context?.recordId) {
              const prior = getDecodedSnapshot(snapshotCacheKey(uri, modulePath, context.recordId)) ?? {};
              const prepared = prepareForwardCompatiblePatch(prior, rawObj, schema, bundle.schemas, {
                mode: 'replace',
              });
              toValidate = prepared.toValidate;
              toWrite = prepared.toWrite;
            } else {
              toValidate = normalizeRecordForSchema(rawObj, schema, bundle.schemas);
              toWrite = toValidate;
            }

            const hasSchemaBinding = boot.manifest.bindings.some(
              b => b.module === uri && b.paths.includes(modulePath) && b.permissions.includes('write'),
            );
            if (!hasSchemaBinding) {
              throw new Error('This app has not requested write permission for this collection.');
            }
            if (!schema) {
              throw new Error('This collection cannot be written because its schema is unavailable.');
            }
            await validateRecordWithWorker(uri, modulePath, toValidate);

            if (schema) {
              const enbox = getEnbox();
              await validateBriandRefs(
                toWrite,
                schema,
                async (targetType, targetField) => {
                  const found = new Set<string>();
                  if (!enbox) return found;
                  let cursor: any;
                  do {
                    const page = await enbox.dwn.records.query({
                      filter: { module: uri, modulePath: targetType },
                      pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
                    });
                    if (page.status.code !== 200) break;
                    for (const rec of page.records) {
                      const recData = await rec.data.json().catch(() => undefined);
                      const v =
                        recData && typeof recData === 'object'
                          ? (recData as Record<string, unknown>)[targetField]
                          : undefined;
                      if (typeof v === 'string' && v.trim()) found.add(v);
                    }
                    cursor = page.cursor;
                  } while (cursor);
                  return found;
                },
                bundle.schemas,
                modulePath,
              );
            }

            return {
              data: new Blob([JSON.stringify(toWrite)], { type: 'application/json' }),
              dataFormat: 'application/json',
            };
          },
          async decode(data, _dataFormat, context) {
            const parsed = await data.json();
            const modulePath = context?.modulePath ?? typeName;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('A saved record has an unsupported format.');
            }
            if (context?.recordId) {
              setDecodedSnapshot(
                snapshotCacheKey(uri, modulePath, context.recordId),
                structuredClone(parsed as Record<string, unknown>),
              );
            }
            return parsed;
          },
        };
      } else if (formats.includes('text/plain')) {
        codecs[typeName] = {
          encode: (value: unknown) => ({
            data: new Blob([String(value ?? '')], { type: 'text/plain' }),
            dataFormat: 'text/plain',
          }),
          decode: async data => data.text(),
        };
      } else {
        const format = formats[0] ?? 'application/octet-stream';
        codecs[typeName] = {
          encode: (value: unknown) => ({
            data: value instanceof Blob ? value : new Blob([value as BlobPart], { type: format }),
            dataFormat: format,
          }),
          decode: async data => data.blob(),
        };
      }
    }

    const result = defineModule({
      definition: bundle.definition,
      codecs,
      ...(Object.keys(dependencies).length ? { dependencies } : {}),
    } as any);
    built.set(uri, result);
    return result;
  };

  for (const bundle of boot.modules) {
    buildOne(bundle);
  }
  return built;
}

import { defineModule, type RecordCodec, type TypedModule } from '@enbox/browser';
import { normalizeRecordForSchema, prepareForwardCompatiblePatch, validateBriandRefs } from './record-normalize';
import type { AppBootData, AppModuleBundle } from './runtime-types';

export type RecordValidatorFn = (
  moduleUri: string,
  path: string,
  data: unknown,
) => { valid: boolean; errors: string[] };

let activeValidator: RecordValidatorFn | undefined;

export function setRecordValidator(fn: RecordValidatorFn | undefined): void {
  activeValidator = fn;
}

/** Validate a record payload using the app's compiled standalone Ajv validator. */
export function validateRecordData(moduleUri: string, path: string, data: unknown): void {
  if (!activeValidator) throw new Error('Record validator is unavailable.');
  let result: { valid: boolean; errors: string[] };
  try {
    result = activeValidator(moduleUri, path, data);
  } catch {
    throw new Error('The module schema could not be validated.');
  }
  if (!result?.valid) {
    throw new Error(result?.errors?.join('; ') || 'The record does not match its module.');
  }
}

// Track the last decoded snapshot per recordId (bounded at 2,000) so forward-compatible `patch`
// preserves untouched unknown fields added by newer additive in-place module upgrades.
const decodedSnapshots = new Map<string, Record<string, unknown>>();
const snapshotCacheKey = (moduleUri: string, path: string, recordId: string) => `${moduleUri}#${path}#${recordId}`;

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
              const prior = decodedSnapshots.get(snapshotCacheKey(uri, modulePath, context.recordId)) ?? {};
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
            validateRecordData(uri, modulePath, toValidate);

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
              const key = snapshotCacheKey(uri, modulePath, context.recordId);
              if (!decodedSnapshots.has(key) && decodedSnapshots.size >= 2000) {
                decodedSnapshots.delete(decodedSnapshots.keys().next().value!);
              }
              decodedSnapshots.set(key, structuredClone(parsed as Record<string, unknown>));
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

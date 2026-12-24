import { defineModule, type RecordCodec, type TypedModule } from '@enbox/browser';
import { normalizeRecordForSchema } from './record-normalize';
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

export function buildTypedModulesMap(boot: AppBootData): Map<string, TypedModule<any, any>> {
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

            const hasSchemaBinding = boot.manifest.bindings.some(
              b => b.module === uri && b.paths.includes(modulePath) && b.permissions.includes('write'),
            );
            if (!hasSchemaBinding) {
              throw new Error('This app has not requested write permission for this collection.');
            }
            if (!schema) {
              throw new Error('This collection cannot be written because its schema is unavailable.');
            }

            const normalized = normalizeRecordForSchema(rawObj, schema, bundle.schemas);
            validateRecordData(uri, modulePath, normalized);

            return {
              data: new Blob([JSON.stringify(normalized)], { type: 'application/json' }),
              dataFormat: 'application/json',
            };
          },
          async decode(data) {
            const parsed = await data.json();
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('A saved record has an unsupported format.');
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

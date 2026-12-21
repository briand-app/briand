import type { JsonSchema } from '@briand/shared/record-schema';

export type SchemaResult = {
  valid: boolean;
  errors: { instancePath: string; keyword: string; params: Record<string, any>; message?: string }[];
};
export type SchemaValidator = (
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>,
  value?: unknown,
  validateOnly?: boolean,
) => Promise<SchemaResult>;
let running = 0;
/** User schemas execute in a disposable Worker, never the browser UI thread. */
export const validateBrowserSchema: SchemaValidator = async (schema, schemas, value, validateOnly = false) => {
  if (running >= 4) throw new Error('Schema validation is busy. Please retry.');
  running++;
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL('./schema-validation.worker.ts', import.meta.url), { type: 'module' });
    return await new Promise<SchemaResult>((resolve, reject) => {
      let execTimer: ReturnType<typeof setTimeout> | undefined;
      const bootTimer = setTimeout(() => reject(new Error('Schema validation could not complete.')), 10_000);
      const clearTimers = () => {
        clearTimeout(bootTimer);
        if (execTimer !== undefined) clearTimeout(execTimer);
      };
      worker!.onmessage = event => {
        const result = event.data;
        if (result?.ready) {
          clearTimeout(bootTimer);
          execTimer = setTimeout(
            () =>
              reject(
                new Error('This schema exceeded the validation time limit. Simplify its patterns or constraints.'),
              ),
            2000,
          );
          worker!.postMessage({ schema, schemas, value, validateOnly });
          return;
        }
        clearTimers();
        result.failure ? reject(new Error(result.failure)) : resolve(result);
      };
      worker!.onerror = () => {
        clearTimers();
        reject(new Error('Schema validation could not complete.'));
      };
    });
  } finally {
    worker?.terminate();
    running--;
  }
};

import { defineModule, type RecordCodec, type TypedModule } from '@enbox/api';
import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import { PROTOCOL_CATALOG } from './protocol-catalog.js';
import { protocolPaths, type ProtocolBundle } from './record-schema.js';

export function findDirectoryBundle(
  idOrUri: string,
  extraBundles: readonly ProtocolBundle[] = [],
): ProtocolBundle | undefined {
  const clean = String(idOrUri || '').trim();
  if (!clean) return undefined;
  return (
    PROTOCOL_CATALOG.find(item => item.id === clean || item.definition.module === clean) ??
    extraBundles.find(item => item.id === clean || item.definition.module === clean)
  );
}

export interface CreateTypedProtocolOptions {
  selected?: { path: string; dataFormat?: string };
  extraBundles?: readonly ProtocolBundle[];
  /** Browser throws on missing `uses` dependencies; server skips them when absent. */
  strictDependencies?: boolean;
  /** How non-JSON/text payloads decode: `'blob'` calls `data.blob()` (browser); `'raw'` returns `data` directly (server). */
  decodeBinary?: 'blob' | 'raw';
  createError?: (message: string) => Error;
}

/** Shared isomorphic codec factory for dynamically defined Enbox modules. */
export function createTypedProtocol(
  bundle: ProtocolBundle,
  options: CreateTypedProtocolOptions = {},
): TypedModule<any, any> {
  const {
    selected,
    extraBundles = [],
    strictDependencies = false,
    decodeBinary = 'raw',
    createError = (message: string) => new Error(message),
  } = options;

  const build = (
    current: ProtocolBundle,
    visited: ReadonlySet<string>,
    activeSelected?: CreateTypedProtocolOptions['selected'],
  ): TypedModule<any, any> => {
    const codecs: Record<string, RecordCodec<unknown>> = {};
    for (const path of protocolPaths(current)) {
      if (path.rules.$ref || !Object.hasOwn(current.definition.types, path.type)) continue;
      const preferred = activeSelected?.path.split('/').at(-1) === path.type ? activeSelected.dataFormat : undefined;
      const format =
        preferred ??
        path.dataFormats.find(value => value === 'application/json' || value === 'text/plain') ??
        path.dataFormats[0];
      codecs[path.type] = {
        encode(value) {
          if (value instanceof Blob) return { data: value, dataFormat: value.type || format };
          if (format !== 'application/json' && format !== 'text/plain')
            throw createError('This format requires a file application.');
          if (format === 'text/plain' && typeof value !== 'string') throw createError('Plain-text data must be text.');
          return {
            data: new Blob([format === 'application/json' ? JSON.stringify(value) : (value as string)], {
              type: format,
            }),
            dataFormat: format,
          };
        },
        async decode(data, dataFormat) {
          if (dataFormat === 'application/json') return data.json();
          if (dataFormat === 'text/plain') return data.text();
          if (decodeBinary === 'blob') {
            if (typeof (data as { blob?: unknown }).blob === 'function')
              return (data as { blob: () => Promise<Blob> }).blob();
            throw createError('This format requires a file application.');
          }
          return data;
        },
      };
    }

    const nextVisited = new Set(visited).add(current.definition.module);
    const uses = (current.definition as { uses?: Record<string, string> }).uses;
    const dependencies: Record<string, TypedModule<any, any>> = {};
    if (uses && typeof uses === 'object') {
      for (const [alias, depUri] of Object.entries(uses)) {
        if (nextVisited.has(depUri) || nextVisited.size > 32)
          throw createError(`Circular or excessively deep module dependency "${depUri}" for alias "${alias}".`);
        const depBundle = findDirectoryBundle(depUri, extraBundles);
        if (!depBundle) {
          if (strictDependencies) throw createError(`Missing dependency module "${depUri}" for alias "${alias}".`);
          continue;
        }
        if (nextVisited.has(depBundle.definition.module))
          throw createError(`Circular module dependency "${depBundle.definition.module}" for alias "${alias}".`);
        dependencies[alias] = build(depBundle, nextVisited);
      }
    }

    return defineModule({
      definition: current.definition as ModuleDefinition,
      codecs: codecs as Record<string, RecordCodec<any>>,
      ...(Object.keys(dependencies).length ? { dependencies } : {}),
    } as any);
  };

  return build(bundle, new Set(), selected);
}

type RecordPageLike<T> = {
  records?: readonly T[];
  next?: () => Promise<RecordPageLike<T> | undefined>;
  [Symbol.asyncIterator]?: () => AsyncIterator<T>;
};

/** Iterate a `@enbox/api` `RecordPage` via its native `AsyncIterable`, with a minimal fallback for test mocks. */
export async function* iterateRecordPage<T>(page: RecordPageLike<T> | undefined): AsyncGenerator<T> {
  if (!page) return;
  if (typeof page[Symbol.asyncIterator] === 'function') {
    for await (const record of page as AsyncIterable<T>) {
      yield record;
    }
    return;
  }
  let current: RecordPageLike<T> | undefined = page;
  while (current) {
    for (const record of current.records ?? []) {
      yield record;
    }
    current = typeof current.next === 'function' ? await current.next() : undefined;
  }
}

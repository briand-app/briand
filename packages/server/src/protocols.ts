import { defineModule, type RecordCodec, type TypedModule } from '@enbox/api';
import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import {
  canonicalJson as canonical,
  protocolPaths,
  type FieldIssue,
  type ProtocolBundle,
} from '@briand/shared/record-schema';

export { canonical };

export const ALL_SERVER_DIRECTORY_BUNDLES: ProtocolBundle[] = [
  ...PROTOCOL_CATALOG,
];

export class ProtocolInputError extends Error {
  readonly status = 400;
  constructor(message: string, readonly issues: FieldIssue[] = []) {
    super(message);
  }
}

/** Type-name codecs are generated from definitions, never from hardcoded form fields. */
export function typedProtocol(
  bundle: ProtocolBundle,
  selected?: { path: string; dataFormat?: string },
  extraBundles: readonly ProtocolBundle[] = [],
) {
  const codecs: Record<string, RecordCodec<unknown>> = {};
  for (const item of protocolPaths(bundle)) {
    // Skip cross-module $ref structure nodes whose types belong to a composed `uses` module
    if (item.rules.$ref || !bundle.definition.types[item.type]) continue;
    const preferred = selected?.path.split('/').at(-1) === item.type ? selected.dataFormat : undefined;
    const format =
      preferred ??
      item.dataFormats.find(value => value === 'application/json' || value === 'text/plain') ??
      item.dataFormats[0];
    codecs[item.type] = {
      encode(value) {
        if (format !== 'application/json' && format !== 'text/plain') {
          if (value instanceof Blob) {
            return { data: value, dataFormat: value.type || format };
          }
          throw new ProtocolInputError('This record format needs a file application.');
        }
        if (format === 'text/plain' && typeof value !== 'string') {
          throw new ProtocolInputError('Plain-text data must be a string.');
        }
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
        return data;
      },
    };
  }

  const usesMap: Record<string, TypedModule<any, any>> = {};
  if (bundle.definition.uses) {
    const candidates = [...ALL_SERVER_DIRECTORY_BUNDLES, ...extraBundles];
    for (const [alias, depUri] of Object.entries(bundle.definition.uses)) {
      const depBundle = candidates.find(b => b.definition.module === depUri);
      if (depBundle) {
        usesMap[alias] = typedProtocol(depBundle, undefined, extraBundles);
      }
    }
  }

  return defineModule({
    definition: bundle.definition as ModuleDefinition,
    codecs: codecs as Record<string, RecordCodec<any>>,
    dependencies: usesMap,
  });
}

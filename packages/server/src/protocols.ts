import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { canonicalJson as canonical, type FieldIssue, type ProtocolBundle } from '@briand/shared/record-schema';
import { createTypedProtocol } from '@briand/shared/typed-module';

export { canonical };

export const ALL_SERVER_DIRECTORY_BUNDLES: ProtocolBundle[] = [...PROTOCOL_CATALOG];

export class ProtocolInputError extends Error {
  readonly status = 400;
  constructor(
    message: string,
    readonly issues: FieldIssue[] = [],
  ) {
    super(message);
  }
}

/** Type-name codecs are generated from definitions, never from hardcoded form fields. */
export function typedProtocol(
  bundle: ProtocolBundle,
  selected?: { path: string; dataFormat?: string },
  extraBundles: readonly ProtocolBundle[] = [],
) {
  return createTypedProtocol(bundle, {
    selected,
    extraBundles,
    strictDependencies: false,
    decodeBinary: 'raw',
    createError: message => new ProtocolInputError(message),
  });
}

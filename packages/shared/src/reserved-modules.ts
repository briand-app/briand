import { EncryptionModule, PermissionsModule } from '@enbox/dwn-sdk-js';
import { BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI } from './briand-private-protocol.js';
import { BRIAND_PROTOCOL_URI } from './briand-protocol.js';

/** Control records are reachable only through maintained application services,
 * never through generic capture, module imports or generated-app data bindings. */
export const RESERVED_MODULE_URIS: readonly string[] = Object.freeze([
  BRIAND_PROTOCOL_URI,
  BRIAND_PRIVATE_PROTOCOL_URI,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  PermissionsModule.uri,
  EncryptionModule.uri,
]);
const reserved = new Set(RESERVED_MODULE_URIS);

export function isReservedModule(uri: string): boolean {
  try {
    // Match the DWN normalization of absolute module identifiers.
    const parsed = new URL(uri);
    parsed.search = '';
    parsed.hash = '';
    return reserved.has(parsed.href.replace(/\/+$/, ''));
  } catch {
    return false;
  }
}

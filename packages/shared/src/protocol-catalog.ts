import authoredModules from '@briand/modules/index.json' with { type: 'json' };
import { ConnectDefinition, PreferencesDefinition } from '@enbox/modules';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import type { ProtocolBundle } from './record-schema.js';

// A fresh identity still uses the public wallet's pinned definitions. Keep the
// authored package intact so updating the wallet and its SDK can activate it.
const walletPins = [ConnectDefinition, PreferencesDefinition];
export const PROTOCOL_CATALOG: readonly ProtocolBundle[] = (authoredModules as unknown as ProtocolBundle[]).map(bundle => {
  const pin = walletPins.find(definition => definition.module === bundle.definition.module);
  if (!pin || authoredModuleDefinitionsEqual(pin, bundle.definition)) return bundle;
  const supportedSchemas = new Set<string>(Object.values(pin.types).map(type => type.schema));
  return { ...bundle, definition: pin, schemas: Object.fromEntries(Object.entries(bundle.schemas).filter(([uri]) => supportedSchemas.has(uri))),
    // The authored capture targets are all outside the released wallet contract.
    capturePaths: [], workflow: bundle.workflow ?? 'Manage wallet preferences in your wallet.',
    ...(pin === PreferencesDefinition ? { description: 'Wallet preferences for locale, appearance, privacy and notifications.', capture: {} } : {}),
  };
});

import authoredModules from '@briand/modules/index.json' with { type: 'json' };
import { ConnectDefinition, PreferencesDefinition } from '@enbox/modules';
import { authoredModuleDefinitionsEqual, type ModuleMetadata } from '@enbox/dwn-sdk-js';
import type { ProtocolBundle, ProtocolDefinition } from './record-schema.js';

const WALLET_PREFERENCES_METADATA: ModuleMetadata = {
  title: 'Preferences',
  description: 'Wallet and user settings for theme, locale, privacy, and notifications.',
  agentGuidance: 'Stores private owner-only preference records: singletons at `theme`, `locale`, and encrypted `privacy`, plus per-channel records at `notification` (requiring a `channel` DWN tag). Store explicit owner settings only; notification preferences describe desired behavior and do not schedule delivery.',
};

// A fresh identity still uses the public wallet's pinned definitions. Keep the
// authored package intact so updating the wallet and its SDK can activate it.
const walletPins: readonly ProtocolDefinition[] = [ConnectDefinition, PreferencesDefinition];
export const PROTOCOL_CATALOG: readonly ProtocolBundle[] = (authoredModules as unknown as ProtocolBundle[]).map(bundle => {
  const pin = walletPins.find(definition => definition.module === bundle.definition.module);
  if (!pin || authoredModuleDefinitionsEqual(pin, bundle.definition)) return bundle;
  const supportedSchemas = new Set<string>(Object.values(pin.types).map(type => type.schema).filter((schema): schema is string => typeof schema === 'string'));
  const pinMetadata = pin.metadata ?? (pin === PreferencesDefinition ? WALLET_PREFERENCES_METADATA : bundle.definition.metadata);
  const definition: ProtocolDefinition = pinMetadata ? { ...pin, metadata: pinMetadata } : pin;
  return { ...bundle, definition, schemas: Object.fromEntries(Object.entries(bundle.schemas).filter(([uri]) => supportedSchemas.has(uri))),
    // The authored capture targets are all outside the released wallet contract.
    capturePaths: [], workflow: bundle.workflow ?? 'Manage wallet preferences in your wallet.',
    ...(pin === PreferencesDefinition ? { description: pinMetadata?.description ?? bundle.description, capture: {} } : {}),
  };
});

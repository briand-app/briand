import authoredModules from '@briand/modules/index.json' with { type: 'json' };
import { ConnectDefinition, PreferencesDefinition } from '@enbox/modules';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import { BRIAND_MODULE_WORKFLOWS } from './briand-catalog-meta.js';
import type { ProtocolBundle, ProtocolDefinition } from './record-schema.js';

// A fresh identity still uses the public wallet's pinned definitions. Keep the
// authored package intact so updating the wallet and its SDK can activate it.
const walletPins: readonly ProtocolDefinition[] = [ConnectDefinition, PreferencesDefinition];

function normalizeCatalogBundle(bundle: ProtocolBundle): ProtocolBundle {
  const workflow = BRIAND_MODULE_WORKFLOWS[bundle.definition.module];
  const normalized: ProtocolBundle = workflow ? { ...bundle, workflow } : bundle;
  const pin = walletPins.find(definition => definition.module === normalized.definition.module);
  if (!pin || authoredModuleDefinitionsEqual(pin, normalized.definition)) return normalized;
  const supportedSchemas = new Set<string>(
    Object.values(pin.types)
      .map(type => type.schema)
      .filter((schema): schema is string => typeof schema === 'string'),
  );
  return {
    ...normalized,
    definition: pin,
    schemas: Object.fromEntries(Object.entries(normalized.schemas).filter(([uri]) => supportedSchemas.has(uri))),
    workflow: normalized.workflow ?? 'Manage wallet preferences in your wallet.',
    ...(pin === PreferencesDefinition ? { description: pin.metadata?.description ?? normalized.description } : {}),
  };
}

export const PROTOCOL_CATALOG: readonly ProtocolBundle[] = (authoredModules as unknown as ProtocolBundle[]).map(
  normalizeCatalogBundle,
);

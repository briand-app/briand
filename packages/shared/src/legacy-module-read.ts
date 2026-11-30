import catalog from './catalog-protocols.json' with { type: 'json' };
import { STARTER_MODULE_PACKS, starterPackToBundle } from './starter-protocols.js';
import type { ProtocolBundle } from './record-schema.js';

/** Decoders for owner-selected pre-directory records and historical prepared drafts. */
export function legacyReadBundle(id: string): ProtocolBundle | undefined {
  const old = (catalog as unknown as ProtocolBundle[]).find(entry => entry.definition.module === id || entry.id === id);
  if (old) return old;
  const starter = STARTER_MODULE_PACKS.find(pack => pack.moduleUri === id);
  return starter ? starterPackToBundle(starter) : undefined;
}

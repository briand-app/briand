# Briand module directory

Briand uses the checked-in directory for browser, chat and connector discovery, including offline. The pure module bundle snapshot below comes from [Enbox ee98d720](https://github.com/enboxorg/enbox/tree/ee98d720/packages/modules) (`dist/artifacts/index.json`, `definition.json`, and `schemas/*.json`, emitted at build time by `bun run generate`). The SDK dependency `@enbox/modules@0.2.128` supplies wallet definitions and does not include those projections.

From the Briand repository root, verify the snapshot against a built Enbox checkout at the pinned commit. Set `ENBOX_REPO` to that checkout (or pass a built `packages/modules` directory directly).

```bash
(cd "$ENBOX_REPO" && bun run --filter @enbox/modules generate)
node packages/modules/scripts/refresh-module-directory.mjs --check "$ENBOX_REPO/packages/modules"
node --import tsx scripts/audit-modules.ts "$ENBOX_REPO/packages/modules"
```

To adopt a newly reviewed projection, pass its package directory to the same script without `--check`. Review URI and schema changes, wallet pins, labels, routing tests and preview examples together. Update this pin and hash.

- `index.json` SHA-256: `675b5ab881f822a04e278facd53b88cd331749ad8af20500eddbb110b8882d88`


**Experiment rollout.** Profile uses the released `@enbox/modules` DWN definition at its existing URI. Briand requests it on first connect. The web wallet checks its pinned definitions even for fresh identities. Briand presents the released Preferences and Connect definitions until the wallet ships their authored versions. Their additional experimental paths stay in the authored package for that upgrade. Test the other experimental modules with a fresh identity and new wallet-approved installs and grants. Use a fresh identity for the NotesD cutover too, with new notebooks and sharing state.

Generic capture destinations are derived directly from each module's DWN definition (`encrypted`, non-role JSON paths with a schema). Modules with a dedicated workflow in `packages/shared/src/briand-catalog-meta.ts` use their specialized flow. Private owner imports are separate from the published directory and require their own consent.

Briand-owned UI categories, platform-hidden modules, sensitivity policies, and search aliases live in `packages/shared/src/briand-catalog-meta.ts` (never altering Enbox definitions or consent fingerprints). The effective search index excludes chat paths unavailable under a wallet pin. The Data page shows path-specific guidance inside Module structure.

## Try a private model comparison catalog

In Data → Import definitions choose [open-weight-models.json](examples/open-weight-models.json). This adds a private definition to your own directory. It leaves the standard catalog unchanged. Authorize it through the normal wallet flow before writing. [The synthetic fixture](examples/open-weight-models.fixture.json) is test data only. The definition importer does not import rows.

The five encrypted JSON paths use stable source IDs. One `release` represents a publisher checkpoint at a revision. Link each `artifact` to its release, and a `runtime` observation to the exact artifact. A `benchmark` references its release and, when known, the tested artifact. A `ranking` records one board, category and snapshot date. Only compare runs with matching configurations or scores with matching protocols and units. Source information uses a constrained subset of Enbox provenance. Cross-record joins require application checks. Repeating an observation ID updates the same record, so assign a fresh ID to a new observation.

The prototype installs no automatic importer or schedule. Run the private import, delegated write/readback, comparison, repeat-save and correction tests from the repository root.

```bash
node --import tsx --test packages/server/src/{canonical-directory,model-catalog,microapp-artifacts}.test.ts
```

## Bundle format

Each catalog entry follows `ProtocolBundle` in `packages/shared/src/record-schema.ts`.

```json
{
  "id": "stable_catalog_id_v1",
  "label": "Human-readable name",
  "description": "What belongs in this module, and what does not.",
    "definition": {
      "module": "https://your-domain.example/modules/name/v1",
      "published": false,
      "metadata": {
        "title": "Human-readable name",
        "description": "What belongs in this module, and what does not.",
        "agentGuidance": "Declarative domain conventions for AI agents and app builders."
      },
      "types": {},
      "structure": {}
    },
    "schemas": {},
    "capture": {
      "keywords": ["recognition hints"],
      "identityFields": {"recordPath": ["stableIdentityField"]},
      "sensitive": false,
      "sensitiveFields": ["privateField"],
      "publicLookupFields": ["publicIdentifier"]
    }
}
```

The example documents the envelope; supply real authored types, record rules and
JSON Schemas before adding a bundle. `schemas` maps each schema URI to its exact
payload schema. Use `definition.module`, not the obsolete `protocol` field.
Data paths intended for capture must be encrypted JSON paths with a complete
schema. Capture hints are application metadata, separate from DWN rules.

`identityFields` must identify records reliably; omit it if automatic matching
would be unsafe. Sensitive modules/fields always require review. Known sensitive
categories remain sensitive even if a sidecar says otherwise.
`publicLookupFields` permits values such as public ticker symbols to be sent to
an app's declared external data source. Do not list personal identifiers,
addresses, free-text notes or credentials there.

Fresh experimental workspaces can start directly with the current authored
contract. For incompatible changes consumed by independently released apps,
use a new versioned URI or coordinate a cutover across those apps and the wallet.
Automatic-save consent is
pinned to a fingerprint of the definition, schemas and hints; changed bundles
require renewed consent. Importing a definition does not grant access or enable
automatic saving. Users can also import the same bundle format through Your data;
those private definitions live in their DWN.

Do not reuse the workspace's internal module URIs. Assistant history, metadata,
attachments, sessions, worker controls, background policies, personal app
versions, permissions and encryption keys are managed by dedicated services.
They are excluded from this directory and from generic capture/app data bindings.

From the repository root run `bun run check`, `bun run test` and `bun run build` after changing the directory.
Exercise representative records against the actual DWN and the capture pipeline.

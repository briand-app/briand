# Briand module directory

The browser, model tools, and connectors use the same package directory. Refresh the local JSON snapshots from the built or installed canonical Enbox modules package with `node scripts/refresh-module-directory.mjs /path/to/enbox/packages/modules`. Both files are served locally, including when offline. Current upstream commit: [34beee78](https://github.com/enboxorg/enbox/tree/34beee78/packages/modules) on branch `docs/personal-module-catalog` (PR #1845). Verify without writing with `node scripts/refresh-module-directory.mjs --check /path/to/enbox/packages/modules`.

- `index.json` SHA-256: `0361e5f9426a2d18b0b7b4b96d836bc30b067848aa739e350049ce7cd9888d4a`
- `chat-index.json` SHA-256: `a6240118f2ac87ddfe6692c974eed18302d06d36a946139fb082610352a3d04e`


**Experiment rollout.** Profile uses the released `@enbox/modules` DWN definition at its existing URI. Briand requests it on first connect. The web wallet checks its pinned definitions even for fresh identities. Briand presents the released Preferences and Connect definitions until the wallet ships their authored versions. Their additional experimental paths stay in the authored package for that upgrade. Test the other experimental modules with a fresh identity and new wallet-approved installs and grants. Use a fresh identity for the NotesD cutover too, with new notebooks and sharing state.

The `capturePaths` list defines exact generic capture destinations. An empty list delegates to the module’s specialized workflow. Private owner imports are separate from the published directory and require their own consent.

Each module has a category in `chat-index.json`. Briand groups the Data page, the app builder and chat search by it, and never lists the `Platform` category (wallet discovery, social graph, collaboration rosters, live editing, credentials, files, message threads); those modules stay resolvable as dependencies of other modules.

Each entry is a `ProtocolBundle` from `shared/record-schema.ts`:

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

Run `npm run check`, `npm test` and `npm run build` after changing the directory.
Exercise representative records against the actual DWN and the capture pipeline.

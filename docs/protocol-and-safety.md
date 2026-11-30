# Protocols and Safety

The platform combines a browser-owned Enbox data client, a definition-driven protocol editor, a stateless/control-plane Gateway (`briand-api`), isolated per-user Worker Containers (`BriandWorkerDO`), and an `@enbox/connect` OAuth 2.1 / MCP bridge. Primary DWN writes always remain owner-authorized in the browser; neither the Gateway nor Worker Containers receive owner keys or direct write authority to the user's primary DWN.

## Definitions, Schemas, and the Catalog

A DWN protocol definition describes valid record paths, formats, relationships, access rules, encryption, tags, and size limits. A type's `schema` value is a URI identifying a separate payload schema. Imported bundles contain `definition` plus a `schemas` map keyed by those URIs, with optional `label` and `description`. Schema resolution uses included documents; arbitrary schema URLs are never fetched.

[The catalog snapshot](../shared/catalog-protocols.json) contains the authored definitions and exact Zod-generated inner-data schemas from `memory-broker/src/protocol/protocol-directory.ts`:

| ID | Protocol URI under `https://enbox.id/protocols/catalog/` |
|---|---|
| `drivers_license_v1` | `https://enbox.id/protocols/catalog/drivers-license/v1` |
| `contact_v1` | `https://enbox.id/protocols/catalog/contact/v1` |
| `purchase_receipt_v1` | `https://enbox.id/protocols/catalog/purchase-receipt/v1` |
| `vehicle_registration_v1` | `https://enbox.id/protocols/catalog/vehicle-registration/v1` |
| `appointment_v1` | `https://enbox.id/protocols/catalog/appointment/v1` |

Core application protocols use the `enbox.id` namespace:

- `https://enbox.id/protocols/assistant/v1` — conversations, messages, memories (with SPIFFE provenance and Clean Forget evidence), and runs.
- `https://enbox.id/protocols/data/v1` — imported protocol catalog bundles, idempotent write receipts, and Clean Forget `purge` tombstones.
- `https://enbox.id/protocols/attachments/v1` — encrypted file attachments.
- `https://enbox.id/protocols/sessions/v1` — `@enbox/crdt` Yjs conversation synchronization deltas.
- `https://enbox.id/protocols/worker-fleet/v1` — encrypted escrow of the retired workers' `PortableIdentity`, still used to verify their pending proposals.
- `worker-node/v1` record shapes (`shared/worker-node-protocol.ts`) describe the retired workers' runs, traces and Ed25519-signed write-back proposals that accounts still hold.

[SchemaFields](../src/SchemaFields.tsx) renders objects, arrays, strings, numbers, booleans, enums, defaults, constants, and common date/email/URL inputs. Disposable browser workers validate complete payloads against JSON Schema with bounded execution time.

## Record, Worker Proposal, and MCP Confirmation Workflows

1. **Browser Tool Workflow:** The assistant can list protocols, inspect definitions, query/read authorized records, request access, and prepare editable record forms. Only the browser holds the wallet delegate, checks owner/grant/schema/mutability constraints, and writes directly to the DWN after explicit user confirmation.
2. **Legacy Worker Proposal Review (Model A):**
   - Autonomous workers are retired; nothing creates or runs them. Their pending proposals remain in the Inbox. Personal-app builds on the Worker Machine still run under `bubblewrap + seccomp` (required by default and always in production via `ENBOX_USE_BWRAP=required`; it never silently falls back to an unsandboxed process).
   - When a user approves a worker proposal in the browser, the browser verifies the Ed25519 signature against the escrow-pinned `did:jwk` public key (never trusting an unpinned key or skipping missing signatures; with no escrow for the slot, approval is refused), resolves catalog protocol URIs to their installed bundle IDs (or writes durable `assistant/v1` memories with `SpiffeActorProvenance` and Clean Forget `evidence`), and aborts acceptance if any DWN write fails. The Inbox batch action only covers signed worker proposals without `untrusted-external` taint; connector suggestions, prepared drafts, and memories always need individual review.
3. **Wallet OAuth 2.1 & MCP Bridge Workflow:**
   - External MCP connectors authenticate via `@enbox/connect` (`/wallet/connect/*`) with encrypted transaction state, 4-digit PIN verification, and permanent challenge replay tombstones.
   - Authorized connectors read encrypted DWN protocols through read-only delegated grants hydrated in `DelegatedDwnMcpStore` (`localDwnStrategy: 'off'`, `sync: 'off'`). Connector write tools persist pending memory proposals and prepared record drafts in `ENBOX_OAUTH_DB` until confirmed by the user in the browser.

## Hosted Inference Safety

The TypeScript [policy wrapper](../server/policy.ts) enforces six Jev safety checkpoints using `ENBOX_SAFETY_MODEL` (`openai/gpt-oss-safeguard-20b`): current input, recalled history/memory, proposed tools and specialist tasks, tool results, generated output, and assistant-generated memory. Worker Machine capability invocations pass through the Gateway capability broker (`:3002/internal/capability-invoke`) where mutual Ed25519 split-plane assertions, FIDES taint rules, outbound slip declassification, and Jev safety stages are enforced fail-closed.

Transient classifier transport errors, rate limits, and upstream server errors receive bounded retries within a 30-second deadline; denied or malformed verdicts never retry and always fail closed. Operational `safety-check-failed` logs exclude inspected content, credentials, generation IDs, and raw provider payloads.

## Public Web Retrieval

The Gateway-owned `web_search` capability (`ENBOX_WEB_SEARCH=on`) executes an isolated OpenRouter completion with the pinned Exa engine, `max_uses: 1`, `max_tool_calls: 1`, and bounded excerpts. It receives only the policy-approved query—never private DWN records, conversation history, or credentials. Returned citations pass the tool-result and output safety gates before reaching the user or browser DWN.

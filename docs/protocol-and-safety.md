# Protocols and Safety

The platform combines a browser-owned Enbox data client, a canonical module directory, a stateless/control-plane Gateway (`briand-api`), isolated per-user Worker Containers (`BriandWorkerDO`), and an `@enbox/connect` OAuth 2.1 / MCP bridge. Primary DWN writes always remain owner-authorized in the browser or via explicitly owner-delegated background sessions; neither the Gateway nor Worker Containers receive owner root keys.

## Definitions, Schemas, and the Module Directory

A DWN protocol definition describes valid record paths, formats, relationships, access rules, encryption, tags, and size limits. A type's `schema` value is a URI identifying a separate payload schema. Imported bundles contain `definition` plus a `schemas` map keyed by those URIs, with optional `label` and `description`. Schema resolution uses included documents; arbitrary schema URLs are never fetched.

The built-in [module directory](../packages/shared/src/module-directory.ts) mirrors the canonical `@enbox/modules` package bundle and capture index in [`packages/modules`](../packages/modules/README.md).

Core application protocols use the `briand.app` namespace (defined in [`packages/shared/src/briand-protocol.ts`](../packages/shared/src/briand-protocol.ts)):

- `https://briand.app/modules/briand/v1` (`BriandProtocol`) — unified private encrypted module consolidating conversations, messages, memories (with SPIFFE provenance and Clean Forget evidence), traces, feedback, encrypted file attachments, `@enbox/crdt` Yjs `session`/`delta` frames, imported module catalogs, idempotent `opReceipt` and Clean Forget `purge` tombstones, background capture `policy`/`review`/`receipt` records, and personal micro-dapp `app`/`appVersion`/`appSuggestion` records under a single consent.
- `https://briand.app/modules/app-cache/v1` (`AppCacheProtocol`) — separate encrypted cache module so standalone micro-dapps with external data sources never request access to private Briand conversations or traces.

Personal data collections (such as Profile, Files, Events, Tasks, Watchlists, Notes, and Bookmarks) live under their canonical `@enbox/modules` URIs in [`packages/modules`](../packages/modules/README.md).

[SchemaFields](../apps/web/src/data/SchemaFields.tsx) renders objects, arrays, strings, numbers, booleans, enums, defaults, constants, and common date/email/URL inputs. Disposable browser workers validate complete payloads against JSON Schema with bounded execution time.

## Record, Background Capture, and MCP Confirmation Workflows

1. **Background Capture & Review Workflow:** Explicit record saves and workspace jobs validate payloads against each module's JSON Schema before requesting owner approval. Personal-app builds on the Worker Machine run under `bubblewrap + seccomp` (required by default and always in production via `ENBOX_USE_BWRAP=required`; it never silently falls back to an unsandboxed process).
2. **Wallet OAuth 2.1 & MCP Bridge Workflow:**
   - External MCP connectors authenticate via `@enbox/connect` (`/wallet/connect/*`) with encrypted transaction state, 4-digit PIN verification, and permanent challenge replay tombstones.
   - Authorized connectors read encrypted DWN modules through delegated grants hydrated in `DelegatedConnectorMcpStore` (`packages/server/src/mcp/stores/connector-store.ts`, via `DelegatedDwnSessionPool` with `localDwnStrategy: 'off'`, `sync: 'off'`). Connector memory proposals (`memory_propose`) are staged in `PersistentMcpStagingStore` (`ENBOX_OAUTH_DB`) until confirmed or dismissed by the user in the browser (Inbox or Connected tools).

## Hosted Inference Safety

The TypeScript [policy wrapper](../packages/server/src/policy.ts) enforces six safety checkpoints using `ENBOX_SAFETY_MODEL` (`openai/gpt-oss-safeguard-20b`): current input, recalled history/memory, proposed tools and specialist tasks, tool results, generated output, and assistant-generated memory.

Transient classifier transport errors, rate limits, and upstream server errors receive bounded retries within a 30-second deadline; denied or malformed verdicts never retry and always fail closed. Operational `safety-check-failed` logs exclude inspected content, credentials, generation IDs, and raw provider payloads.

## Public Web Retrieval

The Gateway-owned `web_search` capability (`ENBOX_WEB_SEARCH=on`) executes an isolated OpenRouter completion with the pinned Exa engine, `max_uses: 1`, `max_tool_calls: 1`, and bounded excerpts. It receives only the policy-approved query—never private DWN records, conversation history, or credentials. Returned citations pass the tool-result and output safety gates before reaching the user or browser DWN.

# Protocols and Safety

Briand combines a browser-owned Enbox data client (`apps/web`), a canonical module directory (`packages/modules`), single-tenant Intel TDX Confidential VM workers (`briand-worker`), an optional RAM-only Intel TDX Key Locker enclave (`packages/key-locker`), and hardware-attested inference via Tinfoil EHBP. Primary DWN writes remain owner-authorized in the browser or via explicitly scoped, revocable delegates sealed directly into attested worker RAM; no relay or operator service receives owner root keys or plaintext data.

## Definitions, Schemas, and the Module Directory

A DWN protocol definition describes valid record paths, formats, relationships, access rules, encryption, tags, and size limits. A type's `schema` URI identifies a bundled JSON Schema payload. Imported bundles contain `definition` plus a `schemas` map keyed by those URIs; arbitrary remote schema URLs are never fetched.

The built-in [module directory](../packages/shared/src/module-directory.ts) mirrors the canonical `@enbox/modules` snapshot and capture index in [`packages/modules`](../packages/modules/README.md).

Core confidential protocols (defined in [`packages/shared/src/briand-private-protocol.ts`](../packages/shared/src/briand-private-protocol.ts)):

- `https://briand.app/modules/briand-private/v1` (`BriandPrivateProtocol`) — encrypted private workspace vault consolidating conversations, messages, memories (with provenance and Clean Forget evidence), traces, feedback, encrypted attachments, imported module catalogs, Clean Forget `purge` tombstones, capture `policy`/`review`/`receipt` records, and personal micro-app `app`/`appVersion` records.
- `https://briand.app/modules/workspace-secrets/v1` (`WorkspaceSecretsProtocol`) — singleton encrypted record holding the owner's 32-byte `K_user` workspace key.

Personal data collections (such as Profile, Files, Events, Tasks, Watchlists, Notes, and Bookmarks) live under their canonical `@enbox/modules` URIs in [`packages/modules`](../packages/modules/README.md).

[RecordEditor](../apps/web/src/data/RecordEditor.tsx) renders objects, arrays, strings, numbers, booleans, enums, defaults, constants, and common date/email/URL inputs, validating complete payloads against JSON Schema in disposable browser workers with bounded execution time.

## Execution Isolation and Capture Workflows

1. **Attested Transport & Credential Sealing:** Before sending credentials or requests, the browser verifies the worker's Intel TDX quote, CCEL event log, and cosigned release manifest (`packages/tdx-verifier` + `packages/shared/src/confidential-attestation.ts`), then binds an X25519 + AES-256-GCM session channel (`packages/shared/src/confidential-channel.ts`) to the attested quote hash.
2. **Background Capture & Review:** Explicit saves and workspace jobs validate payloads against each module's bundled JSON Schema before writing or staging an Inbox review card. Micro-app builds and code execution run inside gVisor (`runsc`) sandboxes inside the TDX guest, producing desktop/mobile Playwright screenshots and standalone ZIP exports rather than hosted public URLs.
3. **Unattended Wake Scope Enforcement:** When Key Locker wakes a worker for scheduled routines or memory dreaming, `packages/shared/src/key-locker-scope.ts` enforces read-only access to user collections and restricts mutating writes strictly to `briand-private/v1` paths (`catalog`, `review`, `memory`, `trace`).

## Confidential Inference and Safety Guardrails

All production chat, planning, codegen, embeddings, media analysis, speech, and safety classification execute over Tinfoil's Encrypted HTTP Body Protocol (EHBP) (`packages/server/src/inference/tinfoil-ehbp-provider.ts`) with fail-closed enclave attestation — there is no OpenRouter or non-confidential fallback.

The [policy wrapper](../packages/server/src/policy.ts) (`GuardedInferenceProvider`) enforces six safety checkpoints using the Tinfoil safety classifier: current input, recalled history/memory, proposed tools and specialist tasks, tool results, generated output, and assistant-generated memory. Transient transport errors receive bounded retries within a 30-second deadline; denied or malformed verdicts fail closed and never retry. Operational logs exclude inspected content, credentials, and raw payloads.

## Public Web Retrieval

Public web search (`packages/server/src/confidential-web-search.ts` via Brave Search) and URL fetching (`packages/server/src/web-fetch.ts`) execute with pinned DNS egress guards (`packages/server/src/egress-guard.ts`) that block private/loopback/metadata IPs and disallow redirects. Search queries contain only the policy-approved lookup terms — never private DWN records, conversation history, or credentials — and returned excerpts pass the tool-result and output safety gates before reaching the user or DWN.

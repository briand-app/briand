# Browser-owned memory

The browser is the assistant's data plane. Its Enbox delegate can decrypt records allowed by the wallet, materialize local search views, select evidence, execute permitted tools, and save results. The server supplies guarded inference over a bounded request. It cannot independently browse the corpus.

```mermaid
flowchart LR
  W[Enbox wallet] -->|browser delegation| B[Browser Enbox client]
  D[User DWN] <-->|encrypted records and sync| B
  B -->|authorized plaintext| I[Local IndexedDB sources and search indexes]
  I --> C[Browser context selection]
  C -->|selected excerpts and conversation| A[Inference API and policy gate]
  A -->|bounded tool request| B
  B -->|bounded result| A
  A -->|checked reply and memory candidates| B
```

## Indexes that answer different questions

| Local view | What it answers | Current behavior |
|---|---|---|
| Full text | “What did we decide about the kitchen?” | MiniSearch over bounded overlapping chunks; prefix/fuzzy matching and field boosts. |
| Structured fields | “Which record has this email?” | Retains JSON field paths and exact values; returns identifying fields from the same source alongside matching text. |
| Entities | “Find references to Alex or this phone number.” | Normalized emails, phones, schema-like name fields and project names; no speculative identity merging. |
| Time | “What relates to next week's appointment?” | ISO dates in payloads, with record timestamps as fallback; date filters. Event time and modification time are not yet separate query dimensions. |
| Provenance | “Where did that fact come from?” | Protocol, path, record ID/version, conversation/message link, timestamps, source kind and trust class on every hit. |
| Conversation/run metadata | “Which session discussed this?” | Titles, message text and bounded run metadata. Raw reasoning/tool transcripts do not become factual memory. |
| Durable facts | “How do I prefer responses?” | Separately editable DWN memories, with source-message links and explicit correction handling. |

MiniSearch is designed for local in-memory corpora with ranking, prefix and fuzzy search ([project documentation](https://lucaong.github.io/minisearch/)). IndexedDB persists source material and coverage; the lexical index is rebuilt in memory from that snapshot. This release does not create semantic embeddings, invoke an embedding API, or pretend lexical similarity is semantic understanding.

An entity index should preserve links rather than collapse names: two people called Alex are not one person. Exact identifiers can help retrieve related records, but inferred identity and relationship edges need provenance and confidence. Current code extracts facets and preserves record/conversation relationships; it does not implement a general knowledge graph.

## Retrieval and inference

1. The browser verifies its current owner and authorized protocol set.
2. It refreshes accessible JSON/text paths in the Briand protocol and browser-approved custom/catalog bundles. This does not request new grants or crawl unrelated protocols.
3. Local retrieval combines durable facts and relevant chunks. Repeated chunks from one source cannot crowd out all other sources. Assistant-authored text is labeled/downweighted and excluded from default factual recall.
4. A bounded packet contains recent conversation roles/text and selected excerpts with provenance. Trusted prompt, time, model, tools and policy remain server-owned.
5. If more evidence is needed, the gateway emits a fixed-schema browser tool request. The browser checks owner/grants and runs it locally, returning only a bounded result. A callback belongs to one authenticated principal, turn and call and can be accepted once.
6. The browser writes the checked answer and run locally, synchronizes to the DWN, and separately requests guarded memory extraction. Model output never acquires wallet authority. Generic record writes still need explicit Save.

The inference API sees selected plaintext during processing, as do the answering and policy providers. “Client-only index” means the corpus/index is not uploaded or remotely hosted; it does not mean no retrieved evidence ever leaves the browser. Browser-side callbacks retain the server's safety checks without giving the server a DWN key.

## Updates, deletion and incomplete knowledge

The index is a derived materialized view, not the authority for record permissions or existence. Owner and protocol identify each partition; protocol plus record ID identifies a source. Edits replace its chunks, local deletes remove it immediately, and complete remote scans remove records that are no longer present. Failed/partial scans retain unseen cached rows and explicitly mark coverage incomplete. A missing result under incomplete coverage means “not found in the indexed subset,” not “does not exist.”

Account changes fence ongoing asynchronous work. Known grant changes purge disallowed sources, and searches recheck the durable local grant set so a stale tab cannot continue using a removed protocol merely because its BroadcastChannel notification is delayed. Grant revocation cannot be detected instantly while offline: cached access is limited by the last known authorization and local expiry. Disconnect clears the local index and browser wallet storage after pending data has been synchronized.

New reply/run/memory writes use stable local DWN record IDs and an encrypted pending-record journal. Remote confirmation removes a pending version only if it matches the version being confirmed. This prevents a slow acknowledgement from marking a newer edit synchronized. The browser SDK's synchronization handles replication; the search index is rebuilt independently and is not itself replicated.

Forgetting a memory and deleting its evidence are distinct operations. This release removes the chosen memory, but original messages can still be found. A future “never recall this topic/source” feature needs persistent suppression records applied before retrieval, extraction and rebuild; deleting an index row alone would be insufficient.

## Browser security boundary

Origin isolation permits useful plaintext indexes without trusting the inference server with corpus keys. It does not protect IndexedDB from compromised code on the same origin. OWASP explicitly treats IndexedDB values as untrusted input and notes that same-origin XSS can read or modify them ([HTML5 security guidance](https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html)). The app uses its CSP, ordinary text rendering, fixed tool contracts and explicit grants as complementary controls. It must not execute imported HTML/scripts or turn indexed text into trusted instructions.

Indexes are local plaintext derivatives; they are not additionally encrypted at rest. Obvious credential fields are omitted from structured indexing, but this is not general secret detection. Export, analytics, crash reporting and third-party scripts must not gain incidental access to this store. No index payload is placed in service-worker asset caches. The service worker handles startup, app-shell availability and Enbox DRLs; it is not the long-lived owner of memory orchestration.

## Current limits and next steps

The implementation bounds an individual source at 32,000 characters, each chunk around 1,400 characters, the local store at 5,000 sources/8 million serialized characters, and a refresh at 1,000 records/5 MB. Truncation and incomplete coverage are exposed. IndexedDB source loading and MiniSearch rebuilding currently run on the main thread; bounded storage does not guarantee nonblocking work on every device. Unsupported binary/composed paths need dedicated extractors. A complete scope means the readable scope was exhausted at that scan time, not that every record the person could ever authorize has been discovered. These are proof-of-concept bounds, not a claim to index an arbitrarily large personal corpus.

Refresh budgets are shared among scopes so a large message history cannot starve contacts or other approved protocols. The next scaling step is checkpointed, resumable per-scope ingestion and a dedicated Web Worker for extraction/ranking, with cancellation. A service worker can be suspended by the browser and should not be the only holder of indexing progress. Persisted cursors need invalidation rules, and deletions require tombstones or complete reconciliation; simply saving the latest page cursor is insufficient.

A memory system also needs exact local questions: totals, counts, ranges, and joins. “How much did I spend last month?” should use typed amounts/currencies and date predicates over receipts, not ask a language model to sum whichever chunks ranked highest. The present structured facets retain searchable values, not a general typed query engine. A next version should expose fixed aggregation operations with explicit scope, currency and coverage; an incomplete scan must never be presented as a definitive total. This is a separate requirement from adding vector search.

The next retrieval step is an optional local embedding model in a worker using available browser acceleration, combined with lexical and structured scores. It must work without uploading the corpus, account for download/RAM/battery costs, record model/version identity, and rebuild on model changes. Entity-resolution edges, explicit valid-time facts, contradiction tracking and recall suppressions should be added as separate provenance-bearing views. These are architecture directions, not features claimed by this release.

## Verification of the current implementation

`npm test` exercises index ranking, owner partitioning, revocation/clear behavior, partial-scan retention, paginated protocol refresh, fair scope budgets, date bounds, source linkage, and durable pending writes/deletion. `npm run test:e2e` covers desktop/mobile application flows with a controlled browser data adapter. `npm run test:sw` covers the production worker and offline shell.

`npm run smoke:deployment -- --stub-inference` uses a real Chromium browser, real wallet approval/signatures, actual encrypted DWN records and independent owner decryption, with deterministic inference. Without that flag it exercises the published Pages/Fly deployment and real hosted inference. `--verify-only` reopens its saved browser profile without new inference. Synthetic credentials remain in the ignored `.briand/` directory. `npm run smoke:hosted-policy` tests the live policy boundary using temporary proof-of-possession authentication and synthetic untrusted context, without creating DWN records.

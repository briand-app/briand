# Briand Agentic Roadmap

Tracked in priority order so future sessions preserve what we agreed on without losing context.

## In Progress / Shipping Next

### #2 — Semantic Search Across Structured Collections & Files + Entity Linking
- Extend per-owner, ephemeral in-memory embeddings (`MemorySemanticIndex.rankItems`) from `MemoryRecord`s to structured collections (Notes, Bookmarks, Events, Tasks, etc.) and `files/v1` metadata (names, descriptions, notes, tags — never raw bytes).
- Wire hybrid lexical + semantic RRF ranking (`fuseRecordRankings`) into Briand chat (`background-chat.ts` hybrid memory recall, `module_records`, `files_search`), `BackgroundWorkspace.readConnectorRecords`, MCP `record_search`, and MCP unified `search` while preserving strict `[since, until]` windows, credential scrubbing, and the 15-tool MCP budget.
- Add lightweight entity links (`person:*`, `place:*`, `project:*`) to `MemoryRecord.entities`, extracted during `memory.dream` Pass B with zero extra LLM calls and boosted in `recallMemoriesDetailed`.

### #3 — Proactive Routines, Watches & Web Push Notifications
- **Channels:** Web Push (browser & installed PWA via RFC 8291 `aes128gcm` + RFC 8292 ES256 VAPID, zero external bots or accounts) + Inbox briefings.
- **UI Placement:** Inside Inbox (**Activity** + **Briefings & Routines** tabs, keeping the 6-item sidebar clean), Settings → Notifications, and natural-language tools in Chat (`routines_list`, `routine_save`, `routine_delete`).
- **Safety Boundary:** Read, web-check, synthesize briefings, and optionally stage Inbox review cards (`capture.records` with `requireReview: true`) — never silently auto-write collections.
- **Triggers:** Scheduled `briefing` and condition `watch` routines (timezone-aware cadences: `hourly`, `every_6h`, `daily`, `weekdays`, `weekly`), plus Web Push alerts for jobs waiting on the owner and finished app builds.

---

## Next Up

### #7 — Zero-Prompt Multimodal Quick Capture + PWA Share Target
- Drop any screenshot, PDF, receipt, flyer, or boarding pass → detect module, extract fields with low-confidence highlights, link original `files/v1` record, and stage one clean Save card.
- Voice dump → multi-module batch split (e.g., Task + Event in one approval card).
- Mobile PWA Share Target for sharing links, images, and text straight into Briand.

### #5 — Rich Interactive Widgets (Briand Chat & External MCP Hosts)
- Inline editable fields inside approval cards before clicking Save.
- Live interactive micro-app preview in the right-hand `ResponseDetails` split pane.
- Compact `ui://` MCP App widgets for `record_search` and `memory_recall` in Claude/ChatGPT.

### #6 — Mid-Flight Steering, Editable Plan Previews & Provenance Inspector
- Mid-turn / mid-build steering nudges injected at the next checkpoint without cancelling the running job.
- Compact visible plan previews for compound multi-step requests.
- Memory/record provenance inspector in `ResponseDetails` with one-click Correct / Forget.

### #4 — Briand as an MCP Client (Ingest External SaaS Into Enbox)
- Connect external remote OAuth MCP servers (Gmail, Google Calendar, GitHub, Linear, Notion, Slack) directly into Briand.
- Read-only ingestion with all writes into Enbox gated behind existing review & approval cards.

---

## Later

### #1 — User-Authored Skills & Playbooks Stored in the DWN *(Explicitly last)*
- Store personal workflows (*"Weekly review"*, *"Trip planner"*, *"Meeting notes → Tasks + Events"*) in the user's DWN, discoverable by both Briand chat and external MCP hosts via SEP-2640 (`skills/list`, `skills/get`).

### A2A — Agent2Agent Interoperability
- Phase 3A: Ed25519 JWS-signed `/.well-known/agent-card.json` and `POST /a2a` over existing OAuth 2.1 tokens and `BackgroundJob` / `McpTaskView` projection.
- Phase 3B: Per-user DID-signed Agent Cards for peer-to-peer Briand coordination.

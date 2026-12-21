# Briand Agentic Roadmap

Tracked in priority order so future sessions preserve what we agreed on without losing context.

## Shipped

### #2 — Semantic Search Across Structured Collections & Files + Entity Linking *(Shipped `2c1d387`)*
- Extended per-owner, ephemeral in-memory embeddings (`MemorySemanticIndex.rankItems`) from `MemoryRecord`s to structured collections (Notes, Bookmarks, Events, Tasks, etc.) and `files/v1` metadata (names, descriptions, notes, tags — never raw bytes).
- Wired hybrid lexical + semantic RRF ranking (`fuseRecordRankings`) into Briand chat (`background-chat.ts` hybrid memory recall, `module_records`, `files_search`), `BackgroundWorkspace.readConnectorRecords`, MCP `record_search`, and MCP unified `search` while preserving strict `[since, until]` windows, credential scrubbing, and the 15-tool MCP budget.
- Added lightweight entity links (`person:*`, `place:*`, `project:*`) to `MemoryRecord.entities`, extracted during `memory.dream` Pass B with zero extra LLM calls and boosted in `recallMemoriesDetailed`.

### #3 — Proactive Routines, Watches & Web Push Notifications *(Shipped `2c1d387`)*
- **Channels:** Web Push (browser & installed PWA via RFC 8291 `aes128gcm` + RFC 8292 ES256 VAPID, zero external bots or accounts) + Inbox briefings.
- **UI Placement:** Inside Inbox (**Activity** + **Briefings & Routines** tabs, keeping the 6-item sidebar clean), Settings → Notifications, and natural-language tools in Chat (`routines_list`, `routine_save`, `routine_delete`).
- **Safety Boundary:** Read, web-check, synthesize briefings, and optionally stage Inbox review cards (`capture.records` with `requireReview: true`) — never silently auto-write collections.
- **Triggers:** Scheduled `briefing` and condition `watch` routines (timezone-aware cadences: `hourly`, `every_6h`, `daily`, `weekdays`, `weekly`), plus Web Push alerts for jobs waiting on the owner and finished app builds.

### #7 — Zero-Prompt Multimodal Quick Capture + PWA Share Target *(Shipped)*
- Drop, paste, or share any screenshot, PDF, receipt, flyer, or boarding pass into the composer (or via mobile PWA Share Target `POST /share-target` → IndexedDB handoff) → stage with a 1-click **Quick capture** button (empty-text Send also triggers Quick Capture).
- Auto-detects collection(s), extracts fields with low-confidence highlights (`uncertainFields`), auto-links original attachments into native `files/v1` schema reference fields when supported, and otherwise offers an optional checked-by-default **"Also save original file to Enbox Files"** checkbox on the Save review card.
- Voice dictation drafts (`voiceDump`) split multi-item spoken dumps across collections in one combined approval card.

### #6 — Mid-Flight Steering, Editable Plan Previews & Provenance Inspector *(Shipped)*
- Encrypted, lease-safe mid-turn and mid-build steering notes (`POST /api/background/jobs/:id/steer`) injected at the next checkpoint without cancelling the running job (including post-verify app rebuild passes with `lastVerified` fallback).
- Compact editable plan previews (`TURN_PLAN_PREVIEW` via `POST /api/background/jobs/:id/plan`) before compound multi-step requests (simple turns, single lookups, single saves, voiceMode, and quickCapture stay instant).
- Memory/record provenance inspector inside `ResponseDetails` with match-reason badges (`Direct match`, `Semantic`, `Entity link`, `Core`), Source chat jump, inline Correct / Forget, Open in Data, and Undo / Restore.

---

## Next Up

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

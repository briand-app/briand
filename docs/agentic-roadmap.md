# Briand Agentic Roadmap

Tracked in priority order so future sessions preserve what we agreed on without losing context.

## Shipped

### #2 — Semantic Search Across Structured Collections & Files + Entity Linking *(Shipped `2c1d387`)*
- Extended per-owner, ephemeral in-memory embeddings (`MemorySemanticIndex.rankItems`) from `MemoryRecord`s to structured collections (Notes, Bookmarks, Events, Tasks, etc.) and `files/v1` metadata (names, descriptions, notes, tags — never raw bytes).
- Wired hybrid lexical + semantic RRF ranking (`fuseRecordRankings`) into Briand chat (`packages/server/src/chat/` hybrid memory recall, `module_records`, `files_search`), `BackgroundWorkspace.readConnectorRecords`, MCP `record_search`, and MCP unified `search` while preserving strict `[since, until]` windows, credential scrubbing, and the 15-tool MCP budget.
- Added lightweight entity links (`person:*`, `place:*`, `project:*`) to `MemoryRecord.entities`, extracted during `memory.dream` Pass B with zero extra LLM calls and boosted in `recallMemoriesDetailed`.

### #3 — Proactive Routines, Watches & Web Push Notifications *(Shipped `2c1d387`)*
- **Channels:** Web Push (browser & installed PWA via RFC 8291 `aes128gcm` + RFC 8292 ES256 VAPID, zero external bots or accounts) + Inbox briefings.
- **UI Placement:** Inside Inbox (**Activity** + **Briefings & Routines** tabs, keeping the 6-item sidebar clean), Settings → Notifications, and natural-language tools in Chat (`routines_list`, `routine_save`, `routine_delete`).
- **Safety Boundary:** Read, web-check, synthesize briefings, and optionally stage Inbox review cards (`capture.records` with `requireReview: true`) — never silently auto-write collections.
- **Triggers:** Scheduled `briefing` and condition `watch` routines (timezone-aware cadences: `hourly`, `every_6h`, `daily`, `weekdays`, `weekly`), plus Web Push alerts for jobs waiting on the owner and finished app builds.

### #7 — Zero-Prompt Multimodal Quick Capture + PWA Share Target *(Shipped `dee35a8` / `f66b5a5`)*
- Drop, paste, or share any screenshot, PDF, receipt, flyer, or boarding pass into the composer (or via mobile PWA Share Target `POST /share-target` → IndexedDB handoff) → stage with a 1-click **Quick capture** button (empty-text Send also triggers Quick Capture).
- Auto-detects collection(s), extracts fields with low-confidence highlights (`uncertainFields`), auto-links original attachments into native `files/v1` schema reference fields when supported, and otherwise offers an optional checked-by-default **"Also save original file to Enbox Files"** checkbox on the Save review card.
- Voice dictation drafts (`voiceDump`) split multi-item spoken dumps across collections in one combined approval card.

### #6 — Mid-Flight Steering, Editable Plan Previews & Provenance Inspector *(Shipped `dee35a8`)*
- Encrypted, lease-safe mid-turn and mid-build steering notes (`POST /api/background/jobs/:id/steer`) injected at the next checkpoint without cancelling the running job (including post-verify app rebuild passes with `lastVerified` fallback).
- Compact editable plan previews (`TURN_PLAN_PREVIEW` via `POST /api/background/jobs/:id/plan`) before compound multi-step requests (simple turns, single lookups, single saves, voiceMode, and quickCapture stay instant).
- Memory/record provenance inspector inside `ResponseDetails` with match-reason badges (`Direct match`, `Semantic`, `Entity link`, `Core`), Source chat jump, inline Correct / Forget, Open in Data, and Undo / Restore.

### #5 — Rich Interactive Widgets (Briand Chat & External MCP Hosts) *(Shipped `bd25be2`)*
- **Live Interactive Micro-App Preview & Split Pane:** Published apps (`*.on.briand.app`) run live beside Chat (defaulting to **My data** with a 1-click **Sample data** toggle); unpublished drafts run live inside an isolated zero-network `https://preview.on.briand.app/sandbox` iframe via one-time `MessageChannel` handoff (no R2 exposure, no weakened `briand.app` CSP). Includes resizable desktop split pane, **App | Details** tabs keeping the app mounted, Desktop/Mobile width toggle, auto-refresh on rebuild/publish, and seamless **Screenshots** fallback.
- **Click-to-Edit Approval Cards:** Direct in-place editing on the record title and any simple fact chip in `ReviewRequest` (with `RecordEditor` behind **Edit**, amber `Verify` dismissal after editing, and live synchronous required/format validation via `draftClientIssues`).
- **Interactive MCP App Widgets:** Shared hardened shell (`mcp-app-shell.ts`) backing `save-card-v2.html`, `records-card-v1.html` (local filter, expandable details, cursor-bound **Load more**, `access_needed` recovery, **Open in Briand**), and `memory-card-v1.html` (kind filters, conflict callout, core context, inline **Suggest edit** via `memory_propose` with chat follow-up fallback) — strictly empty CSP, `textContent`-only, preserving full `content[0].text` JSON and the 15-tool MCP budget.

---

## Shelved

### #4 — Briand as an MCP Client (Ingest External SaaS Into Enbox)
- Connect external remote OAuth MCP servers (Gmail, Google Calendar, GitHub, Linear, Notion, Slack) directly into Briand.
- Read-only ingestion with all writes into Enbox gated behind existing review & approval cards.

### #1 — User-Authored Skills & Playbooks Stored in the DWN
- Store personal workflows (*"Weekly review"*, *"Trip planner"*, *"Meeting notes → Tasks + Events"*) in the user's DWN, discoverable by both Briand chat and external MCP hosts via SEP-2640 (`skills/list`, `skills/get`).

### A2A — Agent2Agent Interoperability
- Phase 3A: Ed25519 JWS-signed `/.well-known/agent-card.json` and `POST /a2a` over existing OAuth 2.1 tokens and `BackgroundJob` / `McpTaskView` projection.
- Phase 3B: Per-user DID-signed Agent Cards for peer-to-peer Briand coordination.

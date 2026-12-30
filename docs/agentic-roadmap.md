# Briand Agentic Roadmap

Tracked in priority order so future sessions preserve architectural context.

## Shipped

### Confidential-Only Intel TDX Architecture
- Single-tenant hardware-attested Intel TDX workers (`briand-worker`) with Rust/WASM DCAP quote & CCEL verification (`packages/tdx-verifier`), X25519 + AES-GCM end-to-end encrypted browser channels, and RAM-only `:memory:` SQLite job execution.
- Vault isolation under `briand-private/v1` and `workspace-secrets/v1`, Tinfoil EHBP confidential inference (chat, planning, codegen, safety classifier, embeddings, media analysis, STT/TTS) with zero OpenRouter fallback, and optional Intel TDX Key Locker (`packages/key-locker`) for narrowly scoped 24/7 unattended wakes.
- Retired legacy Cloudflare Containers, R2 state sync, and public `*.on.briand.app` hosting in favor of sandboxed gVisor builds, Playwright desktop/mobile preview screenshots, and standalone wallet-connected ZIP exports.

### Semantic Search Across Structured Collections & Files
- Per-owner ephemeral in-memory Tinfoil embeddings (`MemorySemanticIndex.rankItems`) spanning `MemoryRecord`s, structured collections (Notes, Bookmarks, Events, Tasks, etc.), and `files/v1` metadata (never raw bytes).
- Hybrid lexical + semantic RRF ranking (`fuseRecordRankings`) wired into Briand chat (`packages/server/src/chat/`), `BackgroundWorkspace.readConnectorRecords`, and MCP search while preserving strict `[since, until]` windows and credential scrubbing.

### Proactive Routines, Watches & Web Push Notifications
- Web Push (browser & installed PWA via RFC 8291 `aes128gcm` + RFC 8292 ES256 VAPID) plus Inbox briefings, backed by encrypted `briand-private/v1` state sync and optional Key Locker wakes.
- Scheduled `briefing` and condition `watch` routines (timezone-aware cadences: `hourly`, `every_6h`, `daily`, `weekdays`, `weekly`) plus natural-language chat tools (`routines_list`, `routine_save`, `routine_delete`).
- Safety boundary: routines read data, synthesize briefings, and optionally stage Inbox review cards (`requireReview: true`) — never silently auto-write user collections.

### Zero-Prompt Multimodal Quick Capture + PWA Share Target
- Drop, paste, or share screenshots, PDFs, receipts, flyers, or boarding passes into the composer (or mobile PWA Share Target `POST /share-target` → IndexedDB handoff) to stage a combined review card.
- Auto-detects collections, extracts fields with low-confidence highlights (`uncertainFields`), links original attachments to `files/v1` when supported, and supports multi-collection voice dictation dumps (`voiceDump`).

### Mid-Flight Steering, Editable Plan Previews & Provenance Inspector
- Lease-safe mid-turn and mid-build steering notes (`POST /api/background/jobs/:id/steer`) injected at the next checkpoint without cancelling the running job.
- Compact editable plan previews (`POST /api/background/jobs/:id/plan`) before compound multi-step requests while keeping simple turns, lookups, voice mode, and quick capture instant.
- Memory and record provenance inspector in `ResponseDetails` with match-reason badges (`Direct match`, `Semantic`, `Core`), source chat jump, inline Correct / Forget, Open in Data, and Undo / Restore.

### Interactive Review Cards, Micro-App Previews & MCP Widgets
- **Micro-App Previews & Export:** Sandboxed gVisor builds verify compiled bundles in headless Chromium and capture desktop/mobile Playwright screenshots for inspection in Briand alongside 1-click standalone source ZIP export (strict `frame-ancestors 'none'` CSP).
- **Click-to-Edit Approval Cards:** Direct in-place editing on record titles and fact chips in `ReviewRequest` with full `RecordEditor` fallback and live schema validation.
- **Interactive MCP App Widgets:** Shared hardened empty-CSP shell (`mcp-app-shell.ts`) backing `save-card-v2.html`, `records-card-v1.html`, and `memory-card-v1.html` (`textContent`-only).

---

## Shelved

### Briand as an MCP Client (Ingest External SaaS Into Enbox)
- Connect external remote OAuth MCP servers (Gmail, Google Calendar, GitHub, Linear, Notion, Slack) directly into Briand with read-only ingestion and owner review cards for all writes.

### User-Authored Skills & Playbooks Stored in the DWN
- Store personal workflows (*"Weekly review"*, *"Trip planner"*, *"Meeting notes → Tasks + Events"*) in the user's DWN, discoverable by Briand chat and external MCP hosts.

### A2A — Agent2Agent Interoperability
- Signed Agent Cards and peer-to-peer Briand coordination over existing delegated grants.

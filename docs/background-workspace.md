# Confidential Background Workspace

Briand runs each user's workspace inside a single-tenant, hardware-attested Intel TDX Confidential VM (`briand-worker`). The browser verifies the worker's TDX attestation quote, CCEL event log, and signed release manifest via `@briand/tdx-verifier` (Rust/WASM), establishes an X25519 + AES-GCM encrypted channel over an untrusted WebSocket relay (`ConfidentialSessionDO`), and seals its delegated DWN session and workspace key (`K_user`) directly to the enclave's RAM.

Personal data, job state, and delegated credentials exist only in guest memory (`tmpfs` / `:memory:` SQLite) for the lifetime of the session.

```mermaid
flowchart LR
  Browser["Browser (apps/web)"] <-->|"E2EE channel (verifies TDX quote)"| Relay["Untrusted Relay (ConfidentialSessionDO)"]
  Relay <-->|"Outbound WSS"| Worker["Intel TDX Worker (briand-worker)"]
  Worker <-->|"Encrypted briand-private/v1 & modules"| DWN["Owner DWN"]
  Worker <-->|"EHBP E2EE inference"| Tinfoil["Tinfoil Enclaves"]
  KeyLocker["Intel TDX Key Locker"] -.->|"Unattended wake grant"| Worker
  Worker -->|"gVisor build + Playwright screenshots"| Export["Preview Screenshots & Standalone ZIP"]
```

## Confidential Vault and Authority

- **Separate private vault (`briand-private/v1`):** Confidential conversations, messages, memories, traces, feedback, attachments, imported module catalogs, Clean Forget `purge` tombstones, capture `policy`/`review`/`receipt` records, and personal micro-app `app`/`appVersion` records live under `https://briand.app/modules/briand-private/v1` (`BRIAND_PRIVATE_PROTOCOL_URI`). `packages/server/src/confidential-worker-runtime.ts` remaps internal `briand/v1` workspace operations to `briand-private/v1` so confidential data never touches legacy namespaces.
- **Workspace key (`workspace-secrets/v1`):** A 32-byte per-owner key (`K_user`) stored encrypted in the user's DWN authenticates queue envelopes, checkpoints, and device-join proofs.
- **Module directory:** `packages/shared/src/module-directory.ts` merges the canonical `@briand/modules` snapshot (`packages/modules/index.json`) and private user imports. Internal workspace, vault, and secret modules are excluded from generic imports, capture, and generated-app bindings.
- **Per-module consent and capture:** `packages/server/src/capture/` (`CaptureService`) validates payloads against bundled JSON Schemas, checks per-module capture policies, stages uncertain or sensitive writes for owner review in a single combined card, and records undoable receipts.
- **Delegated sessions and revocation:** `apps/web/src/confidential/` exports a scoped Enbox browser delegate (never the owner root key) with its derived X25519 agreement key and seals it to the attested worker. `packages/server/src/background-dwn-store.ts` validates live DWN grants, persists a credential-free encrypted outbox checkpoint (`checkpoint_ct`) before mutating writes, and reads back committed records before reporting success. Every second-tab or device join re-verifies live DWN revocation.
- **DWN endpoints:** Endpoints come from the user's wallet DID metadata, never a Briand allowlist. `packages/server/src/dwn-rpc-client.ts` enforces DNS pinning to validated public addresses, per-account pacing (`packages/shared/src/dwn-pacing.ts`), no redirect following, and bounded payloads.

## In-RAM Queue, Crash Recovery, and Unattended Wakes

- **RAM-only coordinator (`ConfidentialWorkerCoordinator`):** Runs `BackgroundJobLedger` (`:memory:` SQLite) and `BackgroundJobRunner` with separate lanes for interactive turns, passive jobs, app builds, memory dreaming, and proactive routines. No disk snapshots or cloud volumes exist.
- **Durable state sync (`ConfidentialDwnStateSync`):** Routines, briefings, memory-dream state, and Web Push notification preferences hydrate from encrypted `briand-private/v1` catalog records on boot and flush cleanly before shutdown.
- **Crash recovery:** Before any mutating DWN write, the worker writes a credential-free `K_user`-encrypted `checkpoint_ct` to the account queue and clears it once the DWN confirms. On restart or wake, pending checkpoints are reconciled against live DWN state without duplicating records.
- **Unattended 24/7 wakes (`packages/key-locker`):** Owners may optionally enroll a narrowly scoped Key Locker delegate for scheduled routines and memory dreaming. During unattended wakes, `checkUnattendedWakeDwnOperation` permits reads plus commits strictly to `briand-private/v1` (`catalog`, `review`, `memory`, `trace`), and the OS lease watchdog powers off the guest before lease expiry.
- **Tiered shutdown & Clean Forget:** Workers automatically drain and zeroize on open-tab idle (default 15 min), tab-close drain (3 min), unattended wake drain (20 s), max guest lifetime (4 h), or relay disconnect (90 s). Clean Forget cancels active work, clears in-RAM ledgers, and honors DWN `purge` tombstones.

## Micro-Apps (Preview Screenshots & Standalone ZIP Export)

Briand builds standalone wallet-connected micro-apps over user-selected Enbox collections without hosted third-party app domains (`*.on.briand.app` and R2 publishing have been removed):

- **Planning and codegen:** The builder inspects module schemas and the user's request (never private module rows), plans interactions, probes optional public HTTPS data sources (`AppDataSources.probe`/`read`), and generates React TSX + CSS against the maintained shell in `packages/microapp-runtime/template/`.
- **Sandboxed verification:** `packages/server/src/microapp-artifacts.ts` validates allowed imports and CSP rules (`frame-ancestors 'none'`), compiles and bundles the app inside a gVisor-isolated sandbox (or isolated local workspace in dev), and runs headless Chromium (`playwright-core`) over synthetic fixture data to verify rendering and capture desktop and mobile preview screenshots.
- **Storage and export:** App metadata and versioned sources (`tsx`/`css`) live encrypted in `briand-private/v1` (`app` and `appVersion`). Users inspect the Playwright preview screenshots directly in Briand and export a self-contained standalone ZIP (`bun run smoke:app-export` verifies a clean install and build) that connects to their Enbox Wallet wherever they choose to run or host it.

## Local Development and Verification

Run `bun run dev` to start the local confidential dev runner (`packages/server/src/confidential-dev-main.ts`, using a built-in offline stub unless `TINFOIL_API_KEY` is set) alongside the Vite dev server (`apps/web`).

Before releasing changes:

```sh
bun run lint
bun run check
bun run build
bun run test
bun run test:e2e
bun run build:web && bun run test:sw
bun run test:microapps
bun run smoke:app-export
```

Production guest images are built reproducibly via [`infra/tdx-image/Dockerfile`](../infra/tdx-image/Dockerfile) with digest-pinned Ubuntu snapshots, Node 24 LTS, gVisor `runsc`, headless Chromium, and dm-verity root verification.

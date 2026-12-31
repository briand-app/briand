<p align="center">
  <a href="https://briand.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/brand/banner-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="assets/brand/banner-light.svg">
      <img alt="Briand: your personal AI sidekick on Enbox" src="assets/brand/banner-light.svg" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://briand.app"><strong>briand.app</strong></a> ·
  <a href="https://architecture.briand.app">Architecture</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="LICENSE">AGPL-3.0</a>
</p>

---

Briand is a personal AI workspace built on [Enbox](https://github.com/enboxorg/enbox). Conversations, memories, attachments, structured records, and micro-apps live encrypted in your own Decentralized Web Node (DWN) under keys controlled by your Enbox Wallet.

Use Briand in the browser or over MCP from Claude, ChatGPT, or Cursor. Choose which Enbox modules it may read or save to, review sensitive changes before they are written, and build standalone wallet-connected micro-apps on top of your saved data.

## Workspace Layout

This repository uses **Bun workspaces** (`bun.lock`, `turbo.json`):

| Path | Package | Role |
|---|---|---|
| [`apps/web`](apps/web) | `@briand/web` | Confidential web app (`private.briand.app`): Chat, Inbox, Memory, Data, Apps, Connected tools, Search, and Settings. |
| [`packages/server`](packages/server) | `@briand/server` | Confidential worker runtime, durable DWN capture engine, micro-app builder, and local confidential dev runner. |
| [`packages/shared`](packages/shared) | `@briand/shared` | Shared `briand-private/v1` protocol definitions, attestation/channel crypto, record schemas, and auth contracts. |
| [`packages/key-locker`](packages/key-locker) | `@briand/key-locker` | RAM-only Intel TDX Key Locker enclave for unattended background wakes. |
| [`packages/mcp-ingress`](packages/mcp-ingress) | `@briand/mcp-ingress` | Intel TDX MCP Front Door enclave (`private-mcp.briand.app`) for attested OAuth 2.1 + MCP routing. |
| [`packages/tdx-verifier`](packages/tdx-verifier) | `@briand/tdx-verifier` | Rust/WASM DCAP TDX quote and CCEL verification engine. |
| [`packages/modules`](packages/modules) | `@briand/modules` | Canonical Enbox module directory and chat capture index. |
| [`packages/microapp-runtime`](packages/microapp-runtime) | `@briand/microapp-runtime` | Maintained standalone micro-dapp shell, Enbox runtime, build validator, and JSON Schema validator. |
| [`plugins/claude-code`](plugins/claude-code) | - | Standalone Claude Code plugin, session hooks, and `SKILL.md` for Briand MCP. |
| [`docs`](docs) | - | Architecture notes for confidential workspace execution and protocol safety. |

## Local Development

**Requirements:** [Bun](https://bun.sh) `>= 1.3` and [Node.js](https://nodejs.org) `>= 22.13` (`@briand/server` uses `node:sqlite`).

```bash
bun install
cp .env.example .env
# Optional: add TINFOIL_API_KEY in .env for live confidential model calls
# (without it, the local confidential dev runner uses a built-in offline stub)
bun run dev
```

Open `http://127.0.0.1:5173` and connect your Enbox Wallet.

## Scripts

```bash
bun run format              # Format repository with Biome
bun run lint                # Lint & format check with Biome
bun run check               # Typecheck every workspace package and test suite
bun run build               # Build workspace packages and apps/web
bun run build:web           # Build and verify the static web artifact
bun run test                # Run server unit & integration tests (node --import tsx --test; never bun test)
bun run test:e2e            # Run Playwright browser E2E suite
bun run test:microapps      # Run micro-app sandbox isolation tests
bun run test:sw             # Run service worker lifecycle tests
bun run smoke:app-export    # Verify clean standalone build of an exported micro-app ZIP
bun run verify:live         # Verify live private.briand.app headers, build manifest, 2-of-3 release manifests, and Rekor proofs
```

## Verify Live Production

Anyone can independently verify what [`private.briand.app`](https://private.briand.app) is serving and what Intel TDX enclave images it trusts using the keys pinned in this repository:

```bash
# Verify live CSP/headers, signed build manifest + asset hashes, all 3 enclave release manifests, and Sigstore Rekor v1 proofs
bun run verify:live --all-assets

# Independently reproduce unsigned Intel TDX enclave images and retain build-provenance.json (Authenticode SHA-384 digests)
out=$(mktemp -d)
./infra/tdx-image/verify-repro.sh --role worker --ref <commit-sha> --out-dir "$out"
cat "$out/build-provenance.json"
```

See [infra/tdx-image/README.md](infra/tdx-image/README.md) for full reproducible build instructions, [architecture.briand.app](https://architecture.briand.app) for the confidential system map and trust boundaries, and the hourly [Rekor Release Watcher](https://github.com/briand-app/briand/actions/workflows/rekor-release-watcher.yml) workflow for continuous public auditing.

## Architecture Highlights

- **Wallet-owned DWN storage:** Records, conversations, attachments, and app metadata live in the user's own DWN under scoped, revocable grants. DWN endpoints come from the wallet, never a Briand allowlist.
- **Hardware-attested confidential execution:** Production workspaces run inside Intel TDX Confidential VMs (`briand-worker`) with end-to-end encrypted browser channels, attested inference via Tinfoil EHBP, and RAM-only Key Locker wakes.
- **Per-module consent and undo receipts:** Routine saves run only for modules the user enables. Sensitive writes pause for review and produce undoable receipts.
- **Sandboxed builds and standalone exports:** Code execution and micro-app builds run inside gVisor-isolated sandboxes (or isolated local child workspaces in dev). Micro-apps generate desktop and mobile Playwright screenshots for review and export as standalone wallet-connected ZIP bundles.

## License

Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See [LICENSE](LICENSE).

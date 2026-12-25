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
  <a href="docs/background-workspace.md">Architecture</a> ·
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
| [`apps/web`](apps/web) | `@briand/web` | Consumer web app (`briand.app`): Chat, Inbox, Memory, Data, Apps, Connected tools, Search, and Settings. |
| [`packages/server`](packages/server) | `@briand/server` | Workspace runtime, durable DWN capture engine, micro-app builder, MCP server, and OAuth 2.1 bridge. |
| [`packages/shared`](packages/shared) | `@briand/shared` | Shared Enbox protocol definitions (`BriandProtocol`), record schemas, and auth contracts. |
| [`packages/modules`](packages/modules) | `@briand/modules` | Canonical Enbox module directory and chat capture index. |
| [`packages/microapp-runtime`](packages/microapp-runtime) | `@briand/microapp-runtime` | Maintained standalone micro-dapp shell, Enbox runtime, build validator, and JSON Schema validator. |
| [`plugins/claude-code`](plugins/claude-code) | - | Standalone Claude Code plugin, session hooks, and `SKILL.md` for Briand MCP. |
| [`docs`](docs) | - | Architecture notes for background workspace execution and protocol safety. |

## Local Development

**Requirements:** [Bun](https://bun.sh) `>= 1.3` and [Node.js](https://nodejs.org) `>= 22.13` (`@briand/server` uses `node:sqlite`).

```bash
bun install
cp .env.example .env
# Add OPENROUTER_API_KEY in .env for local model calls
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
bun run test:mcp-conformance # Run MCP 2026-07-28 conformance suite
bun run test:e2e            # Run Playwright browser E2E suite
bun run test:microapps      # Run micro-app sandbox isolation tests
bun run test:sw             # Run service worker lifecycle tests
bun run smoke:app-export    # Verify clean standalone build of an exported micro-app ZIP
```

## Architecture Highlights

- **Wallet-owned DWN storage:** Records, conversations, attachments, and app metadata live in the user's own DWN under scoped, revocable grants. DWN endpoints come from the wallet, never a Briand allowlist.
- **Per-module consent and undo receipts:** Routine saves run only for modules the user enables. Sensitive writes pause for review and produce undoable receipts.
- **Sandboxed builds and execution:** Code execution and micro-app builds run in dedicated air-gapped builder containers (with Node `--permission` and process limits; production fails closed when builder URLs are unconfigured, while local development uses isolated child workspaces). Published micro-apps run as standalone wallet-connected apps on isolated per-app origins (`*.on.briand.app`) with maintained runtime/schema validation, while unpublished drafts preview inside a zero-network sandbox iframe (`preview.on.briand.app/sandbox`).

## License

Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See [LICENSE](LICENSE).

<p align="center">
  <a href="https://briand.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/brand/banner-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="assets/brand/banner-light.svg">
      <img alt="Briand — Your private AI sidekick on Enbox" src="assets/brand/banner-light.svg" width="100%">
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

**Briand** is a personal AI workspace built on [Enbox](https://github.com/enboxorg/enbox). Your conversations, memories, files, and structured records live encrypted in your own Decentralized Web Node (DWN) under keys controlled by your Enbox Wallet.

Chat on the web or through MCP from Claude, ChatGPT, or Cursor; approve which Enbox modules Briand may read or save to; review sensitive changes before they land; and ask Briand to build wallet-connected micro-apps around your data.

## Monorepo Layout

This repository is organized as a **Bun workspaces** monorepo (`bun.lock`, `turbo.json`), covering every client, protocol, micro-app runtime, and enclave package inside Briand's verifiable trust boundary:

| Path | Package | Description |
|---|---|---|
| [`apps/web`](apps/web) | `@briand/web` | Consumer web application (`briand.app`): Chat, Inbox, Memory, Data, Apps, Connected tools, and Search. |
| [`packages/enclave`](packages/enclave) | `@briand/enclave` | Single-tenant workspace runtime, durable DWN capture engine, micro-app builder, MCP server, OAuth 2.1 bridge, and `bwrap`/`seccomp-bpf` sandbox. |
| [`packages/shared`](packages/shared) | `@briand/shared` | Shared Enbox protocol schemas (`BriandProtocol`, `AppCacheProtocol`), attestation verifiers, and cryptographic contracts. |
| [`packages/modules`](packages/modules) | `@briand/modules` | Canonical Enbox module directory and chat capture index. |
| [`packages/microapp-runtime`](packages/microapp-runtime) | `@briand/microapp-runtime` | Maintained standalone micro-dapp shell, worker/iframe bridge, and schema validator. |
| [`packages/verifier`](packages/verifier) | `@briand/verifier` | Offline hardware attestation and deterministic release verification tooling. |
| [`enclaves`](enclaves) | — | Reproducible Nix Unified Kernel Image (UKI) build definitions for Intel TDX enclaves. |
| [`docs`](docs) | — | Protocol, CRDT, browser memory, and background workspace documentation. |

## Quickstart

**Prerequisites:** [Bun](https://bun.sh) `>= 1.3` and [Node.js](https://nodejs.org) `>= 22.13` (used by `@briand/enclave` for `node:sqlite`).

```bash
# Install all workspace dependencies
bun install

# Copy local environment template and configure OPENROUTER_API_KEY for local dev
cp .env.example .env

# Run the local enclave runtime and Vite web app together
bun run dev
```

Open `http://127.0.0.1:5173` and connect your Enbox Wallet.

## Common Commands

```bash
# Typecheck every workspace package
bun run check

# Build web application and workspace packages
bun run build

# Run the enclave and browser unit test suite
bun run test

# Run Playwright browser E2E suites
bun run test:e2e
bun run test:microapps
bun run test:sw

# Verify standalone exported micro-app build
bun run smoke:app-export
```

## Privacy & Architecture Principles

- **Wallet-owned storage:** Every record, conversation, attachment, and micro-app artifact is stored in the user's own Enbox DWN under scoped, revocable wallet grants. DWN provider choice belongs strictly to the wallet.
- **Explicit consent & review:** Routine writes only occur for modules the owner enables. Sensitive actions pause for review in Briand and emit reversible receipts.
- **Sandboxed execution:** Generated micro-apps run behind a restricted worker/iframe bridge with schema validation owned by maintained code; code execution and build steps run inside isolated `bwrap` + `seccomp-bpf` sandboxes.
- **Verifiable builds:** All code inside Briand's plaintext and attestation trust boundary lives in this public AGPL-3.0 repository so hardware measurements and deterministic web bundles can be reproduced independently.

## License

Briand is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See [LICENSE](LICENSE) for the full text.

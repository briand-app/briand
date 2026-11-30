# Contributing

## Setup

1. Install [Bun](https://bun.sh) `>= 1.3` and [Node.js](https://nodejs.org) `>= 22.13`.
2. Clone the repository and install dependencies:
   ```bash
   bun install
   bun run check
   bun run test
   ```
3. Run the local server and web app:
   ```bash
   cp .env.example .env
   bun run dev
   ```

## Pull Requests

- Keep changes small and add tests for behavioral changes.
- Run `bun run check`, `bun run build`, and `bun run test` before opening a PR.
- In `apps/web`, use the CSS custom properties in `apps/web/src/styles.css` instead of literal color values so light and dark themes stay in sync.
- Never commit `.env` files, keys, tokens, or `.data/` databases.
- Contributions are licensed under the repository's [AGPL-3.0 license](LICENSE).

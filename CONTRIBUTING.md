# Contributing to Briand

Thank you for contributing to Briand.

## Development Setup

1. Install [Bun](https://bun.sh) `>= 1.3` and [Node.js](https://nodejs.org) `>= 22.13`.
2. Fork and clone `briand-app/briand`, then run:
   ```bash
   bun install
   bun run check
   bun run test
   ```
3. Run the local app + workspace runtime:
   ```bash
   cp .env.example .env
   bun run dev
   ```

## Pull Request Guidelines

- Keep changes focused and well-tested.
- Run `bun run check`, `bun run build`, and `bun run test` before opening a pull request.
- For UI changes in `apps/web`, use the CSS design tokens in `apps/web/src/styles.css` rather than literal hex colors so both light and dark themes stay consistent.
- Never commit secrets, personal tokens, `.env` files, or local `.data/` databases.
- By contributing, you agree that your contributions will be licensed under the repository's [AGPL-3.0 license](LICENSE).

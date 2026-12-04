## Workspace Commands

- `pnpm install` — install dependencies
- `pnpm test:main <test-file>` / `pnpm test:renderer <test-file>` — run focused Vitest tests (do not run the full `pnpm test` suite locally unless requested)
- `pnpm test:lint` — CI lint gate (`oxlint --deny-warnings` + `eslint`)
- `pnpm exec oxfmt --write <files>` — format changed files
- `git commit -S --signoff` — sign commits targeting `main`
- Read `CLAUDE.local.md` if present (overrides this file).

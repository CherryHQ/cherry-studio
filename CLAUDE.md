# Cherry Studio repository instructions

If `CLAUDE.local.md` exists at the repository root, read it first unless your tool already loads it. Its instructions take precedence over this file wherever they conflict.

## Working on a change

- State assumptions. If the intended behavior is unclear, explain the plausible interpretations and ask before implementing.
- Use the smallest change that solves the task. Match nearby code, remove anything your edit makes unused, and report unrelated dead code separately.
- Before editing code, read any `README.md` in the target directory and its parents, or run `pnpm context <path>` to load owning domain invariants, `@quirk` notes, [Domain Glossary](docs/dev/glossary.md), and `docs/dev/guidelines/`. Read the relevant references below before changing that area.
- Check existing code, framework features, and libraries before writing a custom solution. If an upstream limitation blocks the task, raise the upstream fix for a decision before proposing a workaround.
- Define the outcome and how to verify it before coding. Reproduce bugs before fixing them and give each step of multi-step work its own check.
- Keep inline comments to at most two lines and explain why the code is needed. Exported API doc comments and structured `/** @quirk ... @why ... @revisit ... */` blocks (max 6 lines, paired with a regression test) are exempt.

## Local validation

Run `pnpm install` first. Read `package.json` for script definitions and the [development guide](docs/dev/contrib/development.md) for setup and commands.

- Use `pnpm check --plan` to inspect affected checks. Pass `--base <verified-ref>` for a stacked branch. The planner can select whole projects or the full gate. Choose focused local checks after reading the plan.
- For local PR work, pass explicit test files to the affected project wrappers, such as `pnpm test:main <file>` or `pnpm test:renderer <file>`, or use `pnpm exec vitest run <file>`. Cover affected consumers as well as edited files. If the scope is uncertain or relevant tests are missing, report the gap and let CI cover the broader scope.
- Keep lint and formatting scoped to changed files. Format with `pnpm exec oxfmt --write <files>`. For docs-only changes, use `pnpm docs:check` and changed-file formatting as the local gate. Leave full local test and validation gates to explicit user requests.
- Run `pnpm lint` for a read-only check or `pnpm lint:fix` to apply Oxlint fixes. The CI lint gate blocks on Oxlint warnings and errors, then checks for filename case collisions.
- Keep the project and file filters when adding `--since-last-run`. Use an ordinary filtered run for final verification. Report the commands and results in the PR.
- Assert observable contracts with real inputs, including relevant failures and edge cases. Add tests only when you can name the regression they catch. Remove tests that only pin implementation details within test files you already edit.
- Follow the [fault-evidence requirements](docs/dev/references/testing/README.md#fault-evidence-for-new-or-materially-changed-business-tests) for new or materially changed business tests. Record the evidence in the pull request.

| When testing | Required practice |
| --- | --- |
| Frontend | Read the [Frontend Testing Guidelines](docs/dev/references/testing/frontend-testing.md). |
| `application`, services, or data layers | Use the [unified mocks](tests/__mocks__/README.md). |
| SQLite-backed services, handlers, or seeders | Use `setupTestDatabase()` from `@test-helpers/db` with production migrations. Follow the [Database Testing Guide](docs/dev/references/testing/database-testing.md). |

## GitHub and documentation

- Before push, PR creation, or review, and after a stack rewrite, run `pnpm change:scope --base <verified-ref>` against the verified target.
- For code changes, run `pnpm docs:affected --base <verified-ref>` and inspect each candidate for semantic impact.
- Follow [documentation governance](.agents/skills/docs-governance/SKILL.md) when editing docs. Update in-scope bilingual docs as English, Chinese, and sidecar triplets under the [pairing contract](docs/dev/i18n/README.md).
- Target `main` for active development. Use small Conventional Commits with a specific kebab-case module scope.
- Commit with `git commit -S --signoff`. Verify the `gpgsig` header with `git cat-file commit HEAD` and check that pushed PR commits show `Verified` on GitHub.
- Use [gh-create-pr](.agents/skills/gh-create-pr/SKILL.md) for PRs and [gh-create-issue](.agents/skills/gh-create-issue/SKILL.md) for issues. Read the linked skill directly when it is unavailable through your tool.
- For read-only GitHub PR review, inspect CI via `gh`. Skip local lint, tests, and formatting.
- Every human-authored PR declares an Agent Note or an explicit `N/A` reason. Substantial feature, architecture, process, and simplification work needs a proposed Spec PR before implementation. Implementation may stack above it while approval is pending. Follow the [Agent Note rules](.agents/notes/README.md) for applicability and exceptions.

## Architecture and conventions

Read [Naming Conventions](docs/dev/references/architecture/naming-conventions.md) and the relevant process guide before adding files or directories. Use the existing top-level categories. Put cross-process types in `src/shared/` and renderer-only shared types in `src/renderer/types/`.

| When changing | Rule and required reading |
| --- | --- |
| Process layout or imports | Follow the [main](docs/dev/references/architecture/main-process.md), [renderer](docs/dev/references/architecture/renderer.md), or [shared](docs/dev/references/architecture/shared-layer.md) architecture. |
| Data and settings | Use DataApi for SQLite-backed business data, Preference for user settings, Cache for disposable state, and BootConfig for pre-lifecycle settings. Read [Data Systems](docs/dev/references/data/README.md). |
| Command IPC | Route imperative calls into main through IpcApi. Read the [IpcApi Reference](docs/dev/references/ipc/README.md). |
| SQLite writes | Use synchronous `withWriteTx` callbacks for multi-write and read-then-write atomicity. Follow [Database Patterns](docs/dev/references/data/database-patterns.md#write-serialization-dbservicewithwritetx). |
| Windows | Use `WindowManager.open()` and `close()` in business code. Attach listeners in `onWindowCreated` and read renderer init data with `useWindowInitData`. Read the [WindowManager Reference](docs/dev/references/window-manager/README.md). |
| Main-process services | Use the lifecycle container for long-lived resources or persistent side effects. For a service without either, use a named singleton export. Read the [Lifecycle Reference](docs/dev/references/lifecycle/README.md) and its decision guide. |
| Main-process paths | Use `application.getPath('namespace.key', filename?)` from `@application` for filesystem paths. Read the [Paths Reference](src/main/core/paths/README.md). |
| UI components or styles | Read and follow [DESIGN.md](DESIGN.md). Build new components with `@cherrystudio/ui` and Tailwind CSS. |

- Use `loggerService.withContext()` from `@logger` for logging. In a renderer, initialize the window source with `loggerService.initWindowSource()` first.
- Use `i18next` for all user-visible strings. Add or change keys in `en-us.json` under the relevant main or renderer locale catalog, run `pnpm i18n:sync`, and translate every locale.
- Check `patches/` before upgrading dependencies.

### Main-Process Dependencies

Put new main-process packages in `devDependencies` so the build bundles them. Use `dependencies` only for packages that ship native code, load their own package files by path, spawn binaries from their own package, or must share one instance with an external package. These packages ship whole. See [R1–R4 in the bundling Agent Note](.agents/notes/implemented/architecture/2026-11-03-main-dependency-bundling.md).

## Schema and migrations

- Append new migrations with `pnpm db:migrations:generate`. Keep shipped migrations and user databases intact. Verify schema changes against a populated database. Follow the [migration README](migrations/README.md).
- When a local migration conflicts with upstream, regenerate it using the [migration conflict procedure](docs/dev/references/data/database-construction.md#regenerate-never-rename).
- Keep v1 compatibility limited to read-only preboot detection and historical migration status. Follow the [v1 upgrade guide](docs/dev/references/data/v2-migration-guide.md).
- Generate `preferenceSchemas.ts` and `bootConfigSchemas.ts` from their source definitions with `pnpm data:generate`. Follow the [data schema generator README](scripts/data-classify/README.md).

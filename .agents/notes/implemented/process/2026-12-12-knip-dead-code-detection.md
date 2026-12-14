# Agent Note: Add Knip dead-code detection and CI gate

Status: implemented

English | [中文](2026-12-12-knip-dead-code-detection.zh.md)

## Problem

Unused source files, unused exports/types, and production helpers imported solely by unit tests accumulated across the monorepo without automated detection. Existing linters only catch unused local declarations within a file, leaving cross-module dead code and test-only dead production files undetected.

## Decision

Configure Knip across all workspace packages in `knip.json` paired with `scripts/knip-report.ts` and the `deadcode` validation group in `.github/workflows/ci.yml` (`basic-checks`).

`scripts/knip-report.ts` runs both `knip` and `knip --production` to separate **completely unimported** items (`knip`) from **test-only imported** items (`knip --production` minus `knip`), tracking `files`, `exports`, `types`, `nsExports`, and `nsTypes`:

- `pnpm knip:check` (CI gate) blocks on all `unimported` issues (`files`, `exports`, `types`, `nsExports`, `nsTypes`) and `test-only` `files`, while keeping `test-only` exports and types report-only so internal helpers exported for unit testing stay intact.
- `ignoreExportsUsedInFile` remains `false` so redundant `export` modifiers on module-private symbols are caught.
- Internal workspace `packages/ui` enables `"includeEntryExports": true` (with `"packages/ui/stories/**": ["exports", "types"]` in `ignoreIssues`) and replaces `export * from './utils'` in `packages/ui/src/index.ts` with explicit re-exports (`export { formatErrorDetails } from './utils'`) so unused entry-point exports are caught directly instead of masked by namespace imports in tests.
- `scripts/knip-report.ts` dispatches JavaScript `npm_execpath` launchers through `process.execPath` and falls back to resolving `knip`'s JS bin directly via `process.execPath` so Windows Corepack `.cmd` shims never fail shell-free spawning.
- The 9 npm-published workspace packages (`ai-sdk-provider`, `aiCore`, `extension-table-plus`, `file-preview`, `gen-ui-protocol`, `provider-registry`, `remote-protocol`, `remote-transport`, `web-search`) are suppressed via `ignoreIssues` rather than `ignoreWorkspaces` so cross-package imports into unpublished `@cherrystudio/ui` remain traced while external public APIs are never pruned or blocked. `@cherrystudio/ui` remains checked because `.changeset/config.json` excludes it from publishing.
- Generated files (`packages/ui/src/components/icons/**`, `packages/agent-runtime-codex/src/protocol.ts`, `src/renderer/routeTree.gen.ts`) and TypeScript declaration-merging target `src/main/core/job/jobRegistry.ts` use `ignoreIssues` so Knip preserves their import edges without flagging generated or augmented symbols.

## Alternatives considered

- **Using `ts-prune`, `depcheck`, or `unimported`**: narrower coverage of monorepo workspaces, Vite/Electron entry plugins, and test-only vs. completely unimported separation than Knip.
- **Using `ignoreWorkspaces` for published packages**: would sever import edges from published packages (such as `packages/file-preview`) into unpublished `@cherrystudio/ui`, causing false-positive unused-export reports.
- **Blocking CI on `test-only` exports/types**: would reject ~853 exports and ~281 types legitimately exported solely for direct unit tests or force artificial barrel indirection.

## Consequences

- CI (`basic-checks` -> `deadcode`) fails if unpublished code introduces unimported files/exports/types or production modules imported only by tests; test-only helpers that should remain isolated belong under `__tests__/` or `tests/`.
- `test-only` export/type counts remain visible in `pnpm knip:report` and GitHub Step Summaries without failing PR checks.
- Adding a new npm-published package requires adding its glob to `knip.json` `ignoreIssues` (and removing an entry if a package stops publishing).

## Verification

- Regression — `pnpm knip:check`: confirms zero unimported files, exports, types, or namespace items (including `packages/ui` entry exports) and zero test-only files across unpublished workspaces.
- Regression — `pnpm test:scripts scripts/__tests__/knipReport.test.ts scripts/__tests__/validationPlan.test.ts scripts/__tests__/validationWorkflow.test.ts`: verifies Windows-safe Knip spawn resolution, `deadcode` group selection, CI step wiring, and required-gate checks.

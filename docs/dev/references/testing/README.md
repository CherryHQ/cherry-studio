---
description: Frontend, SQLite, and remote Agent protocol testing references
sources:
  - tests
  - src/renderer
  - packages/ui
---

# Testing Reference

English | [中文](README.zh.md)

Testing policy and harnesses for Cherry Studio: what makes a test worth writing and how to exercise each layer of the app, from renderer UI down to the SQLite data layer.

## Ownership & ACL

- **SQLite test harness (`tests/helpers/db`, `setupTestDatabase`, `replayMigration`, `insertAgentSessionMessages`)**: Owns isolated file-backed SQLite databases wired into `application.get('DbService').getDb()` via `MockMainDbServiceUtils.setDb()`, running production migrations, `PRAGMA foreign_keys = ON`, FTS5 triggers, and per-test truncation.
- **Unified mocks & AI wire harness (`tests/__mocks__/`, `tests/main.setup.ts`, `tests/helpers/ai/`)**: Owns `mockApplicationFactory()`, `@test-mocks/main/DbService`, `@test-helpers/mocks/nodeFsMock`, and `setupAiPipeline` for real local HTTP wire tests while keeping `node:fs`/`node:os`/`node:path` real globally.
- **Frontend & E2E testing rules (`docs/dev/references/testing/frontend-testing.md`)**: Single source of truth for `src/renderer/`, `packages/ui/`, and `tests/e2e/` test layer selection, accessible queries, mock boundaries, and review gates.
- **Contract-value & fault-evidence policy (this README)**: Governs anti-pinning rules and the three-part fault-evidence requirement across all test projects.

## Invariants

- `INV-TESTING-01` — SQLite-backed main-process tests use `setupTestDatabase()` with production migrations, `PRAGMA foreign_keys = ON`, FTS5 virtual tables, and clean per-test table truncation rather than hand-rolled schemas. (Enforced by: `tests/helpers/db/__tests__/testDatabase.test.ts`)
- `INV-TESTING-02` — Populated-database migration tests replay production migrations against realistic seeded databases to verify schema upgrades preserve existing data without corruption. (Enforced by: `src/main/data/db/__tests__/applyMigrations.populated.test.ts`)
- `INV-TESTING-03` — AI pipeline integration tests exercise real local HTTP wire traffic through `setupAiPipeline` and isolate fixtures and recorded requests across tests rather than asserting against fixture-only mocks. (Enforced by: `tests/helpers/ai/__tests__/setupAiPipeline.test.ts`)

| Document | Purpose |
| --- | --- |
| [Frontend Testing Guidelines](./frontend-testing.md) | Normative rules for renderer, packages/ui, and E2E tests — layer choice, mocking, and review gates |
| [Database Testing Guide](./database-testing.md) | The setupTestDatabase harness for SQLite-backed main-process code, with migration recipes and anti-patterns |
| [Remote Agent Testing Specification](../ai/remote-agent-testing.md) | Target local WebSocket client acceptance through the real Desktop execution and persistence chain |

## Test runtime

Vitest itself runs on the system Node in `.node-version`, like the other development tools. It starts a
worker process on Electron's bundled Node for each product test file, through
[`tests/electronPool`](../../../../tests/electronPool/index.ts). Product tests therefore see the same Node
APIs, V8, and `Intl` output as the app. The usual commands work unchanged, and a missing Electron binary is
downloaded on the first run.

- The `scripts` project tests development tools, so it stays on the system Node. So does `remote-transport`,
  whose tests stand in for the mobile client's native crypto.
- `process.execPath` in a worker points at the system Node. Child processes that a test starts through it
  are not on Electron's Node. Electron itself would open as an app when `ELECTRON_RUN_AS_NODE` is missing.
- On Linux, `tests/electronPool/linuxSharpTests.json` lists tests that are skipped because `sharp` crashes
  there under Electron ([#20485](https://github.com/CherryHQ/cherry-studio/issues/20485)). CI
  runs the main tests only on Linux, so these run only on macOS or Windows development machines. A new Linux test that decodes an image fails with `SIGSEGV`; add it to the list.
- Package-level `vitest.config.ts` files, used by `pnpm --filter <package> test`, do not use this pool.

## Deprecated & Anti-patterns

- **Behavior-pinning tests & fixture self-testing**: Reject tests that freeze changeable product defaults, copy implementation output, lock prose or log wording, inspect private structure, or assert against local mocks without exercising production code.
- **Overriding `@application` for `DbService` or hand-writing `CREATE TABLE` SQL**: Never add local `@application` overrides or hand-rolled schemas; use `setupTestDatabase()` with production migrations.
- **Nesting `setupTestDatabase()`, using `.concurrent` with the DB harness, or rewinding only `__drizzle_migrations`**: Keep one outer `setupTestDatabase()` per file, use `beforeMigration` / `replayMigration` for migration tests, and isolate table-dropping tests in dedicated files.
- **Re-adding global `vi.mock('node:fs', importOriginal)` workarounds**: `tests/main.setup.ts` already keeps `node:fs` real; use `vi.spyOn` or `createNodeFsMock` from `@test-helpers/mocks/nodeFsMock` only when a test genuinely stubs filesystem calls.

## Do not write behavior-pinning tests

Across all test projects, derive expectations from the promised contract, not from whatever the
implementation currently happens to do. Before keeping a test, answer both questions:

1. Which concrete production bug would make this test fail?
2. Would it still pass after an internal refactor that preserves the contract?

If the first answer is unclear or the second is no, remove the test or replace it with a test of the
actual contract. Do not preserve it just to keep the test count or coverage percentage high.

Observable product behavior is not automatically a contract worth freezing. The current default
provider, sidebar order, initial expansion state, page size, icon, or placement of a control may be
a changeable product choice. Copying that choice into a test only makes the next intentional change
require two edits. A test name or comment calling it a "contract" does not establish one.

Identify an independent reason for the expectation: a data-integrity invariant, a public consumer's
requirement, an external protocol, an accessibility requirement, or a concrete regression scenario.
For example, test that saved user choices survive a restart and that loading the next page loses no
items; do not freeze which choices ship by default or how many items the current page size contains.
When a case mixes useful behavior with product snapshots, remove the snapshot assertions and keep
the behavior. Do not replace deleted cases with equivalent snapshots at another layer.

Reject these patterns:

- **Testing the fixture:** create an object or mock function inside the test, then assert its own
  values or behavior without exercising production code. Reimplementing a parser or filter in a test
  does not test the real parser or filter.
- **Copying implementation output:** compute the expected value with the same implementation being
  tested, or approve a snapshot merely because it reflects the latest output.
- **Locking prose:** assert exact prompt instructions, translation catalog sentences, punctuation,
  or log wording. A prompt containing a safety sentence does not prove that a tool enforces it.
  Test prompt selection, interpolation, file loading, and actual permission decisions instead.
- **Locking internal structure:** assert a singleton's concrete class, private helper calls,
  internal hook registration counts, decorative classes, or incidental DOM nesting.
- **Duplicating configuration:** copy a preset catalog, default setting, menu order, pagination
  constant, migration ordering number, or schema version into an expected literal. Test the
  consumer's behavior or an independently defined compatibility invariant instead.
- **Claiming more than the assertion proves:** label a test "cleans up temporary directories" when
  it only checks that a local marker was assigned, or "escapes LIKE wildcards" when it only checks
  that a result exists. Use observable cleanup or matching results, or remove the false coverage.
- **Testing types at runtime:** assign a typed literal and assert the same literal. Use type-level
  assertions only for a meaningful public type contract; test runtime schemas with accepted and
  rejected inputs.

Judge the contract, not the matcher. An external request payload, a persisted row, an error code,
an accessibility role, a protocol identifier, and a relationship between independently maintained
registries can be legitimate exact expectations. A mock call can prove an external effect or its
absence; a small reviewed snapshot can describe a wire contract. Neither is grounds for automatic
deletion. Frontend-specific rules, including layout and snapshot exceptions, remain in the
[Frontend Testing Guidelines](./frontend-testing.md).

## Fault evidence for new or materially changed business tests

A test that cannot fail for the reason its title claims is false coverage. For each new or
materially changed business-logic test, the change must show all three of the following:

1. An independent contract source: a data-integrity invariant, a public consumer's requirement, an
   external protocol, an accessibility requirement, or a concrete observed regression. The
   implementation's current output is not a contract source.
2. A plausible faulty implementation: a realistic mistake a future change could make, named
   concretely (for example, "pagination ignores `offset`" or "seeding overwrites customized rows").
3. The assertion that distinguishes it: verified as correct implementation passes, deliberate fault
   fails at the intended assertion, restored implementation passes. A compilation or import failure
   does not count as the fault failing the test, and the temporary fault must never be committed.

Record this evidence in the pull request (a short list per scenario is enough); do not add
boilerplate comments to every test. When trimming assertions from an existing test, re-check that
the remaining case still establishes the contract its title claims, and report the actual scope of
the tests and lint or docs checks run.

Persistence, permission, and race scenarios are high risk: their fault evidence needs independent
verification. A second reviewer or agent responding "looks covered" without re-running the fault or
inspecting the distinguishing assertion is not sufficient evidence.

Decision record: [business-test fault evidence](../../../../.agents/notes/archived/testing/2026-11-29-business-test-fault-evidence.md).

## Optional scroll-sync mutation pilot

After installing the repository's pinned dependencies, run from the repository root:

```sh
npm exec --yes --package=@stryker-mutator/core@10.1.1 --package=@stryker-mutator/vitest-runner@10.1.1 -- stryker run stryker.conf.mjs --reporters clear-text,json
```

This supplies both pinned Stryker packages without adding them to the manifest or lockfile. The
command and runner compatibility were verified on a disposable copy of the actual production,
selected test and pilot configuration files. It does not validate the full application workspace.
The JSON report is written to `reports/mutation/mutation.json`; inspect each surviving or uncovered
mutant rather than treating the aggregate score as a verdict.

The bounded pilot produced 42 mutants: 29 killed, zero survived, 13 uncovered, zero errors. The
uncovered mutants are in `createInputScrollHandler`, which the selected suite does not call. The
Vitest runner collects per-test coverage even when Stryker's `coverageAnalysis` is set to `off`,
so that setting has been removed. Uncovered mutants are not executed against the suite. These
results establish 100% of covered mutants killed, not complete coverage of `scrollSync.ts`.
The pilot remains opt-in, with no CI job or repository-wide score target.

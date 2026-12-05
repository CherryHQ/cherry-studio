# Agent Note: TypeScript 7.1 and Oxlint toolchain migration

Status: proposed

English | [中文](2026-12-05-typescript-7-1-toolchain.zh.md)

## Problem

Cherry Studio uses tsrs for standalone application type checks and Oxlint with `oxlint-tsgolint@7.0.2007` for type-aware lint. ESLint still enforces repository architecture rules, and several scripts and declaration builds depend on the classic TypeScript API. These consumers need independent validation because a compiler upgrade can change lint diagnostics or published declarations while application type checks pass.

## Proposal

Run the repository lint, fix, editor lint, and pre-commit entry points with Oxlint. Use built-in rules where they enforce the same contract and repository-local JavaScript rules for the remaining architecture checks. Compatible ESLint plugin packages may still supply rule implementations through Oxlint. The legacy OS sync workflow retains its ESLint command allowance for the maintenance branch. Preserve file coverage, rule exemptions, diagnostic severity, and blocking behavior. Keep case-collision checking in the lint gate.

Pin the official TypeScript 7.1 compiler for migrated repository scripts, direct compiler calls, and watch commands. Keep Oxlint's `oxlint-tsgolint@7.0.2007` backend as the typed-lint baseline and tsrs as the standalone type-check baseline. Compare the official compiler with tsrs on the same projects before proposing a change to standalone type checking.

Migrate `i18n:check` and its main-process key scanner to the native API. The unused-key and hardcoded-string scanners retain `ts-morph@27.0.2` and its bundled TypeScript 5.9.2 for their AST APIs.

Adopt the native declaration generator with separate verification for package exports and consumer type checking. Remove a classic TypeScript dependency when the package has migrated its last consumer. Preserve the ESM and CJS export contracts of published packages.

## Alternatives considered

Upgrading ESLint's experimental native backend still requires classic TypeScript and adds a second typed lint backend. Retaining ESLint only for repository rules duplicates configuration and process startup. Swapping the declaration generator for every package at once makes consumer regressions harder to isolate.

## Acceptance criteria

- AC1 — The repository lint and fix commands and pre-commit lint hook succeed with ESLint CLI invocation blocked. VS Code workspace settings select `source.fixAll.oxc` for explicit saves and recommend the Oxc extension. The workspace omits ESLint save actions and its extension recommendation. `pnpm lint` exits with an error and reports both paths when the Git index contains two TypeScript-resolvable filenames in one directory whose stems differ only by case. The typed-lint pass uses the same `oxlint-tsgolint@7.0.2007` baseline, and fixtures verify architecture restrictions, allowed imports, and diagnostic severity (verification: lint owner checks VS Code workspace settings and recommendations, runs the commands and hook with the ESLint CLI blocked, injects a collision in a temporary Git index and runs `pnpm lint`, and runs focused rule tests)
- AC2 — Migrated compiler API and CLI scripts resolve the pinned TypeScript 7.1 package, including the scanner behind `i18n:check`. The generated protocol and catalog check results match on identical inputs. The unused-key and hardcoded-string scanners retain the `ts-morph` compiler specified above (verification: tooling owner verifies runtime compiler resolution and compares the migrated outputs)
- AC3 — Native declaration builds preserve published entry points and consumer type contracts for ESM and CJS packages (verification: package owner runs pack and consumer checks)
- AC4 — Frozen installs and the existing validation entry points resolve the intended tool versions, and any retained classic compiler dependency has an identified consumer (verification: tooling owner checks lockfile resolution, install, and affected validation)

## Risks

Oxlint and ESLint can resolve aliases and file globs differently. Warnings under Oxlint's default CI command block the build, so preserve warning behavior explicitly. Native declaration emit can change inferred public types and the layout of declaration chunks. Compare consumer behavior and check process exit as well as generated files.

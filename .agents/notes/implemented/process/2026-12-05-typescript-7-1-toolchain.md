# Agent Note: TypeScript 7.1 and Oxlint toolchain migration

Status: implemented

English | [中文](2026-12-05-typescript-7-1-toolchain.zh.md)

## Problem

Cherry Studio uses tsrs for standalone type checks and Oxlint with `tsrs-lint` for type-aware lint. ESLint owned repository architecture rules, and several scripts and declaration builds depended on the classic TypeScript API. A compiler upgrade can change lint diagnostics or published declarations even when application type checks pass.

## Decision

Oxlint loads `oxlint.config.mts` for type-aware lint and repository architecture rules. The `typescript/no-meaningless-void-operator` rule rejects non-call expressions such as `void variant`. To keep excluded fields out of forwarded props and preserve callback signatures, `no-unused-vars` allows siblings of rest bindings and parameters prefixed with `_`. Both rules remain errors. The lint gate uses `--deny-warnings` for the entire check and then checks for filename case collisions.

Migrated compiler scripts and watch commands use the official TypeScript 7.1.2 API and CLI. `i18n:check` uses the native API to scan main-process translation keys. The unused-key and hardcoded-string scanners use `ts-morph@27.0.2` and its bundled TypeScript 5.9.2. Declaration builds use the native generator supported by tsdown 0.23.8 and rolldown-plugin-dts 0.30.4. Package manifests point ESM and CJS consumers at their actual output files.

Standalone application and sandbox type checks use the workspace tsrs. The root classic TypeScript 5.9 dependency exists only for the lint plugins' legacy peer APIs, which `eslint-plugin-unused-imports` and the `@eslint-react` plugins load directly or through `@typescript-eslint` packages, and for the editor SDK. Workspace packages declare TypeScript 7.1.2, and their compiler tests use `@typescript/native/*`. The workspace import ban rejects `typescript` imports in source, scripts, package tests, and plugins. Oxlint loads compatible rule implementations from ESLint plugins. Oxlint checks static cycles in the renderer. `import-x/no-cycle` parses dependencies with `oxc-parser` to check cycles through literal dynamic imports. Repository lint, fix, editor lint, and pre-commit lint use Oxlint. The legacy OS sync workflow retains its ESLint command allowance for the maintenance branch.

## Alternatives considered

- Upgrading ESLint's experimental native backend requires classic TypeScript and adds another typed lint backend.
- Running ESLint for repository rules duplicates configuration and process startup.
- Running two Oxlint passes preserves advisory repository warnings and requires contributors to maintain two configurations.
- Replacing tsrs in the application type-check gate is a separate decision. The initial measurements support retaining tsrs.

## Consequences

All Oxlint diagnostics block the CI lint gate. Package validation checks actual export paths and compiles from consumer entry points because native declaration emit can change inferred types or chunk layouts independently of an application type check. The UI build bundles eager ESM-only dependencies so its CommonJS entries can load on Node 18.

## Verification

- AC1 — `pnpm lint` checks one Oxlint configuration and blocks on warnings. A fixture with one cross-page import warning verifies that `--deny-warnings` exits with status 1. The VS Code workspace uses `source.fixAll.oxc` for explicit saves and recommends `oxc.oxc-vscode`. With `scripts/CaseCollisionProbe.ts` and `scripts/caseCollisionProbe.ts` in a temporary Git index, `pnpm lint` exited with status 1 and reported both paths. Oxlint now uses `tsrs-lint` from the workspace `tsrs` package.
- AC2 — The pinned CLI reported 7.1.1-rc. Runtime module tracing confirmed that `i18n:check` loaded that same compiler and validated the same 138,070 translations. The Codex protocol lock input generated the same formatted TypeScript. The native AST tests and sandbox type check passed. The two retained scanners import `ts-morph`, whose exported compiler reported 5.9.2.
- AC3 — Workspace libraries and agent runtimes built. Provider registry and web search passed package and consumer checks. All explicit distribution paths in the migrated package manifests resolved, and the UI entry points were checked from ESM and CJS consumers.
- AC4 — The frozen install, application node/web/e2e type checks, and documentation checks passed. The remaining classic compiler dependency supplies the lint plugin peers and the editor SDK.
- AC5 — After `@typescript-eslint/parser` was removed, a fixture cycle through TypeScript modules reported the route `./c:2`, and the same graph with a type-only back edge passed. Fixtures that import `typescript` from a script, a package test, and a plugin failed lint. The plugin SDK, protocol, and VCS plugin boundary tests passed on `@typescript/native/*`.

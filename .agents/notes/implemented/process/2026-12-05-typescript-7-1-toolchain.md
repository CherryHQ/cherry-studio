# Agent Note: TypeScript 7.1 and Oxlint toolchain migration

Status: implemented

English | [中文](2026-12-05-typescript-7-1-toolchain.zh.md)

## Problem

Cherry Studio uses tsrs for standalone type checks and Oxlint with `oxlint-tsgolint@7.0.2007` for type-aware lint. ESLint owned repository architecture rules, and several scripts and declaration builds depended on the classic TypeScript API. A compiler upgrade can change lint diagnostics or published declarations even when application type checks pass.

## Decision

Oxlint runs both lint passes. The type-aware pass treats warnings as failures. The repository rules pass keeps its warnings advisory and uses local JavaScript rules for architecture checks. Case-collision checking remains part of the gate.

Migrated compiler scripts and watch commands use the official TypeScript 7.1.1 RC API and CLI. `i18n:check` uses the native API to scan main-process translation keys. The unused-key and hardcoded-string scanners use `ts-morph@27.0.2` and its bundled TypeScript 5.9.2. Declaration builds use the native generator supported by tsdown 0.23.8 and rolldown-plugin-dts 0.30.4. Package manifests point ESM and CJS consumers at their actual output files.

Standalone application type checks continue to use tsrs. The root classic TypeScript 5.9 dependency supports the lint plugins' legacy peer APIs and the editor SDK. Oxlint loads compatible rule implementations from ESLint plugins. Repository lint, fix, editor lint, and pre-commit lint use Oxlint. The legacy OS sync workflow retains its ESLint command allowance for the maintenance branch.

## Alternatives considered

- Upgrading ESLint's experimental native backend requires classic TypeScript and adds another typed lint backend.
- Running ESLint for repository rules duplicates configuration and process startup.
- Replacing tsrs in the application type-check gate is a separate decision. The initial measurements support retaining tsrs.

## Consequences

Contributors use a single lint tool. The two passes preserve the gate's severity policy. Rule implementations can differ in the diagnostics they produce. Package validation checks actual export paths and compiles from consumer entry points because native declaration emit can change inferred types or chunk layouts independently of an application type check.

## Verification

- AC1 — `pnpm lint`, `pnpm lint:fix`, and the `oxlint-repository-fix` pre-commit hook passed with ESLint CLI execution blocked. The VS Code workspace settings enabled `source.fixAll.oxc` for explicit saves and recommended `oxc.oxc-vscode`. The ESLint save action and recommendation were absent. With `scripts/CaseCollisionProbe.ts` and `scripts/caseCollisionProbe.ts` in a temporary Git index, `pnpm lint` exited with status 1 and reported both paths. The typed lint backend remains `oxlint-tsgolint@7.0.2007`. Focused Oxlint fixtures covered architecture rules, allowed imports, warning severity, and error exit codes.
- AC2 — The pinned CLI reported 7.1.1-rc. Runtime module tracing confirmed that `i18n:check` loaded that same compiler and validated the same 138,070 translations. The Codex protocol lock input generated the same formatted TypeScript. The native AST tests and sandbox type check passed. The two retained scanners import `ts-morph`, whose exported compiler reported 5.9.2.
- AC3 — Workspace libraries and agent runtimes built. Provider registry and web search passed package and consumer checks. All explicit distribution paths in the migrated package manifests resolved, and the UI entry points were checked from ESM and CJS consumers.
- AC4 — The frozen install, application node/web/e2e type checks, and documentation checks passed. The remaining classic compiler dependency supplies the lint plugin peers and the editor SDK.

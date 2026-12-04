# Agent Note: TypeScript 7.1 and Oxlint toolchain migration

Status: proposed

English | [中文](2026-12-05-typescript-7-1-toolchain.zh.md)

## Problem

Cherry Studio already uses tsrs for most standalone type checks and type-aware lint. ESLint still enforces repository architecture rules, and several scripts and declaration builds depend on the classic TypeScript API. These consumers need independent validation because a compiler upgrade can change lint diagnostics or published declarations while application type checks pass.

## Proposal

Make Oxlint the repository lint entry point. Use built-in rules where they enforce the same contract and repository-local JavaScript rules for the remaining architecture checks. Preserve file coverage, rule exemptions, diagnostic severity, and blocking behavior. Keep case-collision checking in the lint gate.

Pin the official TypeScript 7.1 compiler and use its public API or CLI for repository scripts, standalone compiler calls and watch commands. Keep the current tsrs type-check and type-aware lint entry points. Compare the official compiler with tsrs on the same projects before proposing a change to the required type-check backend.

Adopt the native declaration generator with separate verification for package exports and consumer type checking. Remove a classic TypeScript dependency when the package has migrated its last consumer. Preserve the ESM and CJS export contracts of published packages.

## Alternatives considered

Upgrading ESLint's experimental native backend still requires classic TypeScript and adds a second typed lint backend. Retaining ESLint only for repository rules duplicates configuration and process startup. Swapping the declaration generator for every package at once makes consumer regressions harder to isolate.

## Acceptance criteria

- AC1 — The lint entry points use Oxlint, and fixtures verify existing architecture restrictions, representative allowed imports, and the previous blocking behavior (verification: lint owner runs existing gates and focused rule tests)
- AC2 — Owned compiler API and CLI scripts resolve the pinned TypeScript 7.1 package explicitly, with unchanged generated protocol and i18n scan results (verification: tooling owner runs focused tests and compares script outputs on identical inputs)
- AC3 — Native declaration builds preserve published entry points and consumer type contracts for ESM and CJS packages (verification: package owner runs pack and consumer checks)
- AC4 — Frozen installs and the existing validation entry points resolve the intended tool versions, and any retained classic compiler dependency has an identified consumer (verification: tooling owner checks lockfile resolution, install, and affected validation)

## Risks

Oxlint and ESLint can resolve aliases and file globs differently. Warnings under Oxlint's default CI command block the build, so preserve warning behavior explicitly. Native declaration emit can change inferred public types and the layout of declaration chunks. Compare consumer behavior and check process exit as well as generated files.

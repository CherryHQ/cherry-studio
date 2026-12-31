# Agent Note: Nine-runner CI execution

Status: implemented

English | [中文](2026-11-10-ci-runner-consolidation.zh.md)

## Problem

A full CI plan allocates twelve heavy runners. Three main/preload shards and five renderer shards repeat dependency preparation and occupy capacity needed by other runs. A five-runner trial took 12m21s for combined main/packages; an earlier full trial took 23m53s for unsharded renderer. An eight-runner trial still left unsharded main/preload above ten minutes. The execution target is now about ten minutes while conserving the shared twenty-runner pool.

## Decision

For same-repository development PRs limited to renderer pages, components or hooks and accompanying translations and docs, authors test against the actual parent before opening or updating the PR per the [contributor guide](../../../../CONTRIBUTING.md). Reviewers check evidence for the latest head. This reduces queueing but local results cannot prove integration after merging. Forks, release targets and mixed changes retain hosted selection. Manual CI on development branches defaults to affected checks against the merge base with a full option. PRs and incremental dispatches skip the separate renderer summary while the general gate still verifies renderer outcomes.

Use seven Linux jobs: basic checks, two main/preload shards, package tests, and three renderer shards. A full CI plan also includes three lightweight classification and aggregation jobs and the [required sandbox matrix](../../implemented/testing/2026-10-19-sandbox-windows-ci.md) on Linux, Windows Server and Windows 11. Packages are unsharded; main/preload and renderer use Vitest's built-in sharding with fail-fast disabled.

Run selected main/preload and package groups independently, so neither waits for or suppresses the other. Successful installation marks workspace exports prepared for that job, so validation skips duplicate postinstall builds. Local unprepared validation and native SQLite preparation retain their existing behavior.

Check workflow syntax and formatting in the classification job before allocating heavy runners. Fetch the exact formatter version from the repository manifest without installing workspace dependencies. Planning or preflight failure still fails the required gates. Keep the read-only timing collection scripts available for on-demand analysis; automatic CI Performance execution is disabled through repository Actions settings.

Run planned static checks and repository guards on PRs and `main` pushes. When a PR selects lint and requires hosted tests, affected Vitest tests run alongside static checks. The [validation workflow](../../../../scripts/validation/README.md#ci) sizes the test matrix from the diff against the merge commit's first parent. Each shard prepares its own workspace, and `general-test` requires the matrix to succeed. Nightly CI at 02:17 Beijing time, full manual dispatch, and every `release/v*` push run all Linux test projects. General native contracts run on demand with `pnpm check --all --group platform` on a local macOS or Windows host. The release gate requires push CI to pass on the exact release branch and commit. Keep test inventories, worker limits, and the `basic-checks`, `general-test`, and `render-test` gates. The latter two verify planning even when the full-suite jobs are skipped.

GitHub can replace a pending run in the `main` push concurrency group. The [cumulative static plan](../../../../scripts/validation/README.md#ci) uses a verified successful ancestor so a later docs-only push still checks source edits retained from the replaced push. The initial run and any run without a trustworthy baseline use the full static plan.

Use [Nightly CI Repair](../../../../.github/workflows/nightly-ci-repair.yml) for code regressions from failed scheduled upstream runs. Give Claude read access to the exact failing checkout and attempt logs. Publish its patch through a separate job when it reports a passing focused check and the failing SHA still matches `main`. The publishing job rejects GitHub automation edits and opens a signed PR for review.

Treat the generated documentation source index as documentation rather than an unknown full-validation input. Local plans retain platform selection for native, mixed, and infrastructure changes. Hosted platform validation selects the sandbox matrix and its required gate.

This supersedes only the initial main/renderer shard baseline in the [validation proposal](../../implemented/process/2026-10-01-ci-and-local-validation.md).

## Alternatives considered

- Retain five or eight heavy runners: minimizes preparation but leaves combined main/packages, renderer, or unsharded main/preload above the execution target.
- Use seven heavy runners with two renderer shards: renderer's observed unsharded duration suggests insufficient margin for ten minutes.
- Retain twelve heavy runners: shortens individual test jobs but repeats three additional environment preparations.
- Skip native jobs whenever a package changes: rejects the distinction between portable protocols and filesystem/native adapters. Exempt only the three inspected portable source trees; keep their configuration and native consumers conservative.

## Consequences

Full CI runs reuse successful workspace preparation within each Linux job. Full runs omit the general macOS job and the Windows Server leg only runs sandbox contracts. Preflight delays test allocation until inexpensive checks pass. The shard counts are an initial allocation to validate against the target, not a measured ten-minute guarantee. Hosted timing must distinguish queue time, cache state, preparation, and test execution.

## Verification

- Regression — `scripts/__tests__/validationWorkflow.test.ts` enforces seven general Linux runners and preserves the sandbox matrix, the complete package group, both main/preload shards and all three renderer shards, aggregate failure handling, preflight failure handling, and preparation markers written only after successful installation.
- Regression — `scripts/__tests__/validationPlan.test.ts` preserves complete group execution and native ABI preparation for prepared and unprepared workspaces.
- Regression — `scripts/__tests__/validationPlan.test.ts` and `scripts/__tests__/validationWorkflow.test.ts` reproduce the documentation-index fallback and verify that portable changes retain Linux consumer coverage, local plans still identify native scope, and missing Linux jobs fail the required gates.
- Regression — `scripts/__tests__/validationWorkflow.test.ts` verifies that an earlier source edit still selects static checks on PRs, a missing main push base falls back to full static checks, and every release push, nightly run, and full manual run includes all Linux test projects.
- Regression — `scripts/__tests__/validationWorkflow.test.ts` replays three main pushes in a shallow checkout. The final docs-only push selects the earlier source change, and cancelled, legacy, incomplete, or unrelated baselines fall back to full static checks.
- Regression — `scripts/__tests__/validationWorkflow.test.ts` checks both matrix size boundaries against a real Git diff and rejects unsuccessful or missing affected tests on PRs requiring hosted tests.
- Regression — `scripts/__tests__/release-workflow.test.ts` verifies that a successful run on `main` cannot satisfy the release gate even when its SHA matches.
- Regression — `scripts/__tests__/validationWorkflow.test.ts` checks the repair event filter and applies a repair patch in a temporary Git repository to catch publication against a stale base or with a GitHub workflow edit.

# Agent Note: Unify CI test summaries

Status: proposed

English | [中文](2026-12-30-ci-unified-test-summary.zh.md)

## Problem

`general-test` and `render-test` each allocate a Linux runner to verify the same validation plan against different test jobs. In a recent 15-run successful PR sample, the verification jobs each took a median of 15 seconds to execute, but `render-test` waited a median of 68 seconds for a runner and `general-test` was the last check in nine runs. During an earlier burst, one test run waited a further 24m41s before its summary started. The extra allocation competes with actual tests. [The current CI decision](../../implemented/process/2026-11-10-ci-runner-consolidation.md) owns the existing test matrix and required-check contract.

## Proposal

Use one verifier for the union of affected PR, main/preload, package, platform, and renderer test results. The existing `changes` plan remains authoritative. Preserve the existing interpretation of successful, failed, cancelled, missing, and skipped jobs, the draft/cancellation behavior, and all test selection, worker counts, shard counts, runners, and release/nightly coverage.

First add a separate non-required shadow job, enabled only for an explicitly selected PR, with the combined dependency list. The default path does not allocate a shadow runner. Compare the shadow verdict to both existing test summaries, using the same run and revision. Do not update rulesets in that change.

After evidence and approval, expand the existing `general-test` context to verify both test result groups while `render-test` is still required. Validate that migration state on PR and full-plan runs. Only then remove `render-test` from the ruleset and retire its separate job. Keep `basic-checks` unchanged. Move release failure summaries and main-push notifications to consume the surviving checks without dropping renderer failures. The cutover saves one runner allocation per run that otherwise executes both summaries; it does not guarantee a five-minute PR or a fixed wall-time gain.

## Alternatives considered

- Keep both jobs: preserves the existing rollout surface but continues the extra allocation.
- Move renderer tests or other suites into the summary: would change the test DAG and cover a separate tradeoff.
- Replace both required check names at once: does not eliminate more jobs and introduces an avoidable ruleset rollout risk.

## Acceptance criteria

- AC1 — The combined verifier returns the same pass/fail result as requiring both existing test summaries, including full plans, affected-only PRs, no-test plans, missing classification, and failed, cancelled or unexpectedly skipped dependencies (verification: CI tooling owner; replay tests and hosted matrix evidence)
- AC2 — In the shadow stage, ordinary PRs allocate no extra summary runner; an opted-in PR runs the combined check without changing required checks, test selection or failure handling (verification: CI tooling owner; hosted opted-in and default PR runs)
- AC3 — Before retiring the old job, renderer and other planned test failures still fail the surviving required check and remain visible to release failure reporting and main-push notifications. Required protection is maintained throughout cutover (verification: repository maintainers; hosted PR/full-plan evidence and ruleset readback)
- AC4 — After cutover, runs that previously executed both summaries allocate one fewer job and report the test-completion-to-required-green P50/P90 and runner allocations on a comparable sample; no savings claim from offline replay alone (verification: CI tooling owner; hosted before/after run data)

## Risks

A combined result is created only after the last of its dependencies completes; it does not inherit a parallel head start from the renderer summary. Measure critical-path waiting rather than summing individual waits. A shadow run costs one additional allocation, so target a single PR at a time. Revert an issue before cutover by disabling the shadow; after cutover, restore the separate renderer verification before restoring its required context. An unexpected dependency result never becomes success as a rollback mechanism.

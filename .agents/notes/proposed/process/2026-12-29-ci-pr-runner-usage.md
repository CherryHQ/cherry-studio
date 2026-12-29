# Agent Note: Reduce PR runner usage without dropping affected tests

Status: proposed

English | [中文](2026-12-29-ci-pr-runner-usage.zh.md)

## Problem

PR jobs can wait for an `ubuntu-latest` runner before the first validation step. In the current CI workflow, PRs that select affected tests use one to three workers based on diff size. Each shard prepares its own workspace. Reducing duplicated work can reduce runner usage, but it does not identify the cause of first-job queuing. The [CI runner consolidation decision](../../implemented/process/2026-11-10-ci-runner-consolidation.md) continues to own the other CI lanes and full-run layout.

## Proposal

- Scope PR lint and hardcoded-string scanning to changed inputs where the validation plan is not conservative. Preserve repository-wide guards, documentation checks, translation catalog checks, and unused-key checks. Keep full scans for configuration, tooling, or unknown paths that select the conservative plan. Do not change which checks run outside PR CI.
- Pilot one affected-test job instead of the diff-size matrix. Use the same merge-commit first parent, Vitest projects, and affected-test selection as the current workflow; do not exclude integration, native, slow, or cross-directory tests that Vitest currently selects. Keep the required checks and their failure propagation unchanged.
- Compare baseline and candidate with similar PR workloads and known runner and cache conditions. Record first-job and later waits separately, end-to-end PR CI elapsed time, and summed runner minutes. Use the existing [CI timing guidance](../../../../scripts/validation/README.md#performance-observations) and report the sample counts, medians, and P90s. If the pilot does not reduce runner usage without materially worsening total elapsed time, retain the current sharding policy. If the first job still waits, investigate concurrency and runner capacity separately.

## Alternatives considered

- Keep the current shard policy and optimize only static checks: preserves parallelism and is the fallback if the single-job pilot performs poorly, but does not remove duplicate workspace preparation.
- Exclude affected tests by filename, directory, or a manually maintained slow-test list: reduces execution time by dropping regression coverage that is hard to recover before merge, especially for cross-directory consumers. The pilot does not take this tradeoff.

## Acceptance criteria

- AC1 — An ordinary source PR scans only changed inputs for lint and hardcoded strings while preserving global guards; a conservative plan and non-PR runs retain their existing static coverage. (verification: CI tooling tests with representative Git diffs)
- AC2 — Under the single-job pilot, the union of selected tests matches the baseline shard union for the same merge diff, including a cross-directory consumer, and a failing or missing selected job still fails the required gate. `basic-checks`, `general-test`, and `render-test` remain required under those names. (verification: workflow and Vitest selection replay)
- AC3 — Matched hosted observations report baseline and candidate sample counts, median and P90 elapsed and queue times, and runner minutes; results distinguish the first-job wait from later waits and inform whether to retain the pilot. (verification: GitHub Actions timing report and maintainer review)

## Risks

One job can lengthen the critical path for large changes, even when it uses fewer runner minutes. Shared capacity and cache state can confound hosted comparisons. Treat insufficient or unmatched samples as inconclusive, not a demonstrated improvement. Changed-input checks must not replace scans whose result depends on files outside the diff.

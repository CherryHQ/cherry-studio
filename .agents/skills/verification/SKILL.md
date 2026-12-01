---
name: verification
description: Verify a Cherry Studio change from a reproducible scenario through evidence a reviewer can rerun. Use when reproducing a bug, validating an implementation or PR claim, checking an affected contract, capturing a user-visible fix, or measuring a performance change.
---

# Verification

## Plan the proof

1. Run `pnpm change:scope --base <verified-ref>`. For a PR, resolve its live base and head and confirm the checked-out revision. Record the exact baseline and candidate SHAs, or the SHA and local diff for a pre-commit run. Use the revision that exhibited the bug or provided the performance baseline. For a stack, use the relevant parent or last known bad revision and say which. Refresh the evidence affected by a head change.
2. Turn each material claim or affected acceptance criterion into a scenario with a real entry point, initial state, input, and observable outcome. For a fix, say how the same check should fail on the baseline and pass on the candidate. Include a failure or recovery case when the changed contract covers it. Trace affected callers and side effects so a nearby test or a matching proposal is not mistaken for coverage.
3. Choose the smallest check that reaches the boundary where the claim can fail. Use the repository's fixtures and normal callers. Record OS, build mode, profile, and external prerequisites when they affect the result. Reset mutable state between revisions and keep the workload and settings comparable.

## Run the scenario

| Development task | Execution path | What to observe |
| --- | --- | --- |
| Reproduce and fix a regression | Run the same scenario on baseline and candidate through the failing boundary. Use the focused project test for a code contract, or the Electron or E2E path for an app-level failure. | Baseline fails for the reported reason, candidate passes, and any affected side effect still holds. A setup failure on the baseline is inconclusive. |
| Verify a user-visible UI fix | Use [cherry-electron-dev](../cherry-electron-dev/SKILL.md) to verify the workspace instance and drive the normal path through Playwright/CDP. Use [capture-ui](../capture-ui/SKILL.md) for the before and after. Use [cherry-regression-test](../cherry-regression-test/SKILL.md) when an existing Playwright case covers the path. | Capture the same input, window size, theme, and region. Use video for motion or action order and inspect both outputs. Check relevant state after the interaction, including persistence if claimed. |
| Measure a performance change | Use the existing workload harness when available, or drive the same scenario on each revision. For Electron, follow [Performance Debugging](../cherry-electron-dev/references/performance-debugging.md). For runner and workload options, see [On-demand scenarios](../../../scripts/e2e/ondemand/README.md). | Keep the build mode, fixture, environment, and cache state comparable. Verify completed work, equivalent outputs, and error counts. For noisy results, alternate baseline and candidate runs and report sample count, statistic, and spread. Separate profiler runs from timing samples and report an inconclusive result when the measurements cannot support the claim. |
| Verify a shared contract, migration, or runtime boundary | Use `pnpm check --plan` to discover scope, then run the applicable project wrapper with explicit affected test paths, including affected consumers. Use the [production migration fixture](../../../docs/dev/references/testing/database-testing.md) for SQLite changes. Exercise the real IPC, process restart, or packaged app when that is where the behavior can fail. | Assert consumer outcomes for valid and failure paths. Include an existing-data upgrade, retry, or cleanup case when the change affects it. Record which boundary each check actually reached. |
| Verify documentation or tooling | Run the owning docs, skill, or tool checks. For a workflow change, follow its instructions on a representative task or known historical case. | Confirm the instructions reach the expected result and expose a known failure or missing prerequisite. |

Mock external systems at existing boundaries when needed for repeatability. Identify the substitution and keep evidence from the real application or package path where the claim lives. Keep Electron profile and process ownership with its runtime skill. Clean up resources the verification created and check that the evidence survives cleanup.

## Leave evidence another reviewer can replay

Keep local artifacts under `.context/verification/<scenario>/`, or link evidence from the tool's existing output location. For every material claim, record:

- **Revisions and setup** — baseline, candidate, relevant environment, fixture and initial state.
- **Replay** — exact command or steps and inputs, with expected observations for each side.
- **Result** — observed outcome and supporting output, including any material side effect. Link labeled before and after media for UI fixes. For performance, include metric, unit, before and after values, delta, and raw samples when available.
- **Coverage** — which claim or AC this proves, what was blocked or remains unverified, and why. Keep local, hosted CI, and interactive results identifiable.

For PR delivery, put the result and reviewer-accessible artifact links in `Verification` per the [PR template](../../../.github/pull_request_template.md). Follow [gh-attach](../gh-attach/SKILL.md) when the PR workflow uses GitHub media attachments. Keep credentials, private inputs, and unredacted profile data out of evidence shared with reviewers.

See [Replay examples](references/replay-examples.md) for an Electron regression and a development-tool benchmark with pinned revisions.

## Replay during review

Start from the actual diff and affected callers. Open the evidence and check that the setup, revisions, observations, and claim agree. When an important result is in doubt, rerun the smallest decisive scenario in an isolated environment using the same inputs. If the run cannot be repeated, state the missing prerequisite or evidence and continue the rest of the review. Follow [gh-pr-review](../gh-pr-review/SKILL.md) for review scope, existing CI, and reporting.

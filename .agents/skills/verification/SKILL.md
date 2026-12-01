---
name: verification
description: Verify a Cherry Studio change from a reproducible scenario through evidence a reviewer can rerun. Use when reproducing a bug, validating an implementation or PR claim, checking an affected contract, capturing a user-visible fix, or measuring a performance change.
---

# Verification

Use [pstack's project-local verification workflow](https://github.com/backnotprop/pstack/blob/main/skills/create-verification-skill/SKILL.md) with Cherry Studio's existing launch, control, and capture tools. In pstack, use `/verification` as the project-local verifier and use the installed pstack skills for the linked workflows when available. Start with the [replay scenarios](references/replay-examples.md) for a working command and a checkable result.

## Plan the proof

1. Run `pnpm change:scope --base <verified-ref>`. For a PR, resolve its live base and head and confirm the checked-out revision. Record the exact baseline and candidate SHAs, or the SHA and local diff for a pre-commit run. Use the revision that exhibited the bug or provided the performance baseline. For a stack, use the relevant parent or last known bad revision and say which. Refresh the evidence affected by a head change.
2. Turn each material claim or affected acceptance criterion into a scenario with a real entry point, initial state, input, and observable outcome. For a fix, say how the same check should fail on the baseline and pass on the candidate. Include a failure or recovery case when the changed contract covers it. Trace affected callers and side effects so a nearby test or a matching proposal is not mistaken for coverage.
3. Choose the smallest check that reaches the boundary where the claim can fail. Use the repository's fixtures and normal callers. Record OS, build mode, profile, and external prerequisites when they affect the result. Reset mutable state between revisions and keep the workload and settings comparable.

## Run the scenario

For UI and runtime claims, use this loop on each revision:

1. **Launch and check readiness.** Use [Electron Instance Management](../cherry-electron-dev/references/electron-instance.md) to select the profile and confirm the PID, worktree, CDP listener, and target. Confirm the scenario's starting state in the actual window. Recheck the instance after an unexpected failure before retrying.
2. **Drive and observe.** Use Playwright/CDP through the normal entry point. Assert the postcondition and check the side effect the change promises. Save evidence before resetting state. For a repair, run the same actions again after editing and record both outcomes.
3. **Clean up.** Stop only the processes and remove only the scratch state created by this run, including after a failed attempt. Confirm the evidence is still readable afterward.

| Development task | Execution path | What to observe |
| --- | --- | --- |
| Reproduce and fix a regression | Run the same scenario on baseline and candidate through the failing boundary. Use the focused project test for a code contract, or the Electron or E2E path for an app-level failure. | Baseline fails for the reported reason, candidate passes, and any affected side effect still holds. A setup failure on the baseline is inconclusive. |
| Verify a user-visible UI fix | Use [cherry-electron-dev](../cherry-electron-dev/SKILL.md) to verify the workspace instance and drive the normal path through Playwright/CDP. Use [capture-ui](../capture-ui/SKILL.md) for the before and after. Use [cherry-regression-test](../cherry-regression-test/SKILL.md) when an existing Playwright case covers the path. | Capture the same input, window size, theme, and region. Use video for motion or action order and inspect both outputs. Check relevant state after the interaction, including persistence if claimed. |
| Measure a performance change | Use the existing workload harness when available, or drive the same scenario on each revision. For Electron, follow [Performance Debugging](../cherry-electron-dev/references/performance-debugging.md). For runner and workload options, see [On-demand scenarios](../../../scripts/e2e/ondemand/README.md). | Keep build mode, fixture, environment, and cache state comparable. Apply the benchmark protocol below. |
| Verify a shared contract, migration, or runtime boundary | Use `pnpm check --plan` to discover scope, then run the applicable project wrapper with explicit affected test paths, including affected consumers. Use the [production migration fixture](../../../docs/dev/references/testing/database-testing.md) for SQLite changes. Exercise the real IPC, process restart, or packaged app when that is where the behavior can fail. | Assert consumer outcomes for valid and failure paths. Include an existing-data upgrade, retry, or cleanup case when the change affects it. Record which boundary each check actually reached. |
| Verify documentation or tooling | Run the owning docs, skill, or tool checks. For a workflow change, follow its instructions on a representative task or known historical case. | Confirm the instructions reach the expected result and expose a known failure or missing prerequisite. |

Mock external systems at existing boundaries when needed for repeatability. Identify the substitution and keep evidence from the real application or package path where the claim lives.

### Benchmark protocol

Apply pstack's [benchmark-checklist](https://github.com/backnotprop/pstack/blob/main/skills/benchmark-checklist/SKILL.md). Confirm the timed work ran and its outputs match, record machine load, and identify the limiting operation in a separate diagnostic run. Measure the full path when claiming an end-to-end improvement. Alternate at least five measured runs per side and report median, range, and errors. Label a shorter run as a smoke check. A difference within workload variation or a run with unchecked work or errors leaves the claim inconclusive.

## Maintain a replay

When an entry point, fixture, or runner changes, use pstack's [maintenance workflow](https://github.com/backnotprop/pstack/blob/main/skills/maintain-verification-skill/SKILL.md) with this skill and its replay scenarios as the scope. Read the owners of the affected path, run the affected scenario live, and decide whether the instructions drifted, the runner cannot drive it, or the application regressed. Rerun any changed recipe before relying on it. Record concrete prerequisites for a blocked replay.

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

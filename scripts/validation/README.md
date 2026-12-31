# Validation tooling

`pnpm check --plan` explains the checks and Vitest projects selected by `plan.mjs`.
`pnpm check` executes that plan serially; `pnpm check:all` runs the full gate.
`lint` only checks lint rules, `lint:fix` applies lint fixes, and `format` formats files.

## Change selection

The default comparison is the merge base of `origin/main` and HEAD, plus staged,
unstaged, and untracked files. `--base <parent>` supports stacked branches.
`--committed --base <commit> --head <commit>` compares exact commits for CI;
renames include both old and new paths. Missing history falls back to full validation.

Ordinary Markdown under docs, agent notes, and changesets, root Markdown, source
READMEs, the generated `docs/dev/sources-index.json`, and translation-pairing `.i18n.yaml` sidecars select format and documentation checks. Runtime Markdown under resources
retains full checks. Skill files select the skill gate as well. Unknown inputs,
root configuration, workflow changes, and the planner itself select all tasks.

Source changes select their project and known consumers. Shared changes select all
projects. Renderer `.ts`, `.tsx`, and `.css` changes, including colocated tests, select
the existing UI `theme:check` command in the repository group. This runs in `basic-checks`
without selecting the UI test project or a package-test job. Renderer JSON, test setup,
and mock files outside `src/renderer/` do not add this check. UI package changes retain
their existing project and consumer tests. Source changes retain full lint and i18n scans because imports and translation
references cross file boundaries. Test-only changes omit only scanners that exclude
those paths: catalog coverage ignores `__tests__` but still reads adjacent main tests;
hardcoded detection ignores `__tests__` and `.test.ts(x)`, but not adjacent `.spec.ts(x)`.
Unused-key analysis stays selected because the renderer catalog reads test sources too.
Unclassified/configuration inputs still select all checks. The planner selects whole projects;
it does not claim that file-level affected tests cover runtime dependencies.

## Execution

`--group repository|lint|types|i18n|main|renderer|packages|platform|checks|tests` restricts an
existing plan. `--shard=N/M` forwards Vitest's built-in sharding option. `--plan --json`
prints a machine-readable plan. `--no-tests` removes Linux and native platform tests
from the plan. Test commands are one Vitest invocation with explicit
projects; compilers run serially. Local Vitest defaults to two workers, overridable
through the direct Vitest command or project wrappers' `--maxWorkers` option.

Required workspace packages, including sandbox, are prepared before typechecks and tests.
CI computes the workspace cache key before installation from the paths and contents of Git-tracked
build inputs, excluding `dist` and `node_modules`. Renaming an input invalidates the cache.
It restores cached exports or builds on a miss, then sets `VALIDATION_WORKSPACE_PREPARED=true`
so later groups reuse them in the same job. Unprepared local validation still builds them.
Do not run Electron development and Node tests concurrently in one
worktree. Use isolated worktrees and dependency installations for concurrent agents.

`VALIDATION_PLAN` lets CI execute the exact plan from its classification job.
`--github-output` emits that plan and selected job groups without installing dependencies.
Unknown tasks or groups fail before execution. Summary validation rejects failed,
cancelled, missing, or unexpectedly skipped jobs selected by the plan.

## CI

PRs compare the checked-out merge commit with its first parent, so earlier commits
remain covered. Static checks and the three required gates remain in CI.
For PRs from the same repository targeting branches outside `release/*`, run
`pnpm check --pr-tests --base origin/main` before submitting or updating the PR.
Fetch the actual target first and replace `origin/main` with the stack parent when applicable.
Use a clean checkout. Add `--plan` to preview the selection without running tests.

When at least one TS, TSX or CSS file under `src/renderer/{pages,components,hooks}/`
changes and all other paths are renderer locale catalogs or documentation (including
changesets), CI skips the affected matrix. The local command runs Vitest with
`--changed` against the merge base, including consumers outside these directories.
Report the printed revisions and test results in Verification. Resolve failures before
submission and document a manual check if no tests match. Reviewers check this
evidence because a skipped matrix cannot prove local execution.

For all other PRs selecting lint, affected Vitest tests run alongside the
static checks. Each selected PR test job uses three workers on the four-core Linux
runner, leaving one core for timer and subprocess tests. The PR diff's inserted and
deleted lines determine the matrix size.
Changes below 500 lines use one shard, changes from 500 through 1,999 lines use two,
and changes of 2,000 lines or more use three. `general-test` requires the matrix to
succeed when selected. Pushes to `main` run static checks and repository guards
for the diff from the latest successful `main` push CI under the cumulative policy
to the checked-out commit. The baseline must be an ancestor with the cumulative
marker and successful required jobs from the same attempt. First use, unavailable
history, and unverifiable baselines fall back to full static validation.
Manual CI on a development branch defaults to `scope=affected`. Set `base` to
the parent branch name for a stack (default `main`, without `origin/`). The
planner and shards use the same merge base. Missing branches and empty ranges
fail planning. Manual affected runs include hosted tests even for local PR
candidates. For example, run
`gh workflow run ci.yml --ref feature -f scope=affected -f base=parent`.
Select `scope=full` for all projects. Dispatches on `main`, tags or `release/*`,
release pushes and Nightly CI (02:17 Beijing time) always run the complete plan.
Affected jobs have a 45-minute timeout and print available cgroup memory counters on exit.
The release gate checks the exact branch
and commit. The CI plan uses Linux runners for every event.

To preview eligibility for the renderer translation fast path, run
`pnpm check --preview-locale-fast-path --base HEAD^1`. The preview prints `candidate`
only when the committed diff changes existing string values in renderer locale catalogs
without changing their keys, interpolation variables, markup tags, or nested translation
references, or touching other files. It does not alter CI selection.
Concurrency groups are isolated by event and PR number or full ref. New PR runs
replace earlier runs for that PR. New manual runs replace earlier manual runs for
the same ref. New `main` pushes can replace a pending run. The next successful
run checks the cumulative diff, including changes retained from replaced pushes.
Scheduled full validation remains independent. Pull requests targeting a parent
stack branch also run CI.

[Nightly CI Repair](../../.github/workflows/nightly-ci-repair.yml) runs after a failed
scheduled CI run on upstream `main`. Claude Agent SDK gets the failed attempt's logs
and a read-only repository token. A separate job opens a signed repair PR when
Claude reports a passing focused check and produces a patch while `main` still
matches the failed commit. Repairs to `.github/` require manual review and submission.
Repeated failures on the same commit use the same repair branch. The repair workflow
uses the repository's existing Anthropic configuration and publishing token.

`Cancel closed PR CI` requests cancellation of unfinished PR and feature-branch
manual CI after a PR closes. It reads current PR state and runs only trusted
inline API calls, without checking out PR code. Cleanup matches the head repository
and branch, considers runs created during the PR's lifetime, and stops if the PR
reopens or another PR on that head remains open. Pushes, schedules, completed runs,
reruns started after closure, and manual runs on the default or `release/v*`
branches remain untouched.

Repository, typecheck, lint and i18n groups share one dependency installation in
`basic-checks`, with separate plan conditions and step outcomes; later groups still
run after an earlier group fails. The classification job first checks workflows and
formatting with the pinned tools, without installing workspace dependencies. Failed
planning or preflight prevents heavy jobs from starting; required gates still report
the failure. Basic repository checks reuse the successful formatting preflight. When
the plan selects only formatting and documentation, basic checks install dependencies
with their lifecycle scripts and skip the root workspace export builds.

Main/preload uses two Vitest shards; selected package tests use a separate unsharded
Linux job. Neither group waits for the other. Renderer uses three Vitest shards.
Both matrices disable fail-fast so sibling shards still finish after a failure.
Together with basic checks, full CI uses seven Linux runners for the general validation
work and three lightweight classification/aggregation jobs. The sandbox matrix adds a
Linux host and two Windows hosts to full CI and remains part of the required general gate.

On macOS or Windows, run `pnpm check --all --group platform` for local native
verification. It selects `.native.test` and `.native.spec` files by host tag and
requires passing cases for the expected native contracts. It also builds and
probes the real system speech helper. The Windows probe needs no installed SAPI
voice or recognizer. The local platform command also runs sandbox tests. On Windows
it selects the sandbox contract directory.

The Linux platform leg installs Bubblewrap and checks that unprivileged user/PID/network
namespaces can be created. It enables `SANDBOX_LINUX_TESTS=1` for native CLI/RPC
coverage and runs file-permission, network-denial and diagnostic acceptance. A
missing host prerequisite fails the job. Other Linux jobs retain portable contracts
without requiring Bubblewrap.

Windows Server 2025 runs platform contracts, including every sandbox contract test, without native
sandbox execution or system-drive/Null-device preparation.

A separate `windows-11-arm` matrix leg runs the sandbox CLI, Node/Python RPC,
Windows boundary tests and CLI isolation acceptance. It installs only sandbox
dependencies, checks Windows 11 24H2+ and requires MXC's actual `base-container`
tier and a ready public probe. Missing isolation support fails the job; it never
initializes or falls back to Tier 3. This leg remains part of the required
`general-test` gate, so Server contract success does not imply native acceptance.
See the [Windows CI decision](../../.agents/notes/implemented/testing/2026-10-19-sandbox-windows-ci.md).

The required `basic-checks`, `general-test`, and `render-test` names remain stable.
On PRs and incremental dispatches, `general-test` verifies renderer results too.
The separate `render-test` job reports skipped without requesting a runner.
Main pushes and full runs keep both summaries for release and baseline consumers.
Their verifier requires classification to succeed, checks every planned job, and
accepts a skipped dependency only when the plan explicitly excludes it. The basic
gate also checks all four group outcomes in the same job, rejecting missing or
unexpectedly skipped work even if that job reports success. Schema drift,
provider generation, changeset policy, and catalog edit guards remain CI checks.

## Performance observations

The `CI Performance` workflow is disabled in repository Actions settings; its
collection scripts remain available for on-demand analysis. When enabled, the
workflow runs after CI completes and reads job/step timestamps through the GitHub
API. It checks out only the default branch, never the measured PR's code, and needs
no dependency installation. It has read-only permissions and is not a required
check; collection failures do not fail the CI gate.

The classification/preflight job declares its dependency-store cache state as
`not-used`; transient formatter downloads are not dependency-store cache hits.

The summary and 30-day JSON artifact preserve initial queue time, execution window,
total elapsed time, and the sum of job durations. The latter is runner time, not billed
minutes; the execution window includes later waits. The PR affected-test window runs from
the first test shard's start to the last shard's completion, including setup and later shard waits. Per-job created/start/end timestamps,
created-to-start scheduling waits, execution durations and P50/P90/max distributions expose
later queues. Run-to-job-creation time includes dependencies and orchestration, not isolated
dependency wait; scheduling intervals do not establish a runner-capacity cause. Without
the measured dependency graph, no critical path is inferred. Missing/inconsistent times
remain unavailable with sample counts; parallel intervals are not summed as wall time.
Wait and total elapsed metrics are omitted for reruns because timestamps can span attempts.
Existing JSON fields and baseline keys are retained. Individual step durations support
installation/cache analysis.

Baseline P50/P90 values use matching successful runs from the latest 20 successful
runs of the same CI workflow/event, before the measured run. Comparisons require the
same task/project scope hash, executed jobs, runner labels, and known cache states.
The pnpm store baseline still requires an exact hit or no store use. Workspace build
cache states (`hit`, `miss`, `not-used`) must match separately. Legacy dependency-using
jobs without a workspace cache marker are excluded from baselines. Old workflows without
scope metadata are reported without comparison. Failed/cancelled runs never become
baseline samples. The report shows sample size and applies no regression threshold.

This observes ordinary CI work without rerunning tests. Controlled repeated benchmarks
and local 1/2/4-worktree contention tests remain separate from this observer.

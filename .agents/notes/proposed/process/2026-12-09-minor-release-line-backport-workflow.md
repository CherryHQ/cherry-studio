# Agent Note: Single-active minor release line, Milestone backports, and Commitlint

Status: proposed

English | [中文](2026-12-09-minor-release-line-backport-workflow.zh.md)

## Problem

The current release workflow cuts every `release/v<major>.<minor>.<patch>` branch from the latest `main` head and automatically backports only `hotfix:` pull requests during an open draft window (see [the active release backport note](../../implemented/process/2026-11-09-active-release-backport.md) and [the release runbook](../../../../docs/dev/contrib/release-workflow.md)). Because every patch release still starts from `main`, shipping a bugfix release either drags unreleased features, refactors, and database migrations into production or requires freezing `main`.

As Cherry Studio adopts the sandboxed plugin host architecture ([sandbox plugin host foundation](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md) and [plugin module boundaries](../architecture/2026-12-02-plugin-module-boundaries.md)), patch releases must keep the host runtime and `@cherrystudio/plugin-sdk` / `@cherrystudio/protocol` contracts stable without prematurely exposing unfinalized APIs from `main`.

Lowering process friction so ordinary bugfixes can be backported introduces two new risks: semantic scope creep (diffs exceeding what the pull request description claims to fix, or extra changes introduced while resolving conflicts) and inconsistent commit subjects. The repository currently lacks automated Conventional Commits and pull-request title enforcement aligned with [AGENTS.md](../../../../AGENTS.md) before squash merges land on `main`.

When implemented, this specification supersedes the three-segment single-version target selection (`release/v<major>.<minor>.<patch>`) defined in [the active release backport note](../../implemented/process/2026-11-09-active-release-backport.md), while preserving its single-active-line invariant, `release-state` lock, and revalidation rules.

## Proposal

### 1. Single-active `release/v<major>.<minor>` branch model

- `main` remains the single default development trunk and the source of Nightly builds. Every feature, fix, hotfix, refactor, plugin, and documentation pull request targets `main`.
- Active release lines use two-segment branch names matching `^release/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$` (for example `release/v2.3`), remaining distinct from historical three-segment `release/v<x>.<y>.<z>` branches.
- Only the highest semantic `(major, minor)` release branch is active at any time. Cutting `release/v2.4` from `main` automatically retires `release/v2.3`; the repository does not maintain parallel multi-minor LTS lines.
- Code flows strictly in one direction: `PR -> main -> backport PR -> release/v<X>.<Y>`. Workflows and maintainers never merge `main` into a release branch and never merge a release branch back into `main`.

### 2. Dual-state release line (`Accumulating` vs `Releasing`)

The active release line operates in one of two states derived deterministically from comparing `package.json`'s `version` on `release/v<X>.<Y>` against published GitHub Releases, without an extra state file or repository variable:

| State | Detection condition | Backport behavior | Push CI effect |
|---|---|---|---|
| `Accumulating` | `v<package.json.version>` already has a published non-draft GitHub Release | Routine backports carry code only (never touch the four release metadata files); each source PR gets an independent `backport/v<X>.<Y>/pr-<N>` PR | Push CI keeps the line green; [Auto Release Build](../../../../.github/workflows/auto-release-build.yml) skips dispatching a build |
| `Releasing` | `v<package.json.version>` has no published GitHub Release (entered when [Pre Release](../../../../.github/workflows/prepare-release.yml) commits `chore(release): prepare v<X>.<Y>.<Z>`) | Urgent release-blocking fixes aggregate on one topic branch and update draft release notes | Exact-head push CI triggers [Auto Release Build](../../../../.github/workflows/auto-release-build.yml) and [Release](../../../../.github/workflows/release.yml); publication returns the line to `Accumulating` |

Prereleases and stabilization (`v2.3.0-rc.1 -> v2.3.0-rc.2 -> v2.3.0 -> v2.3.1`) reuse the same `release/v2.3` branch across state transitions.

### 3. `Pre Release` dual routing and structured `Post Release` sync

[Pre Release](../../../../.github/workflows/prepare-release.yml) and [the prepare-release skill](../../../../.agents/skills/prepare-release/SKILL.md) route by comparing the requested target `(major, minor)` against the active release branch:

- **New minor or major cut** (`(target.major, target.minor) > active`): runs on a frozen `main` SHA and creates `release/v<X>.<Y>`. Commit discovery sets `COLLECTION_BASE` to `git merge-base main <latest-published-tag-of-previous-line>` rather than a later `main` metadata-sync boundary (which would skip `main` commits merged before a subsequent patch sync on the previous line), excludes PRs carrying `backported/v<prev-major>.<prev-minor>`, and reconciles user-visible net changes against the two-endpoint diff `git diff --name-status <latest-published-tag> <main-head>`.
- **Same-minor patch or RC-to-GA** (`(target.major, target.minor) == active`): runs on the frozen `release/v<X>.<Y>` head, requires `Accumulating` state and at least one non-metadata commit since the last published tag, collects `v<prev-tag>..HEAD` directly on `release/v<X>.<Y>` for patches (or uses the latest published stable release tag as the baseline when graduating an RC to stable), and creates the GitHub-verified, DCO-signed `chore(release): prepare v<X>.<Y>.<Z>` commit touching only `package.json`, `electron-builder.yml`, `resources/cherry-studio/release-history.json`, and `resources/builtin-agents/cherry-assistant/product-manifest.json`.
- **Structured `Post Release` sync**: [Post Release](../../../../.github/workflows/post-release.yml) replaces `merge-base` three-way patching (which conflicts across consecutive patches `v2.3.0 -> v2.3.1 -> v2.3.2`) with deterministic structured metadata updates on `main`: update `package.json`'s `version` only when `semver.gt(published, main)`, update `electron-builder.yml` notes only when the published tag is the latest published release, upsert stable entries into `resources/cherry-studio/release-history.json` in descending semver order, and regenerate `resources/builtin-agents/cherry-assistant/product-manifest.json` via `pnpm build:builtin-knowledge`. Publication also closes the matching GitHub Milestone.

### 4. Milestone-driven backport trigger and low-friction bugfix flow

- Maintainers or triage contributors attach a GitHub Milestone belonging to the active minor line (for example `v2.3.1` for `release/v2.3`) to any qualifying bugfix PR targeting `main`, either before merge (`pull_request_target` `closed` with `merged == true`) or retroactively after merge (`pull_request_target` `milestoned` on an already-merged PR).
- Routine bugfixes during `Accumulating` state keep normal PR titles and do not require hand-written bilingual `release-note` blocks in the PR body.
- `hotfix:` and `hotfix(<kebab-case-scope>):` titles remain supported as an urgent fast-path that triggers backports even without a manual Milestone and remains enforced by the publish gate.
- Tracking labels converge per release line (`backport/v<X>.<Y>`, `backported/v<X>.<Y>`, `backport-failed/v<X>.<Y>`) inside [Backport Release Hotfixes](../../../../.github/workflows/backport-release-fixes.yml).
- During `Releasing` state (active draft freeze), only release-blocking fixes should keep the current patch Milestone; non-blocking fixes move to the next patch Milestone (such as `v2.3.2`).
- The publish gate in [Release](../../../../.github/workflows/release.yml) blocks publication if `release/v<X>.<Y>` has open PRs or if merged `main` PRs carrying the target release Milestone or `hotfix` lack `backported/v<X>.<Y>`.

### 5. Agent-created backport PRs, semantic Out-of-Scope audit, and deterministic guardrails

Following the trust boundary established in [Nightly CI Repair](../../../../.github/workflows/nightly-ci-repair.yml) and [Pre Release](../../../../.github/workflows/prepare-release.yml), every Milestone- or `hotfix:`-triggered backport PR is prepared by a read-only Agent job (`contents: read`, bounded `--max-turns` and timeout, `--json-schema` structured output, zero write tokens) inside [Backport Release Hotfixes](../../../../.github/workflows/backport-release-fixes.yml), strictly separated from the trusted control job that validates hard guardrails, creates GitHub-verified DCO commits, and opens or updates PRs and labels:

- **Deterministic hard guardrails** (fail-closed in [CI](../../../../.github/workflows/ci.yml) and backport scripts, unbypassable by Agents):
  - Reject any merge commit that pulls `main` history into `release/v<X>.<Y>`.
  - Fail `release/v*` PRs that modify `migrations/sqlite-drizzle/**` or `src/main/data/db/schemas/**` unless a maintainer applies an explicit override label and approval.
  - Reject non-release PR modifications to the four release metadata files (except `Releasing`-state release notes), `.github/workflows/**`, `scripts/release/**`, `docs/**`, and `.agents/**`.
  - Compute source-PR versus backport-PR file deltas to expose any extra files touched during manual or Agent conflict resolution.
- **Agent semantic Out-of-Scope audit** (reusing the Reviewer + independent Verifier pattern from [Claude](../../../../.github/workflows/claude.yml)):
  - Maps every logical hunk in the diff against the PR title, body, and linked issue, then runs a fresh read-only verifier checking callers, types, and tests to suppress false positives.
  - Flags unattributed changes (`drive-by-refactor`, `undocumented-behavior-change`, `unrelated-fix`, `extra-feature`, `conflict-drift`) as well as widened PR descriptions that bundle unrelated refactors or features into a patch PR.
  - Emits structured `PASS`, `WARN`, or `BLOCK` verdicts: advisory-only comments on `main` PRs, and enforced checks on `release/v*` PRs (unapproved `BLOCK` refuses to open an automated backport PR and marks `backport-out-of-scope/v<X>.<Y>`, or fails manual PR CI until out-of-scope hunks are trimmed or a maintainer applies `backport-scope-approved`).
- **Agent patch preparation, conflict adaptation, and PR authoring**:
  - Runs deterministic `scripts/release/backport-patch.js` (`git apply --3way`) first; if it detects `already-present`, marks completion cleanly; if it conflicts on an already-reviewed merged `main` PR, the read-only Agent performs minimal semantic conflict adaptation on `release/v<X>.<Y>` and runs scoped verification (`vitest`, `oxlint`, typecheck).
  - The Agent generates the backport PR title, summary, Out-of-Scope report, source-vs-backport deviation summary, and (in `Releasing` state only, when user-visible) bilingual release-note updates for `electron-builder.yml` and `release-history.json`, uploading a verified `.patch` artifact and structured plan JSON only when verified (`verified: true`).
  - The trusted control job revalidates the target branch and hard guardrails, creates the signed DCO commit, and opens or updates the backport PR (ready for review on clean `PASS`, or **Draft** on conflict adaptation or `WARN`); unverified conflicts or API failures fall back safely to `backport-failed/v<X>.<Y>` with diagnostics for manual resolution.

### 6. Commit and PR title lint (`@commitlint/cli`)

- Add `@commitlint/cli` and `@commitlint/config-conventional` to `devDependencies` with one shared `commitlint.config.mjs` (avoiding third-party `prlint` Marketplace Actions).
- Rules match [AGENTS.md](../../../../AGENTS.md): standard Conventional Commits types plus `hotfix`, `scope-case` enforced as `kebab-case`, and explicit exemptions for `Revert "..."`, `🤖 Daily Auto I18N`, merge commits, and release-automation commits.
- A lightweight `pull_request` check (`opened`, `edited`, `reopened`, `synchronize`, `permissions: contents: read`, `fetch-depth: 1`) validates PR titles safely via `env:` stdin (`printf '%s\n' "$PR_TITLE" | pnpm exec commitlint --verbose`) so fork PRs work without command-injection risk and squash-merged commits on `main` stay compliant.
- Provide `pnpm commit:lint` for local commit validation and optional PR commit checks.

### 7. Boundary with feature-level `Experimental / Beta` and plugin architecture

- Destructive or cross-cutting work (database migrations, core refactors, unfinished `@cherrystudio/plugin-sdk` or `@cherrystudio/protocol` contracts) remains on `main` until the next minor cut.
- Non-breaking, cleanly isolated features can ship behind a separate lightweight `Experimental / Beta` feature-flag registry (or future `plugins/*` enablement and maturity metadata). Implementing that feature-flag registry is outside this process Spec and will be proposed separately when needed.

### 8. Delivery sequence

Implementation proceeds in four stacked layers: (1) `@commitlint/cli` configuration and PR title lint workflow; (2) release, backport, guardrail, and structured post-release scripts with unit tests; (3) updated GitHub Actions workflows, `prepare-release` skill, and bilingual contributor documentation; and (4) read-only Agent Out-of-Scope audit and conflict-adaptation jobs.

## Alternatives considered

- **Long-lived `dev` branch with `main` as the release branch (GitFlow variant)**: rejected because moving every contributor workflow, Nightly/CI workflow, and repository default away from `main` incurs high migration cost and bidirectional merge friction.
- **Parallel multi-minor LTS `release/v<X>.<Y>` branches**: rejected because cherry-pick drift, SQLite migration conflicts, and GitHub's single-Milestone-per-PR model do not scale cleanly across concurrent patch lines.
- **Continuing three-segment `release/v<X>.<Y>.<Z>` branches cut from `main`**: rejected because patch releases cannot stay isolated from unreleased `main` features or unfinalized plugin SDK changes.
- **Third-party `kevintyj/prlint` Marketplace Action**: rejected because official `@commitlint/cli` validates PR titles via stdin in one command using the repository's own lockfile and `commitlint.config.mjs`.
- **Static path rules without an Agent semantic Out-of-Scope audit**: rejected because path rules cannot detect drive-by refactors or undocumented behavior changes inside normal source directories.
- **Granting Agents direct branch push or merge permissions**: rejected to preserve the repository's read-only Agent and trusted control-plane security boundary.

## Acceptance criteria

- AC1 — `Pre Release` cuts a two-segment `release/v<X>.<Y>` branch from `main` for minor/major targets using `merge-base` commit discovery with backport deduplication and endpoint diff reconciliation, and prepares patch or RC-to-GA versions directly on the active `release/v<X>.<Y>` branch in `Accumulating` state without pulling later `main` commits. (verification: unit tests and release-script fixtures; owner: release scripts)
- AC2 — `auto-release-build.yml` and `release.yml` decouple the branch name (`release/v<X>.<Y>`) from the release tag (`v<X>.<Y>.<Z>` derived from `package.json`), skipping builds in `Accumulating` state and dispatching exact-head builds only in `Releasing` state. (verification: workflow contract tests and `validate-release-state` unit tests; owner: release workflows)
- AC3 — Attaching an active-minor Milestone to a merging or already-merged `main` PR (or merging a `hotfix:` PR) reuses `backport-release-fixes.yml` to prepare a code-only backport PR in `Accumulating` state and aggregate metadata-updating fixes in `Releasing` state, tracked via `backport/v<X>.<Y>`, `backported/v<X>.<Y>`, and `backport-failed/v<X>.<Y>` labels. (verification: backport target and patch unit tests plus workflow fixtures; owner: backport automation)
- AC4 — `Post Release` synchronizes the four release metadata files across consecutive patch releases (`vX.Y.0 -> vX.Y.1 -> vX.Y.2`) back to `main` via structured updates and regenerated `product-manifest.json` without three-way patch conflicts, and closes the published Milestone. (verification: multi-patch metadata sync unit tests; owner: release scripts)
- AC5 — Deterministic guardrails reject `main` merges, `migrations/sqlite-drizzle/**` or `src/main/data/db/schemas/**` changes, and unauthorized release-metadata or control-plane edits on `release/v*` PRs unless an explicit maintainer override is present. (verification: guardrail unit tests and `release/v*` CI checks; owner: release guardrails)
- AC6 — A read-only Agent job prepares every backport PR by running a semantic Out-of-Scope audit (diff-to-PR-description alignment and source-vs-backport drift with an independent verifier pass) and handing off a structured verdict (`PASS`/`WARN`/`BLOCK`) and PR summary, blocking unapproved `BLOCK` findings (`backport-out-of-scope/v<X>.<Y>`) and failing unapproved `release/v*` PR checks without holding repository write tokens. (verification: schema and fixture tests plus authorized PR audit runs; owner: Agent CI workflows)
- AC7 — On deterministic `git apply --3way` success or verified Agent conflict adaptation (after scoped checks), the read-only Agent uploads a `.patch` artifact and deviation summary so the trusted control job opens or updates the backport PR with a signed DCO commit (Draft when conflict-adapted or `WARN`), falling back to `backport-failed/v<X>.<Y>` when unverified or on API failure. (verification: conflict-fixture tests and authorized workflow runs; owner: backport automation)
- AC8 — `@commitlint/cli` with a shared `commitlint.config.mjs` validates PR titles safely via `env:` stdin on `pull_request` (covering fork PRs, `hotfix` type, `kebab-case` scope, and bot/revert exemptions) and provides local commit linting, while `branching-strategy.md`, `release-workflow.md`, and the `prepare-release` skill reflect shipped behavior. (verification: commitlint unit tests, CI workflow checks, and docs gate; owner: CI and docs)

## Risks

If a minor release line stays active for too long, divergence from `main` increases backport conflict rates; keeping a regular 2–4 week minor release cadence bounds this drift. Agent semantic audits and conflict adaptation can produce false positives or encounter API outages; pairing the auditor with an independent verifier, an explicit `backport-scope-approved` override, and fail-closed fallback to manual backport prevents deadlocking releases while deterministic guardrails keep hard invariants intact. Running backport and conflict Agents only on already-reviewed, merged `main` PRs inside `contents: read` jobs without write tokens bounds prompt-injection exposure. During cutover, strict two-segment regex matching keeps historical three-segment `release/v<X>.<Y>.<Z>` branches isolated. Finally, manual squash-title edits in the GitHub UI could diverge from the checked PR title unless GitHub's default squash title remains set to the PR title and reviewers verify it before merging.

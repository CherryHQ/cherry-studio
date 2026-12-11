---
description: Branch model for contributions, pull request guidelines, and version tag management targeting main
---

# 🌿 Branching Strategy

Cherry Studio implements a structured branching strategy to maintain code quality and streamline the development process.

> **Current model.** `main` is the default branch for all active development — submit features, refactors, optimizations, and fixes here.

## Main Branches

- `main`: Main development branch

  - Contains the latest development code
  - Direct commits are not allowed - changes must come through pull requests
  - Code may contain features in development and might not be fully stable

- `release/*`: Release lines
  - Two-segment branches (`release/v<major>.<minor>`, e.g. `release/v2.3`) created from `main` by **Pre Release** when starting a minor or major line; only the highest semantic minor line is active at any time
  - Reused across prereleases, the `.0` release, and subsequent `.1` / `.2` patch releases (`Accumulating` vs `Releasing` states)
  - Only accepts reviewed backports (Milestone-driven bugfixes or `hotfix:` urgent fixes) and release metadata updates; database migrations, breaking SDK changes, and docs continue through `main`
  - Thoroughly tested before production deployment

For details about the `testplan` branch used in the Test Plan, please refer to the [Test Plan](./test-plan.md).

## Contributing Branches

When contributing to Cherry Studio, please follow these guidelines:

1. **Feature Branches:**

   - Create from `main` branch
   - Naming format: `feature/issue-number-brief-description`
   - Submit PR back to `main`

2. **Bug Fix Branches:**

   - Create from `main` branch
   - Naming format: `fix/issue-number-brief-description`
   - Submit PR back to `main`

3. **Documentation Branches:**

   - Create from `main` branch
   - Naming format: `docs/brief-description`
   - Submit PR back to `main`

4. **Hotfix Branches:**

   - Create from `main` branch
   - Naming format: `hotfix/issue-number-brief-description`
   - Use a `hotfix: <description>` or `hotfix(<kebab-case-scope>): <description>` PR title
   - CI synchronizes the required `hotfix` label from the exact title grammar; for a user-facing fix, put exactly one release-note line in English and Chinese inside the PR template's `release-note` fence, otherwise use `NONE`
   - Submit PR back to `main`

5. **Release Lines:**
   - Created only by **Pre Release** when cutting a new minor/major line from `main`, and reused for subsequent patch/RC-to-GA releases on that minor line
   - Naming format: `release/v<major>.<minor>` (e.g., `release/v2.3`); only the highest semantic minor line is active
   - Only accepts reviewed backports (via active-minor Milestones or `hotfix:` PRs) and release metadata updates; database migrations and documentation continue through `main`
   - Build and tag releases from this branch, never from `main`
   - Pull requests targeting `main` and `release/v*` must pass **PR Title Lint** (`@commitlint/cli` with `commitlint.config.mjs`, Conventional Commits + `kebab-case` scope, including `hotfix`)
   - Merged `main` PRs carrying an active-minor Milestone (assigned before or after merge) or a `hotfix:` title trigger `backport-release-fixes.yml`, which opens clean backports deterministically and invokes a read-only Agent only when `git apply --3way` conflicts (opening a Draft backport PR after scoped verification)
   - Merge backport PRs only after CI (`release-guardrails` and tests) and PR review (including semantic Out-of-Scope alignment via `/gh-pr-review`) pass; in `Releasing` state, push CI automatically rebuilds the draft release
   - Resolve any automatically reported backport or guardrail failure without merging `main` into the release branch
   - Publishing the GitHub Release closes the matching Milestone, returns the release line to `Accumulating` state, and opens a structured metadata-only sync PR on `main`
   - Follow the [Release Workflow Operations](./release-workflow.md) runbook to prepare, build, backport, publish, and synchronize a release

## Workflow Diagram

![](https://github.com/user-attachments/assets/61db64a2-fab1-4a16-8253-0c64c9df1a63)

## Pull Request Guidelines

- Active development (features, refactors, optimizations, and fixes) goes to `main`
- Ensure your branch is up to date with the latest `main` changes before submitting
- Include relevant issue numbers in your PR description
- Make sure all tests pass and code meets our quality standards
- Add before/after screenshots if you add a new feature or modify a UI component

## Version Tag Management

- Major releases: v1.0.0, v2.0.0, etc.
- Feature releases: v1.1.0, v1.2.0, etc.
- Patch releases: v1.0.1, v1.0.2, etc.
- Fixes merged while a draft is active keep that draft's existing version tag. After publication, ship another fix under the next greater semantic version, normally the next patch (for example, `v1.0.2` after `v1.0.1`); do not create a separate `v1.0.1-hotfix` tag.

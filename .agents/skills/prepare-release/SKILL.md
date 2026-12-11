---
name: prepare-release
description: Prepare a new release by collecting commits, generating bilingual release notes, updating version files, and creating a release branch. Use when asked to prepare/create a release, bump version, or run `/prepare-release`.
---

# Prepare Release

Automate the Cherry Studio release workflow: collect changes → generate bilingual release notes → update files → create release branch → trigger CI/CD.

## Arguments

Parse the version intent from the user's message. Accept any of these forms:
- Bump type keyword: `patch`, `minor`, `major`
- Exact version: strict `x.y.z` or `x.y.z-<prerelease>` without build metadata (e.g. `1.8.0`, `1.8.0-beta.1`, `1.8.0-rc.1`)
- Natural language: "prepare a beta release", "bump to 1.8.0-rc.2", etc.

Defaults to `patch` if no version is specified. Always echo the resolved target version back to the user before proceeding with any file edits.

- `--dry-run`: Preview only, do not create a release branch.

## Workflow

### Step 1: Determine Version

1. For an interactive local run, fetch `origin/main`, active `release/v*` refs, and all tags, then verify a clean checkout and resolve the target route (`cut-minor` from `main` or `advance-line` from the active `release/v<major>.<minor>` line in `Accumulating` state):
   ```bash
   git fetch origin refs/heads/main:refs/remotes/origin/main 'refs/heads/release/v*:refs/remotes/origin/release/v*' --tags
   test -z "$(git status --porcelain)"
   ```
   - Use `scripts/release/release-line.js` (`selectActiveReleaseLine`, `resolvePreparationRoute`) to determine whether the requested version cuts a new `release/v<major>.<minor>` line from `main` (`cut-minor`) or advances the active `release/v<major>.<minor>` line (`advance-line`).
   - Stop before editing files if the checkout is dirty, out of date with the selected source branch head (`origin/main` for `cut-minor`, `origin/release/v<X>.<Y>` for `advance-line`), or if an `advance-line` branch is still in `Releasing` state.
   In GitHub Actions, use the workflow's resolved route, source SHA, baseline tag, and collection base without repeating these checks.
2. Read the current version from `package.json`. Use it for version increments even if that release has since been withdrawn; never reuse the withdrawn version.
3. Select the latest published, non-draft GitHub Release whose tag is strict `v<semver>` as the release-note baseline. Non-semver preview releases and drafts are never a baseline:
   ```bash
   gh release list --limit 1000 --json isDraft,publishedAt,tagName --jq '[.[] | select(.isDraft == false and (.tagName | test("^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$")))] | sort_by(.publishedAt) | last | .tagName // empty'
   ```
   Stop if no published baseline exists or its Git tag is missing (`git rev-parse --verify refs/tags/{baseline-tag}`). Compare its version with the current package version using `semver`: if main is behind, stop and require the latest Post Release metadata PR to be merged. If main is ahead, allow preparation using the published baseline for release notes and the package version for version increments. For example, after withdrawing 2.1.1, main at 2.1.1 with a published baseline of 2.1.0 prepares 2.1.2 and includes changes since 2.1.0.
   In GitHub Actions, use the workflow-provided baseline tag and collection base without repeating these checks.
4. Compute the new version based on the argument:
   - `patch` / `minor` / `major`: bump from the current version.
   - An exact version must match `^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$` and pass `semver.valid`; build metadata such as `+build.1` is not accepted.
   - In both cases, require the result to be strictly greater than the current version according to semver precedence. Reject equal versions and downgrades.

### Step 2: Collect Commits

1. Determine the release-note collection base from the resolved route and published baseline selected in Step 1, not from the package version:
   - For `advance-line` (patch or RC-to-GA on `release/v<X>.<Y>`): use the baseline tag directly on `release/v<X>.<Y>` (`v<prev-patch>..HEAD`, or latest published stable tag when graduating RC to stable).
   - For `cut-minor` when the baseline tag is an ancestor of `HEAD`: use the tag.
   - For `cut-minor` when the baseline tag lives on the previous minor `release/v<prev-major>.<prev-minor>` line: use `git merge-base HEAD <baseline-tag>` and exclude PRs carrying `backported/<previous-line>` (already shipped on the previous minor line).
   - Otherwise (legacy single-version tags): use the latest commit whose full message contains `release-metadata-boundary: <baseline-tag>` (or legacy exact subject `chore(release): sync <baseline-tag> metadata` with optional ` (#<PR-number>)` suffix). Stop with an error if missing.
2. List all commits since that base:
   ```bash
   git log <collection-base>..HEAD --format="%H %s" --no-merges
   ```
3. For each commit, get the full body:
   ```bash
   git log <hash> -1 --format="%B"
   ```
4. Extract the content inside `` ```release-note `` code blocks from each commit body.
5. Extract the conventional commit type from the title (`feat`, `fix`, `refactor`, `perf`, `docs`, etc.).
6. **Skip** these commits as standalone release-note candidates, but still inspect their effects when reconciling candidates with the final code in Step 3:
   - Titles starting with `🤖 Daily Auto I18N`
   - Titles starting with `Merge`
   - Titles starting with `chore(deps)`
   - Titles starting with `chore: release`
   - Titles starting with `chore(release)`
   - Commits where the release-note block says `NONE`

### Step 3: Generate Bilingual Release Notes

Generate release notes in **both English and Chinese** from the final user-visible changes relative to the published baseline. Commit titles and `release-note` blocks are candidate descriptions, not proof that a change will ship.

**Reconcile net changes before drafting:**

1. Inspect `git diff --name-status <baseline-tag> <release-head>`, then read the relevant patches and code at both endpoints. `<release-head>` is the source `HEAD` before release preparation (the frozen dispatch SHA in CI). Compare the two endpoint trees, not a three-dot merge-base diff. The collection base is only for discovering commits; when it differs from the published tag, also inspect user-visible differences missing from that commit range.
2. Group candidates by user-visible behavior and trace related patches in chronological order, including commits excluded in Step 2. Detect explicit reverts, manual undoing, replacements, partial reversals, and reintroductions from the code; do not rely on commit wording or matching hashes alone.
3. Omit a change introduced and fully undone during this cycle, including fixes that only addressed that temporary change. For partial reversals, replacements, or reintroductions, describe only the final outcome that differs from the published baseline, once per distinct user-visible change.
4. If a reversal removes or changes behavior that already existed in the published baseline, describe the resulting user-visible removal or restoration. Do not discard all revert commits indiscriminately. An implementation rewrite that preserves the same user-visible behavior does not by itself justify a release-note entry.
5. Verify each proposed item against the endpoint diff and final code, and ensure the English and Chinese versions describe the same outcome. If the claimed effect cannot be substantiated, omit it and report the uncertainty in the preparation summary rather than inventing a release-note claim.

**Recommended format:**

```
<!--LANG:en-->
Cherry Studio {version} - {Brief English Title}

✨ New Features
- [Component] Description

🐛 Bug Fixes
- [Component] Description

💄 Improvements
- [Component] Description

⚡ Performance
- [Component] Description

<!--LANG:zh-CN-->
Cherry Studio {version} - {简短中文标题}

✨ 新功能
- [组件] 描述

🐛 问题修复
- [组件] 描述

💄 改进
- [组件] 描述

⚡ 性能优化
- [组件] 描述
<!--LANG:END-->
```

The language markers are the machine-readable contract: include each marker once, keep them in order, and provide non-empty English and Chinese sections. Titles and surrounding explanatory text are presentation choices, not validation requirements.

**Rules:**
- Only include categories that have entries (omit empty categories).
- Each distinct surviving user-visible change appears once in the appropriate category; combine related commits and omit canceled or superseded claims.
- Prefer wording from the `release-note` field, or otherwise the commit title, only when it matches the verified final outcome.
- Component tags should be short: `[Chat]`, `[Models]`, `[Agent]`, `[MCP]`, `[Settings]`, `[Data]`, `[Build]`, etc.
- Chinese translations should be natural, not machine-literal.
- Do NOT include commit hashes or PR numbers.
- Read the **existing** release notes in `electron-builder.yml` as a style reference before writing.

**IMPORTANT: User-Focused Content Only**

Release notes are for **end users**, not developers. Exclude anything users don't care about:

- **EXCLUDE** internal refactoring, code cleanup, or architecture changes
- **EXCLUDE** CI/CD, build tooling, or test infrastructure changes
- **EXCLUDE** dependency updates (unless they add user-visible features)
- **EXCLUDE** documentation updates
- **EXCLUDE** developer experience improvements
- **EXCLUDE** technical debt fixes with no user-visible impact
- **EXCLUDE** overly technical descriptions (e.g., "fix race condition in Redux middleware")

**INCLUDE** only changes that users will notice:
- New features they can use
- Bug fixes that affected their workflow
- UI/UX improvements they can see
- Performance improvements they can feel
- Security fixes (simplified, without implementation details)

**Keep descriptions simple and non-technical:**
- ❌ "Fix streaming race condition causing partial tool response status in Redux state"
- ✅ "Fix tool status not stopping when aborting"
- ❌ "Auto-convert reasoning_effort to reasoningEffort for OpenAI-compatible providers"
- ✅ "Fix deep thinking mode not working with some providers"

### Step 4: Update Files

1. **`package.json`**: Update the `"version"` field to the new version.
2. **`electron-builder.yml`**: Replace the content under `releaseInfo.releaseNotes: |` with the generated notes. Preserve the 4-space YAML indentation for the block scalar content.
3. **`resources/cherry-studio/release-history.json`**: Never edit by hand; the notes must match `electron-builder.yml` byte for byte. Run `node scripts/release/sync-release-history.js --target-version {version}`, which prepends (or replaces) the entry for a stable release and leaves the file untouched for a prerelease. In GitHub Actions, the workflow runs this itself after the Claude step.
4. **Validate source metadata**: For an interactive local run, run `node scripts/release/validate-prepared-release.js --target-version {version}` before generating the product manifest, and stop if it rejects the changed paths, version ordering, bilingual sections, or stable history. In GitHub Actions, leave validation to the workflow step that runs after Claude.
5. **Built-in knowledge**: For an interactive local run, run `pnpm build:builtin-knowledge` after validation. This refreshes `resources/builtin-agents/cherry-assistant/product-manifest.json` with the new package version. Never edit the generated manifest by hand. In GitHub Actions, do not run the generator: the workflow runs the same validator first, then runs the trusted generator itself.

### Step 5: Present for Review

Show the user:
- The new version number.
- The full generated release notes.
- A summary of which files were modified.

If `--dry-run` was specified, stop here.

Otherwise, ask the user to confirm before proceeding to Step 6.

### Step 6: Create Release Branch

1. For an interactive local run, repeat Step 1 validation immediately before creating or advancing the two-segment `release/v<X>.<Y>` branch, reading the original package version from `HEAD:package.json`. Require the published baseline to still match the one used to collect release notes; otherwise regenerate the notes before proceeding. Verify `git status --short` lists only the four allowed release metadata files, then create (for `cut-minor`) or advance (for `advance-line`) `release/v<X>.<Y>` with a signed, DCO-compliant release commit (`chore(release): prepare v{version}`).
2. In GitHub Actions, stop after updating `package.json` and `electron-builder.yml`. Temporary helper files and local Git operations are allowed; the workflow extracts those two file changes, restores the frozen source SHA, and discards everything else. It then derives the release history, validates, generates the product manifest, creates or advances `release/v<X>.<Y>`, and uses GitHub's API to create and verify the signed, DCO-compliant commit. Never push from the Claude step.
3. Report the release branch and next steps. Do not create a PR yet: the release must be built and published from this branch first.

## CI Trigger Chain

- Wait for the **CI** push run on the `release/v<X>.<Y>` commit to succeed. **`auto-release-build.yml`** checks that `package.json` on that exact live branch head records an unpublished version (`Releasing` state) and dispatches **`release.yml`** with `all`, `tag`, `branch`, and `expected_sha`; it builds macOS, Windows, and Linux and creates or updates the draft GitHub Release. When `package.json` matches an already-published version (`Accumulating` state), **`auto-release-build.yml`** skips building.
- While a single active `release/v<X>.<Y>` line exists, **`backport-release-fixes.yml`** triggers on merged `main` PRs carrying a matching minor Milestone (at merge time or retroactively) or a `hotfix:` / `hotfix(<scope>):` title. A read-only Agent job runs a semantic Out-of-Scope audit and deterministic apply or conflict adaptation, and a trusted control job validates deterministic guardrails and opens the backport PR (per-PR in `Accumulating` state; aggregated with bilingual release notes in `Releasing` state).
- Review the backport PR, wait for its CI (including deterministic `release-guardrails`), and merge it. In `Releasing` state, successful push CI on the updated release head automatically triggers the exact-head all-platform draft rebuild.
- A successful exact-head all-platform build starts **`publish-release.yml`**. Approve the `release` Environment deployment after inspecting the draft. Publication acquires `release-state`, revalidates the approved run, release branch, tag, draft, artifacts, open PRs, pending hotfixes, and pending Milestone backports, and publishes only if they still agree, returning `release/v<X>.<Y>` to `Accumulating` state. Publication triggers **`post-release.yml`**, which applies structured metadata updates to `main`, creates a `release-sync/v{version}` metadata-only PR, and closes the matching Milestone.
- The metadata PR synchronizes only `package.json`, `electron-builder.yml`, release history, and the generated product manifest. It triggers **`ci.yml`**; merge it only after CI passes.
- When squash-merging the metadata PR, set the commit title to exactly `chore(release): sync v{version} metadata` with only GitHub's optional PR-number suffix, and keep `release-metadata-boundary: v{version}` on its own line in the squash commit body so the next release can find the boundary reliably.

## Constraints

- Always read `electron-builder.yml` before modifying it to understand the current format.
- Never retain changes outside `package.json`, `electron-builder.yml`, `resources/cherry-studio/release-history.json`, and the generated `resources/builtin-agents/cherry-assistant/product-manifest.json`.
- Never push directly to `main`.
- Never create the release metadata PR before the GitHub Release is published; `post-release.yml` owns that step.
- Always show the generated release notes to the user before creating the release branch (unless running in CI with no interactive user).

# Agent Note: Revalidate the current Git branch after an external checkout

Status: implemented

English | [中文](2026-12-19-git-branch-menu-current.zh.md)

## Problem

Reopening the Git branch menu inside its 5-second freshness window still marked the branch that had been current when the cache was written, even though the working tree had moved to another branch with an external `git checkout`. A menu that stayed open never revalidated at all (#28792).

## Decision

The reference cache always reports `shouldRevalidate`, and `readList` probes the O(1) HEAD before reusing a fresh list snapshot. An unchanged HEAD reuses the cached scan, so no extra `for-each-ref` runs and the warm path stays intact; a changed HEAD clears the snapshot and runs exactly one rescan that marks the real HEAD as `Current`. `BranchList` revalidates the HEAD every 2.5 seconds while the menu is open and on `focus`/`visibilitychange`, calling `mutate()` only when HEAD actually changed, and background revalidation no longer flashes the loading row. `pinActiveRef` defaults to `true`, and the branch pill plus the worktree base picker opt out so the row they pin follows the real HEAD instead of the HEAD captured when the popover opened.

## Alternatives considered

- Dropping the freshness window so every reopen rescans: that costs a full ref scan per open and undoes the preload reuse introduced for #28508.
- Watching `.git/HEAD` with a filesystem watcher: correct, but it adds a watcher per workspace for state that a cheap `git rev-parse --verify HEAD` already answers.
- Revalidating only when the menu opens: fixes the reopen case but leaves a menu that stays open stale, which is the second reported case.

## Consequences

An open menu polls HEAD every 2.5 seconds. With an unchanged HEAD the cached list is reused, so the #28508 warm path behaves as before. A background revalidation no longer replaces the rows with a loading state, so the menu does not flicker while it is open.

## Verification

- Regression — `plugins/vcs/src/server/__tests__/gitRefReader.test.ts`: a HEAD change inside the freshness window marks the new branch `Current`, while an unchanged HEAD reuses the cached scan without an extra `for-each-ref`.
- Regression — `plugins/vcs/src/ui/__tests__/GitBranchStatusPill.test.tsx`: the pill follows HEAD changes while the popover stays open and no longer pins the branch captured at open time.
- Regression — `tests/e2e/smoke/gitBranchMenuCurrent.test.ts`: the pre-fix build fails with `mainCurrent` after an external checkout, and this build passes both on reopen inside the window and with the menu kept open.

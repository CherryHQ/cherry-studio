# Agent Note: Keep Git picker reads independent of branch switching

Status: implemented

English | [中文](2026-12-17-git-ref-picker-preload.zh.md)

## Problem

An empty agent session waited for worktree metadata before showing the branch. Opening the picker repeated repository discovery and scanned every ref. The popover first measured an empty list, then changed size and sometimes flipped above the trigger.

## Decision

The VCS server checks the checkout and reads `HEAD` in parallel. When a picker is available, it starts a local ref scan using that checkout and returns the branch without waiting for the scan. The read-only label skips the scan. Opening the picker joins a pending read or uses the matching snapshot. The UI positions the populated menu above the button and owns only the current interaction.

Keep snapshots for the four most recently used workspace paths in `ctx.memoryCache`. A new session can show the previous branch while it refreshes. Once a list is five seconds old, reopening the picker shows any cached rows immediately and refreshes the list in the background. Reading the list updates its eviction order without extending its freshness.

After a checkout through either the picker or the VCS provider, drop all picker entries because different paths can share a checkout or linked worktrees. Late completions can update only their original entries.

## Alternatives considered

- Waiting for the list before showing the branch puts the full scan on the path to the first label.
- A renderer cache would have to track plugin disposal, cache clearing and checkouts initiated by other consumers.
- The host checks expiry on access. A one-minute idle timeout left rows in memory until the next read, then discarded them just when the picker needed them.

## Consequences

Each active picker may start a local scan even if it stays closed. Only opening it transfers the rows. A snapshot can briefly predate an external checkout. Selection checks the current worktree in Git before skipping a switch or prompting for dirty changes. Search requests with a partial list still query Git.

## Verification

- Regression — `pnpm test:plugins plugins/vcs/src/server/__tests__/gitRefReader.test.ts plugins/vcs/src/server/__tests__/refs.test.ts` covers shared reads, clearing, retries, checkout isolation and live switch checks.
- Regression — `pnpm test:plugins plugins/vcs/src/ui/__tests__/GitBranchStatusPill.test.tsx plugins/vcs/src/ui/__tests__/GitRefPickerPopover.test.tsx` covers workspace changes, explicit base refs, cancellation and partial-list search.

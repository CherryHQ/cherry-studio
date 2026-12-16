# Agent Note: Converge agent-session fork cleanup

Status: implemented

English | [中文](2026-12-12-agent-session-fork-cleanup-convergence.zh.md)

## Problem

Fork and edit-and-resend operations publish a resource manifest under `feature.agents.forks` and record each published artifact's `dev:ino` identity there. The manifest is kept after a successful publish so that later recovery can reclaim the files. Every session deletion calls `AgentSessionForkOperations.recover()`, which scans all manifests, so recovery is a shared path rather than a per-session one.

Cleanup could not converge. `cleanupOwned` threw `Fork file ownership changed` on the first published artifact whose recorded identity no longer matched the file on disk, which aborted the whole cleanup cycle before anything else was reclaimed, so the manifest stayed. `recoverOnce` swallowed that error into a single `Fork cleanup remains pending` warning and left the manifest in place, so the next deletion of any session retried the same unresolvable cleanup and logged the same warning again. Unprovable workspace and staging-directory identities, artifacts replaced by a symlink, and a published target whose parent directory had been replaced by a regular file (`lstat` reports `ENOTDIR`, which was not treated as absence) all took the same permanent-retry path.

The same deletion path could also overwrite the user's choice in the window: with History showing `A, D, B, C`, archiving `A` and `B` from `A`, going back from History and selecting the surviving `B` in the sidebar, a partial failure (for example `B` busy) still let the unmounted History callback select `D`, because `B` was still marked pending while the batch was settling. The renderer also kept reading a session's message projection while its deletion was in flight.

## Decision

Recovery now classifies before it acts, and persists the conclusion before reporting it. For each published artifact it proves the target identity first; artifacts whose ownership is proven are deleted, artifacts whose ownership cannot be proven are dropped from the manifest's pending cleanup list, and the manifest is written before a single `Fork published artifacts retained because ownership could not be proven` warning is logged. The same terminal-retention treatment applies to an unprovable workspace or staging directory, with different journal outcomes: an unprovable workspace persists `workspaceDisposition = 'retained'` and warns once, while an unprovable staging directory keeps the manifest only when native preparations exist (`nativeDisposition = 'retained'`), is otherwise removed from the journal, and warns once afterwards. `isMissing` treats `ENOENT` and `ENOTDIR` as path absence for a published artifact's target lookup, so a target whose parent path became a regular file converges instead of retrying; transient I/O errors (`EBUSY`, `EPERM`, `EACCES`, `EIO`) still fail the cycle and retry later, and the workspace and staging-directory identity checks still fail the cycle on any error.

Ownership is not weakened: an artifact whose identity cannot be proven is never deleted as if it were ours, and the path-escape guards still throw.

In the renderer, bulk delete holds the affected ids in a shared pending store. While a batch is settling, `AgentPage` suppresses the message projection for the pending session and keeps the tab label, and the deferred neighbour selection only advances when the current selection was archived by that same batch; a session the user selected from the sidebar survives a partial failure.

## Alternatives considered

- Re-check the target identity immediately before `rm`. That narrows the window between the proof and the delete, but POSIX `lstat` plus `rm` is not atomic, so it cannot close it; the cost would be extra stat/symlink/missing/retry branches and a race test for a window that requires several independent conditions at once.
- Delete the artifact anyway when its identity changed. Rejected: it would delete a file that is not provably ours.
- Set the visible session to `null` for the whole pending window (shipped, with a known cost). The alternative was to gate only the message projection and keep passing the session snapshot to the workspace pane, but that reaches `AgentChat.tsx` and `AgentRightPane.tsx` and adds production files and an empty-conversation edge case for a failure path whose state is fully recoverable.

## Consequences

An artifact whose ownership cannot be proven is dropped from its manifest's cleanup list after one warning, and the target file is left on disk for manual investigation instead of being retried on every later deletion. While a bulk delete is settling, the conversation center shows an empty placeholder and reuses the session's tab title and icon; if the archive fails for the pending session and the right pane had open workspace file tabs, those tabs and the file selection are cleared and must be reopened — no conversation data is lost. Sessions whose artifact ownership is intact keep the existing fork, edit-and-resend and cleanup behaviour.

## Verification

Recorded on macOS arm64 against `759ecb4e0b`; the two new regression groups fail before the production change and pass after it.

- Regression — `pnpm test:main src/main/ai/agentSession/fork/__tests__/publication.test.ts` — 31 passed.
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t 'AgentSessionForkOperations recovery'` — 6 passed, 246 skipped.
- Regression — `pnpm test:renderer src/renderer/pages/agents/__tests__/AgentBulkDeleteProjection.test.tsx src/renderer/components/history/__tests__/HistoryRecordsView.agent.test.tsx` — 55 passed.
- Regression — `pnpm exec oxfmt --check` and `pnpm exec oxlint --deny-warnings` over the eight changed files — exit 0.
- Regression — `pnpm typecheck:node` and `pnpm typecheck:web` — exit 0.

Not verified: live Electron interaction, Windows and Linux filesystem behaviour, and the retained-artifact manual cleanup flow.

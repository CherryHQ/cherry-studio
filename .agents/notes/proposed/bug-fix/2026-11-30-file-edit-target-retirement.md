# Agent Note: Retire invalidated file-edit targets

Status: proposed

English | [中文](2026-11-30-file-edit-target-retirement.zh.md)

## Problem

A Notes rename, move, or deletion can commit while the editor is still attached to the old path. Re-reading that path during `finish()` made a successful operation look like a load failure ([#25765](https://github.com/CherryHQ/cherry-studio/issues/25765)). [#25881](https://github.com/CherryHQ/cherry-studio/pull/25881) skips that read using a session-wide flag, then unseals the old binding. A retained draft can inherit the same flag and reopen without checking its target. [#25902](https://github.com/CherryHQ/cherry-studio/pull/25902) reinstates the asynchronous check, but the editor gets a writable binding before the check settles.

The [independent editing lifecycle](../architecture/2026-10-23-independent-file-edit-lifecycle.md) gives bindings, drafts, and Main leases separate responsibilities. The [unblocked-write decision](../../implemented/bug-fix/2026-10-25-file-edit-unblocked-writes.md) already requires an unavailable original target to leave the draft recoverable by copy or discard. This proposal makes that contract explicit at mutation settlement and reacquisition.

## Proposal

| Owner | Lifecycle |
| --- | --- |
| Window file-edit manager | Owns the draft by `sessionId` and the reusable lookup by owner and locator. When a target is retired, remove the session from reusable lookup. Keep dirty content in recovery, accessible by its original `sessionId`. |
| Editor binding | Can accept edits or save commands after its current acquisition has a verified target. Preparation suspends commands. Retirement invalidates the binding generation immediately. |
| Main file-edit lease | Owns filesystem target and baseline checks. The manager releases observation and closes a retired lease after accepted work settles. The existing conditional write remains the final write check. |

Keep the window-scoped mutation barrier. During preparation, pause new acquisitions, suspend editor and recovery commands that change state or issue I/O, and drain accepted writes. Keep the existing distinction between sessions already parked with a save failure or conflict and failures first discovered while flushing for preparation. Only the latter abort the mutation. Displaced recovery drafts have no pending file write and do not take part in later flushes.

The caller reports the final filesystem outcome once to the idempotent `finish()`. A successful rename, move, or deletion provides the displaced source path or directory. Before releasing the barrier, retire matching sessions, including already detached drafts. Invalidate their outstanding read generations and cease observation. Do not publish a load error for a target displaced by this known operation. Notes opens the returned destination as a new target, or clears the selection after deletion.

If the operation fails or metadata rollback leaves the result uncertain, use the existing target validation to settle affected sessions before making them writable again. A verified original target can resume. A missing or retargeted target retires. A transient validation failure leaves the target unverified and blocks edits and saving until a successful check. Other unaffected sessions resume after settlement. The caller continues to report the operation or rollback error through its normal UI.

On ordinary reacquisition, a retained draft may be shown read-only while its target is checked. The manager must only grant write eligibility after an actual read for the current acquisition and generation, after previously accepted writes settle. Reuse the current content and conflict rules. An unchanged baseline keeps the draft. A changed baseline keeps the draft and enters the existing conflict flow. A missing or retargeted target leaves the draft in recovery. Delayed observer events, reads, or callbacks from an older generation cannot publish readiness, renew a retired lease, or replace newer draft content.

Check eligibility in the manager for edit callbacks, autosave, manual saves, detach-time saves, and recovery retries. Retired drafts keep the existing copy and confirmed discard actions. Opening a new file at the retired locator creates a new session, even when it has identical contents. The retired draft remains accessible under its old `sessionId`. This correction covers the source paths provided by the operation in the current window. External changes, aliases and other windows still rely on their existing observation and Main target and baseline checks.

## Alternatives considered

- Reset `superseded` on reacquisition. It restores the read but leaves both the old binding after settlement and the new binding during verification eligible for edits.
- Suppress the error in Notes or reorder its selection update. A rendering change leaves the writable lease lifecycle and shared recovery commands untouched.
- Transfer the draft to the destination automatically. The existing contract uses independent owner and locator instances. Automatic transfer imposes new choices about conflicts and competing drafts.

## Acceptance criteria

- AC1 — Successfully renaming, moving, or deleting the active note produces no load-failure toast for its old path, including when the active note is under a moved directory (verification: Electron)
- AC2 — Once settlement completes for a displaced path, old callbacks and all save entry points reject work for that target before issuing IPC, and already detached drafts for that path retain their text and offer copy and discard (verification: renderer)
- AC3 — Reopening an ordinarily retained draft with a delayed target read accepts no edits or writes until verification succeeds, preserves the draft through a changed-baseline conflict, and cannot be made writable by a delayed result from an earlier acquisition (verification: renderer)
- AC4 — After a failed operation or failed rollback, a verified surviving target resumes, while a missing, retargeted, or still unverified target cannot be edited or saved, and the barrier releases for other targets (verification: renderer)
- AC5 — Opening a new file at a retired path creates an independent session, while recovery by the original session ID still returns the original draft and never writes it to the new file (verification: renderer)
- AC6 — An already accepted save settles before the file operation starts, duplicate settlement is harmless, and a stale callback or observation cannot restore an invalidated binding (verification: renderer)

## Risks

Validation can delay editing when reopening a retained draft. Keeping the recovery view available lets the user access the text while the target is checked. A missed alias or delayed observation can postpone detection of an external change. Main's existing conditional writes remain authoritative for writes. Recovery still follows the window lifetime and does not guarantee survival across exit or Renderer reload.

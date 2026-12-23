# Agent Note: Archive Agent Session system workspaces in the background

Status: implemented

English | [中文](2026-11-13-background-system-workspace-archive.zh.md)

## Problem

Previously, archiving Agent Sessions waited for system-workspace compression to finish before the request resolved (`deleteSessionsInternal → finishDeletion → await archiveSystemWorkspaces`, awaiting `agentWorkspaceStorageService.archiveWorkspace` sequentially per workspace).

The business state had already committed before this wait started. Even so, the list update and the undo entry waited for every `tar.gz` pack. Large workspaces, many files, and batch archives made that wait long. Issue #21645 tracked this.

## Decision

The archive is split into a foreground commit and a background conversion.

- **Foreground.** The existing sessions-in-progress check stayed. Runtime close stays foreground and kept its order: cancel forks, close the runtime, then recover forks. The request returns after the business archive commits, and the list and undo entry update without waiting for compression.
- **Durable task in the same transaction.** The business archive state and one `agent.archive-system-workspace` JobManager task per archived system workspace commit in one SQLite transaction, through `JobManager.enqueueTx`. A rollback drops both. A task that survives a crash after commit runs after restart.
- **Background handler.** The handler pre-checks workspace business state and delegates to `AgentWorkspaceStorageService.archiveWorkspace` only if the workspace is still archived. `AgentWorkspaceStorageService.archiveWorkspace` acquires and releases the per-workspace storage reservation, runs strict runtime quiesce, and revalidates business state under the reservation via callback before packing; compression, recovery records, and path handling stay in `AgentWorkspaceStorageService`.
- **Undo.** Restoring a workspace suspends the archive queue while waiting for any locally executing pack via `JobManager.waitForLocalExecution` (never aborting an in-flight pack), then cancels any remaining queued archive task after DB activation commits. The workspace becomes runnable only after the storage operation ends, so a stale task cannot archive a restored workspace.
- **Failure.** A runtime-close or compression failure keeps the workspace directory, logs the error, and lets the task retry (`maxAttempts: 3`, exponential backoff). A workspace whose archive is pending or failing admits no writer into the directory being converted.
- **Concurrency and shutdown.** Batch archives share one JobManager queue (`agent.workspace-archive`) with `defaultConcurrency: 2`. Shutdown relies on JobManager's existing drain; interrupted `recovery: 'retry'` tasks reset to `pending` without consuming retry budget and replay on the next start.
- **Scope.** Only system workspaces are compressed. User workspaces keep their directories. Native JSONL paths and each harness's resume identity are unchanged. Native log cleanup after permanent deletion stays with the existing orphan sweep.

## Alternatives considered

- **Keep the await.** Rejected. Response time still grows with workspace size, and the undo entry is delayed.
- **`void archiveWorkspace()` without a task.** Rejected. A crash after commit loses the compression, and restart, undo, cleanup, and shutdown cannot be coordinated.
- **A separate archive queue outside JobManager.** Rejected. It adds a second persistence and retry mechanism. JobManager already provides `enqueueTx`, retry, and restart recovery.
- **Move the native JSONL with a rename, as Codex does.** Rejected. Cherry Studio's native logs are owned by each harness and keep their resume paths. The compression here packs a system workspace, a different operation with different ownership.
- **Defer runtime close into the background task too.** Rejected for this Spec. Closing the runtime releases file writers before packing. Moving it into the task would make the foreground commit depend on a writer that may still be open, so close stays foreground.

## Consequences

- `enqueueTx` runs its post-commit side effects after the transaction; a failure there cannot roll back the business archive. The atomicity test covers the rollback direction, and the enqueue path has its own failure coverage.
- The undo race spans the task queue and the storage reservation; the AC3 tests cover all three compression states (queued, in progress, complete).
- A large archive still running at quit adds latency to shutdown while JobManager drains.
- A write into a workspace whose archive is still running now fails with an error instead of corrupting data. The UI must not present the session as usable while its directory is converting.

## Verification

- AC1 — With compression of a system workspace held open, the archive request resolves and the list and undo entry reflect the committed archive before compression finishes. Evidence: `AgentLifecycleService.workspace.test.ts` "archives only system files and restores them before making the session active": `archiveSessions` resolves with the directory intact and the business `deletedAt` committed while exactly one `agent.archive-system-workspace` task is enqueued for the system workspace; the directory is packed only after the queued task runs. "blocks overlapping registration throughout archive shutdown and releases the reservation afterward" shows the request resolving before the task's quiesce holds the storage reservation.
- AC2 — The business archive state and the archive-task enqueue commit or roll back together, and a task persisted after commit completes after a restart. Evidence: `AgentLifecycleService.workspace.test.ts` "rolls the business archive and the job row back together" and "persists the business archive and the job row together on commit": the lifecycle layer writes a real job row through the caller's trash transaction, so a rollback reverts both the trash state and the job row, and a commit persists both. The handler declares `recovery: 'retry'`, so a task persisted at commit is replayed by JobManager startup recovery (covered by the JobManager suites).
- AC3 — Undo of an archive whose compression is queued, in progress, or complete leaves the workspace runnable, and a stale queued archive task does not archive it again. Evidence: `AgentLifecycleService.workspace.test.ts` "cancels a queued archive task when the archive is undone" (queued: restore suspends the archive queue before activation, runs `JobManager.cancel` after activation commits, and a stale replay skips the restored workspace), "keeps a queued archive task replayable when the restore activation rolls back" (rollback leaves the queued task pending), and "waits for an in-flight archive task when the archive is undone" (running: restore waits for the task via `JobManager.waitForLocalExecution` instead of aborting the pack); completed compression is covered by the pre-existing restore tests, which now run the queued task first. `agentArchiveWorkspaceJobHandler.test.ts` "skips a workspace restored after the task was queued" covers the handler's business-state re-read.
- AC4 — A runtime-close failure or a compression failure keeps the workspace directory, logs the error, and allows retry; no writer keeps writing into a directory being converted. Evidence: `AgentLifecycleService.workspace.test.ts` "keeps the directory if runtime shutdown fails" (directory retained, failure logged, task still queued for retry) and "releases the storage reservation when strict runtime shutdown fails" plus "sweep preserves pending restore intent..." (the pack failure surfaces through the task and retains the pending record for the sweep's retry); `agentArchiveWorkspaceJobHandler.test.ts` "propagates a compression failure so the task retries" with `defaultRetryPolicy.maxAttempts` > 1.
- AC5 — Restart recovery, repeated task execution, permanent deletion after archive, and orphan sweep running alongside archive tasks neither lose a recovery source nor activate a session by mistake. Evidence: `agentArchiveWorkspaceJobHandler.test.ts` "skips when the workspace row is gone, e.g. permanently deleted" (repeated or post-purge execution) and the recovery declaration test; the pre-existing orphan-sweep cases in `AgentLifecycleService.workspace.test.ts` (purge/retention, claimed archives, restore-intent preservation) run against the new task flow unchanged.
- AC6 — Batch archive respects the concurrency cap, and user directories and native JSONL paths remain unchanged after archive and recovery. Evidence: `agentArchiveWorkspaceJobHandler.test.ts` "declares restart recovery, a shared queue and a batch concurrency cap" (`defaultConcurrency: 2`, one shared queue); the trash sweep routes pending packs through that queue instead of packing inline (`AgentLifecycleService.workspace.test.ts` "routes sweep packs through the archive queue instead of packing inline"), and the handler treats a transient storage-reservation contention as a retryable failure rather than a completed pack; "archives only system files..." asserts the user workspace directory is never packed, and only system workspaces are enqueued (root sessions joined against `AGENT_WORKSPACE_TYPE.SYSTEM`), so user directories and native JSONL paths are untouched.

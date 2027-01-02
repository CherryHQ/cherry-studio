---
description: Agent lifecycle command ownership, atomic archive and restore, schedule recovery, purge, and backup quiescing
sources:
  - src/main/ai/agents/AgentLifecycleService.ts
  - src/main/ai/agents/requireBuiltinAssistant.ts
  - src/main/ai/agents/createFeedbackSession.ts
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
  - src/main/ai/runtime/claudeCode/ClaudeCodeWarmQueryManager.ts
  - src/main/data/services/AgentService.ts
  - src/main/data/services/AgentSessionService.ts
  - src/main/data/services/AgentTaskService.ts
  - src/main/ai/agents/AgentJobsService.ts
  - src/main/ai/agents/agentOrphanSweep.ts
  - src/main/ai/agents/agentWorkspaceStorage.ts
  - src/main/ai/agents/AgentWorkspaceStorageService.ts
  - src/main/data/services/AgentWorkspaceService.ts
  - src/main/data/services/AgentWorkspaceEnvironmentService.ts
  - src/main/ai/agents/WorkspaceEnvironmentService.ts
  - packages/plugin-sdk/src/server/agent/index.ts
  - src/main/utils/file/pathIdentity.ts
  - src/main/services/LegacyBackupManager.ts
---

# Agent Lifecycle

`AgentLifecycleService` is the command owner for archiving, restoring, and purging
Agents and Agent Sessions, deleting their workspaces, and reclaiming unreferenced
Agent artifacts. It also coordinates Agent-side write quiescing for backup.
Ordinary task execution and message delivery do not pass through this service.

## Ownership and dependencies

```text
Lifecycle IPC / Trash purge / BackupManager
                    ↓
          AgentLifecycleService
            ├─ AgentService / AgentSessionService / AgentTaskService
            ├─ JobManager: synchronize committed schedule timers
            ├─ AgentSessionDeliveryService: queue drain and wakeups
            ├─ AiStreamManager: dispatch admission and abort/drain
            ├─ AgentSessionRuntimeService: runtime close barriers
            ├─ TerminalService: conversation process shutdown
            ├─ AgentWorkspaceStorageService: storage conversion and recovery
            └─ ChannelManager: reconcile current connection intent
```

Data services own SQLite writes. `AgentTaskService` applies Agent-owner policy
through the physical schedule owner, `JobScheduleService`. Neither schedules nor
the generic JobManager know how to archive an Agent.

The lifecycle service owns operation locks and tracks commands until their
post-commit cleanup finishes. Delivery owns only delivery work. Runtime drivers
still own native session formats, resume mechanics, and artifact reclamation.
ChannelRuntime retains revision checks and stale-adapter isolation; it does not
implement Agent lifecycle policy.

## Commands and transactions

Existing `ai.agent.delete`, `ai.agent.sessions.delete`,
`ai.agent.session.delete`, `ai.agent.session.restore`,
`ai.agent.session.reassign`, and `ai.agent.workspace.delete` routes delegate to
the lifecycle owner. The delete handlers translate their existing flags into
explicit archive or purge methods. `ai.agent.restore` restores an Agent. Agent
restore is not a DataApi mutation: it coordinates timers and Channel connections
as well as SQLite state. Session reassignment is not one either: it closes live
runtime connections, so `PATCH /agent-sessions/:sessionId` rejects `agentId`.

The project selector and the session sidebar both query
`/agent-workspaces/:workspaceId/references` before confirming project deletion.
They show which sessions will be deleted and which channels and scheduled tasks
will lose the project binding. Confirmation stays disabled while the preview
loads or fails. After deletion, the returned session IDs drive tab cleanup and
selection changes, including for sessions outside the visible list.

An Agent archive or restore commits the Agent, optional Session archive changes,
and schedule lifecycle changes in one synchronous `withWriteTx` transaction.
Only after commit does the command synchronize timers, request Channel
reconciliation, close affected runtimes, and publish read-model notifications.
DB rollback must not emit these effects. Post-commit resource failures do not
undo committed business state; startup recovery and later reconciliation repair
derived resources.

Restore applies to the explicitly selected entity. Independent related Sessions
remain independently restorable. Owned child archives follow their root Session's
archive, restore, and permanent deletion; they are not independent restore targets.
Reassigning the root to another Agent updates its child archives in the same
transaction. Cross-runtime reassignment only closes mismatched live connections and updates
`agent_session.agentId` (clearing incompatible model overrides); it leaves existing
`agent_session_context` rows, messages, and checkpoints intact until the next turn completes
native admission (see [Agent Session Architecture](./agent-session-architecture.md#cross-harness-switching-and-scoped-autogc)).
Only root Sessions reference a system workspace for themselves; a child archive uses
its root's, and deleting a child cannot remove it. Several roots can reference one system
workspace, such as a scheduled task's run Sessions sharing their bound conversation's.
Storage operations process a shared workspace once, under one root's identity. Deletion
removes the workspace row and its files only after the last Session that references it.
Undo supplies explicit entity
IDs; no temporary restore snapshot or archive-operation journal is stored in DB.
Pins removed at archive time are not recreated. Session archive retains the
existing sticky-binding detachment policy.

## Built-in Agents

A built-in role has at most one active Agent. Only an explicit restore or adding
Cherry Assistant back makes a deleted one active again.

Users can archive and permanently delete Cherry Assistant and Cherry Support like any other
Agent. `ai.agent.delete` and `ai.agent.delete_permanently` read the stored `builtin_role` in the
main process (`AgentService.assertDeletable`) and refuse Cherry Doctor or a role this version does
not know for an active Agent before they stop any work; purging one that is already archived stays
allowed so that it can expire. Because Cherry Doctor is excluded from Agents lists and unknown
roles are dropped from renderer schemas, every Agent shown in the UI offers both archive and
permanent delete. `isProtectedBuiltinAgentRole` is unchanged and still controls default models,
self-configuration, and collaboration. Only Cherry Assistant can be added back, so the
confirmation for Cherry Support says that the marketplace does not offer it.

The feedback, Assistant, and Skill session commands choose an existing Agent and create
the session in one write transaction. Feedback prefers an active Cherry Support and
otherwise uses Cherry Assistant; the other two need Cherry Assistant. Without the Agent
they need, they write nothing and fail with `AI_AGENT_ASSISTANT_MISSING`, so the caller can
offer to add it back. Creating a Cherry Doctor session still creates its Agent on demand.

`ai.agent.assistant.add_back` resolves in this order and returns the Agent ID with the
outcome:

1. `existing`: an active Cherry Assistant is returned unchanged.
2. `restored`: the most recently archived one goes through the normal Agent restore, with
   the Sessions archived with it. If that restore fails, the archive stays as it was and no
   replacement is created.
3. `created`: a new one is created from the packaged defaults. `createSession: true` adds an
   empty Session for callers that do not start one themselves, such as the marketplace.

Every restore of a built-in Agent checks for an active Agent with the same role, before
unpacking any archived workspace and again in the write transaction. The refusal is
`AI_AGENT_BUILTIN_ALREADY_ACTIVE`, and the archive is unchanged.

Startup does not bring a deleted Cherry Assistant or Cherry Support back either. New
profiles seed only Cherry Assistant: its seeder treats its own journal entry from version 2
on as proof of delivery. `CherrySupportSeeder` keeps version 3 and only maintains existing
rows (role cleanup, identity claim, and renaming `Cherry 支持` to `产品反馈`); it never inserts
a row on startup, upgrade, or after a purge. Permanently deleting Cherry Support also removes
its `cherry-support` data directory after the database commit, as for any other Agent. If that
removal fails, the directory stays on disk: orphan cleanup only processes UUID-named
directories and does not retry it. See the
[Database Seeding Guide](../data/database-seeding-guide.md#important-notes).

## Admission and concurrency

Archive rejects unsettled generation, including terminal persistence and runtime
background work. Idle connections and warm preloads can be closed and drained. Agent-only
archive checks its associated Sessions too; retaining Sessions is not permission
to interrupt their generation.

The Session menu separates recoverable **Archive** from red **Delete Permanently**.
The latter requires confirmation and uses `ai.agent.session.delete_permanently`
to remove active Sessions directly, under the same busy check and dispatch lock
as archive. It does not first archive and then purge. Both actions are disabled
while generating or awaiting approval; main-process admission remains authoritative.
The same write transaction reads pin membership before any delete. A pinned member
rejects the batch and leaves the Session, its messages, and its pin in place.
Recycle Bin purge still accepts only archived Sessions and does not apply this pin
rejection, so a stale Recycle Bin page cannot delete a restored Session.

Deleting the active Session does not prompt for a dirty Agent file. As with other
Agent file navigation, the detached file session keeps saving in the background.

Agent menus use the same distinction. `ai.agent.delete_permanently` removes an
active Agent directly, with the same Agent/Session locks and busy checks as archive.
Related Sessions are retained by default. The explicit cascade option permanently
deletes all related Sessions, including archived and pinned ones, in the Agent
transaction; unrelated Sessions and user workspace directories are preserved. There
is no Undo for permanent deletion. Archived-Agent purge still retains related
Sessions.

Assistant menus follow the same Archive and permanent-delete distinction through
`trash.assistant.delete_permanently`: `TrashService` owns topic dispatch locks and
busy checks, and `AssistantService` commits owner and optional topic deletion
atomically. Explicit topic cascade still deletes pinned children. Runtime
coordination does not move into DataApi.

- Agent commands serialize by Agent ID. Adding Cherry Assistant back also serializes by role.
- Session lifecycle operations serialize by Session ID, acquiring multiple IDs
  in sorted order. Restore and purge share these locks.
- Archive additionally uses the existing AiStreamManager dispatch lock to make
  its busy check and DB transition indivisible from new turn admission.
- Aggregate operations re-read membership after acquiring locks and after drains.
- Purge invokes `abortAndDrain` without already holding the dispatch lock, since
  that method acquires the dispatch lock itself.

Locks and pause holds are process-local, not database rows. SQLite transactions
remain synchronous and contain no runtime awaits.

## Scheduled tasks

Archive preserves schedule rows and Channel subscriptions, disables future fires,
and clears `nextRun`. Only schedules enabled before archive receive
`metadata.agentTrash.resumeOnRestore`. Metadata updates merge the current row,
preserving unrelated fields such as Session reuse configuration.

On restore:

| Schedule | Result |
|---|---|
| Previously paused by the user | Remains paused |
| Enabled cron or interval | Re-arms for a future occurrence; no catch-up Job |
| Future once | Re-arms |
| Overdue, unconsumed once | Disabled with `metadata.missed`, displayed in **Paused** with a missed-time reason |
| Consumed once | Remains completed; no repeat |

Missed tasks remain editable, deletable, and manually runnable; they cannot be
enabled without rescheduling. Editing to a valid future once, cron, or interval
clears missed state and leaves the task paused. Manual execution atomically links
the missed task to its Job and deduplicates overlapping submissions. Completion
clears the marker only if it still belongs to that Job; failures remain missed.
Recovery can reconcile a completed Job whose post-settlement update was interrupted.
This does not strengthen the harness's existing at-least-once execution contract.

Deleting a task first purges its run Sessions, the background Sessions its runs used,
aborting any work still running in them. It then deletes the schedule in one
transaction, and the run audit rows and conversation links cascade. By default the
task's conversations are neither closed nor archived; they stay as they are, no longer
linked to the task. With `deleteConversations`, the same transaction first moves the
conversations the task links, the ones it bound or reported into
(`AgentTaskService.listRelatedConversationIds`), to the Recycle Bin.
Run retention deletes run Sessions through `deleteRunSessionsPermanently`, which
refuses a busy Session instead of aborting it. Unlike a user's permanent deletion, it
asks nobody about workspace environments, so like the trash purge it releases the
environments no other Session uses.

Reconciliation reads owners including archived rows. Missing owners permit
schedule deletion; archived owners require suspension, not deletion; active owners
with residual archive markers follow the same restore rules. The initial DB-only
pass runs during service readiness, before JobManager's deferred startup recovery.
Retention disabled does not disable reconciliation or make archived rows orphans.

## Default workspace changes

`AgentLifecycleService.setSessionWorkspace()` handles the `ai.agent.session.workspace.set` IPC
command for empty conversations. Active Agent work must finish or stop first. Retained terminal resources
alone do not prevent a change. A Host admission barrier precedes the database commit;
new commands use the new binding, while existing shells retain their cwd, environment,
program and input control. Pending preparations recheck their captured workspace revision.
Idle runtime connections reconcile or rebuild on the next fresh turn.

`AgentWorkspaceStorageService` holds independent in-memory registrations for each
preparation, terminal and runtime working directory, including plugin environments.
The owner releases its ID after confirmed cleanup or cancellation before use. A Claude
warm query keeps protection until CLI exit or handoff to a protected connection.
Failed cleanup stays retryable by its owner. A shell's last reported working directory
supplements its launch path.

Automatic reclaim reserves each candidate and its artifacts against overlapping
admissions. Other workspaces remain usable. Each eligible sweep also checks a snapshot
of visible same-user process working directories on macOS and Linux, including after restart.
Linux skips individual processes that exit or deny access. Their directories remain
protected by any active registrations. If the scan cannot read its own working directory
or encounters an unexpected I/O error, deletion is deferred. Windows relies on managed terminal Job Object cleanup
and live registrations. No usage journal or process replay is required. Releasing a
registration does not schedule deletion or bypass existing claims and freshness rules.

Explicit archive, restore and purge reserve storage while `AgentLifecycleService` drains
the relevant owners, then hand the reservation to the storage operation without an
admission gap. Storage conversion and orphan reclaim do not close conversations.

## Purge and artifact ownership

Explicit purge and retention cleanup use the same lifecycle owner. Candidates are
revalidated under operation locks before runtime drain and deletion. Schedule
deletion shares the Agent deletion transaction, and subscription removal follows
the existing FK cascade. File reclamation happens after DB commit and can retry.

`agentOrphanSweep` belongs to the AI domain. Archived rows still claim their
Agent directories, system workspace archives, and `pending`/`active` native contexts
(using `WITH RECURSIVE` along `parent_context_id` so active subagent children protect
ancestor parent transcripts). Runtime-owned live tokens also protect native artifacts.
The sweep preserves its freshness gate and pending-backup-restore exclusion, and post-cutover
reclamation (`runScopedAutoGc`) shares the same `VerifiedStorageReclaim` / `unlinkVerifiedStorage`
safety boundary outside the send hot path (see
[Agent Session Architecture](./agent-session-architecture.md#cross-harness-switching-and-scoped-autogc)). User-selected workspace directories
are never recursively deleted by this workflow.

After a Session is archived and its runtime closes, its system workspace is
compressed to a sibling `<sessionId>.tar.gz` once no live root Session references it;
archive jobs and the lifecycle sweep leave a workspace another live Session uses unpacked. User workspace rows and directories
are retained unchanged. Compression uses an `.archiving` directory and a temporary
archive; the original contents are removed only after the archive is validated
and published. Failures retain the files for a later lifecycle sweep to retry.
Linked or special files prevent compression rather than being silently omitted.
Terminal admission closes with the conversation. Workspace archive, purge and recovery additionally wait for confirmed terminal scope cleanup; uncertainty retains the original files for retry. Restoring a Session allows new terminal launches without resuming old processes.
Archive shutdown drains pending Claude idle-prewarm preparation and subprocess disposal
before filesystem work starts, including idle or replaced entries already detached
from the warm-query map. Failed disposal remains tracked and blocks conversion until retried.

Workspace registration and storage reclamation share `AgentWorkspaceStorageService`
in the AI domain. Both trusted plugin runtimes use `ctx.api.workspace.register`.
The main process registers the workspace through one handler for local and IPC plugin calls.
Native renderer commands still use `ai.agent.workspace.register`. Selecting a directory with
`ctx.api.files.pickDirectory` only returns a path or `null` and requires a window.
DataApi retains workspace queries, metadata updates, and ordering. The domain service
owns the process-local reservations, resolves filesystem identities, and combines
persisted claims with those reservations before its synchronous database write;
AgentWorkspaceService only reads and writes database records and publishes workspace
membership changes after registration commits. Existing DataApi queries refresh
across windows without performing file work. Registered overlapping workspaces protect
the whole system tree, including user directories nested below it; logical Session
archival still succeeds. Archive, restore, purge, and orphan sweep hold the reservation
through their filesystem work, so new overlapping registrations fail with a
retryable conflict until it completes. Checks resolve existing path aliases, probe
the managed containing directory's case and Unicode behavior, and include temporary
archive and restore paths. Missing components and stale claims beneath a file remain
protected. Distinct names on case-sensitive filesystems remain independent. Protected directories remain intact
even after the owning system Session is permanently removed. Session and Agent restore reject storage conflicts before activating database rows; a skipped reservation is never treated as a successful restore.

`AgentWorkspaceStorageService` owns every storage transition; `agentWorkspaceStorage`
provides validated filesystem primitives. Session `deletedAt` determines visibility,
while the sibling `.storage.json` durably records the operation ID, Session ID,
direction, phase, directory identity, and archive digest. Each intent is fsynced and
atomically published before its destructive step. Recovery verifies the recorded
copy rather than treating mere path existence as success.

| Operation | Durable phases | Authoritative copy |
|---|---|---|
| Archive | staging → packing → publishing | Original or `.archiving` until a verified archive is published |
| Restore | preparing → prepared → published → committed | Archive or pending directory until publication; backup retained until DB activation commits |
| Purge | deleting | Deletion intent retained until all artifacts are removed |

Restore extracts into a unique child of `.restoring` and publishes the prepared
directory before restoring the Session's database state. Agent restore prepares
all Sessions archived together with that Agent before its single database
transaction. A conflicting destination or invalid source leaves the Session trashed.
DB failure preserves the published restore and its backup for an explicit retry.

Lifecycle sweep resumes the recorded direction. An archived Session with a restore
record stays archived: sweep may finish safe filesystem preparation but never
activates the row or recompresses its source. An active Session allows restore
cleanup to finish. A new explicit archive can settle a published restore and then
archive the current live files. Backup deletion follows a committed restore record;
interruption even after backup removal can finish cleanup on the next sweep.

All operation artifacts remain claimed while their workspace row exists. Purge and
retention cleanup write deletion intent after DB deletion and confirm producer
shutdown before removal. Orphan sweep reclaims each workspace's artifacts as one
group, preserves the group if any member is fresh or claimed by a user workspace,
and removes the operation record last. Runtime transcripts and Durable stores remain owned by the
driver orphan sweep, post-cutover scoped autoGC, and active context/runtime token claims.

## Workspace environments

A workspace environment (`agent_workspace_environment`) is an isolated execution
directory a plugin provisioned from a user workspace (such as a Git worktree for
a Session). The row records `workspaceId`, `name`, `path`, `pluginId`,
`provisionerId`, `provisionerStateJson`, and `releasedAt`, keeping
`agent_workspace` strictly for logical user and system workspaces. The
provisioner's own opaque lifecycle/release `state` is stored on the host row in
`provisioner_state_json` (validated with its `stateSchema`, surviving
`plugin.clear_data` until `releasedAt` is set), while optional plugin-owned
annotations live in `plugin_entity_state` on entity type
`workspace_environment` (purged on `plugin.clear_data` or environment deletion).
Plugins contribute an `AgentWorkspaceProvisioner` through
`agentWorkspaceProvisionerToken` (`@cherrystudio/plugin-sdk/server/agent`); the
host never interprets the directory.

`WorkspaceEnvironmentService` owns creation, binding, and release. Native renderer
commands use `agent.workspace.environment.*` and receive progress through
`agent.workspace.environment.progress`. Trusted plugins in both processes call
`ctx.api.agent.sessions.create` with a provisioner. Server callers receive progress
locally. Renderer callers receive `plugin.host.progress` only in the originating
window, matched by call ID. Disabling the caller cancels pending creation. Closing
or pooling its window also cancels the request.

- **Create** validates the provisioner options, runs `provision` outside any
  transaction, then
  inserts the `agent_workspace_environment` row with `provisioner_state_json`,
  creates or binds the Session (`workspaceId` stays on the logical workspace while
  `environmentId` points to the environment), and applies optional `entityWrites`
  (`created-environment`) through `applyEntityWriteIntentsTx` in one
  `withWriteTx`. Cancellation or a failed commit calls `rollback`.
- **Fork** can reuse a binding, choose another active environment or provision one
  before the runtime copies history. [Agent Session Fork](./agent-session-fork.md)
  covers the journal, rollback and transaction boundaries.
- **Session binding & working directory** keep `agent_session.workspace_id` on
  the logical workspace so grouping and selectors need no filtering, while
  `getSessionWorkingDirectory(session)` resolves `session.environment?.path ??
  session.workspace.path` for runtimes, MCP servers, prompts, and file views.
  Changing an empty Session's workspace clears `environment_id`. Released or
  releasing environments reject new bindings.
- **Release & path containment**: both `keepFiles` and file-removal releases
  require zero remaining non-permanently-deleted Session bindings (including
  trashed/archived restorable Sessions) and hold an in-memory environment-ID
  release reservation (`releasingIds`) across the operation. File-removal
  releases (`keepFiles: false`) additionally require zero ordinary
  `agent_workspace` claims at or beneath the environment's canonical directory
  (evaluated outside `withWriteTx` with per-path permission isolation) and hold
  a workspace storage path reservation across async provider checks and
  deletion. Release clears `provisioner_state_json` and sets `releasedAt` in
  one transaction. With `keepFiles` the host only stops tracking the directory
  and leaves it to the user, which also works while the provisioning plugin is
  inactive. Otherwise the provisioner's `release` removes it; without `force`
  the host refuses while `inspectRelease` reports risks.
- **Async cleanup & bulk purge** paths (`release_async` after permanent Session
  deletion, `purgeSessions`, retention purge, permanent Agent deletion with its
  Sessions, and parent `agent_workspace` deletion) sweep only the environment
  IDs owned by the deleted Sessions or workspace under a bounded 15 s
  cancellation budget, running a single `inspectRelease` + `release` pass for
  unreferenced environments whose directory contains no ordinary workspace.
  Release and path reservations remain held until the provider settles so an
  older provider that ignores `ctx.signal` during destructive `release()` cannot
  race with a competing release. When cleanup is blocked by risks, times out, or
  throws an error, the environment stays unreleased on disk and main emits
  `agent.workspace.environment.cleanup_failed` to the originating window (or
  Main) so the user can force-remove it ("Delete anyway"). Clicking "Delete
  anyway" revalidates `confirmedRisks` before removal (refreshing the notice if
  new risks appear, and allowing uninspected forced removal only when
  explicitly confirmed after an inspection failure). Permanently deleting an
  active Session uses fast non-VCS eligibility (`get_release_state`) in its
  confirmation dialog and schedules `release_async` (or `keepFiles: true`)
  without blocking confirmation on VCS checks.

## Backup and shutdown

BackupManager owns the whole-app snapshot and restore protocol. AgentLifecycleService
owns the Agent-specific participants, using two stages:

1. `pauseIngress()` holds Channel intake and DeepSeek import admission and rejects new lifecycle commands.
2. `drainIngress()` waits for already accepted Channel admissions, archive preparation/import publication, and lifecycle work.
3. BackupManager pauses global AiStreamManager and JobManager; `pauseExecution()`
   holds Delivery and Runtime autonomous launches and rejects new child-panel input.
4. All writers drain before snapshotting. Runtime owners register and await admitted child input and
   queue changes (Resume, Save, and cancel edit) before draining connections. Connections settle native
   work in write-quiesce mode, preserving queued follow-ups at a confirmed user-action boundary in the
   snapshot without counting them as stragglers. They then await observation queues and in-flight
   callbacks and flush committed archives, including the final flush and native archive acknowledgement
   of children being released.
   No projection writes may follow that flush while the pause is held. Stopping an observation
   alone is not this barrier. Root replies also retain failed preparation/persistence under
   their original identity; close awaits their stream listeners before its final projection
   flush. Retained root failures, a timeout or failed final flush abort the backup attempt.

The repository's Claude SDK patch forwards the existing native idle event after background
work. The adapter waits for this authority before releasing background occupancy; an empty visible
task list alone cannot permit backup.

Pausing execution before Channel admission drains could discard an already
acknowledged incoming message. Keep that ordering explicit.

Holds are independent and released only by their owner. Releasing a backup hold
does not restore archived entities or enable user-paused tasks. Successful restore
staging retains its holds until relaunch; failed attempts release their holds.
Backup staging, the restore journal, and preboot promotion remain BackupManager's
responsibility.

Shutdown closes lifecycle-command admission and joins tracked work while its
dependencies are still alive. Runtime and Stream services retain ownership of
their own shutdown procedures.

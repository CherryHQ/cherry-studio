---
description: Native Agent history operations — service ownership, opaque checkpoints, workspace handling, publication, and recovery
sources:
  - src/main/ai/agentSession/fork
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
  - src/main/ai/agentSession/persistence/AgentSessionMessageBackend.ts
  - src/main/data/services/AgentSessionForkService.ts
  - src/main/data/services/AgentSessionMessageService.ts
  - src/main/data/services/AgentSessionContextService.ts
  - src/main/data/db/schemas/agentSessionContext.ts
  - src/main/data/db/schemas/agentSessionContextCheckpoint.ts
  - src/main/data/db/schemas/agentSessionMessage.ts
  - src/main/data/db/seeding/seeders/AgentSessionMessageTreeSeeder.ts
  - migrations/sqlite-drizzle/0039_agent_session_tree_backfill.sql
  - migrations/sqlite-drizzle/0040_agent_session_tree_constraints.sql
  - src/main/ai/runtime/fork
  - src/main/ai/runtime/claudeCode
  - src/main/ai/runtime/piDurable
  - src/main/ipc/handlers/ai.ts
  - src/renderer/pages/agents/messages/agentMessageListAdapter.tsx
---

# Agent Session Fork

## Behavior

**Fork** is offered at every settled product message boundary: any placed assistant reply in `success`, `error`, or `paused` status, and any ready user input that is not a queued delivery, steer, or unplaced input. Pending assistant replies, non-final display slices, and non-ready user inputs remain unavailable. A user message hides Fork when no boundary applies; an assistant message shows the existing disabled reason.

When the selected boundary and every native context group in the retained prefix carry valid native checkpoints from a fork-capable runtime (Claude Code, Pi Durable, or a fork-capable Local Agent such as Local Claude, Codex, or an ACP agent advertising `sessionCapabilities.fork`), the operation uses the native runtime fork and binds the remapped checkpoints and resume token in the child. Otherwise — no checkpoint, a malformed or foreign checkpoint, a failed or paused reply, an unsupported runtime, a non-head boundary on a head-only ACP runtime, or a native preparation error reporting missing, changed, corrupt, or unsupported history — the operation rebuilds the child from product messages: it copies the prefix with no native context or checkpoint, and the first submission resolves a fresh native context whose `handoffCutoffMessageId` seeds model-only reference history through `readSessionHistory`. Workspace, source-change, cancellation, and operation errors still fail with the existing cleanup and rollback path. Runtimes without a native fork (such as Cursor SDK and ACP CLIs that do not advertise `sessionCapabilities.fork`) always use the rebuild path. **Edit and resend** uses the same native-or-rebuild rule (head-only ACP checkpoints always rebuild because edit-and-resend forks strictly before the replaced turn).

The operation creates an independent Agent session containing the visible
history through the selected boundary and, for native forks, a runtime resume reference.
It does not start or interrupt the source connection. The source can continue
appending later turns, and deleting it does not invalidate a published child.

The selected message carries a `data-agent-session-fork` part containing only
`sourceSessionId`. Its link opens the direct parent after checking it still exists;
missing or trashed parents produce a frontend error. Forking again replaces inherited
markers. The link stays at the copied boundary, with no backfill for existing forks.

The new name uses the next available suffix for the Agent, such as `Session (1)`.
Forking a numbered session advances that suffix instead of nesting it. Queued
deliveries, live tasks, approval authority, and usage statistics are not inherited.
Copied unfinished tool calls become terminal errors; they do not resume execution.
Placed steer inputs belonging to the selected Run are included even when their rows follow
the assistant row. Copied inputs reference the new Run ID; copied parts receive new IDs
and retain their timeline positions. Only the final display segment offers the Run fork action.
Runs are ordered by their first admitted input. Fork includes only complete Runs
through its selected boundary, regardless of queued tree ancestry. Bound inputs
without an admitted position are excluded; genuine positionless legacy history remains.
Publication reconnects the retained rows into the child branch. The history resolver
selects the prefix from metadata before loading its parts and archived tool results.
An addressed nonactive branch uses its own history for action eligibility.
An action page reuses each resolved branch across its rows. Prefix message reads
are batched below the SQLite parameter limit and reassembled in resolver order.
Confirmed native placement recovered after a missed live event remains admission
evidence even when the recovered Run ends in error or pauses.

For user workspaces, `ai.agent.session.fork` defaults to the source working directory
(`targetEnvironment.kind = 'inherit'`). Select `workspace-root` to clear the environment
binding, `existing` with an active environment ID from the same workspace, or
`provision` with a plugin ID, provisioner ID and JSON options. The host resolves
the directory. Callers cannot supply a path. A caller-supplied `operationId` correlates
progress and cancellation through `ai.agent.session.fork.cancel`. Requests for
different targets are independent even at the same message.

System workspaces copy their **current** files into
the child's workspace; selecting an earlier turn does not restore historical file
versions. Copying detects file changes and can fail with `workspace_changed`.
The selected message limits conversation history. The provisioner chooses the
code baseline using the source working directory, its own environment state
when available, and the requested options.

A scheduled task run forks with a task-run target. Its child is a background
session of the task, named after the task, that references the source's workspace
and environment instead of copying a system workspace. Each task-run fork is its
own operation; only user forks of one reply share one.

Pi Durable forks keep the source backend ID and use the SDK's ownerless same-storage fork. One Harness owns that backend, with separate root model, approval, extension and environment routing. A connection release cannot close a peer's owner. Checkpoints include backend identity because native conversation and entry IDs are local to a store. Prefix grouping delegates binding validation to the adapter, so equal conversation IDs across `/clear` contexts are not ambiguous.

The operation journal records the intended native context before preparation. The native fork and its context marker share one commit, so an uncertain receipt can be reconciled. Product publication remains a separate atomic transaction. A failed or cancelled publication leaves no visible product fork; its prepared native conversation remains inert and identifiable. The SDK has no public conversation deletion API, so rollback retains it and never deletes or truncates the shared store. Source deletion also retains the ancestry required by surviving forks. A later rebuild may omit an inert preparation once no surviving context or native dependency needs it.

## Edit and resend within a session

**Edit and resend** replaces the selected Run's original input and its later descendants
in one product transaction. The selected path is reconnected in Run order first, so
queued tree ancestry cannot remove an earlier completed Run. It does not retain a new history version. The common
prefix, existing sibling branches outside that subtree, and independent fork sessions remain unchanged.
Desktop asks for confirmation when saving an edit, before changing displayed history or dispatching the replacement. Cancelling keeps the draft and original messages.
Hiding or closing the originating view invalidates its pending confirmation, even if the same session is shown again before the dialog is answered.
Native fork starts at the checkpoint before the edited input when that boundary is forkable. Each new branch
has a native binding in `agent_session_context`, and N:M checkpoints live in
`agent_session_context_checkpoint` keyed by `(context_id, message_id)` so remapped
checkpoints belong to that binding without overwriting original prefix rows.

Every ready user input is editable without a checkpoint requirement. When the preceding
boundary lacks a usable native checkpoint, or a native preparation error reports missing,
changed, corrupt, or unsupported history, the edit rebuilds instead: it reserves a fresh
pending context whose handoff cutoff stops before the replacement input (the edited input
itself for Claude Code and local runtimes; the retained parent for Pi Durable), stamps that
context on the replacement input, and lets the first dispatch seed model-only reference
history through `readSessionHistory`. Claude Code, Pi Durable, and local runtimes each
reserve their runtime identity in the replacement transaction. Workspace, source-change,
cancellation, and operation errors keep the existing failure and cleanup path.
In-Run steer inputs remain ineligible for editing. Editing is rejected while the session has unsettled work,
including outgoing cross-session deliveries. Inputs accepted inside a Run cannot use its final
checkpoint as their preceding edit boundary. Failed preparation or publication preserves the original tree.
Eligibility and native preparation share the resolver's edit resolution. Steer and
known unplaced inputs cannot produce an edit plan. Withdrawn inputs cannot supply
the preceding checkpoint. Product replacement consumes the read phase's opaque,
readonly edit plan with its captured history version; a changed version rejects
publication before any parent links or messages change. Unchanged links are not written.
Pi Durable native edits publish the native fork's allocated product context identity and remapped checkpoints in the replacement input transaction; rebuilt edits reserve a fresh backend/context with pending handoff and create native storage on dispatch. The pending assistant resumes that reservation even before native input admission. Native numeric IDs are local to a store, so publication and recovery check the exact context rather than matching an unrelated backend's token.

After publication, Pi Durable can reclaim discarded native history without changing the committed edit. It limits an active root only when a same-session replacement descends from it, no selectable head needs it, and valid checkpoints and surviving inputs establish a safe boundary. Independent forks can extend that boundary. Trashed sessions, pending contexts, child archives and roots with insufficient evidence retain their history. A failed rebuild leaves the original binding available for retry.
Neither edit/resend nor branch selection restores workspace files.

Public message PATCH and DELETE reject in-flight deliveries (`accepted` or
`delivering`), including messages without a native input binding yet.

The sibling navigator follows the newest immediate child by `(createdAt, id)`
at each level until it reaches a leaf beneath the chosen sibling. Selection
only changes the stored view; it does not run the harness. The next send resolves
that branch's native context. An idle connection on another branch is closed
before connecting; an active connection prevents a cross-branch send.

Claude Code **Edit and resend** reserves the replacement's native identity in the same
transaction as its input. A rebuilt edit reserves a pending context with the edited input
as its handoff cutoff and the provider's resolved config directory (the user's CLI-login
directory for external CLI providers) when no existing Claude branch is available.
Startup resumes only a verified native history token from the captured branch; an
allocated identity alone is not proof that native history exists. Other native edits
publish their verified native fork before startup, and switching the UI selection does
not change the captured branch.

SQLite enforces that only roots have a null parent, and every non-root parent
exists in the same Session. Deleting a message with children requires reparenting
those children first; deleting the whole Session still removes its entire archive.
These constraints do not enforce acyclicity or native execution bindings.

An appended data migration converts untouched flat archives, including empty
Sessions, into one selected path before the constraint migration rebuilds the table. Existing branches and
selections are preserved; invalid existing parent edges abort the upgrade without
changing user rows. V1 conversion runs in the 2.2.2 bridge release; its v2
archives follow the same appended migration path. Startup seeding only backfills
legacy delivery reply anchors. Previously deleted tails cannot
be recovered.

Message pages select IDs before loading payloads. With `deferToolOutputs`, each
assistant message is projected as it is loaded, so raw oversized outputs do not
accumulate across the page. Default reads retain the complete stored payload,
and cursor ordering is unchanged. The initial window uses the 50/200 default/maximum
limits; a page expands through an older Run referenced by its inputs, with the cursor
following that expanded boundary.

## Ownership and dependencies

```mermaid
flowchart TD
  UI[Agent message Fork action] --> IPC[ai.agent.session.fork]
  IPC --> Host[AgentSessionRuntimeService]
  Host --> Op[AgentSessionForkOperations]
  Op --> Data[AgentSessionForkService]
  Data --> DB[SQLite session and message rows]
  Op --> Files[Agent fork files and resource manifests]
  Op --> Registry[Runtime driver registry]
  Registry --> Adapter[Selected runtime adapter]
  Adapter --> SDK[Native harness APIs and history]
  Adapter --> Worker[Adapter-owned Claude worker]
  Adapter --> Wait[Shared worker wait and termination helper]
  Worker --> SDK
```

| Owner | Responsibility |
|---|---|
| `AgentSessionRuntimeService` | Lifecycle and admission: owns the operation coordinator, includes pending forks in drain, and cancels work on shutdown |
| `AgentSessionForkOperations` | Coordinates message selection, workspace preparation, adapter invocation, artifact publication, database commit, and failed-operation cleanup |
| `AgentSessionForkService` in `data/services` | Batch-reads message/parent boundary facts, reads a consistent source prefix, and commits child session/message rows in a synchronous database transaction |
| `agentSession/historyModel.ts` | Owns static Fork/Edit availability decisions for list projection, edit preparation, and execution |
| `agentSession/fork/historyActions.ts` | Validates native checkpoints and runtime fork capability through the selected adapter |
| `agentSession/fork/files.ts` and `resources.ts` | Copy/publish files and record the resources owned by an operation |
| Each runtime adapter | Defines and validates its native checkpoint, reads native history, calls the harness fork API, and maps child resume references |
| `runtime/fork` | Common request/result envelope, errors, native-file read helpers, and worker waiting; no runtime-specific checkpoint union or worker dispatch |
| Harness | Native history semantics, context management, summaries, compaction, and persistence |

`AgentSessionForkOperations` is owned by the existing runtime lifecycle service;
it is not an additional container service. The data service does not perform
filesystem work or call runtime adapters. The fork command uses IpcApi because it
coordinates runtime and filesystem operations in addition to SQLite writes.

## Checkpoints and the read/write path

1. Adapters provide native checkpoints with `turn-complete` or an independently addressed
   `run-checkpoint`. Pi Durable uses the successful submission's exact answer entry, so consecutive
   queued Runs retain separate boundaries without waiting for the session to become idle.
   Main resolves input ownership rather than assigning late evidence to the current Run.
2. `AgentSessionMessageBackend` validates the common envelope, supplies the executing
   `contextId` when needed, and persists the N:M checkpoint in
   `agent_session_context_checkpoint` (`PRIMARY KEY (context_id, message_id)`,
   `ON DELETE CASCADE`). If checkpoint validation or checkpoint persistence fails,
   the completed answer is still saved without it.
3. Fork reads the selected product prefix and its context bindings. A valid native
   checkpoint on the selected boundary and the retained prefix's context groups selects
   native fork; a missing, malformed, foreign, or unsupported checkpoint, a failed or
   paused reply, or a native readiness error reporting missing, changed, corrupt, or
   unsupported history selects rebuild from product messages. Pending/streaming rows,
   excluded message IDs, non-consumed cross-session deliveries (including failed ones),
   and withdrawn paused user inputs are omitted. Prefix grouping resolves directly by
   `message.contextId`, so a prefix can span several contexts after `/clear` or lazy
   runtime cutovers (see [Agent Session Architecture](./agent-session-architecture.md)).
4. The coordinator prepares the workspace and a staging directory per context.
   For a new environment, the host validates the options and holds a plugin
   operation through provisioning, publication and compensation. A fork
   provisioner calls `source.prepareDirectory(path, state)` before creating
   resources. The host reserves the normalized path, journals the provider
   and rollback state, creates the directory exclusively, and records its
   filesystem identity before returning control. Providers checkpoint changes
   to rollback state as they acquire resources. The reservation lasts through
   publication or rollback.
   On the native path, the existing adapter forks each context at its last retained
   checkpoint and returns that context's independent resume reference, remapped
   checkpoints, and artifacts. Every context is prepared before any native artifact is
   published. On the rebuild path, no native context is prepared; the first submission
   creates a fresh native context whose handoff cutoff seeds model-only reference history.
5. The coordinator clones visible messages with new IDs, remaps their anchors,
   strips execution state and statistics, and publishes any native artifacts.
6. `DbService.withWriteTx` rechecks the source prefix, captured context bindings,
   backend locators, Agent, workspace, and session model override, then creates the child,
   messages and per-segment context bindings atomically. For a provisioned target,
   the same transaction inserts the environment and applies plugin entity writes.
   The child inherits the source
   session model override, including `null` to follow the Agent default. Later source
   appends are allowed; changes to the selected prefix fail with `source_changed`. A read-model change
   notification follows the commit, and IPC returns the child session ID.

Copied contexts retain separate native histories. Only the context at the selected
boundary resumes on the next send; earlier model context is not reintroduced after
`/clear`. Historical edits and further forks remain available in either segment,
including after the source conversation and its native files are removed. A native
in-place edit forks only the predecessor's context and maps only that context's
checkpoints; a rebuilt edit reserves a fresh pending context with reference history
instead. Earlier contexts stay with the same product session. A later failure
compensates all artifacts prepared or published by the operation.

The public checkpoint envelope knows only `runtime`; all other checkpoint fields
are opaque to the host and data layer. Native schemas live in each adapter's
`forkCheckpoint.ts` and validate capture, fork input, and remapped results. Public
message reads strip `runtimeAnchor`. Remote MCP skills have no activation state to inherit;
supporting files are read on demand against the current manifest. See [MCP Skills Client](./mcp-skills-client.md). The child copies the active `agent_session_context` provenance and uses the normal runtime resume path.

The message-list API and single-message GET with `deferToolOutputs: true` return
Main-authored `historyActions` and sibling IDs alongside compact message content.
The single-message GET looks up the addressed row directly. Both handlers use
`readHistoryActions` to obtain the requested messages and their parent boundary facts
from `AgentSessionForkService` and apply the shared fork-domain rules. Ordinary
`AgentSessionMessageService.listSessionMessages()` reads neither compute these actions nor
accept runtime callbacks. Raw anchors stay in Main.
Fork is offered for any placed assistant reply that is not pending and any ready user
input; editing is offered for any ready user input. Neither requires a native checkpoint:
Main prefers a valid checkpoint and otherwise rebuilds from product history. The renderer
uses these decisions without receiving the private anchor. Pending assistant replies,
withdrawn or non-ready user inputs, steers, and delivery inputs are ineligible. Listing
opens no native files or runtime connections. A native file removed after listing
triggers the rebuild path at execution time; workspace, source-change, cancellation,
and operation errors still fail explicitly.

When Claude resets its native session, Main prepares the successor binding from
the current product head before switching the active handle and context. Old
session controls and results cannot replace the successor checkpoint.

Fork publication uses existing session/message tables and native context bindings,
without an `app_state` fork record. Cherry does not generate a summary or apply Chat
compression settings to Agent forks. When native history is unavailable, rebuild seeds
model-only reference history from settled product messages on first submission; it does
not restore workspace files or native-only compaction and subagent state.

Legacy DeepSeek imports that prepared native history retain their native entry IDs. When reading such a Fork/Edit prefix, `AgentSessionMessageService` rebases their conversation ID to the selected product branch's native conversation in the same backend. This preserves the corresponding ancestor path without a quadratic checkpoint map. Current imports create no historical native checkpoints; answers produced after continuation use normal runtime checkpoints.

## Native adapter paths

| Adapter | Native boundary | Fork implementation |
|---|---|---|
| Pi | Runtime session ID and leaf ID | Stages the newest matching native file, then branches with `SessionManager` and maps checkpoints to the child session ID |
| Claude Code | Runtime session ID, main assistant UUID, and config directory | Its private worker calls the SDK fork API and maps assistant UUIDs into the child's transcript |
| Local (`claude`, `codex`, `acp`) | Protocol-discriminated checkpoint (`runtime: 'local'`): `claude` (`runtimeSessionId`, `messageUuid`, `configDir`), `codex` (`threadId`, `turnId`), or `acp` (`sessionId`, optional `cursorId` / `turnForkMeta`) | Dispatches via `LocalRuntimeDriver`: Local Claude reuses the Claude fork worker; Codex invokes `thread/fork` with `lastTurnId` and `cwd`; ACP reuses an idle live connection (`tryForkLiveAcpSession`) or `AcpManagement.forkSession` with capability-gated `additionalDirectories`/`systemPrompt`, turn-bounded `cursorId` (or Kiro `_meta.kiro.messageId`), or transactional `strictContextTail` guards for head-only `session/fork` |

Claude creates its own worker and pass them to `runForkWorker`. The
shared helper returns an opaque result and waits for termination on success,
failure, cancellation, or timeout before the coordinator can clean up files.
Adapters validate the returned native result before publication.

Claude uses the SDK history reader to select context across retry and compaction
records. Compaction metadata is opaque to Cherry; the SDK owns its interpretation
and UUID remapping. A missing parent reference alone does not reject a fork. Before staging
the child, the worker reads both prefixes through the SDK and requires the same
ordered messages, types and contents under the SDK's UUID mapping. The selected
checkpoint must remain readable. A failed read or changed context is rejected;
Cherry does not repair parent links or change the original transcript.

## Publication and failure cleanup

The operation writes a resource manifest at
`application.getPath('feature.agents.forks', '<operationId>.json')` before creating
resources. It records staging paths, published artifacts, and filesystem identities
needed to establish ownership. If the operation provisioned an environment,
cancellation or failure before commit also invokes the owning provisioner's
idempotent `rollback`. Startup recovery retains the journal when that plugin
is unavailable. Activation queues a retry after any running recovery pass
finishes recording deferred rollbacks. Before rollback, the host validates
persisted state with the current provider schema and checks the directory
identity and database claims. A replacement at the same path is left intact.
If a directory with a recorded identity has disappeared, the host still calls
`rollback` with `directoryMissing: true`. The provisioner cleans up other
resources recorded in its state, such as a branch it created, and must leave
the path untouched even if it reappears. Published environments follow the
normal [release lifecycle](./agent-lifecycle.md).

Native files are published before the child database transaction. A failed or
interrupted operation can therefore leave files without a child row. Recovery
checks whether the target session exists: published children are preserved, while
unpublished operations clean up only resources whose ownership can be established.
For an in-session edit, a retained native context binding also proves publication.
An adopted workspace is retained; unreadable manifests or changed file identities
remain available for later investigation rather than authorizing deletion.

Successful forks currently retain their staging resources and manifests, including
Pi lineage snapshots. These are not discarded as temporary files on success.
Normal session resume uses the persisted native resume token; startup resource
recovery handles incomplete publication, not missing harness history.

Missing anchors (`legacy_history`), unsupported checkpoints, and missing or corrupt
native history select the rebuild path for user forks and edits. Workspace, source-change,
cancellation, and operation errors still fail explicitly. For an unflushed Claude transcript,
retry after the runtime writes it. Task runs with no forkable reply or a failed fork start
fresh in the bound workspace and record the reason in the run audit.

## Related references

- [Agent Session Runtime](./agent-session-runtime.md) — host lifecycle, follow-ups, and resume
- [Adding an Agent Runtime](./adding-a-runtime.md) — driver registration and capability boundaries
- [Data Layer](../data/README.md) — SQLite service and transaction conventions

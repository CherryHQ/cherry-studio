---
description: Host/driver split for agent sessions — turn lifecycle, follow-up queue, resume tokens, and shared prompt materializer
sources:
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
  - src/main/ai/agents/prompt/pluginTurnHooks.ts
  - src/main/ai/agentSession/CoordinatorService.ts
  - src/main/ai/agentSession/coordinatorDispatch.ts
  - src/main/ai/agentSession/coordinatorAssignments.ts
  - src/main/ai/agentSession/coordinatorAssignmentRecovery.ts
  - src/main/data/services/assistantAssignmentAnchors.ts
  - src/main/ai/agentSession/coordinatorReply.ts
  - src/main/ai/agents/paScheduleAwareness.ts
  - src/main/data/services/assistantAssignments.ts
  - src/main/ai/agentSession/coordinatorMaterialAccess.ts
  - src/main/ai/agentSession/coordinatorProjects.ts
  - src/main/data/services/assistantProjects.ts
  - src/main/data/services/utils/coordinatorAgent.ts
  - src/main/data/api/handlers/personalAssistant.ts
  - src/main/ai/agentSession/coordinatorPublication.ts
  - src/main/ai/agentSession/coordinatorDeliverables.ts
  - src/main/ai/agentSession/coordinatorPlans.ts
  - src/main/data/services/AssistantPublicationService.ts
  - src/main/data/services/assistantDeclarations.ts
  - src/main/data/services/coordinatedMessageVisibility.ts
  - src/main/data/db/schemas/personalAssistant.ts
  - src/shared/data/api/schemas/personalAssistant.ts
  - src/main/ai/mcp/servers/coordinatorTools.ts
  - src/main/ai/messages/coordinatorAttachments.ts
  - src/main/data/services/assistantMaterials.ts
  - src/main/ai/runtime/piDurable/durableCoordinatorMcp.ts
  - src/main/ai/runtime/piDurable/durableMcp.ts
  - src/main/ai/runtime/piDurable/durableCoordinatorToolScope.ts
  - src/main/ai/runtime/piDurable/durableRootToolAuthority.ts
  - src/main/ai/runtime/piDurable/durableCoordinatorTools.ts
  - src/main/ai/runtime/piDurable/durableWorkspaceWrites.ts
  - src/main/data/services/AssistantWorkService.ts
  - src/main/ai/agentSession/recoverCoordinatorInput.ts
  - src/main/ai/agentSession/coordinatorEvents.ts
  - src/main/ai/agentSession/coordinatorScheduler.ts
  - src/main/ai/agents/paScheduledWork.ts
  - src/main/ai/agentSession/paAccess.ts
  - src/main/ai/agentSession/AgentSessionDeliveryService.ts
  - src/main/data/services/PersonalAssistantService.ts
  - src/renderer/pages/agents/messages
  - src/main/ai/agentSession/sessionHistory.ts
  - src/main/ai/agentSession/import
  - src/main/ai/agentSession/relocateSystemWorkspaces.ts
  - src/main/ai/runtime/workspaceRelocation.ts
  - src/main/ai/agents/AgentWorkspaceStorageService.ts
  - src/main/data/services/AgentSessionService.ts
  - src/main/data/db/schemas/agentSession.ts
  - src/main/ai/agents/runAgentTask.ts
  - src/main/ai/agents/taskRunSession.ts
  - src/main/ai/agents/taskRunResult.ts
  - src/main/ai/agents/agentTaskRunRetentionJobHandler.ts
  - src/main/data/services/AgentTaskRunService.ts
  - src/main/ai/agents/heartbeatConversion.ts
  - src/main/ai/runtime/types.ts
  - src/main/ai/runtime/claudeCode
  - src/main/ai/runtime/piDurable
  - src/main/ai/agentSession/durableNativeContext.ts
  - src/shared/ai/agentSessionRuntimeControls.ts
  - src/shared/ai/promptSuggestion.ts
  - src/shared/ai/piBuiltinTools.ts
  - packages/agent-runtime-pi-durable/src
  - src/main/ai/agents/prompt
  - src/main/ai/toolApproval/userDataSqliteGuard.ts
  - src/main/ai/toolApproval/piToolGate.ts
  - src/main/ai/messages/readConversation.ts
  - src/main/ai/mcp/servers/cherryAutonomyTools.ts
  - src/main/ai/mcp/servers/agentCollaboration.ts
  - migrations/sqlite-drizzle/0049_remove_legacy_pi_runtime_kind.sql
---

# Agent Session Runtime

## Purpose

Agent-session streams need a stable host for UI turns, persistence, live
follow-ups (steers), and recovery. The host must not know whether the
underlying agent uses a long-lived process, a websocket, one HTTP request
per turn, or Claude Code's SDK `query`.

The boundary is:

- `AgentSessionRuntimeService` owns Cherry's UI/session lifecycle.
- `AgentSessionRuntimeDriver` owns the concrete agent-session runtime lifecycle.

The built-in drivers are Claude Code and Pi Durable. Their
query/session transports, tool surfaces, approval gates, and resume formats are
driver internals behind the same host contract.

For the underlying Product Thread vs. Harness Thread ownership model, database schema,
pure transition policy (`resolveExecutionTransition`), reference-history handoff, and
post-cutover scoped autoGC, see [Agent Session Architecture](./agent-session-architecture.md).

## Next-prompt suggestions

Main starts prediction at the end of an eligible successful interactive root turn
when the runtime's declared `promptSuggestion` capability is `sdk` or `acp` and the live
connection exposes `predictPrompt`. Active sessions publish the effective declaration in
`AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId)` so both Main and the composer gate
predictions without guessing. `ai.agent.session.predict_prompt` consumes that existing
ephemeral result using the source reply and model IDs; opening a composer never starts another
native prediction.
Main checks attached-window focus before starting prediction; losing focus while it
is running does not invalidate the result. Main validates idle ownership, preference and Plan mode, and
cancels on input, context invalidation, connection closure or preference changes.
`ai.agent.session.abort_prediction` cancels the matching consumer request.
Tab or the text-direction forward arrow accepts editable text without sending.

Grok Build asks its bound ACP session for the next input with `x.ai/suggestPrompt`.
The CLI chooses the configured `prompt_suggestion` model. The composer reads the
result by reply ID and native model ID, so a local Agent can show a suggestion
without a Cherry model record. An empty native result leaves the composer empty.

Qwen Code pushes post-turn suggestions asynchronously over ACP extension notification
`qwen/notify/session/prompt-suggestion` after `end_turn` completes (when follow-up
suggestions are enabled in CLI settings and not in Plan mode). Its ACP harness buffers
or awaits the notification per active session until `predictPrompt` resolves, the next
prompt starts, or the session closes.

Built-in and local Claude Code enable the SDK's `promptSuggestions` option for
interactive cold and warm queries. Its native `prompt_suggestion` arrives after `result` through the existing
reader. Native suppression yields no host fallback. A resident native snapshot can seed
state until the next real user message; an observation gap clears it. This is not a
promise to restore suggestions from archived transcripts. Disabling the preference
updates the connection rebuild signature (and local Claude `reconcile`) at the next safe idle boundary.

Pi and Pi Durable use patched native `createQueryFork` APIs on the compacted effective
context. They append the Claude Code instruction from `src/main/ai/runtime/promptSuggestion.ts`
verbatim, preserving the active model, reasoning, session identity and tool declarations.
One ordinary streaming request aborts on the first tool call without executing tools.
Prediction writes no transcript, task, goal, continuation or parent reply usage state.
The pi-ai patch retains explicit parent cache breakpoints without adding any on the
prediction suffix; automatic server-side caching remains provider-controlled.
There is no invented timeout or minimum-reasoning override. Gateway owns billing.

Pi checks the documented two-assistant-message and 10,000-token cache gates, then
cleans wrappers/labels from the first text block and applies the documented candidate
filters (under 100 UTF-16 units, at most 12 approximate multilingual words). Display
checks reject control characters, command prefixes and recognized secret forms while
retaining the original text. Private vendor flags, backoff and unused-streak defaults
are not specified by the research and are not fabricated. Headless/autonomous turns
and history opening do not generate host predictions; a resident result can be read again.

## Ownership

| Owner | Responsibility |
|---|---|
| `AgentChatContextProvider` | Validates the agent session, persists the user row (plus a pending assistant row on a fresh turn), and either starts a turn or enqueues a follow-up through the runtime. |
| `AgentSessionDeliveryService` | Owns durable cross-Session delivery admission, FIFO scheduling, recovery, finalization, and delivery quiescing. |
| `AgentLifecycleService` | Coordinates archive, restore, purge, default-workspace changes, workspace deletion, and Agent-side backup quiescing; see [Agent Lifecycle](./agent-lifecycle.md). |
| `AgentSessionRuntimeService` | Owns the selected runtime entry and any other Pi Durable roots recovering in the same session. Each entry owns its connection, event consumer, turns, input contexts, persistence and idle timeout. |
| `AgentSessionRuntimeDriver` | Connects to one concrete agent implementation and exposes `send`, serialized `reconcile`, optional native input and slash-command operations, `close`, and an event stream. |
| `AiStreamManager` | Keeps the normal topic stream contract: start a turn, attach a follow-up subscriber to a live turn, pause the current runtime turn, and start the next runtime turn. |
| `AiService.streamText()` | Routes `request.runtime.kind === 'agent-session'` to `AgentSessionRuntimeService.openTurnStream()` and rejects agent-session topics that do not carry runtime metadata. |
| Runtime packages | Interpret native input, task, completion, content and invocation evidence once, and publish captured typed batches. |
| Runtime drivers | Map typed native facts into product events, bind product/native identities, and own one access/projection resource record per child. |
| Usage capture | Each driver exposes provider-invocation capture according to its transport. Pi uses native providers through the internal gateway and one gateway-owned billing path; native totals serve context/UI statistics only. Gateway-backed calls use AiService middleware. |
| Runtime timing | `AiStreamManager` owns the message clock. Drivers contribute provider/tool timing when their SDK exposes it; approval waits are captured independently from approval request to decision/abort. |

## Conversation terminals

Pi and Pi Durable shell tools share `TerminalService` with the Agent terminal pane. Native Bash/PowerShell calls remain fresh pipe processes; persistent terminals use separate `terminal_*` tools. Agent Stop stops turn-owned pipe work. Explicit background tasks, yielded persistent programs and user-controlled terminals survive runtime release while the app and conversation remain alive. Opening or closing a terminal view changes no process ownership.

After managed Pi Durable Bash returns a running receipt, a root task can continue its original reply on exit or timeout. An active request claims the result first. `AgentTaskNotificationService` owns claims, reply bindings and retry state. `TerminalService` reports resource changes and conversation closure. When the session queue has no accepted messages, `AgentSessionDeliveryService` runs the idle handler registered by `AgentTaskNotificationDispatchService`. The dispatcher checks ownership under the dispatch lock and asks `AgentSessionRuntimeService` to reopen the runtime if needed. A single in-flight batch per reply prevents duplicate delivery. Stop, takeover and branch invalidation suppress automatic continuation. The driver admits a native continuation and a metadata-only marker in one transaction. Only the matching run receives the notification as a system event. The notification carries status and an output cursor, grants no permissions and creates no user message. Retries reuse the marker and check the exact native submission for an answer.

Live terminal resources, uncertain cleanup and admitted launch preparation block workspace changes; an unchanged workspace remains allowed. UI-created terminals materialize deferred system workspaces before launch and recheck workspace identity afterward. Conversation archive/deletion closes terminal admission and managed process scopes. Workspace conversion waits for confirmed cleanup. Restore permits new terminal creation without restarting old executions. See the [terminal owner](../../../../src/main/services/terminal/README.md) for protocol and limits.

## Context usage

Each runtime package implements passive `ThreadHandle.contextUsage()` and publishes the same
result through `context.changed` and snapshots. Main forwards the common result into a
thread-scoped cache; renderer code does not parse native SDK categories or infer model capacity.
Connection replacement, model changes and compaction invalidate cached readings. Late reads
from an old connection cannot overwrite the new context, and child caches use child handles.

The full model window is distinct from input limits and compaction thresholds. Counts state
whether they are reported or estimated. Partial breakdowns are not rescaled to match a total,
and deferred resources do not occupy current context. Unknown reserves or free capacity stay
absent. Context reads neither submit input nor add billable usage records.

When a confirmed Claude Code reading includes the model window, the host answers `/context`
from the same reading as the composer and status pane. Otherwise the native CLI handles
the command. Used tokens are divided by the full model window. Free space
subtracts used tokens, the pinned output reservation and the SDK compaction buffer, with a
minimum of zero. Free space does not predict when compaction will start.

For windows of at least 100,000 tokens, the default output reservation is the smaller of the
declared output limit and 32,000 tokens. A window of at least 1,000,000 raises the ceiling to
65,536 tokens (also capped at 15% of the window). An absent limit defaults to 32,000.
An explicit `CLAUDE_CODE_MAX_OUTPUT_TOKENS` can request up to 128,000 tokens.

Claude Code receives 98% of the remaining input room, rounded down and clamped to
100,000–1,000,000, as `autoCompactWindow`. The bundled CLI typically triggers about 33,000
tokens earlier. A 262,144-token window with 32,000 reserved therefore triggers near 192,541
input tokens. This estimate depends on the CLI version. Ordinary sessions with a budget
apply no additional percentage. Without a budget the fallback ceiling is 80%. Only task
reuse sessions translate the Chat threshold into a percentage of the CLI window after its
estimated 13,000-token reply allowance. The integer percentage rounds down and can only
lower the CLI trigger. An explicit `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` takes precedence.

Pi and Pi Durable record section and tool provenance while preparing native context. Their
adapters expose individual memory-file fragments, skill catalog entries and tool schemas;
MCP classification uses explicit origin metadata. Codemode-only tools are deferred, and skill
bodies subsequently loaded through tools count as messages. Reads use committed provenance,
not a new filesystem scan or prompt render. Older unannotated sections remain prompt estimates.

## Retired heartbeat

Agents have no heartbeat. At startup, before JobManager's recovery,
`heartbeatConversion.ts` converts each schedule whose template still carries the
reserved `__heartbeat__` prompt into an ordinary task in place:

- The Agent's `heartbeat.md` checklist, without HTML comments, becomes the prompt.
- The task is named `<Agent name> heartbeat`, made unique, and runs from one
  bound conversation in the system workspace.
- Its id, interval, timeout, enabled state and pause metadata are kept.

A schedule whose checklist is empty, missing or unreadable, or whose Agent row is
gone, is deleted. Unfinished jobs that carry the reserved prompt are cancelled.
`heartbeat.md` stays on disk unread, and stored `heartbeat_*` configuration keys
are ignored. A converted schedule no longer carries the reserved prompt, so a later
startup finds nothing to convert.

## Background sessions and conversation navigation

`agent_session.type` distinguishes `conversation` from `background`. Every
scheduled task run executes in a new background session owned by its task
(`taskId`); owned child archives also use this classification and an
`ownerSessionId` pointing to the root product session. The type is internal
to Main and is not a renderer-controlled visibility flag.

Main also records why it created a session in `agent_session.purpose`. Existing sessions
default to `ordinary`. A `coordinator` or `worker` can use the same conversation type as an
ordinary session. Purpose alone grants no access.

`POST /pa/scopes/ensure` returns the global Personal Assistant's `agentId` and
`mainSessionId`. The caller cannot choose either target. Main creates both in the
same transaction as the binding. On later opens it checks their relationship and
both identities. A missing, archived or mismatched target leaves the
binding in place and returns a conflict. Opening the assistant never selects a replacement
by role or recency.

### Project configuration

Work manages workspace names and directories. `GET /pa/scopes` lists saved
settings. Reading that list or dispatching directly into a user workspace
does not create an `assistant_project` row. An accepted project assignment
or a project-owned plan can create the configuration and fixed coordinator
in its own transaction. Failed admission rolls back first use.

The first `PUT /pa/projects/:workspaceId` from Project settings uses
`expectedRevision: 0` and nonblank instructions. It can include a new name,
but cannot set a lifecycle state or overwrite a concurrent creation.
Saving instructions alone does not create a coordinator. Subsequent edits
must supply the last read revision. Renaming a workspace also advances the
project revision in the same transaction. A paused or archived project
requires explicit resumption or restoration.

The idempotent `POST /pa/projects` remains available to existing callers.
The [named-project command](./ipc-transport.md#personal-assistant) allocates a
managed directory. See [workspace deletion](./agent-lifecycle.md#project-workspaces)
for ownership checks and the history kept by global PA.

`POST /pa/scopes/ensure` with a `workspaceId` opens an enabled project's
fixed coordinator. Missing or mismatched bindings are reported for repair.
An unbound paused or archived project cannot start a coordinator. Each
coordinator has a separate history and uses the same built-in role instructions.
The global and project coordinators share `feature.personal_assistant.model_id`
and `feature.personal_assistant.reasoning_effort`. Creating a project preserves
both selections.

`GET /pa/works/:id/model` distinguishes the configured model from the model
recorded for the work's reply, when available. For a directly assigned private
Pi Durable worker, `PUT /pa/works/:id/model` can change the session override
for subsequent turns. Main checks the work revision, model version, project
access and model availability. The change leaves the Agent's default and
the recorded reply intact. A project delegation, its child workers and
ordinary sessions are read-only through this endpoint.

An explicit project scope, when present, belongs to that input. The global
composer requires no project selection. The original `workspace_id` and revision
remain stable in reminders. `list_work` returns current instructions and
authorized destinations. Main rechecks the workspace on acceptance.
`GET /pa/works` and `GET /pa/works/:id` accept a `workspaceId` query to
read project-visible work, including direct global assignments. These
reads do not start the coordinator or copy the global transcript. A request
admitted in the project keeps its work card title. For other work in the
same workspace, including work that predates project activation, the project
shows the assignment's acceptance criteria or the first nonempty worker
instruction. The global card keeps its original title. Ordinary session queries exclude
both kinds of bound coordinator even if the purpose field is damaged.

## Scheduled task runs

`taskRunSession.ts` opens each run's session. A new-session task starts from empty
context in the task's workspace. An existing-session task (`reuseSession`) forks its
bound conversation, the one its `agent_task_conversation` link flags as bound, at the newest successful
reply with a fork checkpoint. The fork is a background session of the task that
references the bound conversation's workspace and environment instead of copying
them. When the runtime has no desktop fork, the conversation has no forkable reply,
or fork preparation fails, the run starts from empty context in the same workspace.
Its audit row records `contextSource: 'fresh'` with the reason; a forked run
records `fork`, and other runs record no context source. A lost bound
conversation is replaced and bound as before.

The bound conversation is the Agent's conversation chosen in the task form
(`reuseSessionId`), or one the Agent binds through the `cron` tool. `add` binds the
calling conversation unless `reuse_session` is false, `update` with `reuse_session`
binds it, and `session_id` names another conversation of the same Agent instead.
Several tasks can bind the same conversation, and each task receives its own relay
turn when reporting into it; another Agent's conversation and background sessions
are refused. Without a bound conversation, the first run creates and binds it.
A task bound to a chosen conversation uses that conversation's workspace.

A run of a task does not start while another run of that task is running: the start
write in `agent_task_run` marks it `coalesced` instead, in the same transaction
that checks for a running record whose job still runs. The job output stays
`skipped` with reason code `run-in-progress` for older readers.

A run ends with a JSON result, `{summary, report}` (`taskRunResult.ts`). The summary
is one sentence for the user that states the result, and is stored in the audit row;
the report is text for the Agent in the receiving conversation, or null. The run
prompt (`scheduledTriggerFraming.ts`) tells a manual or catch-up run that it does not
start at the scheduled time. A run session's runtime enforces
the schema: Claude Code through `outputFormat`, Codex through `outputSchema` on
prompt turns, and Pi Durable through a root-only `onYield` hook that asks once more.
A final reply that is still not a valid result keeps its text as the report and
stores no summary.

A completed run with a report delivers it as a [cross-session delivery](#cross-session-delivery)
from the run session, with `replyPolicy: 'none'`, a `scheduledRun` envelope
discriminator naming the task, the run and the fire time, and a structured
`data-scheduled-run-report` part carrying the report text and run snapshot.
Acceptance is idempotent per `runId` while the delivery row persists, so crash
replay before job finalization returns the existing delivery without creating
a second report or conversation. An existing-session run delivers to its bound
conversation. A new-session run creates one ordinary conversation of the Agent,
named after the task and the fire time, that references the run session's
workspace and environment; the delivery is its first message. A null report or an
empty final reply delivers nothing, and so does every run that did not complete.
The receiving Agent relays the report in one turn. The renderer shows the delivery
as a default-collapsed one-line marker linked to the run record that users can
click to expand and inspect the raw report; global search and message exports leave
reports out.

The run's audit row links the delivery in the transaction that accepts it
(`report: 'pending'`), settles with the relay turn (`relayed` when the turn succeeds
or is stopped or interrupted, because the report already reached the conversation,
and `relay-failed` when the turn fails, when the relay failed admission, or when the
conversation or its Agent is deleted before the relay), and publishes run read-model
invalidation when acceptance or settlement commits. A report whose delivery is not
accepted is `undelivered` and stays only in the run session. Channels
the task subscribes for its Agent receive the relay reply; the run's own stream
reaches no channel. A run failure still sends the `[Task failed]` notice.

Run sessions do not outlive their use. Once a run completes and its report is accepted,
or it had none, `AgentJobsService.releaseRunSession` deletes its session through
`AgentLifecycleService.deleteRunSessionsPermanently`. The delivery names its sender
only by a soft reference, so it is still relayed and shown. The session of a run that
did not complete, or whose report was `undelivered`, stays for 7 days so the failure
can be read from the run record. A run replayed after a crash links a new session and
deletes the one it replaces. The daily `agent.task-run-retention` job deletes those
sessions, any completed run session that a busy runtime or a crash left behind, and
orphaned background task sessions no audit record links after a one-hour grace period. It
deletes them one at a time, so a busy session waits for the next sweep without holding
back the rest. It also deletes audit rows older than 180 days once their run session is
gone, or when they point at a conversation from before run sessions. Retention only
deletes background sessions, never a bound or report conversation.

The Agent reads a task's runs through the `cron` tool's `runs` action.
`AgentTaskRunService.listAgentRuns` pages the task's audit rows that carry the calling
Agent's id, newest planned time first, with an optional status filter; a task the Agent
does not own is refused. `cron list` adds `pauseReason` to paused and missed tasks
(`user`, `circuit-breaker`, `owner-unavailable` or `missed`), which `taskPauseReason`
derives from the schedule. `session_read` reads background sessions like any other, so
the Agent can open a retained run session through the run's `runSessionId`.
`cron pause` and `cron resume` call `AgentJobsService.pauseTask` and `resumeTask`, the
same commands as the task card and the Scheduled Tasks page; `resume` refuses a completed
one-time task and a missed task.

Conversations link to scheduled tasks through `agent_task_conversation`, owned by
`AgentTaskConversationService`. A task links a conversation while it is bound
(`isBound`) or after the task has delivered output or run directly inside it
(`hasDelivered`), and keeps the link after unbinding only when `hasDelivered` is
set so never-used bindings leave no stale relation behind; binding is a flag on
the link, so several tasks can bind one conversation. `agent_session.task_id` marks only
a task's background run sessions. Desktop DataApi and remote lists select ordinary
conversations before pagination, excluding background sessions and private PA
sessions even when pins or explicit ID filters are supplied.
The desktop sidebar and single-Agent panel each remember their own source,
status and workspace filters. Ordinary conversations bound to a task stay
visible. Conversations with task links but no active binding, such as retained
results, belong to the scheduled source and are hidden by default. That source
takes precedence over channel, imported and ordinary sources. These filters
leave history, search and direct navigation unchanged.

Remote session discovery also accepts an optional `taskId`. The task owner checks
visibility and Agent ownership before querying the task's conversation links.
Pinned and unpinned pages use the same filter; retained conversations remain discoverable
after their execution records are cleaned up. Desktop DataApi request fields are unchanged.

Latest-session selection, discovery search and empty-session reuse require an
ordinary-purpose conversation. The same boundary applies to ordinary session and
message routes, including mutations. Even with a saved ID, an ordinary caller cannot
read a coordinator or worker conversation, attach to its projection or use it as a
fork source. An ordinary session of the same Agent keeps its original entry.

Main uses `getConversationById` for ordinary reads. Internal execution and recovery
can use `getById` after checking the caller's authority. Possession of a session ID
or delivery ID alone grants no authority to read the conversation. Background activity publishes
detail/message changes without invalidating the conversation navigation read
models. Child output uses owner-scoped IPC attachment/control; it cannot open as
an independent root. Parent trash/restore includes its child archives, hard deletion
cascades their rows, and native-file retention includes their context identities.

Each child archive is identified by `(parentContextId, nativeThreadId)` and inherits
its backend from that parent context. The spawn tool-call ID records provenance;
continuing the same native Thread reuses its archive.

The appended migration classifies existing sessions only when retained job
records identify heartbeat execution — the fire ran on a schedule whose
template carries the heartbeat sentinel — and no retained job records identify
a different use of the same session. Unknown history remains a conversation;
classification never relies on a session name or workspace. Session/message
data is retained, and subsequent job retention cannot change the
classification.

This is a bounded classification within the existing session model. Separating
execution sessions from user-managed conversation membership is tracked in
[issue #20635](https://github.com/CherryHQ/cherry-studio/issues/20635); background-session retention and a dedicated activity UI
also require their own lifecycle and product decisions.

## Personal Assistant managed plans

A global conversation can create a project-owned plan using the active
`workspace_id` returned by `list_work`. An explicit project selection in the
conversation still constrains the owner. On the first eligible creation,
Main binds the project coordinator in the same transaction as the plan.
A failed creation leaves the project unbound. For `execution: "coordinate"`,
omit `target` to run on the project coordinator or supply `{ "kind": "coordinator" }`
to run on the global coordinator. A named coordinator target must already
exist. Retrying the same accepted request reuses the plan.

A [Personal Assistant plan](../job-and-scheduler/overview.md#handler-owned-schedules) hands off a durable occurrence to its verified target. Foreground user input (P0) wins at the next selection boundary. A ready scheduled occurrence (P2) competes with other background inputs by ready time and its waiting allowance. The terminal turn determines the execution outcome. Only confirmed execution failures count toward the three-failure pause. A rejected submission does not count. If admission is uncertain, recovery checks the original input before settlement. Successful execution resets the count even with an empty result. Publication settles separately. Missed occurrences are recorded without running them.

When an interrupted scheduled turn has reserved its local messages but Pi has no native binding yet, recovery checks for pending user input before preparing the branch and again in the admission transaction. This applies to scheduled execution and previously reserved owner wake-ups. A user input that wins either check leaves the reservation in place for the next idle pass. A turn that Pi already accepted stays on its original recovery path.

Managed Pi Durable execution and recovery use private contexts. Public and remote history, forks and reference-history handoff exclude their inputs and replies. Model diagnostics suppress request tracing and AI SDK DevTools and redact provider errors.

The interactive global coordinator can create, list and change [plans](../job-and-scheduler/scheduled-tasks-page.md) in the desktop app. The coordinator writes an executable instruction and, for conditional delivery, the notification condition. Main checks the current interactive request, scope and plan parameters. The full `plan_id` matches the desktop card ID. Changes require `expected_revision`. An existing session target uses `session_id`. Selecting work as owner requires `owner_work_id` and `owner_work_revision`. A work target uses `work_id` and `expected_revision`. The coordinator need not quote the user. A scheduled turn cannot call management tools.

Committed deliveries and schedule outcomes notify the session queue by reference. The queue reads the source records again. An execution target that also owns and receives the result receives one scheduling signal per settlement.

The local Plans dialog reads `GET /pa/schedules`. The dialog and the coordinator share one command for changes to instructions, delivery mode, conditions and timing. The `ai.pa.schedule.change` command verifies the window and the plan revision before accepting a change. Main supplies the operation ID for a manual run. An exact retry returns the original `run_id`, `plan_id`, `plan_revision` and current status.

A coordinator has one `cron` tool with a fixed contract for its role. The global
coordinator can use `add`, `list`, `update`, `pause`, `resume`, `remove`, `run`
and `runs` in an interactive request. The `run` action requests a single
execution. The `runs` action looks up recent runs of plans managed by this
coordinator, including project and work plans in the selected scope. A
project coordinator only receives `runs` for its own plans. The tool verifies
the current input at invocation. If several inputs are active, supply
`input_id`. An ambiguous or stale selection returns a tool error. Optional
`plan_id` and `run_id` filters narrow the authorized results.
Each result includes those IDs, `plan_revision`, `scheduled_at`, `status`,
`report` and `reason_code`. A lookup cannot switch the active run.
A work binding retains the original work and branch. Its reporting
coordinator receives status. Project plans use their project coordinator.
Ordinary sessions retain their original Agent-scoped `cron` tool. An ordinary
input or worker delivery never claims a PA schedule reminder. A plan with
`next_turn` awareness contributes one status to the next eligible coordinator
input. Opening an overview or talking to a different project leaves it
pending. With `wake`, the queue also checks immediately for pending work.
A status alone never starts a new model turn. Use `coordinate`
when the scheduled task itself needs a decision.

The coordinator can request an initial read-only check of authorized
sources when creating a plan. This turn cannot write business files,
notify the user or advance the regular schedule. The card reports when
the first completed initial check ended.

During a regular run the executing Agent chooses relevant tools and
comparison material. It can use its session history, Git or other
authorized sources. Reading a plan source creates no comparison record.
A valid conditional delivery does not require a prior observation or a
specific file read. If the Agent cannot verify the condition, it should
report `unable`.

A scheduled coordinator can issue instructions to new built-in workers. The global coordinator can also assign work to the plan’s project coordinator. Main forwards the saved instruction for that occurrence and leaves the original setup conversation out. Only that project can issue the next level of work. The existing delivery service keeps scheduled requests and their receipts at P2. Project progress leaves the original obligation open. Final receipts stay on private branches outside ordinary work cards.

For a run that delegated work, the first turn releases the model and leaves the execution open. Once its assignments have settled, the same private root receives one review turn. Missing or incomplete results carry an explicit status. Review cannot dispatch new work. Only this final turn can request delivery. The host checks the committed delivery request, current plan, file access and authorized recipient before publishing at the original local entry.

Conditional plans can record `no-change` or `unable` without publishing. Plans configured to report every run request a notice even when nothing changed. After successful settlement, a plan with that setting may use final text after the last tool call if an earlier client recorded a suppression decision. Initialization and silent plans keep their results private.

## System prompt ownership

`src/main/ai/agents/prompt/buildAgentPrompt.ts` assembles the shared Agent prompt. Each Cherry-managed prompt runtime supplies the Agent, workspace, agent-data path, and references to tools the session can call, then maps `{ base, append }` into its SDK.

The common materializer owns Cherry policy content, semantic authority, and the ordering of blocks carried through its `append` result:

1. instruction precedence when an Agent System Prompt exists;
2. bootstrap, identity, and memory context from `PromptBuilder` (`SOUL.md`, `USER.md`, `memory/FACT.md`);
3. variable-resolved Agent System Prompt text and its authority wrapper;
4. context required when `system.md` replaces a native base;
5. linked-channel security policy;
6. citation markers for the lookup tools the runtime actually exposes;
7. final-deliverable declaration through `mcp__files__report_artifacts`;
8. the effective agent reply language (global `agent.language` default + per-agent `configuration.language` override, when set — otherwise no language constraint; `getEffectiveAgentLanguage` with `AgentLanguageSchema` single-line validation).

Built-in Agent resolution and provisioning are part of this common path: an empty DB instruction field resolves the current localized bundled definition, the Assistant has a minimal fail-safe role if that bundle is unavailable, and persona/memory files are initialized under the Agent data directory before `PromptBuilder` reads them. A non-empty DB instruction remains user-owned. The bound Personal Assistant root uses its [bundled coordinator role](agent-prompt-layers.md#personal-assistant) even when the database contains other instructions. Prompt variables such as `{{username}}` and `{{model_name}}` are resolved identically for every Cherry-managed prompt runtime.

Runtime adapters own only native mechanics:

| Runtime-neutral Cherry policy | Runtime-specific carrier |
|---|---|
| Open Agents can select a custom base with `system.md` except for [bound PA roots](./agent-prompt-layers.md#personal-assistant). Cherry append applies to either base. | Claude maps into its preset/custom prompt, Pi uses system/append overrides. |
| Common append text and block order | Claude uses the preset's `append`; Pi uses `appendSystemPromptOverride`. |
| Workspace instruction authority | Claude uses native `CLAUDE.md` / `AGENTS.md` loading with `claude-md-and-agents-md`. Pi and Pi Durable load Pi's native context files. Claude Code and Pi Durable skip native project instructions for sealed Agents. |
| Enabled managed skill content | Claude injects plugins and settings. Pi uses `additionalSkillPaths`. Pi Durable combines bundled skills with managed and workspace skills for open Agents and uses only bundled skills for sealed Agents. |
| Current workspace guarantee | Each driver supplies cwd/workspace context through its native base or the common custom-base compensation block. |
| Coding/runtime handbook and native tool snippets | Owned by each runtime's native base, never copied into the common materializer. |
| Legacy tool arguments | Pi Durable strips Cherry's retired `intent` argument before tool validation and execution when an object schema does not declare it. No model-specific prompt or extra field is added. |
| Bash sandbox limits and the `dangerouslyDisableSandbox` escape | A sandboxed Claude Code session appends `SANDBOX_PROMPT_GUIDANCE` after the common append, because the CLI reports a blocked file access only as the command's error. Pi Durable states the same limits in its sandboxed tool description. Neither enters the common materializer, because only a sandboxed session may run with them. See [Tool Approval](./tool-approval.md). |

Claude Code uses its bundled `agents-md@builtin` plugin to load workspace instructions. Nested `AGENTS.md` files follow the native text `Read` behavior; Cherry does not inject them before `Edit`, `Write`, or other tools. Sealed sessions retain `settingSources: []` and do not automatically load workspace instruction files.

Do not add Cherry policy directly to one driver. Extend the common materializer, pass any runtime-derived capability fact into it, and add integration assertions for every Cherry-managed prompt runtime. This module is main-process orchestration, not a cross-process contract, so it does not belong in `@shared`.

[Local CLI runtimes](./local-agent-runtime.md#ownership-and-routing) own their configuration and use a provider-free execution identity.

Selecting a Cherry-managed model from the desktop conversation composer updates the conversation override and the Agent default in one write transaction. The profile pane model selector updates the conversation override. Conversations that use the default and scheduled tasks pick up the new Agent default on their next turn.

## Fresh turn

1. Renderer sends `ai.stream.open` for topic `agent-session:<sessionId>`.
2. `AgentChatContextProvider` validates the session:
   - the session must have an agent and workspace;
   - system workspaces are materialized under Cherry's managed root, while user
     workspace paths must already resolve to a directory;
   - the agent type must have a registered runtime driver;
   - Cherry-managed model runtimes require an effective model. Interactive turns and
     cross-session deliveries use `session.model ?? agent.model`. Other headless turns,
     including scheduled runs, use the Agent default (see
     [Agent Prompt Layers](./agent-prompt-layers.md#update-and-variable-lifecycle));
     native CLI runtimes validate their own prerequisites and use a provider-free execution identity.
3. The provider atomically saves:
   - a `user` message with the submitted parts;
   - a pending `assistant` message with the selected model id.
4. The provider calls `AgentSessionRuntimeService.beginTurn(...)`.
5. `beginTurn()` returns:
   - a runtime persistence listener;
   - a runtime terminal listener;
   - a trace flush listener for `agent-session:${sessionId}` history files;
   - a `turnId`.
   Follow-up messages are not queued here — they live on the session
   entry's `runtimeState.queue`, appended by `enqueueUserMessage()`.
6. The prepared model request includes:
   - `runtime: { kind: 'agent-session', sessionId, turnId }`;
   - `messageId` set to the pending assistant row;
   - seed `messages`: the user row plus the empty assistant row.
7. `AiStreamManager` starts the execution. `AiService.streamText()`
   detects the runtime metadata and calls `openTurnStream()` instead of
   building a generic `Agent`.
8. `openTurnStream()` ensures there is a runtime connection and admits
   the turn by calling `connection.send({ message })`.

### Plugin turn observers

Fresh submissions and queued replies that require a host send share the
`admitTurn()` boundary. Before sending, Main gives `agent.turn.before`
observers up to three seconds in parallel, then rechecks the active turn and
connection. Cancellation ends the wait. Observer failures and timeouts leave
the turn free to proceed. A runtime that already started work can only report
its start after the fact. The hook distinguishes `timing: 'before-send'` from
`timing: 'already-running'`. Only the first permits a pre-edit baseline.

Only a terminal event with `boundary === 'turn'` dispatches `agent.turn.after`.
The event identifies the session, assistant message, workspace and outcome.
Neither hook carries prompt text. Observers that publish derived data should
notify their own consumers once the write completes. Stream completion alone
does not establish that the data is ready.

## Live follow-up

### Message branches and execution targets

Agent archives have one hidden root and `parentId` links. `agent_session.activeNodeId`
selects the displayed path; it is separate from a runtime entry's captured execution
head. The shared sibling navigator follows the newest immediate child by
`(createdAt, id)` at each level beneath the chosen sibling.
Selection is a SQLite operation and never opens or resumes a harness.

Dispatch captures its parent before asynchronous validation. If the parent has
already advanced, a fresh send is rejected; merely viewing another branch does
not retarget it. Before sending to another branch, the runtime closes an idle
connection or rejects the send if work remains unsettled. Pending placeholders,
queued turns and late output retain their originating branch.

Renderer acknowledgements refresh the selected path from Main. Live assistant
overlays apply only to messages on that path, so a late acknowledgement or stream
chunk cannot insert another branch's answer into the current view.

### Personal Assistant admission

A coordinator keeps the same Agent, main conversation and memory directory.
The global and project entries read one set of [coordinator settings](./agent-prompt-layers.md#personal-assistant).
Each entry still owns its workspace, history and delivery obligations. A worker
continues to use the settings of its actual execution session.

`GET /pa/scopes/binding-status` inspects the selected scope without provisioning it.
Only a trusted app window can request `ai.personal_assistant.restore_session`.
Main resolves the archived session from the scope and verifies its owner, role,
workspace and archive timestamp again after preparing workspace storage. Restoration
uses the normal lifecycle locks and restores the original conversation. A missing
record, changed ownership or incompatible workspace remains blocked. The recovery
card links to the existing full-profile backup flow and never selects a different
session or resends an uncertain input.

Main submits a user's message through `coordinatorService.submit` for the fixed
global or project session. Main resolves the binding from the requested scope and
rechecks the project before admitting input. The ordinary renderer stream cannot
grant this access by passing a session ID. A caller waiting on the topic lock retains its request. Main tracks
only its identity and order during that wait.

The existing delivery service owns the event subscription, startup recovery,
idle notifications and retry sweep. Notifications carry references to committed
input or delivery records. A wake-up asks the owner to recheck one session.
Repeated wake-ups can share one check. Each distinct message keeps its own ID.
Recovery includes the global session and active projects with valid bindings.
It skips unbound projects without starting a conversation. A direct work receipt
claimed before a project was paused or archived can still settle once in its
original conversation. New claims and dispatches wait for an active project.

Both the delivery owner and the runtime's queued-turn launcher take the same
topic lock and wait for terminal persistence. An eligible user input takes
priority over a work receipt. Receipts on other branches stay pending without
blocking the selected branch. A receipt arriving during a turn waits. Main
rechecks the branch, the original completion request, both participants and the
current binding before claiming a receipt. A receipt opens a headless turn
without a user response channel or implicit tool approval.

A busy submission records the selected model and effective effort on the existing
user row. Queue dispatch and restart recovery recheck that selection. If
the model or effort becomes unavailable, the input stays pending. Older
rows without a model use the shared selection. Idle manual compaction uses
the current selection even when the last turn used a different model.

A native Steer or explicit Follow-up keeps its original ID. An unknown receipt requires
reconciliation. A live rejection can return an input to the front of the queue
only after Main releases its native binding.

On restart, an older unclaimed input on the selected branch takes precedence
over a fresh submission. Pi leaves later Main-owned Follow-ups staged. If a
binding survived a crash, Main checks the original store, thread and input ID.
It releases the binding only when that store proves the input was never
accepted and the binding still matches under the topic lock. A verified
terminal input keeps its binding and native ID but no longer blocks the next
message. An inconclusive check keeps later work waiting. Main rechecks the input version and links the
reply placeholder in the same transaction as the claim. Paused or answered
inputs are excluded from this fallback.

### Personal Assistant work requests

Both Pi roots can use `list_work` and `dispatch_work`. The global root can
also use `coordinate_project`. In an interactive user turn, either root can
use `cancel_work` on its own directly assigned work. A global cancellation
can reach the current children of a project assignment. Direct project
input stays in its workspace. Both roots
can answer their own users with text, files, UI or navigation links.
A project handling a delegation reports exclusively through `reply`.
New work inherits the project, so `dispatch_work` can omit `workspace_id`.
The project can assign only the default worker in that workspace. Custom Agents, ordinary
sessions, worktrees, other projects and child threads are outside that
delegation. [Scheduled runs](#personal-assistant-managed-plans) have their
own dispatch restrictions.

Main checks the native conversation, placed input, tool call, pending reply
and current permissions at execution. A fork, script or guessed tool name
cannot grant access. A policy change before execution blocks the call.
When several eligible inputs share a turn, supply the intended message's
`input_id`. Without it, `list_work` returns only the eligible IDs in
`requests`. Dispatch, cancellation, publication, replies, history queries
and plan management require a selection in this case. A single eligible
input can be implicit.

A global coordinator can look up saved project instructions without
starting the project coordinator. On an unscoped interactive user input,
find an active project in `list_work`, then pass its `workspace_id` to
the same tool. The response includes `project.instructions`, the project
revision and the caller's authorized work in that scope. The filter lasts
for one read. It cannot select a different target for subsequent actions.
An admitted project input, a project coordinator and a scheduled turn
remain limited to their existing scope. A background receipt cannot
select another project.

In an interactive user turn, either coordinator can select an eligible
ordinary Agent conversation by `session_id` without manual linking.
`list_work` offers recent targets in scope. Pass `work_id` to inspect one
deliverable and its verified receipt when available. For a public top-level
result, `receipt.delivered` reports whether the existing message projection
confirms delivery to the user. Completion alone gives no such assurance.
A known ID can be
reused across inputs. Main checks the target, branch, workspace, environment and runtime
again at admission. The model neither supplies nor receives a `grant_id`.
Chat topics, coordinators, private workers and dedicated task conversations
are excluded as ordinary targets.

The coordinator versions of `session_search` and `session_read` require
interactive user input. Receipts and scheduled turns cannot use them.
Search defaults to visible ordinary Agent conversations in the request's
scope. Use `agent_id` or `session_id` to narrow the search. Ordinary history
excludes private work. Searching or reading a private worker requires an
explicit `session_id` and a single visible, verified delivery for that
session. Pass `work_id` to `session_read` to disambiguate work. A work
read follows the verified reply or delivery anchor and fails if it is
unavailable. Page with `cursor` and `limit`, or read a specific `message_id`
and optionally its `tool_call_id`. History queries leave the worker idle,
omit attachment contents and grant no right to revise earlier project work.

Main assigns `item` when it accepts work. Each success returns
`accepted: true`, `item`, `work_id`, `revision`, `session_id` and `delivery_id`.
After validating access, Main returns the original receipt for identical
normalized arguments from the same coordinator and input. Independent
copies need distinct titles. A new user input can repeat the same request.
Main creates a worker and its first `completion` delivery
together with the work revision. The default executor is Cherry Assistant.
For new work the coordinator omits `session_id` and `agent_id` unless the
user names a target. A conversation listed by `list_work` is only a candidate.
When supplied, `agent_id`, `workspace_id` and `environment_id` select the
executor, workspace and active worktree. Explicit choices take precedence
over recent activity.
An unscoped new worker receives a separate managed directory.
Each accepted slot, including work assigned by the project, counts toward
the original request's limit of 64. A transaction that rolls back leaves the
slot available. To revise a deliverable, pass the `delivery_id` of the observed
version. Main resolves its work and revision before checking ownership and
the current version. An exact retry can return a receipt for an earlier
revision without creating a new one. A transfer also requires `transfer: true` and
the `session_id` of a different eligible conversation in the same workspace.
A stale version cannot redirect a new write.

`dispatch_work` and `coordinate_project` accept a single assignment or
an `items` array. Only `input_id` can be shared across a batch. Main rejects
invalid structure and unsupported fields before admission. Use a single
call for a new worktree. Main checks each target separately and returns
results in request order. A failed item returns its `title`, `accepted: false`
and an error. Failures do not reserve numbers. When acceptance is uncertain,
compare `list_work` entries with the original request and available arguments.
Retry only missing or failed items when safe. A call that never started has
no work record.

Each successful dispatch returns its acceptance to the current model loop.
For mixed requests the coordinator answers immediate questions before
dispatching. It can still make a second assignment or correct a failed
item after acceptance. When only background work remains, it ends the
turn without calling `list_work` to check progress. Acceptance never
starts a separate turn. The worker or project continues independently,
and a later receipt can wake the requester. A successful dispatch leaves
completion and public delivery outstanding.

Revisions retain the original branch, executor, workspace and environment.
An initial delivery to an ordinary conversation uses its validated branch
head. The conversation stays available through its usual entry. Main
rechecks the recorded target, revision and access at claim time and when
reading the completion. A work delivery grants
neither unattended approval nor access to notification channels.

Internal routing does not prompt the user. Main follows the current delivery
and its parent assignment back to the PA conversation that started the work.
The worker owns the pending call while the coordinator can finish or accept
other input. The work card and `list_work` show `blocked` with `awaiting_answer`
for a live worker question or `awaiting_approval` for a tool decision. If a
parent assignment has both, its summary shows `awaiting_answer`. Each request
remains independently actionable. The summary exposes no questions, answers
or tool arguments. Once the last request settles or is withdrawn, both views
return to the underlying delivery state. See
[Personal Assistant approvals](./tool-approval.md#personal-assistant-approvals).

`cancel_work` targets one `delivery_id`. Under the session lock, Main checks
the current revision, owner and parent assignment. `requested: true`
acknowledges the request. Check the resulting status before reporting
cancellation. A queued request settles once. A running request needs a matching,
independently interruptible turn. If ownership is unclear, Main leaves the
turn alone and reports the unresolved request. Recovery checks the original
native input and preserves an already committed result. A paused native
delivery waits for confirmation of the original outcome. Ordinary delivery
queries omit managed requests and receipts. The local conversation can show
handed-off instructions without publishing internal addresses. Desktop
branch selection and deletion require a visible target, even when branch
traversal follows internal messages. Removing the handoff preserves the
privacy of its replies. A desktop edit may remove a handed-off attachment,
but cannot add or substitute files in the original delivery.

If Pi places an input before Main records its acknowledgement, the first
active snapshot identifies the unfinished input on reopen. Main confirms
the pending root only when the stored input binding, store and thread all
match. The resumed worker must still pass the live tool and material checks.
A restored Pi Durable turn can be interrupted for its original delivery
only if the persisted reply still has that one input and matching context.
Shared replies, independent background work and successor turns do not
qualify for this cancellation.

### Project assignments and replies

`coordinate_project` selects the project by `workspace_id`. Main commits
a private `none` delivery, the accepted work
revision and an `assistant_assignment` row. The start records the original
reply anchor, project revision and acceptance criteria. Consuming the
start releases the runtime turn. A later worker result can wake the same
project session to decide what to report.

For routine progress, use `reply` with `final: false`. Main records the
update as `consumed` without a pending turn, even after restart. Set
`needs_attention: true` only when the owner must decide or unblock work
now. The result includes `attention_queued` for this request. Private
schedules record progress and return `false` without waking the owner.
Recorded updates do not move the conversation head. The final report
retires unclaimed requests for help on that assignment. It does not interrupt
a turn that has already claimed one. While a user-initiated project assignment is
open, the owner can call `list_work` with its `work_id` to answer a status
question. The matching `work[].progress` contains `message_id` and `message`
if the latest update passes verification. An unfiltered listing omits progress.

An unqualified `reply` requires one unambiguous target. Otherwise select
the `assignment_id` from the reminder or `list_work`. It is the original
project start's `delivery_id`, even on a later child receipt. If a turn
can replay a final and report on an open assignment, specify which one.
An accepted assignment that has not started cannot take a report yet.
Wait for that input. A final report requires `outcome` and progress omits
it. Only success or partial reports can carry attachments.
A successful reply returns `reported`, `final`, `assignment_id` and the
report's own `message_id`. A progress notice leaves
`deliveryInReplyTo` empty and keeps the original review time. Only the final
notice references the start there. The final outcome and its delivery
commit together. An identical retry returns that delivery, while a
conflicting final or a late progress update fails. Only the coordinator that
received the original user request can publish the result to that user.

When several public assignments are open, `list_work` can return
`assignments[].results` for each assignment eligible for a reply. Select each
result by its producing `delivery_id` and `file_entry_id`. Main verifies the
pair against the selected assignment at reply time. A different assignment
cannot attach those files, revise the child work or cancel it.

A coordinator cannot close an assignment while a child is pending or
a child receipt still awaits delivery. The tool returns
`CHILD_WORK_PENDING`. The coordinator can report progress and yield.
It can settle the assignment while handling the last receipt. A failed
worker with a verified receipt can contribute to a partial report.
A final `partial` reply can return files from verified successful children.
The requester can publish those files while the card still indicates
that the overall result needs review.
Missing or unverified evidence prevents a successful final and returns
`CHILD_RESULT_UNVERIFIED`. Explicit requester cancellation has its own
path that also stops the outstanding work.

The coordinator follows the latest user instructions when choosing whether
to wait, publish individual results or send one report explaining any gaps.
A batch creates independent assignments. Publishing one result leaves the
other assignments open.

A text answer can cover one or more successful results from the same
request. In `send_to_user`, `covered_delivery_ids` lists exactly the dispatch
`delivery_id` values the answer covers. A reply to the current receipt
alone needs no list. When covering additional results, include the current
one. Only `answer` accepts this list. Main checks 1–64 distinct IDs,
ownership, current revisions and successful receipts. After Pi commits the
response, a later receipt cannot publish a result the response covered.

Project coordinators can retry an initial worker assignment across receipt
and review turns under the same parent delivery. Main checks the new
turn's identity and matches the original arguments. To change an accepted
assignment, include the corresponding `delivery_id`. Project pause keeps accepted work queued. A changed
instruction or an older active decision that crossed the pause boundary
requires review. Other eligible inputs on the branch can still run.

After native recovery and on the existing delivery sweep, Main reconciles
open project assignments. A pending worker or unread receipt keeps an
assignment open even when its initial turn failed or was interrupted,
or another child's receipt failed. A confirmed routing failure before
the project started, with no reply or downstream work, produces one
failed final receipt for the requester. An unknown outcome or lost
evidence requires review. A verified request for help delays automatic
review of that assignment while the parent has it queued or is handling it.
Once the parent consumes the request or delivery fails, the next sweep
checks the assignment again. Progress recorded without requesting attention
does not delay review. If a successful start has no final and all child
results are accounted for, the owner can receive one review notice on the
original branch. An unanswered review marks the assignment for manual
review. Recovery never resubmits a consumed start.

Each assignment is checked in its own write transaction. An unexpected
assignment-local failure rolls back that transaction. The sweep continues
with other assignments and reports the failures at the end. Database,
transaction and service failures or cancellation stop the sweep. Write
quiescence prevents the next transaction from starting. Main still
notifies readers about changes that have already committed.

The 24-hour checkpoint leaves the original public assignment eligible
to continue, including after a long project pause. It still limits
reporting from another assignment's turn and the lifetime of private
scheduled assignments. A pending assignment protects its source, target
and branch anchors during archive, reassignment, deletion and editing.
The lifecycle owner checks before teardown and the database checks again
before mutation.

### Work locations and edits

For a new direct assignment, `dispatch_work` can request `new_worktree`
with an explicit or selected Git workspace. A separate approval describes
the effect even in the coordinator’s default `auto` mode. Main uses the built-in VCS provider
and the [fork resource journal](agent-session-fork.md#personal-assistant-checkouts).
An explicit existing checkout, a new checkout, and a continuation are
distinct choices. A missing or released checkout cannot fall back to the
main directory. The built-in Git provider records a canonical path. If a
link redirects that path, Main refuses both preview and dispatch. Main
verifies the selected directory identity at admission, at claim and again
on the active worker's native tool calls.

Managed Pi workers use the session's native `read`, `edit` and `write`
tools with Cherry's usual approval policy. A user can approve an eligible
write outside the working directory. A worker can revise a draft without a
separate read. Pi matches the requested text for `edit`. A full `write`
can overwrite an existing file, including changes made since the last read.

Before approval, Main binds the resolved destination to the delegated
tool call. Pi queues writes to the same path within the process. Before
handing the write to Pi's filesystem implementation, Main checks the live
delegation, workspace identity and resolved destination again. Managed
storage stays protected. A worker cannot write through a file with multiple
hard links. Revocation cannot interrupt a filesystem write already in
progress. Other writers can still modify the file concurrently.

### Selected work materials

When the global coordinator calls `coordinate_project`, Main forwards the
complete text of the selected user input to the project's fixed session.
Separate parts carry optional project guidance and the acceptance criteria.
If one input mentions several projects, each assigned project coordinator
can see the full input in its session history. Other inputs in the same
turn remain separate. Use `input_id` to identify the intended input.

Either coordinator can use `dispatch_work` to send a worker a self-contained
`message`. The worker receives that instruction and the selected files.
Main does not append the parent request or check whether the instruction
appears in it. The work card's global title stays with the sender.

A coordinator can pass an uploaded file's `file_…` handle from the input
directly in `attachments` to `dispatch_work`, `coordinate_project` or
`cron` when creating a plan. `list_work` lists the same references for
that input. A file without a unique handle, such as a newly linked
project file, uses its position (for example, `f2`). Positions are local
to each input and can change on the next handoff. Names are for display.

Main resolves the selection inside the authorized input before computing
the intent fingerprint or saving plan sources. The plan card, scheduled
input and `schedule_read_source` use the same references. The stored source
position still identifies the same selection on retry. The transaction
rechecks the delivered parts, source, destination and grants together.

Invalid dispatch arguments or a label missing from the selected input
return a tool error to the model. No work or approval card is
created. A corrected call goes through the same delivery checks.

In a user-initiated turn, a coordinator can use the exact handle of an
earlier upload on the same visible conversation branch. Use `read_file`
with `filename` or `to_markdown` with `path`. Main verifies the original
user input and its live file reference before and after the read. A
historical read does not grant permission to save, forward or schedule
that upload. A queued input, internal receipt or different branch cannot
supply a historical upload.

If a work revision needs no new material, pass the original `delivery_id`
and omit `attachments`. A selection outside the current input returns a
correction before that item is admitted. The same correction applies to
direct dispatch, approval preview and individual batch items. When a plan
contains incompatible fields, the tool identifies the fields to correct.
Inaccessible and unknown targets remain indistinguishable.

A managed Pi delivery uses attachment handles for `read_file`,
`to_markdown` and `save_attachment`. The active root tool call must own the
delivery. At each handoff, Main verifies the sender's selection and commits
the recipient's file reference with the work. For managed uploads, subsequent
reads use that reference, the file entry and the active delivery. They do not
depend on retaining every upstream attachment reference. Missing or trashed
files, removed target references and revoked work remain unavailable.

A private worker or an ordinary session acting on a revision can read an
earlier upload along the same unbroken chain of authorized revisions.
An ordinary session requires the exact handle. Other work, unrelated
conversation uploads and other branches stay out of scope. This access
does not authorize saving a copy or publishing it. Scheduled work uses
only its plan's sources.

For `read_file`, pass the attachment handle as `filename`. If the caller
uses a display name that uniquely identifies an authorized attachment in
the current input, the reader suggests its handle without opening the file.
An ambiguous name yields no suggestions. Historical uploads still require
their exact handles. Main rechecks access after reading, then returns the
reader's text or sanitized error. An invalid grant or failed workspace
snapshot returns a generic error without exposing paths or internal IDs.

An upload retains its stored bytes. A project file selected in the desktop
picker stays linked to its authorized path. A direct assignment or a handoff
through the project coordinator can pass the selected file within that
project. Main rechecks the source, project and file when reading it. A
changed binding, escaping symlink, removed source or revoked grant prevents
another authorized read. An invalid selection does not hide other files
with valid grants. Main asks the selected session driver for its current
attachment capability at acceptance and again when the executor claims
the input. Pi checks mounted readers and disabled tools at both points.

Main streams a verified snapshot of a live workspace attachment into a
temporary internal entry for `read_file` and `save_attachment`. It releases
the entry after the call. The next call reads the source again. The 100 MB
limit for document conversion applies to `to_markdown` only on this path.

Saving a copy rechecks the grant during publication. A saved copy follows
the access rules of the destination workspace. Sessions using other
worktrees may see different files.

During an assignment, the project coordinator can use `report_artifacts`
to stage its own workspace files privately. Each snapshot stays with the
assignment across turns. A final `reply` with a successful or partial outcome
can select these files and verified results from the assignment's current
workers. Pass the returned `delivery_id` and `file_entry_id` pairs in
`attachments`. Only the selected files reach the assigning coordinator.

The worker reports files explicitly through `report_artifacts`. Only files
under its execution workspace can become retained snapshots. A successful
completion carries the authorized last response and registered outputs.
Working notes, tool arguments and other file parts stay with the worker.
The registration survives reopening the database and removing the original
workspace copy. Main verifies access before reading each output and discards
unreferenced snapshots if registration fails. Revocation cannot retract bytes
already read.

### Public responses and work cards

Main records a private `paInput` marker on the accepted user message,
including a queued Steer or Follow-up. Recovery reuses the same entry.
A card selection pins a work reference and revision. Main checks
the selection before accepting the input and again before dispatch,
cancellation and publication. A request can publish progress on its own
successor revision. A newer revision from another request requires a new
selection. An internal delivery with a user role cannot create a public
input.

The live request identifies the local recipient. Use `send_to_user` for
text, `render_ui` for an interactive view and `navigate` for a link the user
can open. `report_artifacts` accepts an `artifacts` list. Each item names
either a finished file by `path` inside the coordinator's workspace or a
verified result by `delivery_id` and `file_entry_id` from `list_work`.
When specifying a `work_id`, include its `expected_revision`. Results must
belong to the selected work. A report can include other verified files
from the same request if it includes the current receipt's result. The
file list determines which producers are covered, in the selected order.
Replaying the identical file selection for the request and its receipt
reuses the declaration.
A conflicting summary fails. A new user request can ask to resend the files.
On direct delivery the model receives `message_id` and the number of files
in `delivered`. Pi retains the full selection in its structured tool details
so a model-facing output limit cannot truncate the public file list.

For a simple direct question, the first call to the built-in
`mcp__workspace__send_to_user` carries the complete answer in `message`,
even when the user rules out external tools. If no action remains,
`end_turn: true` lets Pi finish after a successful call without another
generation. The root turn must have one placed input and the current batch
must contain just that call. Main checks the tool result and input binding.

- `send_to_user` must declare an `answer` (the default kind) for the current
  input. In a background turn, Main must verify a successful receipt with
  a work ID and confirm that this turn owns its delivery.
- A project can use `reply` with `final: true` and `outcome: "success"` on the
  current input’s own assignment, including when handling its last child
  receipt. Reporting on another assignment leaves the turn open.

Scheduled runs and their delegated assignments, progress, notices, errors
and dispatches cannot end the turn this way. A queued input retains its
normal handling.

Main binds the source input and file references to each declaration.
Pi commits the result on the original tool part. The public view reads
successful parts in reply order, including archived tool results. Replaying
one declaration keeps its ID. Two separate calls can have identical text.
A failed or preliminary result adds no public entry. A local response
does not confirm delivery to another application.

A short text block before a regular tool can label the wait indicator for
one live interactive input. Steering clears it. Final prose, reasoning and
private receipts stay out of the public view. Restart restores committed
parts and work cards without the temporary label.

The upgrade reads old replies from a read-only archive on their source
messages. New replies use session parts exclusively. Scheduled notices
come from settled task runs and need no synthetic assistant message.
For an eligible scheduled notice, `queued: true` leaves publication pending
settlement. Scheduled files use `schedule_request_delivery` within that run.

`GET /pa/conversation` returns public entries and current work cards for the
selected coordinator. The project overview can also show a global assignment
for that workspace. Its continuation returns to the global conversation.
A project user’s own work continues in the project conversation. Neither view
exposes the worker transcript or transfers ownership when a card opens.
`GET /pa/works/:id` uses the stable work reference. The card reads the
accepted delivery, executor and verified receipt. A missing authorization
blocks the card and hides its files. Private worker text stays in the
execution history. After a commit, a DataApi change
invites open windows to read the view again. Reopening after a lost event
reads the committed entries directly.

Global and project PA share the Session shell, composer controls, virtual
list and message frame. Input history comes from the current coordinator's
public user entries. The timeline interleaves work cards and live requests
with public entries. It never opens ordinary Session history.

For answers from the same reply, input and work revision, `replyGroupId`
identifies the first public declaration in the group. Only adjacent answers
with the same group ID share a row. Each declaration keeps its own ID and
position. Copy, read aloud, notes and document exports use the row's public
text. The message header uses the recorded author and model when available.
Changing the coordinator model does not relabel earlier answers. Archived
entries without a group ID and scheduled notices stand alone.

Each coordinator has its own reading position. Pending question cards stay
mounted off screen. The right sidebar lists each question by request ID and
groups linked tool approvals by work. Selecting a question scrolls to its
original card without creating another form or changing the draft. GenUI drafts are keyed by coordinator session and
public entry, and submission rechecks the original entry before sending.
PA work and Subagent tasks share the same status row. Opening a PA row
shows the work details, including its full ID and revision. The separate
edit action continues that specific revision even when titles match.
The work inspector leaves the coordinator composer usable. While open, it
reads `GET /pa/works/:id/process` with the expected revision and entry
scope. The card and inspector use the same evidence for public delivery.
A status answer can reference a work ID and revision while the worker
is running. The reference alone cannot mark the result delivered, even
after the worker finishes. Delivery requires a verified receipt and a
committed response to it, confirmed coverage by a summary, or publication
of a registered result file for that delivery. Main selects only the
worker reply claimed by that delivery. A project handoff shows its verified
child work. The project coordinator can report on several assignments in
one turn, so its entire turn cannot be attributed to one card.

The inspector reuses Session tool rows, plan and task progress, and recorded
edit hunks. A child view follows the spawn call through its native parent
context. Older child messages load on demand. Tool details remain read-only.
Follow-ups stay in the coordinator composer. Existing ordinary sessions keep
their own entry.

Opening a Subagent row still shows its execution flow. Same-name plans
retain their ID suffixes, expanding them to full IDs on a collision.

At a Pi yield, Main can claim at most one correction for each direct
user input with neither a committed public response nor an accepted
delegation. A progress update alone leaves the input unanswered. A
committed answer or notice counts as a response. Work receipts, upward
reports and scheduled runs never trigger a forced public reply. Main
sets `paCorrected` on the source message when claiming the correction.
A queued input or a crash may prevent it from running. If a direct
request settles without a valid outlet, the public view exposes a
retry state. It never substitutes the model's private final text.

An ordinary conversation used for PA work keeps its own interactive questions.
Questions from a PA delivery return to the originating PA entry. Desktop history
can show the authorized handoff in its original session. A copy in a fork
does not authorize the attachment tools. External history, diagnostics and
exports exclude private work. For a mixed session, Doctor retains ordinary
user questions and status evidence but cannot send raw logs, provider
errors, requests or the native transcript to its model.

### Follow-up admission

If the same topic already has a live stream, `AgentChatContextProvider`
does **not** create a new assistant placeholder and does **not** call
`beginTurn()` again. It persists the new user row, hands the message to
`AgentSessionRuntimeService.enqueueUserMessage(sessionId, message)`, and
returns a `PreparedDispatch` with `models: []` so `AiStreamManager.send()`
takes the **inject** path — which for agent sessions only upserts the new
subscriber onto the running stream (no message is injected into the
execution; chat's abort-and-restart does not apply here).

A live follow-up is a **steer**. Steering is queue-based, never an
interrupt: the current turn is **never aborted** to apply a steer (a user
Stop is now the only abort source). `enqueueUserMessage()`:

1. **Open normal user turn + a driver that can steer**, unless the input carries the follow-up
   intent described in case 2 — calls
   `connection.threadInput.steer.submit({ inputId, message, systemReminder: true })`. The driver
   submits the immutable input to the native queue. Claude Code uses SDK
   `priority: 'next'`: native admission either folds it into the running turn
   or starts a later turn. The host does not resend an accepted input. A
   `steer-boundary` carries input IDs joining the active Run from evidenced native request/response
   membership. When the preceding native execution has already settled, `run-started` starts a new Run instead. Claude's
   correlated `requesting` status establishes this boundary before streamed content;
   `started` alone is not placement evidence.
   Pi consumes its own queue: unplaced inputs remaining after stop/error
   receive native aborted evidence and are not automatically resent.
2. **Follow-up intent with native admission** — calls `connection.threadInput.followUp.submit(...)`
   for an interactive input on the current config. When the connected operation declares durable
   persistence, the Composer sends Enter with `followUp: true` while busy. Other runtimes keep
   the draft in the dock until idle. Pi Durable persists those submissions in its native queue.
   The dock shows the native waiting order and supports reordering and withdrawing queued inputs.
   Editing opens the Work composer after Durable marks the waiting entry. Earlier follow-ups can
   run while that entry and later follow-ups wait. Saving updates the original entry and clears
   the edit mark in one native commit. Main saves the complete product input before native submission and keeps it off the
   conversation branch while it waits. Placement publishes the input and reserves its reply
   in the same transaction. Admission records the original request ID for recovery in Durable.
   Startup reconciles those IDs with their committed submissions. Opening the session also checks
   inputs saved before admission. When Durable places the input, the driver emits `run-started` after the preceding
   answer. Main gives it a distinct Run and holds the handoff until the source reply has an open
   stream and any earlier handoff settles. Steers keep the existing Run and reply. The host uses
   the input outcomes associated with its reply, including steers spanning native runs.
   When a provider failure leaves follow-ups queued, the failed reply settles and the follow-ups
   remain available in the dock.
   An autonomous reply settles at that boundary, and a deferred user turn resumes there.
   Only explicit refusal permits fallback to Main’s queue.
   An input queued before a restart has no entry-side context; the host reads its bound user
   message instead. If that input starts native work by itself, it also gets a new reply.
3. **No eligible native operation** —
   appends the message and its `steer` flag to the session entry's `runtimeState.queue`
   so the next turn can wrap it in a steer system-reminder
   and schedules it once runtime ownership returns to `idle`.

Before dispatch, Main writes the input's context binding and retains its message, snapshot and
headless policy until ownership transfers. Pi and Durable placement callbacks reserve the reply
before the next provider request. The later boundary transfers the captured attributes. An
unknown receipt retains the binding without resending. A successor with native lookup checks the
original context and input ID. Connection generations fence stale callbacks.

Standalone compaction holds the connected thread idle for the duration of the native operation.
Matching completion refreshes the context reading. No new chat input or reply is created.
Agent compaction uses a `data-compaction-anchor` part. In-turn compaction owns a position in its reply;
standalone compaction adds an independent marker after the history it folded. Both update the part
under its original ID. A confirmed standalone fold saves the marker on the selected branch so it
remains in the timeline after reopening the session.
Pi Durable reports whether `/compact` wrote a summary through a notification in the composer.
An empty session rejects `/compact`, keeps the draft, and shows a notice.

The session command catalog supplies command-name completion in the Agent composer.
Runtimes can declare `subcommands` for first-argument completion. Pi and Pi Durable
publish their Goal actions from the same package as the parser, and Codex advertises its
Goal controls and `/plan off` when the corresponding native command is available.
Pi and Pi Durable also offer `/skill:<name>` for the managed and workspace Skills
available to the session. Cherry uses the same eligibility rules as the runtime
and rereads the descriptor for the candidate's name and description.
Runtime packages declare offline and live catalog sources. Main supplies the workspace and
eligible Skill sources, and publishes normalized snapshots. Passive readers use the snapshot.
Explicit activation or refresh can connect a driver with a live catalog.
The catalog's Skill marker selects a composer token with the native invocation as
its prompt text. Skills enter the ordinary user-message and input recall path.
A canonical command name takes precedence over an alias that shares its spelling.

The Agent composer sends recognized slash commands through `ai.agent.session.run_slash_command`
before ordinary conversation admission. The draft retains the command's identity when its
catalog entry disappears. Main revalidates the current branch and catalog before accepting it.
For slash-shaped text missing from the Composer cache, Main checks the current catalog.
The Composer sends it as chat when Main reports that the invocation is unrecognized or
that the active runtime's catalog marks the entry for ordinary message admission.
A recognized `/plan` with free-form task text also enters ordinary message admission and keeps the original input.
Bare `/plan` and declared control arguments such as Codex `/plan off` use command dispatch.
Local results return as feedback. An accepted native submission can release the draft while
the model continues to run. Native work with an assistant reply uses the receive-only
runtime turn, while a confirmed context switch saves a boundary and its native binding together.
Cherry skips the command text in conversation messages and composer input recall.

Background notification generations whose native source calls belong to an unfinished reply resume
that reply and keep its assistant message ID. Main records intermediate native success but holds
product completion while that reply has undrained results. Empty display task lists and connection
release do not settle it; confirmed result drainage, ordered content and final persistence do.
Before terminal persistence begins, an error or pause replaces held intermediate success;
later success cannot erase that failure or pause. Events after settlement cannot reopen the reply.
The model still chooses foreground/background through the native tool arguments. A resident command
can retain the connection without holding a reply open. A notification without proven ownership
cannot reopen a settled reply.

An independent receive-only autonomous generation cannot be steered. Follow-ups
remain in `runtimeState.queue` until terminal persistence releases runtime ownership,
unless the driver admits them natively (case 2 above).
The runtime's `autonomous-turn-state: started` event names why it opened the turn
(`AutonomousTurnOrigin`: Claude Code waking after background work). The shared reply preparation path publishes it to the shared
cache under `agent.session.turn_origin.${sessionId}.${messageId}` — live session
status like the api-retry state, not conversation content — so the transcript can
label a turn that has no user message above it while the session is open.
If a user turn is live when the runtime starts its own — even an admitted one when runtime-owned work takes precedence — the user turn
is deferred: its stream is suspended, the receive-only turn takes the connection, and
the user turn is relaunched afterwards with its admission preserved (no re-send).
Content the runtime produces for the deferred turn before its stream reopens is
retained by that exact reply and delivered when its stream reopens.
A normal turn whose stream is not yet open queues follow-ups for the same reason;
steering is only valid after that turn's stream is `open`. Steering also requires
both the current turn and incoming input to be interactive. Delivery, channel,
scheduled, and other headless-owned work cannot absorb or be absorbed by a steer;
it must wait for its own turn so attribution and authorization remain attached to
the work's provenance.

When a steer **is** injected mid-run, its input joins the active `AgentSessionRun`: `runId` is the
existing assistant row ID, and each admitted input's `replyId` points to it. Steer does not settle
the Run, replace its frozen author/model/headless context, or open another stream. Existing parts
retain their IDs, owner and timeline positions; late tool results update the same part. A native
terminal settles this Run. A queued input starting a distinct execution gets another Run.

The `run-handoff` state applies only to that next native execution. Its preceding reply's provisional
terminal is still marked `row-roll`; delivery consumers wait for Durable's actual input outcomes.
Run ownership does not create synthetic continuation assistant records. The durable input and part
positions retain their order independently of the canonical assistant row.

A `run-checkpoint` event identifies its owning Run through the stable input association and native
context. Main retains evidence received before placement creates a reply, attaches it to an active
Run, or updates only the private checkpoint of an already successful Run. A later foreground
completion cannot replace that exact answer position. Pi Durable obtains these positions from
committed submission answers, independently of foreground inactivity; cold pending-reply recovery
commits the same evidence with its terminal body. Receiving a checkpoint does not terminate a Run.

Renderer derives display segments from placed input positions and each part's immutable position.
The first segment retains the Run's message ID; later keys combine the Run ID with the segment's
first part ID. `sourceMessageId` retains the durable owner for approvals, usage and fork. Only the
last segment exposes the completed Run's fork boundary and statistics. Existing open text and tools
stay in their original segment; a steer never cuts a string or moves a tool into a new parent.
A pending Run without parts shows its identity header after its latest placed input. Every visible
content segment shows that header. Boundary compaction parts are separate marker rows with
no assistant header, action footer or selection checkbox. In-loop compaction remains inside its process
group. A paused Run projects one stable interrupted marker from its persisted terminal status,
after both its last content and its latest placed input. Unplaced queue inputs and
inputs owned by other Runs do not move that marker.

Once a steer joins a Run, process groups in segments before that input use the completed
disclosure when their parts settle. Unfinished thinking, tool calls, and approvals keep their
group active. A focused tool stays mounted until focus leaves its group. Assistant prose remains
inline before and after the steer, including when the Run ends as paused.

The segment layout selects stable part IDs from the shared projection reader. Text and tool progress
continue through keyed part subscriptions; only new membership or a baseline changes the list projection.
Compaction start and completion update one DataUIPart ID at one position. An unchanged or cancelled
compaction settles that part as skipped; the marker does not become an assistant reply.
When an interrupted or failed Run is persisted, any remaining busy compaction marker
also settles as skipped with its existing part ID and position, including during close.

A message page whose input references an older Run expands through that Run and its intervening
inputs. Its cursor follows the expanded boundary. The requested limit bounds the initial window;
a Run crossing the seam can make the returned page larger. This preserves the same source order
without a second dependency cache or losing later output owned by an older assistant record.

Forking the completed Run copies its placed steer inputs, remaps their `replyId` to the copied Run,
and preserves timeline positions with new part IDs. The fork marker belongs to the selected Run.
An input accepted inside that Run cannot be edited against the Run's final native checkpoint.

## Cross-Session delivery

Agent Sessions communicate through the same host-owned message and runtime path; provider
processes never connect to one another. A delivery is an ordinary `agent_session_message` in the
receiver Session plus Main-authored routing and lifecycle metadata. The database records work still
owed. `AgentSessionDeliveryService` schedules directly from durable `accepted` rows; delivery never
enters the runtime's process-local follow-up queue. An accepted delivery also yields while the
Session's composer follow-up queue has runnable items: draining, pausing, or emptying that queue
wakes delivery scheduling again.

### Tool contract

The host supplies a trusted `agentId` and `sessionId` to each `workspace` instance.
The Workspace plugin registers the session tools below. Turning it off
blocks new calls on existing connections and leaves accepted deliveries intact.

- `session_list` — deterministically enumerate visible Sessions and filter by Agent;
- `session_read` — read a Chat topic, Agent Session, or live temporary conversation by its ID,
  using the existing storage query rules. The caller does not supply a conversation type;
  ambiguous IDs fail rather than selecting the first matching store;
- `session_rename` — rename the current Session by default, or an explicit `session_id`,
  including another Agent's Session. The trimmed `title` must contain 1–255 characters.
  Missing and trashed Sessions are rejected. The saved name is marked manually
  edited so automatic naming cannot overwrite it; existing read-model notifications
  refresh the Session list and detail views;
- `agent_list` — discover Agents independently of their Sessions, excluding disabled local Agents.
  Runtime availability means a driver is registered, not that CLI authentication or model access
  has been verified. Local Agents report unchecked readiness instead of requiring a Cherry model;
- `session_search` — rank visible Sessions with BM25 over the existing trigram message FTS plus
  Session metadata, returning evidence snippets rather than adding an embedding dependency. Agent
  filters are applied before either search limit. The final limit counts distinct Sessions, each
  Session keeps its strongest message evidence, and `metadataMatches` identifies name/description
  hits instead of overloading an empty message-match list;
- `session_create` — atomically create a Session plus its first completion request, optionally
  choosing another Agent with `target_agent_id`;
- `agent_delegate` — create a dedicated local Agent Session in the caller's project or an explicit
  existing user `workspace_id`, with one durable completion request;
- `session_send` — send one-way or request an asynchronous terminal completion;
- `session_deliveries` — inspect incoming and outgoing request/result state.

An active headless turn can call `agent_list` and inspect the current Session's incoming
and outgoing deliveries with `session_deliveries`. It can use `delegation_cancel` only
for requests that this Session delegated, and never during a read-only event. Listing,
searching or reading other Sessions still requires an interactive turn.

`session_send` has one asynchronous contract:

```ts
type SessionSendInput = {
  target_session_id: string
  message: string
  reply?: 'none' | 'completion'
}
```

`reply: 'none'` is one-way. `reply: 'completion'` creates one frozen terminal result in the sender
Session. Every request owns one independent target turn; delivery never redirects into an active
turn and never enters the runtime's process-local follow-up queue. The tool returns after the
durable request reaches `accepted`; it never waits for scheduling or target execution.

`session_create` reuses the same completion-request path. Omitting `target_agent_id` creates a
same-Agent Session; providing it creates a Session owned by the selected Agent. The sender remains
the trusted calling Agent/Session. A same-Agent Session continues the sender's workspace; a
cross-Agent Session continues the target Agent's most recent workspace, falling back to the
sender's workspace when that Agent has no Session. The new Session starts with its owning
Agent's default model. Deliveries to existing Sessions use the target's configured model
with the Agent default as a fallback. Claude Code delivery connections retain the Agent's configured
Plan and Small models when the captured primary still matches that effective target model.
Headless execution keeps interactive prompt suggestions off. Ordinary
headless sessions have no approval responder. A verified PA worker can
route root questions and tool approvals to the originating PA conversation.

`agent_delegate` uses an enabled local target's Agent Services configuration. It
uses the caller's user project or an explicitly selected existing user workspace.
With neither, it creates a managed workspace. Invalid explicit workspaces fail
before creation. The receipt includes the request, target session and workspace
IDs. The delivery service persists the request with `delegation: true`.

`AgentDelegationService` owns inspection, cancellation and the ten-minute deadline.
Task-card approval actions use the target's original approval ID and are scoped to
the request. Stopping the parent reply leaves delegated work running. Explicit
cancellation, parent deletion and target disablement stop only the turn still owned
by that request. A timeout returns failure with any partial output. Recovery
settles interrupted work without replay.

### Deliberate security ceiling

The Agent Collaboration plugin defaults `session_send`, `session_create` and
`agent_delegate` to manual approval. Users can change each choice. Interactive
calls follow the [MCP approval contract](./tool-approval.md#mcp-approval-contract).
Claude SDK explicit ask rules still require a user decision.
A headless delivery, channel turn, scheduled turn, or execution without an approval responder is
denied in every mode before either tool runs. Runtime-generated completion
results do not call a model tool and route only to the immutable sender Session stored on the
accepted request.

This deliberately limits delegation to one hop from an interactive Session. A Session started
by a delivery cannot initiate another `session_send`, `session_create` or `agent_delegate`; it can only finish its own
request and let the runtime return the result. The limit prevents unattended A -> B -> A loops and a
prompt-injected Agent from using a more privileged Agent as a confused deputy without introducing a
speculative ACL subsystem. Upgrade only when the product requires unattended multi-hop
collaboration; that upgrade must add an explicit Agent allowlist/delegation policy plus trusted trace
ancestry, depth/cycle checks, and a total-call/rate budget before relaxing the headless denial.

List, search, rename, send, create, and delivery-query visibility share one authorization boundary. Channel,
scheduled, and delivery-triggered turns are denied in code; Task sub-agents may discover Sessions
and delegate under the calling Session's permission mode and interaction boundary. Knowing a Session or message id never grants
access by itself. `session_list` pages only addressable Sessions and returns an opaque cursor.

`session_rename` defaults to automatic approval within this interactive boundary. It changes only
Session name metadata and does not create a delivery or start a target turn.

`session_read` shares this caller authorization boundary. It reads current source data, without a
cutoff or snapshot. Topic queries retain branch and sibling options; Agent Session queries
page the selected path, or the prefix ending at an explicit message anchor.
Temporary conversations retain their in-memory lifetime and list
semantics. Exact message reads check conversation membership. A `tool_call_id` with `message_id`
uses the same persisted tool-output reconstruction as the renderer, including its explicit fallback
when an offloaded blob is missing. Reading history does not grant filesystem attachment access.

### Durable row shape

The target Session id remains the message row's existing `sessionId`. Trusted sender/receiver IDs,
reply policy, optional display snapshots, result provenance, outcome, error, and status
timestamp live in the Main-authored `delivery` JSON. Names are display-only snapshots and never
participate in routing or authorization.

Cross-session delivery accepts constrained `DeliveryPayload` inputs (plain `text`,
`file`, or structured `data-scheduled-run-report` parts) while keeping envelope
routing, role, and lifecycle columns main-authored. A scheduled task run's report
carries `scheduledRun` (`taskId`, `taskName`, `runId`, `firedAt`) in the envelope
and persists a `data-scheduled-run-report` part in `data.parts`. Main extracts its
report text into the runtime prompt for the receiver while global search FTS and
message exports naturally exclude non-`text` data parts, and the renderer keeps
the raw report collapsed behind a clickable marker even after a fork strips
live `delivery` metadata.

Completion requests also retain a Main-private `deliveryReplyAnchor` in message
data. Results and failure replies append to that sending branch's tip even if the
caller later selects another branch. Public message reads omit this routing field.

Only state used by queries, indexes, compare-and-set transitions, or constraints is promoted to a
regular column:

```text
delivery_status             accepted | delivering | consumed | failed
delivery_turn_ref           assistant placeholder id while delivering; NULL otherwise
delivery_in_reply_to        result -> request id; NULL for requests
delivery_sender_session_id  outgoing-delivery query key
```

Use plain indexes on `delivery_status` and `delivery_turn_ref`. Index
`(delivery_sender_session_id, created_at, id)` for the outgoing ledger. A nullable ordinary unique
index on `delivery_in_reply_to` guarantees at most one result per request because SQLite permits
multiple `NULL` values. A separate `deliveryKind` column is unnecessary:
`delivery_in_reply_to IS NULL` identifies a request, and non-NULL identifies a result.

The lifecycle is:

```text
accepted   durable intent committed; runtime has not acknowledged scheduling
delivering bound to one durable turn reference
consumed   target terminally processed the input; any required result exists
failed     permanent routing/admission failure; no automatic retry
```

SQLite `accepted` rows are the only delivery queue. `AgentSessionDeliveryService` owns scheduling,
state transitions, finalization, recovery, and shutdown coordination; `AgentSessionMessageService`
provides synchronous transaction primitives for the message table. The startup delivery sweep
waits for native recovery to claim resumable work. Busy, write-quiesced, and shutting-down
targets remain `accepted` until a known wake event. A temporarily inaccessible
workspace also remains `accepted` instead of destroying durable intent; missing paths and permanent
permission failures are routing errors. Workspace probes are time-bounded so an unreachable mount
cannot hold backup quiescing indefinitely, and repeated checks share the same underlying non-abortable
filesystem probe until it settles. Filesystem availability has no reliable app event, so the lifecycle
owner runs a low-frequency recoverable-row sweep as a fallback in addition to ordinary
terminal/idle/quiesce-release kicks. Permanent routing
errors and unknown admission failures enter structured `failed` terminal state rather than retrying
forever.

### Completion results

A completion result is a second ordinary message row in the caller Session:

```text
request row: receiver Session, delivery_in_reply_to = NULL
result row:  caller Session,   delivery_in_reply_to = request.id
```

The result row stores a frozen projection of the terminal assistant output in its own message parts
and keeps `sourceMessageId` only as non-authoritative provenance, without a foreign key. Do not use
a reference-only result: Agent Session messages are editable and deletable, Session deletion
cascades their messages, and FTS/UI/export read row-local data. A source reference would therefore
make historical results mutable or missing and require a second cross-Session hydration path.

These product storage operations do not grant UI permissions: in Agent/Work, assistant replies
offer no Delete action. User-message deletion retains its existing guards, including the native
input binding lock. Deleting a product record does not rewind native history.

Only safe deliverables are copied: terminal text and managed file references. Reasoning, tool
calls/results, approval state, hidden prompts, and unmanaged local paths are not result content.

A worker on a `completion` request returns its final answer automatically.
For PA work, a host-authored English reminder tells the worker to put the
result in that answer and avoid searching or contacting other sessions to
report back. It includes no sender or session IDs.
Runtime finalization derives the destination from the
accepted request's immutable sender Session, preventing model-authored reply spoofing.

### Acceptance, execution, and finalization

No database transaction remains open while an Agent works:

```text
Transaction A (short)
  revalidate runtime-bound sender and target authorization
  insert request(status = accepted)
COMMIT

No transaction
  dispatch, stream, and run tools for any duration

Terminal persistence (existing listener)
  persist the canonical terminal assistant row

Finalizer transaction (short, idempotent)
  reread the request in its expected state
  if reply = completion:
    copy the safe terminal projection into one result(status = accepted)
    set result.inReplyTo = request.id
  mark request consumed with structured outcome
COMMIT

After commit
  dispatch the result through the ordinary delivery path
```

Terminal persistence must run before the finalizer. The finalizer treats a unique-result conflict
as already completed, so a crash after terminal persistence but before or during finalization can
rerun it without creating a second result. Unless explicitly exempted (such as an explicit `/compact`
turn), a completion with no renderable content is downgraded to terminal `error` with a structured
`turn.no_content` sentinel rather than saved as an empty `success` reply or left `pending`. If live terminal persistence
throws, the Agent Session backend best-effort advances the placeholder from `pending` to `error`
with a `turn.persist_failed` sentinel before the generic terminal event runs. If that repair also fails transiently, the recoverable-row sweep retries it once neither the runtime,
a live stream, nor terminal persistence owns the placeholder. The runtime resume token remains
owned by the live CLI session rather than being cleared only in SQLite. Result dispatch remains
outside the transaction.

After asynchronous validation and while holding the target topic's dispatch lock, one synchronous
transaction persists the user row and pending assistant placeholder and CAS-claims
`accepted -> delivering` with `delivery_turn_ref = assistant.id`. A database CHECK enforces that
`delivering` has a non-null turn reference and every other state has a null reference. The
transaction rolls back all three writes when the CAS loses. Only after commit does the owner call
`beginTurn` / `AiStreamManager.send`, so crash recovery never mistakes an unowned turn for
redispatchable intent. Because `send()` installs its live stream before its final lifecycle callback,
a thrown callback is treated as post-handoff when `hasLiveStream(topicId)` is already true; only a
throw with no live stream is finalized as `TURN_START_FAILED`.

Validation captures the owning Agent's update timestamp. The claim transaction verifies both the
Session-to-Agent binding and that timestamp before writing either placeholder; a concurrent Agent
model/configuration edit leaves the request `accepted` and reruns validation with the new state.
One kick performs at most one immediate revalidation; a deterministic mismatch then yields so
backup and shutdown drains cannot be held by a synchronous retry loop. Legacy `cherry-claw` Agent
rows compare using their effective `claude-code` runtime type.

Session deletion is a mixed operation and therefore uses the IpcApi
`ai.agent.session.delete`, not DataApi DELETE. `AgentLifecycleService` calls the data service
for one transaction that creates exact failure results before cascading target rows, then closes the
deleted Sessions' runtimes before kicking only those returned result rows. A caller that has already
been deleted cannot receive a result; that terminal routing failure is recorded rather than retried.

### Recovery

When pending reply recovery or startup recovery finishes, the runtime
re-evaluates any existing activity hold. An empty scan does not acquire one.
A completed recovery cannot keep the application waiting to quit.


During lifecycle initialization the delivery owner scans `accepted` and `delivering` rows in
`(createdAt, id)` order. Accepted rows already are the queue and remain untouched until the
system-wide ready hook kicks them through the per-topic dispatch lock. For `delivering`, inspect the
indexed `delivery_turn_ref`:

- placeholder absent — mark `failed(DELIVERY_TURN_DELETED)` and never replay the request; absence is
  evidence of deletion, not proof that execution never started;
- placeholder still `pending` — execution may already have produced external side effects;
  terminalize interrupted parts, discard the Session resume token, finalize `interrupted`, and do
  not rerun the Agent. For a request bound to Pi Durable, Main reads the original native store.
  A terminal receipt settles the reply, and unfinished native work resumes through its owning runtime.
  If the original idle thread confirms that none of the reply's inputs were submitted, the delivery
  is interrupted and the next request can proceed. An unreadable store or ambiguous legacy input
  keeps the delivery pending;
- placeholder terminal — run only the idempotent finalizer.

The generic pending-assistant sweep excludes rows referenced by `delivery_turn_ref`; therefore its
write set and delivery recovery's write set are disjoint and their relative initialization order is
irrelevant. Delivery kicks, deletion handlers, and terminal finalization are tracked by the owner;
`onStop` suppresses new kicks and joins admitted handoffs. Backup pause/drain includes the delivery
owner alongside the stream manager and runtime.

The system guarantees durable accepted intent and, for each completion request, exactly one durable
result row once a terminal outcome is known. Scheduling is recoverable, but arbitrary model/tool
execution is not exactly-once. There is no automatic replay after an ambiguous in-flight crash,
there is no finite result-latency bound while the caller is blocked on interaction, and caller-side
resubmission without a future idempotency key may create a distinct request.

The Claude Code, Pi Durable and local runtime adapters (Codex, ACP and Cursor) prepend a versioned
delivery envelope to the current user input. Stable
delivery/content markers carry an unpredictable per-materialization boundary and an explicit notice
that only the metadata is host-authored while the body is untrusted. Literal `system-reminder` tags
are defanged without otherwise rewriting model-authored Unicode content. The envelope is
informational context, not authority: database metadata remains the source of truth, and the random
boundary prevents model text that imitates an envelope from changing trusted routing fields. A
scheduled run report adds a host-authored line telling the receiver that the raw
report stays collapsed by default and asking it to tell the user what it means.

## Starting the next runtime turn

`agentSessionRuntimeState` decides when a queued input or reserved reply can start.
A queued successor waits for the current reply's terminal persistence. A native Run successor
waits for its source row to persist; a deferred user reply waits for both the autonomous
reply's persistence and the native ownership release. Suspension must finish before a
replacement stream opens. Async launch completion only releases its captured launch target;
it cannot choose another reply or settle a newer one.

Before asynchronous preparation, each reply has a `turnId`, assistant message ID, input,
frozen model/author/headless context, and its own delivery, admission, control buffer and
native terminal facts. `prepareReply()` handles queued, autonomous and resumed replies; same-Run steers reuse the open stream:

1. save a reserved assistant placeholder with its preallocated ID;
2. refresh trace context, then recheck the captured reply and session;
3. open `AiStreamManager.startRuntimeTurn()` with that reply's seed messages and listeners;
4. publish its projection and buffered controls; send input only if it has not been admitted.

The runtime connection may stay on the entry. What that means is driver specific:
Claude Code retains its SDK Query/input queue, while another driver may reconnect per turn.

A failure before native admission settles the queued work and terminates the held topic
stream; the saved user row remains available for resend. An admitted reply retains its
projection, controls, input context and usage associations after preparation or terminal
persistence fails. Preparation failure is not native completion. Native completion/release
can retry preparation for that same identity; repeated failure does not start a retry loop.
An explicit close retries final persistence. A failed reply never lends its facts to the
waiting user reply, and admitted input is never resent by these retries.

`RootMessageProjection` owns content and display additions before a stream opens. Its
checkpoint excludes other replies whose bodies have not committed. Response IDs bind usage
to the reserved reply immediately, while the message foreign key waits for the row to exist;
usage itself is recorded at once. Opening a stream does not infer content or accounting ownership.
Compaction completion anchors use this same projection/control delivery path, including when
the stream has not opened. A direct stream enqueue would omit the anchor from the final saved
message and leave a successful compaction looking like an empty response after reload.

Background generation reuses an existing assistant message; it never creates a standalone
background-continuation row or header badge. A new execution reopens the message's stream while
retaining its existing body, native projection, author snapshot and billing identity. Running
commands may remain detached without blocking Send. Once a new user input is admitted, its reply
owns subsequent generation. Before admission, native call ownership or the last projected reply
keeps an older notification out of the reserved user's reply. Goal rounds retain their separate
turns and labels. Background origin metadata remains internal to automatic read-aloud eligibility.

## Resume token persistence

Drivers may emit:

```ts
{ type: 'resume-token'; token: string }
```

The host treats the value as opaque. It stores it as
`entry.lastResumeToken` and passes `nativeThreadId` alongside `contextId` to
`AgentSessionMessageBackend`, so settled messages record their active `context_id`
provenance and runtime resume identity in `agent_session_context`.

This also covers error turns: if a driver emitted a resume token and then
failed, `agent_session_context.native_thread_id` still records that token so the next
connection can recover from the newest driver-known state.

User rows do not need a resume token. Branch resolution walks `parentId` ancestors
along `agent_session_message.context_id` (via `inspectTurnBranchTx` and
`resolveBranchContextTx`), rather than relying on the globally newest assistant row or
duplicated message-level runtime tokens. An edited Pi input carries its intended
native identity and resolves through its branch binding in `agent_session_context`,
without falling back to the shared prefix's original context. Confirmed native progress
activates the binding (`status = 'active'`,
`handoffStatus = 'delivered'`) and retires incompatible prior root contexts in the Session to
`reclaimable`; see [Agent Session Architecture](./agent-session-architecture.md).

For Pi, root execution uses the common Runtime's `create/open/observe/input.submit` path.
The user row ID identifies the input. Main records the dispatch target in `inputContextId` and
the reply it opened in `replyId`. A steer can be saved before its reply. Native `placed` evidence
assigns its timeline position once. Pi Durable accepts the product ID as its request key.
For child commands, the original parent records which child submission key it selected.
Stop and recovery query that submission on its original conversation. A legacy row or a coordinator input reconciled after interruption may supply
a saved `nativeInputId` for lookup on the same conversation. Explicit non-admission releases
the attempted target. Uncertain inputs retain their target. Native snapshots establish the content
baseline. Only pending product replies need their native outcomes at attachment.
A bound or previously submitted context requires exactly one existing native file with the expected
ID. Missing or ambiguous history is reported to the driver before input dispatch. The driver can
open a replacement context with the selected branch's reference history.
Only a never-submitted intent can stay unflushed; local commands persist their native state before
acknowledgement, even without a model prompt. Resume tokens are published after native persistence.
On startup, the runtime owner terminalizes abandoned Pi product placeholders without clearing native
identities or replaying their inputs. Rows owned by persisted delivery turns remain with delivery recovery.
`pi-durable` placeholders stay `pending`: when the Session reopens, Durable continues a resumed input
in the reply its `replyId` names, and an input that already has a Durable outcome rebuilds its reply from
committed entries with that outcome. Delivery recovery retains the original target when reconnection
fails and native admission is uncertain. A delivery whose unavailable context has been detached
can reach an error outcome.

For Claude Code, the resume token is the SDK `session_id`. The driver
maps it to `options.resume`. This is separate from the SDK's file
checkpointing / `rewindFiles()` feature, which uses user-message UUIDs
to restore files and is not integrated into desktop history actions. Fork and
edit/resend preserve the current file state. After `/clear`, the driver prepares
a successor context at the current product head before switching the active
native handle/context; results from the retired native session cannot overwrite
the successor checkpoint.

## Native user-data SQLite guard

`userDataSqliteGuard.ts` is the single policy source that protects Cherry Studio's SQLite files
across Claude Code and Pi. Native structured write tools cannot bypass it through a permission
mode: Claude calls it from the common `PreToolUse` guard table, Pi calls it in the shared native and
code-mode authorizer before Full Access handling.

The main application database and its `-wal`, `-shm`, and `-journal` sidecars are always protected.
Existing symlink and hard-link aliases to those files are protected by canonical path and file
identity checks.
Other `.db` and `.sqlite` files and their sidecars below `userData` are protected unless the session
workspace is a strict descendant of `userData` and the target stays inside that workspace. A
workspace equal to or above `userData` creates no exception, and the Agent data directory is not an
exception by itself. Structured read tools are unaffected.

Shell inspection is deliberately best-effort. It reuses the command-policy parser
(`resolveInvocationCommands`) with the tool's own dialect, so Bash and PowerShell quoting decode the
way the shell executes them, and nested `bash -c` or `powershell -Command` code is inspected too. It
checks command words, environment assignments, redirection targets, and heredoc bodies; paths
relative to the initial cwd; absolute and literal home paths; SQLite `file:` URIs; sidecars; and
option values after `=`. For direct Python, Node.js, and Bun commands, it also checks path literals
embedded in inline code; ordinary interpreter use in the workspace remains available. Input the
parser could not analyze still receives a literal scan. It does not model `cd`, expand variables
other than a literal `$HOME`, expand globs, evaluate constructed interpreter paths, or read script
contents. A literal match is denied even when the command appears read-only.

This hook is a tool-call policy boundary, not a sandbox or an operating-system security boundary.
It does not inspect third-party MCP argument schemas, constrain child processes, or promise safety
against a same-user local process replacing a checked path before use (TOCTOU). A stronger guarantee
requires enforcement at the execution or sandbox boundary.

## Claude Code driver

Normal multi-turn chat does not use `continue: true` and does not rely
on cwd-based session discovery.

When `ClaudeCodeRuntimeDriver.connect()` needs to create a query, it
asks `buildClaudeCodeQueryRequestForAgentSession(sessionId, resumeToken)`.
The builder uses the first available value:

1. explicit resume token from the host;
2. latest persisted agent-session resume token from
   `agentSessionMessageService.getLastRuntimeResumeToken(session.id)`;
3. no resume id for a brand-new SDK session.

The driver uses `@cherrystudio/agent-runtime-claude-code`. The package owns
one SDK Query and input queue per native root. A prewarmed Query transfers
from `ClaudeCodeWarmQueryManager.consume(...)` to that owner with its captured
credentials and process-exit barrier; otherwise the package starts it.
The desktop reserves or restores a Claude backend/context before dispatch.
It consumes paired native/common observations without a second Query iterator.
Cold and warm launches deliver inline settings through the initialization request.
Startup failures retain their SDK reason codes and cannot replace the resume target.
The desktop logs warning tags, plugin problems and `session_writes_lost` separately
from turn results. A late write failure can leave native history incomplete while
the received answer remains available. An unchecked Auto action preserves the
answer and reports the failed permission check separately.

Cherry-managed models always use the internal gateway, including Anthropic
models and same-provider background model slots. The subprocess receives only
the gateway credential and provider-prefixed model IDs. Provider execution owns
upstream credentials, headers, key rotation and billing; editing those upstream
settings does not invalidate a warm Query's gateway identity. Explicit external
CLI subscription login retains native authentication. See the gateway's
[internal endpoint policy](../api-gateway/README.md#internal-listener-for-cherry-consumers).

`RootMessageProjection` resolves sources to parts and applies live changes. Pi and Pi Durable
root observers capture a single native source when reconciling structure. Their Main adapter
keeps weak identities for repeated sources and decorates changed snapshots at the boundary.
Native replacements retain product ownership across steer boundaries; explicit
retractions persist with the context checkpoint. The runtime adapter preserves ordered
AI SDK message parts, including tool output, reasoning signatures, files and citations.
Deleting a product reply removes its root source ownership and records native-source
tombstones in the same database transaction. Cached checkpoints cannot overwrite those
tombstones; live projections and reconnect recovery exclude deleted owners, including
older dangling checkpoints, so replay cannot attach deleted content to a later reply.
Main adds Cherry display metadata before publishing `CherryUIMessage`.
`RootMessageProjection` also keeps a stable part ID beside each part: tool parts by `toolCallId`,
data parts by their own ID, and other native parts by their position in the native source message.
While the reply row is `pending`, each part that reaches its own completion (finished text or
reasoning, a final tool result, a non-transient data part) is saved alone by part ID; streaming
deltas write nothing. Terminal persistence reuses those IDs, so it adds the remaining parts and
container status/statistics without rewriting parts already saved. A settled or deleted reply
rejects late part saves.
All Agent drivers use the `messages` source for the entire execution. `RootMessageProjection`
owns host approval and data-part display. The host opens the stream and produces
approval, compaction and task display controls from runtime events. A runtime failure
reaches the stream as a typed error. A statistics update can reach the stream before
any body exists. Only a content-bearing control needs access to the root projection.
The content callback publishes accepted body changes. Legacy listeners and terminal
persistence can read a message view from the root owner. The package's
`ClaudeControlState` owns native lifecycle interpretation;
Main's `ClaudeRuntimeState` only maps typed facts to product events. `ClaudeMessageMetadata`
decorates normalized SDK messages without retaining content or constructing an archive. No Claude chunk adapter remains.
A foreground child publishes its opening user message on the live SDK stream. A background
child publishes the original `task_started.prompt` as its first input, keyed by its thread ID.
Both appear before the child answers. When native history is restored, its opening message UUID
resolves to the same product row and parts. Attaching to a live child reads only its observed content.

Each child uses its own `ChildThreadProjection`, context and archive, including
nested children under their immediate parent. Parent completion and window detach
do not stop child persistence. Its committed projection persists across archive reads, so a read
redecorates only changed messages. It persists changes to the checkpoint and response owners. A live
product input change records placement directly on that input’s captured context. It saves a message only when it differs from its stored row as that row reads back from
JSON, where undefined fields are absent, so reopening a child rewrites nothing. Claude no longer writes child bodies into the
parent's background-flow parts; saved historical flows remain readable.
Claude execution restores a nested child through its saved native binding. The product
archive stays readable if native attachment fails.
Root and child views both use `ai.projection.*`, without a renderer runtime allowlist.
The archived child view derives `canSubmit` from the bound native identity and backend kind.
Claude children remain observation-only; parent Agent/SendMessage tools own their continuation.
Root projection also retains compact task lifecycle state on the spawning tool's
message, so completion can update a settled parent without copying the child report.

The settings builder explicitly passes `permissionMode: 'default'` when the Agent
has no configured mode, preserving manual approval independently of SDK defaults.
An explicitly configured mode, including `auto`, takes precedence.

On Linux, the final subprocess environment must contain a non-empty
`DBUS_SESSION_BUS_ADDRESS`. If it does not, environment construction returns
actionable setup guidance before the SDK query is created, so no Claude Code
child is launched. This check does not probe whether a non-empty bus address
is reachable.

Starting a query (warm or cold) registers the agent's MCP servers and lists
their tools. That listing is **cache-only** — it never connects to an upstream
MCP server — so a dead or slow server cannot block startup. See
[Tool Registry → Tool catalog reads never block on MCP](./tool-registry.md#tool-catalog-reads-never-block-on-mcp).

The package interprets Claude SDK frames once and delivers typed control facts beside content:

- `response-start` carries native response identity for attribution; content projection remains
  replacement-aware and each child keeps an independent body writer.
- `invocations` contains completed per-response SDK usage/timing evidence. Main applies frozen
  pricing and product attribution only for external-CLI subscription capture; Gateway has its
  own single billing writer. The initial baseline emits no historical invocations.
  A task notification finalizes only its correlated, completed response. Unscoped task
  updates do not finalize usage, and a root result leaves active child responses pending.
- `session` updates the native binding and opaque resume token, including before failure.
- Top-level input usage is published by the package as a common `context.changed` reading
  marked `last-request`, excluding output and cumulative billing. The host's post-turn
  `getContextUsage()` pull replaces it with the native current-context estimate.
- `result` carries cumulative display usage, native identity and a typed failure when present.
  Main publishes the corresponding body before ending the product turn. A replayed
  task-notification result cannot settle a user turn; a result belonging to an active
  autonomous wake can settle that wake.
- `input-boundary` carries input IDs joined from command and response membership. Command
  admission alone does not prove placement, and several inputs may share one response.
- Compaction, retries, background task membership and task progress are already normalized
  native facts. The initial baseline includes current background occupancy. A slow observer
  receives unseen terminal/control facts after their body, or an explicit unrecoverable gap.
- Permission denial and explicit retractions are applied by the native projection. Main's
  metadata decorator handles display-only MCP metadata, reminders and thinking timing.
  Each reasoning block stops its timer at the block's end, independently of later answer
  generation; native message replacement preserves the completed block timings.

The settings builder also installs `PostToolUse` and
`PostToolUseFailure` hooks. Their SDK-reported `duration_ms` is forwarded to
the active message's `AiStreamManager` timing collector. It is not inferred
from assistant/user chunks and it excludes the permission prompt. A hook that
fires with no active UI turn is not attached to the last message.

The result's cumulative `modelUsage`, duration, and total cost are
reconciliation-only and are never divided across requests. For external-CLI subscription
calls, `SDKPartialAssistantMessage.ttft_ms` supplies per-request TTFT.
Completion is TTFT plus the monotonic interval from `message_start` to the
terminal delta/stop; reasoning duration is measured between reasoning and the
first non-reasoning output. If a step omits `ttft_ms`, TTFT and completion stay
null rather than treating stream-only duration as the whole provider call.
Both native subscription and gateway invocations join to product messages through the
native API response ID. The gateway freezes credentials, prices and source at
request start, but waits for native response ownership before recording its
message association. Usage and ownership may arrive in either order. If the
connection closes without ownership evidence, usage is retained without a
message association. See
[AI Usage Records](./ai-usage-records.md#agent-runtime-ownership).

Tool timing and provider usage have separate owners: the post-tool hooks never
write `ai_usage_record`, and SDK assistant usage never manufactures a tool
span. The message performance view joins both read models only in the
renderer.

`reconcile()` carries live agent edits onto the warm connection: a
`permission-mode` change awaits the SDK `setPermissionMode` before mutating
the snapshot (short-circuiting an unchanged mode). It applies during an active
turn too: the SDK keeps the turn running and governs its next tool call by the
new mode. A `tool-policy`
change refreshes the snapshot's disabled set in place. Concurrent push/pull
reconciles are serialized per connection. A rejected update is failed closed
by the host (the connection is torn down) rather than left running under the
old policy.

## pi driver resource boundary

pi runs in-process through the SDK, but Cherry still owns the runtime boundary.
The driver uses Cherry's own Pi home. Workspace discovery is limited to text
context files.

Allowed in v1:

- Cherry-owned pi home under `Data/Agents/.pi`: `application.getPath('feature.agents.pi.root')`,
  passed explicitly as `agentDir`. This is not a prompt/skill import surface.
- Cherry-owned pi sessions: `application.getPath('feature.agents.pi.sessions')`,
  passed explicitly as `sessionDir`. The resume token is the pi session id;
  reopen resolves it by scanning this directory for `*_<id>.jsonl`, so the
  directory can be relocated without invalidating stored tokens.
- Cherry's runtime-neutral Agent prompt, materialized by `buildAgentPrompt()` and injected
  through `systemPromptOverride` and `appendSystemPromptOverride`. The materializer uses
  `PromptBuilder` for workspace `system.md` and the current agent data directory's `SOUL.md`,
  `USER.md`, and `memory/FACT.md`, and adds the same instruction authority, channel security,
  citation, artifact-reporting, and language contracts as the Claude Code runtime.
  These files are a **connection-lifetime snapshot**: editing them deliberately
  does not invalidate a warm connection or its provider prompt cache. Changes
  apply when that connection is naturally rebuilt or the session is reopened.
- A native Pi provider bound to the internal gateway for model requests, plus inline Cherry-owned
  extensions for tool approval/policy enforcement.
- The complete runtime-neutral result of `buildAgentMcpServers()` — Cherry
  knowledge, memory, skills, assistant/autonomy tools, plus the agent's selected
  MCP servers — converted uniformly to pi `customTools` through an in-memory MCP
  bridge. Every adapted call therefore uses the same naming, metadata, abort,
  and error translation path. A server that cannot connect or list tools is logged
  and omitted, preserving the existing best-effort MCP availability contract; a
  duplicate normalized tool identity is different — it makes approval/routing
  ambiguous, so startup closes all bridge clients and fails materialization.
  The approval extension reads the current approval preference for each mounted
  tool. A change to approval alone takes effect on the next call. Changes to
  exposed tools, MCP instructions or available role skills rebuild the connection.
  Agent restrictions and resource authorization still apply.
- New Pi agents start in `auto`. Reads and writes inside canonical selected roots can run
  automatically. Shell invocations use the shared [command policy](./tool-approval.md#shell-command-policy):
  ordinary commands run without a first-use Shell grant; risk matches and incomplete analysis
  ask for that invocation. Mandatory denials hold even in Full Access. Independent SQLite,
  disabled-tool, install, path and built-in-role guards remain effective. Pi does not expose `plan`.
- The agent's enabled Cherry-managed skills, passed explicitly as
  `additionalSkillPaths` (their canonical `{dataPath}/Skills/<folderName>` dirs).
  These load even under `noSkills` because the paths are Cherry-owned and
  resolved from the `agent_skill` join, not discovered from disk.
- Workspace context files discovered from the cwd ancestry (`AGENTS.md`,
  `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`). The workspace is trusted because the
  user picked it by hand in Cherry — there is no separate "do you trust this
  project?" prompt, matching the claude driver's `project` context source.
  Context files are workspace **text**, a different trust class than executable
  extensions (which stay off). This is the only project-discovered resource pi
  loads; everything else below is still disabled.
- On Windows, Cherry passes a Git Bash executable to Pi Durable's execution
  environment when discovery finds one.

On Windows, Pi and Pi Durable also expose the native `powershell` tool. Pi searches
for `pwsh.exe` before Windows PowerShell; Durable tries `pwsh`, then `powershell`
when the executable cannot start. PowerShell runs independently of Bash discovery.
The edit dialog shows its enable/disable control only on Windows. Both shell tools
share Cherry's binary execution environment, approval gate, global-install approval
policy, direct-mise mutation block, and user-data SQLite guard. Detected global installs
require approval outside Full Access and cannot run without a responder outside that
mode. A failed command is not retried under a
different shell.

Disallowed in v1 unless Cherry adds an explicit trust/import flow:

- User-global pi resources under the standalone pi home (`~/.pi/agent`),
  including `settings.json`, and user skill folders such as `~/.agents/skills`.
- Disk prompts from any pi home, including Cherry-owned `SYSTEM.md` and
  `APPEND_SYSTEM.md`; Cherry's `PromptBuilder` is the only persona source.
- Workspace project resources: `.pi/extensions`, `.pi/skills`, `.pi/prompts`,
  `.pi/themes`, `.pi/SYSTEM.md`, `.pi/APPEND_SYSTEM.md`.
- Project `.agents/skills` discovered from the cwd ancestry.

The implementation enforces this by creating pi `SettingsManager` with
`projectTrusted: true` (the user-selected workspace is trusted, so its context
files load — parity with the claude driver), then constructing
`DefaultResourceLoader` with `noExtensions`, `noSkills`,
`noPromptTemplates`, and `noThemes` — but `noContextFiles: false`, the one
project-discovered surface pi is allowed. Cherry's prompt overrides suppress
pi-home `SYSTEM.md` discovery. Inline extension factories still load because
they are passed by Cherry code, not discovered from disk; likewise enabled
managed skills load via `additionalSkillPaths` because Cherry supplies those
paths explicitly.

The trust boundary is therefore **executable/prompt resources off, workspace
text on**: `noExtensions`/`noSkills`/`noPromptTemplates`/`noThemes` keep arbitrary
code and Cherry-managed resources from being disk-discovered, while
`projectTrusted: true` + `noContextFiles: false` load only the workspace's own
`AGENTS.md`/`CLAUDE.md` text. If future work enables the still-disabled workspace
resources (extensions, project skills/prompts/themes), it must add a Cherry-owned
trust prompt and persisted decision first, then selectively pass that decision
into pi resource loading rather than widening the `no*` flags wholesale.

Before constructing the prompt or SDK session, Pi startup prepares the captured
session workspace: it creates an app-owned system directory or validates that a
user directory exists, preventing missing system directories from aborting startup.

Connection startup uses an optimistic materialization snapshot. Cherry warms
the MCP catalog, captures every reconcilable database/catalog fact, constructs
the runtime from that captured provider, model, skill paths,
MCP rows, and linked channel, then captures those facts again before publishing
the connection.
If the signatures differ, startup fails closed before publishing the connection.
The internal gateway resolves upstream credentials for each native Pi request through Cherry's provider path. Prompt-file content is deliberately
outside this signature because it follows the connection-lifetime cache
contract above.

Warm Pi reconciles serialize push and pull calls per connection so a slower
older snapshot cannot overwrite a newer policy result. `permission_mode` is
live policy and applies at once, including to the active turn's next tool call. `disabledTools` has two jobs:
the live gate applies newly disabled tools immediately, while the spawn-time
`excludeTools` list controls which tools the model can see. It therefore remains
a rebuild-signature fact; adding or removing a disabled tool returns `rebuild`
after any applicable live tightening has landed.

### Pi conversation compaction

The Pi Durable adapter binds its internal behavior handlers before recovery. Pi generates its own
summaries through Cherry's gateway for automatic compaction and `/compact`; text after `/compact` becomes
summary instructions, never another user turn. Each summary request is metered and its usage is attributed to
the originating goal and child run. Empty or failed summaries cancel compaction.

Pi retains its native JSONL history and writes the compaction boundary. Product
messages remain a display projection. The shared `vcc_recall` tool searches the
current conversation history, including after reopening; it cannot select an
arbitrary session file. Recall is allowed as a metadata tool, unless explicitly
disabled. Disabling recall does not disable compaction.

Pi Durable's `PiDurableRuntimeConnection.native.test.ts` covers instruction forwarding and product input
boundaries, while the package behavior tests cover summary failures and
reopening native compaction history. Electron acceptance is checked separately.

### Pi behavior host

`piBehaviorHost.ts` implements the Pi Durable adapter's `DurableThreadHost` for one root.
`DurableBackend` resolves that root by thread and owns the common settings and output store.
When a user reconnects, live tasks in the root or its descendants retain the saved execution
settings. Queued inputs alone require no startup host. Main still reconciles pending input
projections and checks for live tasks, unfinished behavior and unacknowledged child archives.
Opening the owning session restores its queue under the current settings when no tasks remain.
The connection queries `hasGoal()` and `runState()` through the adapter. It does not read the behavior ledger.
Approvals and questions use existing cards; a person's answer stays in their
message parts, and the shared rules read a denial only from the call's blocked
result in the conversation history, never from those parts. The behavior gate supplies the original call and parent identity, a live plan
reader and a per-call answer memo. Main resolves the session restrictions and
resource guards in `toolApproval/piToolGate.ts`. Both ordinary and task-backed
MCP requests consume a one-use dispatch check after Durable records intent. See [Tool Approval](./tool-approval.md).

Pi and Pi Durable child threads use the root's live permission mode, interaction
state and tool restrictions. Delegation does not grant Full Access. A child call
that needs approval waits for the root session's responder, or is blocked when
nobody can respond. Stream approvals include the tool input when the call has no
part in the root reply, so its approval remains visible in the composer. Command
approvals refresh the effective tool input and policy evidence even when a native
part already exists in the root reply, so the composer shows the operation awaiting consent.

Runtime baselines use whole native SDK messages. Pi and Claude decode deltas once at
the adapter source; Durable materializes committed native view revisions directly.
Tool results and preliminary progress update the originating tool part, while activity
and input outcomes remain separate facts within the same captured delivery. Concrete observations
include aliases and live/history provenance with their content. Delivery modes and Durable commit
revisions stay internal; consumers receive the captured body, input outcomes and completion facts.

Pi Durable publishes text and reasoning blocks as `message.text-open`, `message.text-append`, and `message.text-finish` when the native preview and committed block establish the change. Root and child owners resolve the native source to a stable part ID. The root saves a positioned block on completion. Attach and recovery baselines include the accumulated text and part IDs.

Pi Durable publishes output-only previews and matching single-tool result receipts as `message.tool-output`. Root and child owners can forward the changed tool by `partId` using `part-put`. The child owner builds detail references and calculates result invalidation on the archive rows before grouping their parts into replies. The live owner serves the latest result until the archive accepts it.

Adapters that receive cumulative native messages publish ordered `message.parts` edits for the affected source. Text and reasoning use `open`, `append` and `finish`. `put` carries a changed non-text part. Main preserves the accepted parts outside those positions. A source first appears through a baseline or `message.reconcile`, which also carries authoritative corrections, metadata changes and source aliases. Tool replacements pass through acceptance even when the stable tool-call identity is unchanged. The compact renderer publication and detail invalidation follow [Execution Overlay](./execution-overlay.md#publication).

Pi and Pi Durable route text-only edit batches as ordered native part operations for roots and children. Opening a block carries its provider metadata. Their root facets capture runtime facts alongside the events selected by the feed. A generic batch containing a non-text replacement can reconcile the affected source. Before saving a continuation, the child owner drains the observations already published so the preceding answer keeps its place in the archive.

Product input changes carry the submitted ID. Autonomous native work uses its native reference. The first baseline establishes the current view. Overflow recovery retains unseen control facts after their matching body.
Main never fetches mutable alias state later or guesses whether a snapshot is live. Claude's
package also owns permission denial, native archives and SDK invocation aggregation; its Main
decorator retains only display metadata. Main still freezes pricing and owns usage attribution.
Local `/goal` answers publish complete host message projections. They remain visible
outside native model history, including when no model turn starts.

A harness that marks its native `/goal` command with `goalStatus` and publishes goal snapshots
gets a composer bar with the objective and phase for the selected native context. Pause,
resume and clear run the native command and preserve the message draft when the harness
advertises the subcommands and they apply to the goal. The harness reports whether the
goal can resume, including when it has exhausted a round or budget limit. Use `/goal` to
read native details or invoke other subcommands the harness advertises.

Pi and Pi Durable read committed goal facts from native history and restore without
activating continuation. Pi Durable can read older stores that lack usage documents.
Codex discovers Goal support on the opened or resumed thread, then reads the goal and
observes native goal updates and clears. The selected branch keeps its last goal snapshot
and controls when the connection closes after idling. Codex pause, resume and clear use
App Server goal requests during a turn. The original turn retains its native lifecycle
and the harness owns whether more work follows.

Child reply composition belongs to Main: only observed user-message placement starts
a new reply boundary. Queued inputs do not split the current reply. Existing split
archive rows retain their IDs and branch edges; a versioned checkpoint composes them
using native-proven part mappings. Missing native evidence leaves saved rows readable.
Renderer and reopened views consume the same composition through shared projection.

The Pi facet resolves behavior call keys to native tool ids. Each child has one
Main observation owner and an independent product archive. Its panel receives a
snapshot and ordered message/part patches through IpcApi and uses the shared message
renderer. Parent parts retain task metadata and the navigation entry; they no longer
carry child output. Foreground completion can continue the same child in the background.
User stop still observes the shared ownership rules; closing a panel only detaches its subscriber.

Opening a child panel reads a page of its product archive and subscribes to the active
writer. A panel opened before creation receives a new baseline when the writer appears.
A finished Durable child flushes and releases its native handle once its commands have
drained, even with an open panel. Explicit input reopens its original context. Detached
windows release their subscriptions. Archive reconciliation preserves product IDs
and orders evidenced rows by committed native history followed by live content, correcting saved
parent links when necessary; rows outside current native/live coverage remain retained in place.

A reopened root restores child origins from its snapshot. It opens writers for children with
recovery work before scheduling resumes. An archived child opens on demand when it receives input. Saved output remains
readable when native access cannot be restored. A child's native initialization failure is isolated
from the parent and healthy siblings and leaves completed task results unchanged. Successful root
opening clears startup failure state while keeping diagnostics in the log. Child input goes through that owner;
its archive cannot open as an independent writable root. Public projection code consumes
`ThreadHandle`; durable history reads and input dispatch stay in the Pi Durable connection.

### Pi Durable behavior host

`PiDurableRuntimeDriver` owns one native backend per store and connections borrow root accesses. `agent-runtime-pi-durable` binds the behavior handlers before native recovery. It reuses gateway model routing, approval facts,
question cards and tool rendering. Native SQLite owns execution history and task state;
the existing backend/context tables bind it to product sessions. Reopen validates the existing
native identity. A new turn can start a fresh context when the bound history is missing.
For open Agents, Pi Durable renders the Pi SDK's global and workspace-ancestor context files before each
model request, so changes and removals replace the previously shown project instructions.

`DurableBackend` installs two desktop prompt extensions per root namespace: `cherry.desktop` (full root
sections: `agent_identity`, `project_context`, `skills`, `mcp_instructions`, `cwd`, and `plugin_context`) and
`cherry.desktop-child` (workspace-scoped sections only: `project_context` for open Agents and `cwd`).
When `configureChild` configures a non-forked (`fork: false`) subagent, it uses `childAgentConfig` by
default — selecting `cherry.desktop-child`, clearing `instructions` (`null`), and keeping coding,
`codemode`, `tool-search`, MCP and disabled-tool filters from
`cherry.behavior`. It also removes `render_ui`, because the parent reads only the child's final text. This excludes parent Agent System Prompt instructions, persona/memory files
(`SOUL.md`, `USER.md`, `FACT.md`), the parent skill catalog, and MCP server instructions from isolated
subagents. A forked subagent (`fork: true`) or an Agent with explicit opt-in
`configuration.subagent_context: 'inherit'` (default `'clean'`) retains the parent's `agentConfig` so
forked children keep their parent's prompt prefix intact. During live root replacement, retired extension
reclamation remaps each retired extension by its un-namespaced base name so isolated children stay on
`cherry.desktop-child` and do not receive `cherry.desktop`.

Children use the same independent projection/archive and `ai.projection.*` transport.
Background occupancy retains the native owner. Attributed background-result facts keep the owning
Main reply open through child reports and parent summarization; notifications without a new input
boundary append to that same reply. A continuation uses its current triggering call, not the child's
immutable creation call. Historical input snapshots update saved facts without reassigning old responses.
`durable.observe` carries content, input outcomes, background-result facts and foreground completion
from the same native commit revision. Within a run it sends message and input changes; snapshots arrive
when observation starts, after a gap and when a run starts, which is when Main detects an autonomous
turn. A run end arrives as `activity.changed` carrying the completion, and Main reports and binds an
input only when its state changes. Unresolved accepted/native-only input, admission, foreground work or compaction
keeps settlement pending. Main has no pending-input polling loop and never derives completion
from idle activity or an empty product-input map.

Native submission and assistant metadata carry the consuming run's stable identity.
Ordinary steer may start a later run after normal completion; it has no run-only constraint.
Background continuation keeps the child identity. Independent continuation of a completed
foreground child is rejected because native tool ownership is immutable. Successful committed boundaries support ownerless same-storage desktop forks; each root retains its own model options, approvals, extensions and environment. Before shared recovery resumes unfinished roots, their stored request selections and Main projection consumers are restored. Selecting a recovered root reuses its consumer. While that Run drains, its projection, stop and approval commands use the topic assigned at admission. A subsequent foreground Run enters through the session topic and reconciles the requested model and tools before sending. Final release closes the backend once and drains observations before product writers stop. Edit and resend retains sibling-message branches, preparing an ownerless native fork at the predecessor or a fresh context for the first input. File rewind and `vcc_recall` remain unavailable. See the
[driver README](../../../../src/main/ai/runtime/piDurable/README.md) for storage and recovery boundaries.

### Pi code mode

Pi 1.0 supplies the native `codemode`, `tool_search`, and MCP extensions. Cherry
injects its managed Bash definition, adds PowerShell on Windows, and mounts the session's complete MCP
server set through an in-memory transport. Pi owns discovery, tool definitions,
structured results, cancellation, and MCP connection teardown. Disk-discovered
Pi MCP configuration stays disabled; Cherry remains the configuration owner.

`codemode` runs JavaScript in QuickJS with no Node, filesystem, or network
access. Scripts call `tools.<identifier>(args)` and discover deferred MCP tools
through `searchTools`, `describeTool`, `describeNamespace`, or `ALL_TOOLS`.
Native file and shell tools remain available both directly and from scripts.
Every nested call emits its own tool events and passes Cherry's approval gate,
including disabled-tool, SQLite, global-install approval, direct-mise mutation, and
permission-mode policies. Global-install decisions use the root session's effective
permission mode, including for child sessions. The script itself normally needs no separate
approval because its file and shell operations pass through those tool calls.

Pi and Pi Durable project nested calls as ordinary tool parts with native call and
parent identities. Native session storage retains the executed arguments, terminal
status and bounded result, so shell/file cards and successful built-in artifact
declarations survive conversation reopen without re-executing tools. A later script
failure does not erase an earlier successful child. Retention is limited to 256 calls,
8 KiB of arguments per call (32 KiB total) and 64 KiB of result JSON per call (1 MiB
total); over-budget fields are omitted whole with byte counts and omission metadata.
Legacy sessions cannot recover results that were never recorded. These presentation
records do not change the model-facing codemode output or native approval checks.

Reading an MCP skill does not change code-mode approval policy;
the builtin skills server is directly exposed for verified on-demand reads.
See [MCP Skills Client](./mcp-skills-client.md).

Scripts have no default time limit. An explicit `timeout_ms` includes time spent
waiting for tool approval and cancels pending calls when it expires. Native MCP
may save large text results to a temporary file; reading that file outside the
workspace follows the normal approval policy.

Pi sanitizes MCP identifiers to `[A-Za-z0-9_]`; Cherry uses those identifiers for
policy and disabled-tool lookups. A stored `tool_exec` disable applies to
`codemode`. Historical `tool_call`/`tool_exec` results remain readable, while new
MCP tool results retain their structured payloads and Cherry citation metadata.
Closing a connection emits `session_shutdown` before disposing the SDK session.

## Managed workspace relocation

During initialization, `AgentSessionRuntimeService` registers the drivers, repairs relocated
workspaces and fork operations, and settles interrupted Pi runs. The delivery service owns
startup reconciliation of its queue. Once all services are ready, Main reads unresolved
Durable replies from their original native stores and commits verified outcomes. Each
marked backend with runnable work installs its writers before resuming its scheduler.

`relocateSystemWorkspaces` owns the workspace repair and file publication journal.
Each driver's `workspaceRelocation` capability owns its artifact allowlist, native
history validation, and checkpoint remapping. Adapters stage files through the
coordinator and return opaque checkpoint replacements; `AgentSessionMessageService`
persists those replacements under the same transaction as the workspace path update,
without interpreting native fields. Claude's filesystem capability is available
through its lazy driver without starting a runtime connection.

The versioned journal preserves backups until the database path identifies a committed
relocation. Interrupted operations roll back or finish cleanup after ownership and
digest checks. Active and archived workspaces retain their contents and timestamps;
user-selected workspaces are not rebased. `AgentWorkspaceStorageService` owns failed
relocation admission blocks. Workspace guards consult that owner, and verified recovery
removes the block. Pending retired-runtime sessions defer native-history work to the
existing migration below.

## First submission without native history

`AgentSessionRuntimeService` supplies a selected product-history prefix as model-only
`AgentRuntimeCommand.context` when a branch has a pending handoff or no previous native
input (`handoffStatus === 'pending'` with `handoffCutoffMessageId` populated by
`inspectTurnBranchTx` and `resolveExecutionTransition`). The generic
`readSessionHistory` reader walks `beforeMessageId`, clamps slices strictly to
`Math.min(cutoffIndex + 1, before + Number(includeBoundary))`, excludes the current
input and unfinished deliveries, and retains role labels, reasoning, tool names,
inputs, completion states and managed file parts. Short tool results are preserved unchanged up to 1,500
characters (JSON length for structured values). Longer results use line-aligned head/tail
excerpts with 500/1,000 character budgets and an explicit omission marker. Failed calls
retain at most 256 characters of error text. Persisted results reuse stored excerpts and
structured identities without loading full blobs. Complete outputs remain in product
history for display. Drivers use their ordinary input and attachment conversion.
Pi Durable initializes reference text through a passive native write before dispatching the
original input, so local commands and autonomous goal rounds retain the same model context.
The native request ID deduplicates initialization across reopening. The reference entry starts
no model run and is excluded from product projections and behavior-authorizing user history.
Native admission still checks the original product message parts; reference context does
not rewrite user messages or dispatch historical tools.

Fresh native bindings use the selected product position as their anchor, keeping sibling
paths independent. Local commands route against the original input without reference-context
prefixes. A Main-only `locallyHandled` acknowledgement retains native ownership while
excluding the local input and reply from model history. The product prefix remains available
for the next model submission after a local command or reopening. Once native model input
has been submitted, subsequent inputs and reopening reuse the ordinary native conversation.
A branch with a missing or unusable native context can use the same prefix. The
driver detaches the failed binding and reserves a new native context at the branch
anchor in one transaction. Pi Durable also allocates a new backend. The branch's
replacement binding takes precedence over resume tokens stored on historical
messages. An input submitted to the replacement may drop its previous native input
identity once its original context is detached. Historical messages remain available
for display. Reference history creates no historical checkpoints and does not depend
on import provenance.

## DeepSeek Agent history import

`AgentImportService` publishes normalized `ConversationImporter` results into new sessions
for a new Agent named after the importer. `DeepSeekImporter` handles the supported DeepSeek v3 ZIP format,
including validation, source-field normalization, content and managed attachments. The
service handles progress, retry and database publication without reading source fields.
Settings → Data → Import external application data opens the import dialog directly.
Preview reserves IDs without creating an Agent. Confirming import creates a DeepSeek Agent
with ordinary Pi Durable defaults and an enabled, compatible default model when available.
Otherwise its model remains unset for later selection. Main owns bounded archive reads, validation, progress, cancellation and retry;
closing the dialog does not cancel work. The importer writes the complete product parent
graph, selected head and managed attachments without creating native history or tokens.
The generic first-submission mechanism above supplies continuation context.

Operation snapshots, latest-operation pointers and per-source publication receipts use
`agent-import:operation:`, `agent-import:latest:` and `agent-import:conversation:` in
`app_state`. Operations retain their importer ID, with the default importer used for older
records. The importer ID and archive digest identify retries, which reuse the original Agent.
Agent creation and the pending-creation marker commit atomically; preview, cancellation
before creation and source validation failure create no Agent. Different archives get
separate Agents, and a deleted destination is not silently recreated. A synchronous product
transaction publishes each session, its messages, file references and receipt. Cancellation
preserves completed sessions. Agent lifecycle pause/drain includes preparation and import.
The original ZIP is read directly without copying, modifying or deleting it. Operations
retain its path and digest and verify the digest before import. Hashing and parsing share
one opened file descriptor, retaining the original bytes when the path is replaced. Entry
reads reject size or modification-time changes to that file. A moved or unavailable
source must be reselected. Completed sessions use managed attachments independently of ZIP.

Search/open/image-search records use completed standard tool parts with observed input
and complete output, interleaved with reasoning in source order. Queries, snippets, links,
source status and zero-result searches remain visible without synthetic answer citations.
Validated HTTP(S) URLs in structured result objects use the existing link controls while
the complete records remain visible.
Source failures and empty messages show export status rather than a runtime error.
Conflicting attachment IDs fail validation. Files and images use ordinary Harness
attachment conversion; missing files remain explicit text. No credentials, billing,
pending tasks, approvals or historical native Fork/Edit checkpoints are imported.

## Retired Agent runtime migration

Existing `dsh` and legacy `pi` agents are normalized to `pi-durable` by `RetiredAgentRuntimeSeeder` (version `2`), including archived agents. IDs, models, workspaces, message content, and resource links are preserved. For `dsh` agents, `plan` permissions become `default`, equivalent disabled file/shell tools keep their restrictions, and legacy `mcp__*` exclusions are tagged with `legacy-dsh:` and enforced by `isPiToolDisabled` in `piMcpExtension.ts`. At setup and reconciliation, these markers must resolve uniquely against the connected MCP catalog; otherwise the session requires tool-access reconfiguration before it can run. CodeMate's separately installed DeepSeek Harness tool and external Pi ACP CLI (`CodeCli.PI`) are unchanged.

Migration [`0049_remove_legacy_pi_runtime_kind.sql`](../../../../migrations/sqlite-drizzle/0049_remove_legacy_pi_runtime_kind.sql) detaches `agent_session_message.context_id` / `input_context_id` references from retired `pi` contexts, deletes those retired contexts and checkpoints, and narrows `agent_session_context.runtime_kind` to `('pi-durable', 'claude-code', 'local')`. Historical product messages and managed attachments remain intact and are handed off as reference history when a fresh `pi-durable` context starts on the next turn. Obsolete `agent-runtime-migration:*` keys in `app_state` are removed by the seeder.

Pi Durable model calls exchange native protocol request/event objects with Cherry's gateway
in process, without internal HTTP/JSON/SSE codecs or a listener dependency. The gateway resolves
the configured provider/model and owns credentials, request options and billing through Cherry's
provider execution path. Each harness owns its tool execution and loop. Internal object requests use
`ai-retry` with three retries for eligible failures before content. For desktop Pi Durable roots and
children, the AI SDK integration classifies provider errors and plans retries. The AI stream manager
reports idle timeouts. The harness persists the plan in its generation checkpoint and resumes when
the delay expires. An explicitly offline or suspended network waits with persisted backoff. Resets and
truncated streams use a finite budget. Both can issue a new model request within the original run,
retaining committed tool results and excluding interrupted drafts from model context. The final error
retains its upstream cause. AI SDK built-in retries and public HTTP gateway request retries remain disabled.

## Internal Agent continuation normalization

When a Cherry-internal Agent Session request enters the API gateway in Anthropic Messages format, the gateway appends an ephemeral user continuation after conversion if the final assistant attachment has an empty parts array, or contains only text, reasoning, and terminal local tool parts and ends in text or reasoning. A terminal local tool has `providerExecuted !== true` and state `output-error`, `output-denied`, or `output-available` with `preliminary !== true`. Eligibility depends on part types and order, not text length; empty text or reasoning does not prevent continuation. Attachments ending in a tool, or containing pending, preliminary, or provider-executed tools, data parts, files, sources, step markers, or other unsupported parts, do not receive this continuation. This normalization expresses sampling intent and does not validate provider-specific content requirements, including the handling of empty or redacted-only assistant content.
The Agent request itself proves that Claude Code's standard loop intends another
sample, so this normalization is independent of the target provider, endpoint,
and model. The original assistant attachment is preserved and the caller's params
are not mutated. The continuation is never written to the database, the SDK
transcript's user-visible history, or the renderer. Native subscription requests
bypass the gateway, and external gateway requests remain unchanged so their
callers can intentionally use assistant prefill.

## Native resume failures

Claude Code and Pi first try the selected branch's binding. If the binding is
missing, a resume token persisted on the branch can reconnect an existing native
transcript. The driver uses the [reference history](#first-submission-without-native-history)
when no original transcript can be opened by a trusted identity. Pi also rebuilds
when multiple files claim that identity and preserves those files. Claude Code
distinguishes a missing transcript from a read failure. Backend or storage access
failures propagate to the caller. These checks run before the new input is submitted.

For Pi Durable, a new turn rebuilds when the bound store or conversation is missing.
An idle reopen of a missing bound context reports the failure and preserves uncertain native
admission. Forked sessions use the same resume rules as other
sessions of their runtime. See
[Agent Session Fork](./agent-session-fork.md) for publication and file-resource recovery.

Local Agents can continue with [reference history](#first-submission-without-native-history)
when the adapter confirms that the native thread cannot be restored. The replacement
thread becomes the branch's active context when the next input is admitted. See
[Local Agent Runtime](./local-agent-runtime.md#ownership-and-routing).

## Idle and shutdown

After a turn reaches terminal state, the runtime entry becomes `idle`.
For a short idle window it keeps:

- the runtime connection, if it is still alive;
- `lastResumeToken`;
- the session entry's `runtimeState.queue`.

If a new turn arrives during that window, `beginTurn()` reuses the same
entry and only swaps the current UI turn plus the UI pending queue.

Pi and Pi Durable declare `retainWhileIdle`: their in-process owners remain available beyond the idle TTL.
Explicit close, branch replacement, configuration rebuild, and service shutdown still retire it.
Non-resumable ACP processes have their own [idle retention rules](./local-agent-runtime.md#failure-cancellation-and-usage).
For connections subject to the idle timer, expiry closes the entry:

- clears `runtimeState.queue`;
- closes the runtime connection;
- prewarms Claude Code when a latest resume token is known.

Service stop and destroy close all runtime entries. User Stop (`stopSession()`) additionally
invokes an optional connection `interrupt()` before closing, including when the visible stream has
already finished but background work remains. A `retainOnStop` connection (Pi Durable) is
interrupted and remains open. Stop pauses waiting follow-ups in the native inbox. They keep their order
and submission IDs across reopen and require an explicit resume to start draining again. A natural turn
completion drains a running queue. The connection's `stopping`
occupancy keeps the session busy and holds later input until the connection emits
`stop-confirmed`. After stop confirmation, Main checks every input admitted to the stopped Run. A completed original
input cannot replace the paused status while a steered input was aborted or remains unresolved.
Confirmed failures take precedence; success requires every admitted input to have completed. A
background continuation does not inherit its finished triggering input's outcome. `onTurnTerminal`
fires once for the stopped reply, after that decision. A failed or unconfirmed stop (20 s, including
the native interrupt call) falls back to closing. Durable shutdown preserves ordinary
unfinished root tasks; explicit interruption cancels them. Reopen applies shared behavior's
`onOpen` before native resume, disarming goals and stopping interrupted background children.
Repeated `closeSession()` calls join the in-flight close. A closing session rejects new
input and replacement turns until the old reply releases ownership. Teardown joins a pending
`driver.connect()` and closes a late connection before completing. It keeps the current
connection's fact consumer alive through native observation drain, waits for the captured
stream persistence loops, then flushes each owned projection. Only after that flush does it
clear the entry. No projection write may follow the final flush.

User Stop keeps a Claude connection warm when the host has no active turn and `isIdleForStop()` confirms the connection is idle.
The probe must fail closed when the connection cannot confirm idleness, including after process exit while stderr is still draining.
Otherwise, Claude Stop requests native interruption before retiring the connection. If the interrupt
receipt is missing after three seconds or reports failure, it falls back to closing the
same owner. Shutdown allows ten seconds for the SDK's graceful-exit and kill escalation,
but succeeds only after confirmed process exit and observation drainage. A successful
interrupt alone does not release the owner: native queued inputs can remain after it.

Failed native close or final persistence retains the owner and blocks archive/backup safety.
A later close retries retained data without another send. Late successful native teardown
retries the remaining close work. Unknown-admission input contexts remain on the session even
after a successful close, for lookup on reconnect. These are process-lifetime guarantees;
unsaved product context is not reconstructed from the native binding after a process crash.

`ClaudeCodeProcessManager` owns CLI handles for the Cherry-managed Claude runtime. Each of its SDK `Options` objects routes
through its host spawn wrapper, which fixes the stdio contract and records each `ChildProcess`,
dropping it on `exit`. Both consuming services `@DependsOn` it, so it initialises first and therefore
stops last — after their queries are closed — instead of relying on registry order.

Graceful cleanup is the close path: warm handles use their async-dispose contract, live queries call
`close()` and await `return()`, and the shared `AbortController` signals the child. Its own `onStop()`
then synchronously sends `SIGTERM` to whatever handle is still registered — a best-effort sweep for
children the connection and warm-query abstractions lost track of. It waits for nothing and escalates
to nothing: shutdown can be cut short by the OS at any point, so a child that must not outlive the app
cannot depend on this running. No process-name lookup or machine-wide kill is used.

Survival past an abrupt exit is the CLI's own responsibility, and it honours it. Holding its stdin as
a pipe is what arms this: when the app dies the write end closes and the CLI sees EOF. Measured on
macOS arm64 with SDK 0.3.220 — `SIGKILL` on the parent leaves the CLI reparented to PID 1 and it exits
by itself ~240ms later; closing only its stdin while the parent stays alive exits it cleanly (code 0)
within ~2s. So the sweep above is an accelerator and a net for lost handles, never the mechanism that
keeps a CLI from outliving the app. Never spawn the CLI with `detached` or with stdin redirected away
from the app — either would disarm this.

## Write quiesce

For backup restore (#16849) the runtime and delivery owner expose `pause(reason?): Disposable` +
`drainInFlight({ timeoutMs }) → { stragglerIds }` + `listActiveWork()`, the same
contract as `AiStreamManager` and `JobManager` (see
[stream-manager.md](./stream-manager.md#write-quiesce-pause--draininflight) for the
contract and the orchestration order). A single reducer-scheduled launch gate covers queue
consumption and all reply preparation before placeholder writes. Suppression retains the exact
queued input or reply; the last pause hold resumes it once. In-flight preparation is drained
through its stream-manager handoff. New-turn admission through `prepareDispatch` /
`beginTurn` is gated upstream by `AiStreamManager`. The drain awaits
`inFlightTurnStarts` — launches admitted before the pause, through their placeholder
write and `startRuntimeTurn` handoff — plus runtime close barriers that may still flush external state
after their entry is removed. Native projection refreshes replace saved bodies synchronously; root
terminal writes belong to `AiStreamManager`'s drain. Child input is rejected while paused or shutting
down. The runtime registers admitted child input and queue changes (Resume, Save, and cancel edit)
before dispatch and waits for them before draining the owning connection. In write-quiesce mode,
the connection waits for live native tasks (including background children) and tracked runtime
operations. Submissions can remain queued in the snapshot until the next user action, including
steers and follow-ups retained after a failed run. Once native work settles, the connection
awaits queued observation delivery and in-flight callbacks, then reads committed
archives and performs the final flush. The barrier covers work continuing after an input
acknowledgement and the final projection flush and native archive acknowledgement of child threads
being released. No projection writer may run after that flush until resume. Closing also detaches
observation and releases access last.
`Observation.stop()` alone is insufficient for draining. Timeouts and failed archive flushes report
the root as a straggler, and a later drain can retry. Retained root delivery failures and unsuccessful
session closes also report the session as a straggler. The write-quiesce barrier operates independently
of the BaseService lifecycle pause and leaves service state untouched.
The repository's Claude Agent SDK patch forwards the existing host-only native idle event
after background work. The adapter needs that authoritative fact to release background occupancy;
missing idle evidence remains a straggler instead of allowing backup. The patch changes only the
JavaScript iterator filter, preserving SDK state bookkeeping and the CLI executable.
`AgentSessionDeliveryService` suppresses accepted-row kicks while a
hold is live, tracks validation/claim/send handoffs in its drain set,
rechecks the hold and target busy/live state after asynchronous validation before any transaction, then re-kicks
suppressed target Sessions when the final hold releases. Runtime `closeSession()` also emits the
generic idle event so accepted work blocked by a stopped turn is not stranded.
Per-Session kicks use a rerun latch: an idle/terminal wake arriving while the previous single-flight
kick unwinds is replayed after ownership releases rather than being dropped as a duplicate.

BackupManager reaches these Agent-specific participants through `AgentLifecycleService`.
The lifecycle owner separately tracks archive/restore/purge work and aggregates it with
Channel, Delivery, and Runtime drains. Its ingress barrier precedes execution pause;
see [Backup and shutdown](./agent-lifecycle.md#backup-and-shutdown).

## Verification

Focused tests:

- `src/main/ai/streamManager/context/__tests__/AgentChatContextProvider.test.ts`
- `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`
- `src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts`
- `src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeRuntimeDriver.test.ts`
- `src/main/ai/__tests__/AiService.test.ts`
- `src/main/ai/runtime/claudeCode/__tests__/ClaudeRuntimeState.test.ts`
- `src/main/ai/runtime/claudeCode/__tests__/transcriptReplay.test.ts`
- `src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeWarmQueryManager.test.ts`
- `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`

Cross-Session delivery acceptance tests additionally pin these crash and security boundaries:

- crash after terminal persistence but before result finalization creates exactly one result after
  recovery and never reruns the target turn;
- a `pending` assistant placeholder at recovery produces an `interrupted` result without replaying
  model or tool execution;
- recovery of a completion request while the target Session is busy cannot bind another turn's
  terminal output;
- write quiesce and target-busy gates leave delivery `accepted` until their explicit wake event;
- repeated finalization returns the existing result, while the unique `delivery_in_reply_to` index
  prevents a second result row;
- deleting a target Session first creates failure results for pending completion requests;
- deleting an accepted request cannot leave an in-memory entry because delivery has no runtime FIFO;
- a missing `delivery_turn_ref` target fails recovery without replaying model/tool work;
- interactive `session_send` and `session_create` follow the permission mode, while headless calls are denied in every mode
  and runtime-generated completion delivery remains allowed;
- concurrent dispatch attempts for one durable message atomically persist one placeholder plus one
  CAS owner before producing one send;
- list, search, send, and deliveries queries enforce the same visibility rules.

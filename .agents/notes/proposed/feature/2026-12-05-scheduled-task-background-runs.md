# Agent Note: Scheduled task background runs, report delivery and run audit

Status: proposed

English | [中文](2026-12-05-scheduled-task-background-runs.zh.md)

## Problem

At baseline `327d21e959` (`origin/main`):

1. **Users cannot find task results next to their Agent conversations.** Without `reuseSession`, every fire creates a new `conversation` session ([runAgentTask.ts](../../../../src/main/ai/agents/runAgentTask.ts)). To keep Agent lists usable, every task-owned session is excluded from ordinary lists by `taskId IS NULL` (`ordinaryConversationFilter` in [AgentSessionService.ts](../../../../src/main/data/services/AgentSessionService.ts)), including the single conversation of a reuse task. Results therefore live on the separate [scheduled tasks page](2026-10-31-scheduled-tasks-page.md). Issues #25225, #24719, #25687 and PR #19747 all stem from this split.
2. **A reused conversation fills up with run process.** With `reuseSession`, each fire runs inside the conversation, so every tool call and intermediate output of every run stays in its history. The context grows with process rather than results, and every later run pays for it in tokens. The #25687 reporter asked for runs that do not carry earlier runs.
3. **A reused conversation loses runs while the user is chatting.** A fire into a busy reused session does not start and is recorded as `Skipped (session busy)` (`requireIdle` in `startAgentSessionRun`).
4. **Runs are not auditable.** Run history is derived from `job` rows, which terminal-state GC removes after seven days (`GC_TERMINAL_TTL_MS` in [JobManager.ts](../../../../src/main/core/job/JobManager.ts)). Agent tasks use `skip-missed` catch-up ([AgentJobsService.ts](../../../../src/main/ai/agents/AgentJobsService.ts)) and the `agent.task` handler implements no `onMissed`, so a fire missed while Cherry Studio was not running leaves no record. A circuit-breaker pause exists only as schedule metadata.
5. **The Agent cannot read run history.** The `cron` tool offers only `add`, `update`, `list` and `remove` ([cherryAutonomyTools.ts](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts)), so an Agent asked why a task did not run has nothing to look up.
6. **The heartbeat is a hidden scheduled task with nowhere to report.** An Agent's heartbeat is an `agent.task` schedule that [heartbeatSchedule.ts](../../../../src/main/ai/agents/heartbeatSchedule.ts) derives from the Agent's `heartbeat_*` settings and identifies by a reserved prompt. Each fire reads `heartbeat.md` from the Agent's data directory and runs in an isolated background session. The schedule has no channel recipients, so `notify`, which is mounted only with recipients, is missing although the heartbeat framing asks for it. The only trace a user sees is a task-result notification titled with the internal schedule name, whose target the task page cannot open. Task listings, the remote Task API, Agent statistics and the run audit each carry an exception for it. The concept came with CherryClaw (#13359) from OpenClaw, where a heartbeat ran in the main session and alerted the last used channel; OpenClaw 2026.11.13 retired it into ordinary automation jobs.
7. **A task cannot report to a conversation the user already has.** An existing-session task continues the conversation its first fire created. Changing it means turning the option off and on, which still cannot pick a target (#21190, [session picker](2026-11-13-scheduled-task-session-picker.md)).

## Proposal

### Scope

This Spec fixes the technical contract: where a run executes, which context it starts from, how it ends with a summary and a report, how the report reaches a conversation, overlap, workspace sharing, list eligibility, the run audit and the Agent's query surface. It also fixes how a task binds a conversation the user chooses (§10, #21190) and what the management page and a bound conversation show of a task (§11). Visual design and policy follow the product direction in #27567: the option copy (「使用已有会话」 and 「新建会话」), the report marker, the sidebar status slot, the management page that replaces today's task page, notification policy, how a user switches options, cleanup of report conversations, and deletion UX. It also retires the Agent heartbeat (§9).

### 1. Every fire runs in a background session

- Every fire of a task, including catch-up and run-now, runs in a new `background` session owned by the task (`taskId`). The run's process stays in that session and never enters a conversation.
- The task's session option decides where the run starts and where its report goes:

| Option | Storage | The run starts from | The report is delivered to |
|---|---|---|---|
| Existing session | `reuseSession` on; the conversation the task's link marks as bound (§6) | A fork of the bound conversation (§2) | The bound conversation |
| New session | `reuseSession` off | Empty context | A new conversation created for that report (§4) |

- Storage and flags stay as they are. The user chooses the bound conversation or lets the first run create one (§10). Losing the bound conversation keeps today's rebinding behavior: the next run creates and binds a new one.
- Channel subscribers receive the receiving Agent's relay reply (§4), never the report or the run's stream, so a channel message is sent once the relay turn has replied. A run without a report sends nothing to channels. The existing `[Task failed]` notice is unchanged.
- A run never waits for the user's approval. It is headless and decides each tool call with today's unattended rules (`autoApproveHeadlessTools` in [runAgentTask.ts](../../../../src/main/ai/agents/runAgentTask.ts)).

### 2. Existing session: fork the bound conversation

- The run forks the bound conversation at the latest successful assistant reply on its active branch that carries a valid fork checkpoint. It uses the existing fork operations ([AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)) and the native Claude Code and Pi Durable forks. As today, rows that are pending, streaming or still being delivered are excluded. The target is the run's background session instead of a new conversation.
- The fork copies conversation history only. The run works in the bound conversation's workspace and, when the conversation has one, its workspace environment, never in a copy (§6). The user-facing fork copies a system workspace because that directory belongs to one session, but a run's files must land where the conversation and the user work, and copying on every fire would cost disk and time in proportion to the workspace.
- **Explicit fallback without fork.** The run starts from empty context in the same workspace, and its report is still delivered to the bound conversation, when:
  - the Agent's runtime has no desktop fork, as with local runtimes behind `LocalRuntimeDriver` such as Codex and ACP Agents;
  - the bound conversation has no forkable reply yet; or
  - fork preparation fails.

  The fallback is declared, never silent. The audit row records the context source and the reason (§7), and the task form states the fallback for runtimes that cannot fork (#27567). The relay turn in the bound conversation still has the full context, so it can relate the report to earlier ones.

### 3. A run ends with a summary and an optional report

- A run ends with a result checked against one JSON schema: a required `summary`, one sentence written for the user, and a `report`, which is text written for the receiving Agent, or null when the Agent decides nothing is worth reporting. Cherry appends a fixed instruction to the run prompt that explains both fields.
- The summary is for the user. It is stored in the run record (§7) and shown on the management page, and it never enters a conversation. The report is for the Agent and needs no human-readable form; the user reads the relay reply instead (§4).
- Each runtime enforces the schema at the end of the turn: Claude Code through the Agent SDK's `outputFormat`, and Codex through `outputSchema` on `turn/start` ([protocol.ts](../../../../packages/agent-runtime-codex/src/protocol.ts)). Pi Durable is Cherry's own runtime and applies the same check to its final turn. On Claude Code, a turn that exhausts the SDK's structured-output retries counts as a finished run without a valid result, not as a failure. ACP has no output schema, so ACP Agents return the same object as JSON in the final reply, which relies on the prompt alone. A Cherry tool would not reach local runtimes.
- A run that finishes its work without a valid result keeps its trimmed final reply as the report, so a malformed result never drops a report, and it records no summary. An empty final reply counts as a run without a report.
- A completed run whose report is null settles as `completed` without a report and delivers nothing.
- Failed, cancelled, timed-out, skipped, coalesced and missed runs deliver nothing. They appear in the audit with their reason, on the management page and in the existing failure notifications, and they stay out of conversation context.

### 4. Report delivery and the relay turn

- A report enters its target conversation as a durable session delivery through [AgentSessionDeliveryService.ts](../../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts). The sender is the run session. The receiver is the bound conversation (`accept` with `replyPolicy: 'none'`) or a new conversation (`acceptWithNewSession`). Accepted deliveries survive restart and dispatch when the receiver is idle, as cross-session deliveries do today.
- Dispatch wakes the receiving Agent for one relay turn: it reads the report as a delivery message addressed to it and replies to the user. The user reads that reply, not the report. The delivery and the relay reply enter the conversation's native history, so the user's next message and the next fork both see the report. The bound conversation accumulates reports and relays, not run process.
- The delivery envelope gains a typed scheduled-run discriminator carrying the task and run ids, next to the existing delegation discriminator. The renderer shows such a delivery as a one-line marker naming the task and the fire time, linked to the run record, and never shows the report text. Global search leaves reports out, and its conversation preview shows a report as its marker. The marker reads the envelope snapshot, so it stays readable after the run session is deleted, which for a completed run happens right after delivery (§7).
- New session: the conversation is created only when there is a report. It is named from the task and the fire time and listed as an ordinary conversation of the Agent. It shares the run's workspace (§6). Its `taskId` stays empty; the audit row links it to the run, and a task conversation link (§6) to the task.
- A relay turn that fails leaves the delivery and its error in the conversation, as any failed delivery does, and the audit records `relay-failed`. An interrupted relay turn, such as one the user stops or one cut short by the app quitting, records `relayed`, because the report already reached the conversation.
- A report whose delivery is not accepted, because its target conversation was deleted or delivery writes are paused for a backup, a trash purge or a lifecycle operation, is recorded as `undelivered`. Its run session holds the only copy and follows the 7-day retention.

### 5. Start time and overlap

- A run starts at its fire time, limited only by the existing `agent:<agentId>` concurrency limit. A run held by that limit is audited as `queued`.
- Existing-session runs are not serialized against earlier reports. A run forks the bound conversation as it stands when the run starts (§2). If the previous report is still waiting for the conversation to become idle, the fork does not include it; the relay turns in the bound conversation still see both reports.
- A run of a task never starts while another run of the same task is running. Such a run is audited as `coalesced` and does not start. Today nothing prevents two runs of one task from running at once.
- A busy bound conversation never delays or skips a run. The run starts in its own session, and only the delivery waits for the conversation to be idle.
- `skipped` remains only for a disabled owner, where running is wrong.

### 6. Shared workspaces and list eligibility

- Today a system workspace belongs to exactly one session: `createSystemWorkspaceForSessionTx` creates it for that session, its path contains the session id, archiving the session packs it, and deleting the session removes it. This is why the user-facing fork copies it.
- A system workspace becomes shareable by reference. A session can reference another session's system workspace without owning it: a run session references the bound conversation's workspace (§2), and a report conversation references its run session's workspace (§4). Archiving and permanent deletion pack or remove a system workspace only when no live session references it; the last reference releases it as today. A run does not start in a workspace that an archive is converting, as with any other writer. User workspaces are already shared and are unchanged.
- The user-facing fork keeps copying, because a forked conversation is an independent branch whose files should not change under the source.
- Workspace environments are already shared by reference: a session row carries `environmentId`, the user-facing fork keeps the source's environment, and an environment is released only when no session row references it (`listUnreferenced` in [AgentWorkspaceEnvironmentService.ts](../../../../src/main/data/services/AgentWorkspaceEnvironmentService.ts)). Run sessions carry the bound conversation's `environmentId` and report conversations carry their run session's, so environments need no change.
- Conversations relate to tasks through a link table, `agent_task_conversation` (`taskId`, `sessionId`, `isBound`), owned by `AgentTaskConversationService`. A task links every conversation it bound or delivered a report into, and keeps the link when it stops binding the conversation, so a conversation's task history survives rebinding and the remote session list by `taskId` keeps finding it. Binding is a flag on the link: a task binds at most one conversation, enforced by a partial unique index, and several tasks can bind one conversation. Deleting the task or the conversation removes its links. `agent_session.taskId` marks only a task's background run sessions.
- Lists tell conversations apart by session type alone. Every conversation, bound, report and historical per-run conversations included, is listed with the Agent's conversations, in search and in recent-conversation restoration. Run sessions are `background` and never listed.
- Messages the user sends in either conversation are ordinary conversation activity and do not change the task's prompt or schedule.

### 7. Run audit: an `agent_task_run` table

A new business table owned by the Agent task domain records every run of a task, independent of `job` GC.

| Column | Meaning |
|---|---|
| `id` | Run identifier |
| `taskId` | `job_schedule.id`, `ON DELETE CASCADE` |
| `agentId` | Owning Agent, for Agent-scoped queries |
| `jobId` | Soft reference to the job row (no FK; job rows are collected); equals `id` when present |
| `trigger` | `schedule`, `catch-up`, `manual` or `missed` |
| `status` | `queued`, `running`, `completed`, `failed`, `cancelled`, `interrupted`, `skipped`, `missed` or `coalesced` |
| `reasonCode`, `reason` | Skip, failure, coalescing or miss explanation |
| `missedCount`, `lastFireAt` | From `JobMissEvent`, for missed rows |
| `scheduledAt`, `startedAt`, `finishedAt` | Planned and actual times |
| `runSessionId` | The run's background session, `ON DELETE SET NULL` |
| `contextSource`, `contextReason` | `fork` or `fresh`, and why a run of an existing-session task started fresh |
| `report` | `none`, `pending`, `relayed`, `relay-failed` or `undelivered` |
| `reportSessionId`, `reportMessageId` | The conversation and the delivery message that carry the report, `ON DELETE SET NULL` |
| `summary` | The run's one-sentence summary for the user (§3); empty when the run did not complete or ended without a valid result |

- Write points: upsert by `jobId` at enqueue, start, settlement and relay. `onMissed` writes one `missed` row per startup catch-up detection, carrying `missedCount`, the number of due times missed, and `lastFireAt`, and executes nothing. At startup, a reconciliation pass repairs rows whose terminal write was lost, using surviving job rows.
- Retention: audit rows are kept for 180 days. A completed run's session is permanently deleted through the existing permanent session deletion path as soon as its report is accepted for delivery or the run ends without a report. The delivery lives in the receiving conversation and names its sender only by a soft reference (`deliverySenderSessionId` in [agentSessionMessage.ts](../../../../src/main/data/db/schemas/agentSessionMessage.ts)), so it survives the deletion. Sessions of runs that did not complete, including failures, timeouts, interruptions and cancellations, are kept for 7 days so the failure can be investigated from the run record, then deleted the same way. So is the session of a completed run whose report was `undelivered`. Audit rows remain with `runSessionId` cleared. Deleting a run session never removes a workspace another session references (§6), and retention never deletes a bound or report conversation. Like the trash purge, run-session deletion releases workspace environments no other session uses, because nobody is asked about them. A run replayed after a crash deletes the run session it replaces. A recurring sweep owned by `AgentJobsService` enforces the 7-day and 180-day limits in bounded batches and deletes completed run sessions whose immediate deletion was lost to a crash. The numbers are constants #27567 may revisit.
- Deleting a task deletes its audit rows and permanently deletes its run sessions, aborting any run still working in one. Its conversation links go with it. The conversations it bound or reported into belong to the user: they stay open and listed, unless the user chooses on deletion to move them to Archive with the task. A bound conversation may be one the user already had (§10), so deleting the task never closes it on its own.
- Read-model consumers move to the audit table: the desktop task log endpoint, the remote Task API run list (`agentTaskQueries.ts`) and run notifications (`agentTaskNotification.ts`). New statuses must not break existing remote clients; the remote mapping keeps the published schema compatible. A skipped or coalesced run maps to a completed run with a skipped outcome and an interrupted run to a failed one. A completed run's result points at the conversation that received its report. A missed fire never ran, so the remote run list leaves it out until the protocol can describe it. A cancelled run's `finishedAt` is when its stop was requested, as the desktop already showed it, because job recovery may settle the job row only at the next launch.

### 8. Agent query surface

- The `cron` tool gains a `runs` action. Given a task id, an optional status filter and a page cursor, it returns the calling Agent's audit rows, including missed, skipped, failed and coalesced runs with their reasons, summary, context source, report state and session ids.
- `list` includes each paused task's pause reason: its user, the circuit breaker, an archived or disabled owner, or a one-shot whose time passed while its Agent was archived.
- The Agent can read its own retained run sessions, those of failed runs, through `session_read`. If the conversation reader currently excludes `background` sessions, the exclusion is lifted for this case only.
- These tools exist only in runtimes that mount Cherry's tools, the built-in Claude Code and Pi Durable runtimes. Local runtimes do not receive Cherry tools: the CLI owns its MCP configuration ([local agent runtime](../../../../docs/dev/references/ai/local-agent-runtime.md)), and the [local agent delegation](2026-11-09-local-agent-delegation.md) Spec keeps local Agents as targets rather than callers. Run history of a local-owned task is available in the UI.

### 9. Retire the heartbeat

- The heartbeat stops being a concept. The Agent's `heartbeat_*` settings, the heartbeat page and creation step, the `config` tool's `heartbeat` field, the `ai.agent.heartbeat.*` commands, the `/agents/:agentId/heartbeat` endpoint, schedule sync and repair, the reserved prompt and name, the runtime `heartbeat` capability and the heartbeat framing are removed. A periodic check is an ordinary scheduled task.
- At startup, Main converts every `agent.task` schedule that carries the reserved heartbeat prompt in place, so its id, job history, audit rows and pause state survive. A SQL migration cannot do this because `heartbeat.md` lives in the Agent's data directory.
  - A heartbeat whose checklist has content (`heartbeat.md` without comments and blank lines) becomes a task whose prompt is that checklist. It is named "Heartbeat · <Agent name>" in the app language, made unique when the name is taken, keeps its interval and timeout, uses the existing session option, runs in a system workspace and has no channels. An enabled heartbeat stays enabled; a paused one, including a circuit-breaker pause or an archived owner, stays paused with its reason.
  - A heartbeat whose checklist is empty, missing or unreadable never called the model, so its schedule is deleted.
  - A converted schedule no longer carries the reserved prompt, so a later startup finds nothing to convert.
  - Since v2.2.2, the release that migrates v1 data, every startup has synced these schedules from the Agent's heartbeat settings, so the schedules are the complete set to convert, including heartbeats from v1.
- `heartbeat.md` stays on disk and is no longer read. Stored `heartbeat_*` keys are ignored.
- The existing session option matches what the heartbeat was meant for: runs start from the conversation's context, and reports reach one conversation instead of creating one each. As for any existing-session task created without a chosen conversation, the first run creates the bound conversation.

### 10. Binding a conversation the user chooses

- Under the existing session option, the task form lists the Agent's live conversations, including those other tasks bind, and defaults to letting the first run create one. This implements the [session picker](2026-11-13-scheduled-task-session-picker.md) for #21190.
- The task commands take `reuseSessionId`. A chosen conversation must be a live conversation of the task's Agent; otherwise the command fails. Other tasks binding it does not matter. Binding moves the task's bound flag from its current conversation to the chosen one in one write transaction, the previous conversation keeps its link, and the task takes the conversation's workspace. `null` drops the binding, so the next run creates a conversation; an update without `reuseSessionId` keeps it.
- The `cron` tool's `add` with `reuse_session` binds the conversation the calling Agent is in, also when other tasks bind it, so reports come back where the task was set up.
- A lost binding never fails a fire (§1). The task keeps reporting, and the new conversation appears in the Agent's list.
- Archiving or permanently deleting a bound conversation from the conversation list or history names the tasks that bind it and asks whether to delete them too, unchecked by default. Deleted tasks go after the conversation, as from the management page, and restoring the conversation brings back only the conversation. Bulk deletes, working directory groups and Agent deletion do not ask.
- Archiving a conversation, or moving it to another Agent, unbinds it and keeps its links. Restoring an archived conversation, by undo or from the Recycle Bin, does not restore its binding. If the task is kept, the user binds the conversation again from the task form.

### 11. Management page and the bound conversation

Visual design and copy follow #27567. This section fixes what the surfaces show and the reads behind them.

- The scheduled tasks page becomes a management page. Its default view, Recent runs, lists upcoming fires, then every task's runs newest first, filtered to all runs, runs with a report, or failed and missed runs. A task's view lists its runs. The page embeds no conversation: a run opens its report at the report marker in Work, and a retained run session opens in a process dialog.
- A relayed report is unread while its task-result notification is unread. Reading or dismissing the notification, or opening the conversation that received the report, marks it read. No other unread state is stored. A report delivered while the System category of the notification center is off records no notification and is never unread, and a report reads as read once its notification expires after 30 days.
- A bound conversation shows its task's state. Its list row ends with a run in progress, Paused, Ended or the next run time; the row's own approval, streaming or error state comes first, and an unread row keeps the task's state with its unread dot. Its header opens the task. Above its composer, a queued or running run is announced, and a paused task offers to manage it. When several tasks bind it, the row shows a run in progress first, then the soonest next run, then Paused, then Ended; the header lists the tasks to choose from; the composer announces each running task and shows paused tasks only while none runs.
- No run waits for the user (§1), so neither surface has the waiting-for-confirmation state that #27567 sketched.

| Read | Returns |
|---|---|
| `GET /agent-task-runs` | Audit rows across tasks or for one task, newest first and paged, each with its task name, Agent, report state, receiving conversation and message, and unread flag |
| `GET /agent-task-runs/attention` | Unread report counts per task, and queued or running runs with their start times |
| `GET /agent-task-runs/:runId/process` | The replies and tool calls of the run session a run record names. Session endpoints do not serve background sessions |
| `GET /agent-task-conversations` | The tasks bound to a conversation |

### 12. Upgrade

- Tasks need no option migration: tasks with `reuseSession` on use the existing session, tasks without it use new sessions. Heartbeats are converted as described in §9.
- One appended migration creates `agent_task_run`. Startup reconciliation backfills audit rows from job rows that survive GC; older history cannot be recovered.
- Another creates `agent_task_conversation`. It links each conversation that carries a `taskId` to that task, bound when it was the reuse target, and each conversation a run record names as its report receiver; it then clears `taskId` from conversations and drops `isTaskReuseTarget`.
- Historical per-run conversations stay readable, linked to their task and not bound, and now appear in ordinary lists.
- Behavior changes the release note must state:
  - Run process no longer appears in conversations; a conversation shows a one-line marker for each report and the Agent's reply to it.
  - IM channels receive the Agent's reply instead of the run's output.
  - Existing-session tasks on local runtimes start each run without the conversation's context.
  - New-session tasks create a conversation only when the Agent reports.
  - Conversations that earlier versions created for each run appear in the Agent's list.
  - The Agent heartbeat is gone. A heartbeat with a checklist becomes a scheduled task named "Heartbeat · <Agent name>" that continues one conversation; one with an empty checklist is removed.
  - Agents set up periodic checks with the `cron` tool; the `config` tool no longer accepts `heartbeat`.
- Queued jobs carrying the old payload run under the new rules.

### Relationship to existing notes and work

- Meets both halves of the #25687 decision (2026-11-28, single conversation with isolated context): every result reaches one conversation, and no run carries earlier runs' process. PR #26640 implements that decision by another mechanism; which one ships must be settled on #25687.
- Partially supersedes the [scheduled tasks page](2026-10-31-scheduled-tasks-page.md): its rule that task conversations stay out of ordinary Agent lists no longer applies, because lists tell conversations apart by type alone, its heartbeat exclusion ends with the heartbeat, and the page becomes a management page that embeds no conversation (§11).
- Partially supersedes the [remote Task API](2026-11-12-remote-task-api.md): the run list reads the run audit, a completed run points at its report conversation, a cancelled run's `finishedAt` is when its stop was requested, and the heartbeat exclusion ends with the heartbeat.
- Follows OpenClaw, which retired its heartbeat into ordinary automation jobs in 2026.11.13. Cherry's heartbeat came from that design with CherryClaw (#13359).
- Implements the [session picker](2026-11-13-scheduled-task-session-picker.md) (§10) and partially supersedes it: a lost binding is replaced at the next run instead of failing the fire (its AC3), its context-growth warning (its AC5) is gone because runs no longer add their process to the conversation, and several tasks may bind one conversation (its AC2).
- Builds on the fork boundaries of [Agent history operation boundaries](../architecture/2026-11-08-agent-history-operation-boundaries.md) and adds a fork target that shares the source workspace instead of copying it.
- Makes PR #19747 (grouping per-run sessions) obsolete in its current form.
- Run sessions are pure execution sessions without conversation membership, in line with #20635.

### Ownership

| Location | Change |
|---|---|
| `src/main/ai/agents/runAgentTask.ts` | Every fire in a background session; fork or declared fallback; the run result and its fallback |
| `src/main/ai/agents/agentTaskJobHandler.ts` | Audit upserts; `onMissed`; coalescing at start; releasing a completed run's session when the run settles |
| `src/main/ai/runtime/claudeCode/`, `packages/agent-runtime-codex/`, `src/main/ai/runtime/piDurable/` | End-of-turn output schema for a run's result |
| `src/main/ai/agentSession/fork/AgentSessionForkOperations.ts`, `src/main/data/services/AgentSessionForkService.ts` | Fork into a task-owned background session that references the source workspace |
| `src/main/ai/agentSession/AgentSessionDeliveryService.ts`, `src/main/data/services/AgentSessionMessageService.ts` | Scheduled-run envelope discriminator; relay turns that stream to the task's subscribed channels; report conversation that references the run's workspace |
| `src/main/data/services/AgentSessionService.ts`, `src/main/ai/agents/AgentLifecycleService.ts` | Shared system workspace references; reference-aware archive and purge; lists filter conversations by type alone; binding facts of a chosen conversation; task deletion keeps its conversations |
| `src/main/data/db/schemas/`, `migrations/sqlite-drizzle/` | `agent_task_run` and `agent_task_conversation` tables and appended migrations |
| `src/main/data/services/AgentTaskConversationService.ts` | Task conversation links and the bound flag |
| `src/main/data/services/AgentTaskService.ts` | Run read model from the audit; deletion; pause reasons; tasks bound to conversations |
| `src/main/data/services/AgentTaskRunService.ts` | Audit writes; releasable and expired run queries; an Agent's run pages; runs across tasks, attention and run process reads |
| `src/main/ai/mcp/servers/cherryAutonomyTools.ts` | `cron` `runs` action and pause reasons; `add` binds the calling conversation |
| `src/main/ai/agents/AgentJobsService.ts` | `releaseRunSession`; registration of the daily retention job; binding a chosen conversation |
| `src/main/data/services/NotificationRecordService.ts` | Opening a conversation marks its reports' task-result notifications read |
| `src/main/data/api/handlers/agents.ts`, `src/shared/data/api/schemas/agents.ts`, `src/shared/ipc/schemas/ai.ts` | Management reads; `reuseSessionId` on the task commands |
| `src/renderer/components/ScheduledTask/TaskFormDialog.tsx` | The two session options and the conversation choice |
| `src/renderer/components/ScheduledTask/BoundConversationDelete.tsx`, `src/renderer/components/chat/DeleteConversationOwnerConfirmDialog.tsx`, `src/renderer/pages/agents/components/sessions/Sessions.tsx`, `src/renderer/components/history/AgentHistoryRecords.tsx` | Asking whether to delete the bound tasks with their conversation |
| `src/renderer/pages/agents/ScheduledTasksPage.tsx`, `src/renderer/pages/agents/components/ScheduledTask*.tsx`, `src/renderer/hooks/agent/useTaskRuns.ts` | Management page, process dialog and the bound conversation's task state |
| `src/renderer/pages/agents/components/sessions/SessionItem.tsx`, `src/renderer/pages/agents/AgentChat.tsx`, `src/renderer/components/chat/messages/frame/MessageFrame.tsx` | Task state in the conversation row, header and composer; report marker |
| `src/main/ai/agents/agentTaskRunRetentionJobHandler.ts` | Retention sweep in bounded batches |
| `src/main/services/remoteAccess/agentTaskQueries.ts`, `src/main/ai/agents/agentTaskNotification.ts` | Read runs from the audit |
| `src/main/ai/agents/heartbeatConversion.ts` | Startup conversion of heartbeat schedules into tasks |
| `src/main/ai/agents/heartbeat*.ts`, `src/shared/ai/agentHeartbeat.ts`, `agentConfigToolSchemas.ts`, `agentRuntimeCapabilities.ts`, the heartbeat IPC and DataApi schemas, the Agent create and edit dialogs | Heartbeat removed |

## Alternatives considered

| Alternative | Reason not selected |
|---|---|
| Run every fire inside the bound conversation (today's reuse) | Run process fills the conversation and every later run's context, and a busy conversation blocks fires |
| Run in the background from empty context for every runtime | Drops the conversation context that existing-session users chose; kept only as the declared fallback |
| Insert the report without a relay turn and prepend pending reports to the next turn | Needs a second context-injection path with special handling for fork, edit and compaction; the delivery path already exists |
| Copy the system workspace on every fork, as the user-facing fork does | Cost grows with workspace size on every fire, copies pile up until their run session is deleted, and run files would never reach the conversation's workspace |
| Deliver failures into the conversation | Puts failed runs into model context; the management page and notifications already surface them |
| A Cherry tool that ends the run with its summary and report | Local runtimes do not receive Cherry tools, while native output schemas reach Codex as well |
| Ask for the summary and the no-report decision through prompt instructions alone | The format drifts with the model; a schema is checked by the runtime. Kept only for ACP, which has no output schema |
| Use the start of the report or of the relay reply as the summary | The report is written for the Agent, and a run without a report has no relay |
| Show the report text in the conversation | The report is written for the Agent; the user reads the relay reply (#27567) |
| Keep per-fire conversations and group them in Agent lists (#19747) | Conversation count grows with every fire, and each holds full process |
| Serialize existing-session runs so each fork sees the previous report | Delays runs behind the user's chat to cover a rare case, a relay delayed past the next fire, and needs waiting that holds no concurrency slot; the relay turns already see every report |
| Wait for paused delivery writes before accepting a report | A report meets a pause only if one begins between the run's end and its acceptance; the report stays readable in its run session for 7 days |
| Keep completed run sessions for 30 days | Their process is not needed once the report is delivered, and keeping them costs disk and fork transcripts; failed runs keep theirs for investigation |
| Keep run history in `job` rows with a longer TTL | `job` is the shared execution state machine for every job type; a missed fire has no job row; retention belongs to the business owner |
| Keep the heartbeat and send its result through report delivery | Keeps a second kind of scheduled task with config-driven sync, a reserved prompt and an exception in every task reader, for nothing a task cannot do |
| Delete heartbeat schedules without converting them | A user who wrote a checklist would lose its periodic run with no notice in the app; a converted task keeps running, and a user who does not want it pauses or deletes it |
| Convert heartbeats to new-session tasks | A frequent check would create a conversation for every report, and its runs would lose the conversation's context |
| Keep reading `heartbeat.md` from the converted task | Needs a file-backed prompt for one use; the checklist moves into the prompt the task form already edits |
| Skip a run whose checklist is empty, as OpenClaw's `skipIfScratchEmpty` does | A converted prompt is never empty, and a task reads no file that could become empty |
| Let a run wait for the user's approval, shown as waiting for confirmation (#27567) | A scheduled run is meant to finish while nobody watches, and today's unattended rules already decide each call; a waiting run would hold its concurrency slot until the user returns |
| Always keep, or always delete, a task when its bound conversation is deleted | Either default is wrong for some users; the question appears only for bound conversations |
| Archive the bound conversation with its task, as before | The bound conversation may be one the user already had and keeps using; deleting a task must not take it away |
| Keep one task per conversation, tracked by `agent_session.taskId` | Rebinding or archiving would lose the record that a conversation received a task's reports, which only its messages could rebuild later; a link table keeps it and lets several tasks report into one conversation |
| Clear a conversation's `taskId` when it leaves its task, so a filter on task relations keeps listing it | Deletes a correct relation to satisfy a list filter; telling sessions apart by type keeps every conversation listed without losing any relation |
| Restore the binding when an archived conversation is restored | The archive would have to remember the binding, and the task may have bound another conversation meanwhile; binding again from the task form is one step |
| Fail a fire whose bound conversation is gone, as the session picker proposed | Reports would stop until the user rebinds; a new bound conversation keeps them coming and appears in the Agent's list |
| Embed the task's conversation in the management page, as today's page does | One conversation would have two homes; reports and relays belong in Work next to the Agent's other conversations (#27567) |
| Store unread state on the run | Task-result notifications already carry read state that the notification and the conversation clear; a second flag would drift from it |
| Serve the run process through the session endpoints | They exclude background sessions on purpose; a run-scoped read exposes only the session a run record names |
| Expose task data to local CLIs through skills and the API gateway's MCP proxy | Makes external CLIs depend on Cherry's task domain, needs manual gateway setup, and has no caller identity |

## Acceptance criteria

- AC1 — Every fire, including catch-up and run-now, runs in a new task-owned background session and writes no run process into a conversation. (verification: unit; owner: implementation author)
- AC2 — An existing-session run on Claude Code or Pi Durable starts from a fork of the bound conversation's latest forkable reply and works in the bound conversation's workspace and workspace environment; no workspace copy is created. (verification: unit + Electron; owner: implementation author)
- AC3 — An existing-session run on a runtime without fork, without a forkable reply, or after a failed fork preparation starts from empty context in the same workspace, records `fresh` with its reason, and still delivers its report to the bound conversation. (verification: unit + Electron with a local Agent; owner: implementation author)
- AC4 — A report is delivered as a durable session delivery with a scheduled-run discriminator, starts exactly one relay turn in an idle receiver, survives restart while waiting, is visible to the user's next turn and to every fork that starts after its relay, and renders as a one-line marker linked to the run record without its text and outside global search. (verification: unit + Electron; owner: implementation author)
- AC5 — A completed run whose report is null or whose final reply is empty, and every failed, cancelled, timed-out, skipped, coalesced or missed run, delivers nothing and creates no conversation. (verification: unit; owner: implementation author)
- AC6 — Every completed run with a valid result stores its summary in its audit row; Claude Code, Codex and Pi Durable runs enforce the result schema at the end of the turn; a run without a valid result, including a Claude Code turn that exhausts structured-output retries, keeps its final reply as the report and stores no summary; no summary text enters a conversation. (verification: unit; owner: implementation author)
- AC7 — A new-session run with a report creates exactly one ordinary conversation of the Agent whose first message is the delivery, in the run's workspace, linked from its audit row. (verification: unit + renderer; owner: implementation author)
- AC8 — A run starts at its fire time, limited only by the Agent's concurrency limit; a run that would start while another run of the same task is running is audited as coalesced and does not start; an existing-session run forks the bound conversation as it stands at start; a busy bound conversation delays only the delivery. (verification: unit + Electron; owner: implementation author)
- AC9 — Archiving or permanently deleting a session never packs or removes a system workspace that another live session references, and the last reference releases it as today. (verification: unit with setupTestDatabase; owner: implementation author)
- AC10 — Every conversation, bound, report and historical per-run conversations included, appears in ordinary Agent lists, recent-conversation restoration and search; run sessions stay out of all three. (verification: unit with setupTestDatabase; owner: implementation author)
- AC11 — Every enqueued task run has exactly one audit row whose terminal status matches its job, and a terminal write lost to a crash is repaired at the next startup from surviving job rows. (verification: unit with setupTestDatabase; owner: implementation author)
- AC12 — Startup catch-up records one missed audit row with the number of due times missed for each overdue task without executing a run. (verification: unit; owner: implementation author)
- AC13 — Audit rows outlive job GC and are kept for 180 days; a completed run's session is permanently deleted once its report is accepted for delivery or it ends without one, and the session of a run that did not complete, or whose report was undelivered, after 7 days, while their audit rows remain with the run session cleared; retention never removes a bound or report conversation; a report marker stays readable after its run session is deleted. (verification: unit + renderer; owner: implementation author)
- AC14 — The cron tool's runs action returns only the calling Agent's audit rows with reasons, summary, context source and report state, and the Agent can read its own retained run session. (verification: unit; owner: implementation author)
- AC15 — Desktop run logs, the remote Task API run list and run notifications read the audit table, a completed remote run points at its report conversation, existing remote clients still parse the responses, and channel subscribers receive the relay reply, never the report or the run's stream. (verification: unit + renderer; owner: implementation author)
- AC16 — Upgrading a populated database keeps every reuse task's conversation as its bound conversation, links each conversation a task created or reported into to that task, leaves historical per-run conversations readable, and runs queued old-payload jobs under the new rules. (verification: migration test; owner: implementation author)
- AC17 — Deleting a task leaves no audit row, conversation link or run session behind; it keeps every conversation it bound or reported into open and listed, unless the user chooses to move them to Archive with it. (verification: unit; owner: implementation author)
- AC18 — At startup every heartbeat schedule becomes an ordinary task in place, with its checklist as the prompt, the existing session option, and its interval, timeout and pause state, or is deleted when its checklist is empty; a second startup changes nothing. (verification: unit with setupTestDatabase; owner: implementation author)
- AC19 — No heartbeat setting, page, creation step, command, endpoint, `config` tool field, runtime capability or reserved prompt remains, and the former reserved prompt is an ordinary task prompt. (verification: unit + renderer; owner: implementation author)
- AC20 — A report whose delivery is not accepted, because its target conversation was deleted or delivery writes are paused, is recorded as `undelivered`, and its run session is kept for 7 days. (verification: unit; owner: implementation author)
- AC21 — Under the existing session option, the task form lists the Agent's live conversations, including those other tasks bind; saving a chosen conversation binds it and gives the task its workspace, and the previous conversation keeps its link; a conversation of another Agent or a background session is rejected; `null` drops the binding and the next run creates one; an edit that leaves the choice alone keeps the binding; the `cron` tool's `add` with `reuse_session` binds the calling conversation, also when another task binds it. (verification: unit + renderer; owner: implementation author)
- AC22 — The management page opens on Recent runs, with upcoming fires and every task's runs newest first under the All, With results and Failed and missed filters; a task's view lists its runs; a run opens its report at its marker in Work, and a retained run session opens in a process dialog; the page embeds no conversation. (verification: unit + renderer + Electron; owner: implementation author)
- AC23 — A relayed report is unread until its task-result notification is read or dismissed or the conversation that received it is opened, and unread counts and runs in progress reach the task list and Recent runs. (verification: unit + renderer; owner: implementation author)
- AC24 — A bound conversation's list row ends with its task's state, after the row's own approval, streaming or error state; its header opens the task; above its composer, a queued or running run is announced, and a paused task offers to manage it; when several tasks bind it, the row shows a run in progress, then the soonest next run, then Paused, then Ended, the header lets the user pick the task, and the composer announces each running task. (verification: renderer + Electron; owner: implementation author)
- AC25 — No run waits for the user's approval: every run is headless with unattended tool approval, and no surface shows a run waiting for confirmation. (verification: unit; owner: implementation author)
- AC26 — Archiving or permanently deleting a single bound conversation from the conversation list or history names every task that binds it and asks, unchecked by default, whether to delete them; the tasks are deleted only when the user checks the option, after the conversation, and otherwise each task's next run binds a new conversation. (verification: unit + renderer + Electron; owner: implementation author)
- AC27 — A task binds at most one conversation; rebinding, unbinding, archiving the conversation or moving it to another Agent clears the binding and keeps the link, an accepted report links its conversation to the task, and the remote session list by `taskId` returns every linked conversation. (verification: unit with setupTestDatabase; owner: implementation author)

## Risks

- **Relay cost.** Each report costs one relay turn in the receiving conversation. That context holds reports and user chat rather than run process, so it stays short, but a frequent task adds a turn per report.
- **Shared workspace interference.** A run and the user's turn in the bound conversation can edit the same files at once, which today's in-conversation runs never did. This is accepted; #27567 may warn on tasks that edit files.
- **Shared ownership.** Reference-aware archive and purge touch every session deletion path. A missed path would pack or remove a directory another session is using; AC9 covers each path.
- **Fallback context gap.** Existing-session runs on local runtimes do not see the conversation; only the relay turn does. A task prompt that depends on earlier conversation must restate what it needs.
- **Fork cost.** Each fork prepares native history artifacts (a Claude Code worker or a Pi Durable same-store fork), so a frequent task forks often. A completed run deletes them with its session right after delivery; a failed run keeps them for 7 days.
- **Schema compliance on ACP.** ACP Agents return the result as JSON on prompt instructions alone. A malformed result keeps the reply as the report, so nothing is dropped, but the run has no summary. On every runtime the Agent may still report trivial results.
- **Fork without the previous report.** A run that starts while the previous report is still waiting for the bound conversation to become idle forks without it. The relay turns still see both reports.
- **Workspace of a run without a report.** A completed new-session run without a report leaves no conversation that references its system workspace, so the workspace is removed with its session. Work meant to persist belongs in a user workspace or in a report.
- **Report conversation growth.** A frequent new-session task creates a conversation per report. Cleanup belongs to #27567 (#24719).
- **Local compaction gap.** Unattended relay turns in local Codex and ACP conversations cannot be compacted by Cherry and depend on native compaction or the overflow fallback, though reports grow context far more slowly than run process did.
- **Misses during sleep.** Fires missed while the system sleeps with the app running are not covered by startup catch-up. Croner's behavior on resume needs measurement before this Spec can claim them.
- **Retention IO.** Every completed run now deletes its session, which touches native transcript files. Deletion must stay off the interactive path, and the sweep must stay batched.
- **Remote compatibility.** New audit statuses must map onto the published remote schema without breaking existing clients.
- **Converted heartbeat volume.** A converted heartbeat fires as often as before but now forks, relays and notifies like any task, so a 30-minute check that reports often adds relay turns to one conversation. Notification volume belongs to #26595.
- **Empty bound conversation.** A converted heartbeat's first run creates its bound conversation, which stays in the Agent's list even when no report arrives.

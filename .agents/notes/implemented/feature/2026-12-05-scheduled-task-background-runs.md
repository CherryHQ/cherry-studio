# Agent Note: Scheduled task background runs, report delivery and run audit

Status: implemented

English | [中文](2026-12-05-scheduled-task-background-runs.zh.md)

## Problem

At baseline `327d21e959` (`origin/main`):

1. **Users cannot find task results next to their Agent conversations.** Without `reuseSession`, every fire creates a new `conversation` session ([runAgentTask.ts](../../../../src/main/ai/agents/runAgentTask.ts)). To keep Agent lists usable, every task-owned session is excluded from ordinary lists by `taskId IS NULL` (`ordinaryConversationFilter` in [AgentSessionService.ts](../../../../src/main/data/services/AgentSessionService.ts)), including the single conversation of a reuse task. Results therefore live on the separate [scheduled tasks page](../../proposed/feature/2026-10-31-scheduled-tasks-page.md). Issues #25225, #24719, #25687 and PR #19747 all stem from this split.
2. **A reused conversation fills up with run process.** With `reuseSession`, each fire runs inside the conversation, so every tool call and intermediate output of every run stays in its history. The context grows with process rather than results, and every later run pays for it in tokens. The #25687 reporter asked for runs that do not carry earlier runs.
3. **A reused conversation loses runs while the user is chatting.** A fire into a busy reused session does not start and is recorded as `Skipped (session busy)` (`requireIdle` in `startAgentSessionRun`).
4. **Runs are not auditable.** Run history is derived from `job` rows, which terminal-state GC removes after seven days (`GC_TERMINAL_TTL_MS` in [JobManager.ts](../../../../src/main/core/job/JobManager.ts)). Agent tasks use `skip-missed` catch-up ([AgentJobsService.ts](../../../../src/main/ai/agents/AgentJobsService.ts)) and the `agent.task` handler implements no `onMissed`, so a fire missed while Cherry Studio was not running leaves no record. A circuit-breaker pause exists only as schedule metadata.
5. **The Agent cannot read run history.** The `cron` tool offers only `add`, `update`, `list` and `remove` ([cherryAutonomyTools.ts](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts)), so an Agent asked why a task did not run has nothing to look up.
6. **The heartbeat is a hidden scheduled task with nowhere to report.** An Agent's heartbeat is an `agent.task` schedule that `heartbeatSchedule.ts` derives from the Agent's `heartbeat_*` settings and identifies by a reserved prompt. Each fire reads `heartbeat.md` from the Agent's data directory and runs in an isolated background session. The schedule has no channel recipients, so `notify`, which is mounted only with recipients, is missing although the heartbeat framing asks for it. The only trace a user sees is a task-result notification titled with the internal schedule name, whose target the task page cannot open. Task listings, the remote Task API, Agent statistics and the run audit each carry an exception for it. The concept came with CherryClaw (#13359) from OpenClaw, where a heartbeat ran in the main session and alerted the last used channel; OpenClaw 2026.11.13 retired it into ordinary automation jobs.
7. **A task cannot report to a conversation the user already has.** An existing-session task continues the conversation its first fire created. Changing it means turning the option off and on, which still cannot pick a target (#21190, [session picker](../../proposed/feature/2026-11-13-scheduled-task-session-picker.md)).

## Decision

### Scope

This note owns the technical contract: where a run executes, which context it starts from, how it ends with a summary and a report, how the report reaches a conversation, overlap, workspace sharing, list eligibility, the run audit and the Agent's query surface. It also owns how a task binds a conversation the user chooses (#21190), what the management page and a bound conversation show of a task, and the retirement of the Agent heartbeat. Visual design and copy follow the product direction in #27567: the options are "Use existing session" and "New session", user-facing copy does not say "report" or expose fork and context details, and trashed conversations move to the archive.

### 1. Every fire runs in a background session

- Every fire of a task, including catch-up and run-now, runs in a new `background` session owned by the task (`taskId`), opened by [taskRunSession.ts](../../../../src/main/ai/agents/taskRunSession.ts). The run's process stays in that session and never enters a conversation.
- The task's session option decides where the run starts and where its report goes:

| Option | Storage | The run starts from | The report is delivered to |
|---|---|---|---|
| Existing session | `reuseSession` on; the bound conversation through `taskId` and `isTaskReuseTarget` | A fork of the bound conversation (§2) | The bound conversation |
| New session | `reuseSession` off | Empty context | A new conversation created for that report (§4) |

- Storage and flags are unchanged. The user chooses the bound conversation or lets the first run create one (§10). When the bound conversation is lost, the next run creates and binds a new one.
- Channel subscribers receive the receiving Agent's relay reply (§4), never the report or the run's stream, so a channel message is sent once the relay turn has replied. A run without a report sends nothing through the relay. A run of a task with channels can still call `notify` itself, which sends its message to those channels directly. The existing `[Task failed]` notice is unchanged.
- A run never waits for the user's approval. It is headless and decides each tool call with the unattended rules (`autoApproveHeadlessTools` in [runAgentTask.ts](../../../../src/main/ai/agents/runAgentTask.ts)).
- The run prompt states how the run started ([scheduledTriggerFraming.ts](../../../../src/main/ai/agents/scheduledTriggerFraming.ts)). A manual or catch-up run is told that it is not the scheduled time, so a reminder fixed to 7:30 is not written as "it is now 7:30" at another hour.

### 2. Existing session: fork the bound conversation

- The run forks the bound conversation at the newest successful assistant reply on its active branch that carries a valid fork checkpoint. It uses the existing fork operations ([AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)) and the native Claude Code and Pi Durable forks. Rows that are pending, streaming or still being delivered are excluded. The target is the run's background session instead of a new conversation.
- The fork copies conversation history only. The run works in the bound conversation's workspace and, when the conversation has one, its workspace environment, never in a copy (§6). The user-facing fork copies a system workspace because that directory belongs to one session, but a run's files must land where the conversation and the user work, and copying on every fire would cost disk and time in proportion to the workspace.
- **Declared fallback without fork.** The run starts from empty context in the same workspace, and its report is still delivered to the bound conversation, when:
  - the Agent's runtime has no desktop fork, as with local runtimes behind `LocalRuntimeDriver` such as Codex and ACP Agents (`runtime-unsupported`);
  - the bound conversation has no forkable reply yet (`no-forkable-reply`); or
  - fork preparation fails (`fork-failed`).

  The audit row records the context source and the reason (§7), and the Agent reads them through `cron runs` (§8). User-facing surfaces do not show them. A fork that fails because the run was cancelled opens no fallback session. The relay turn in the bound conversation still has the full context, so it can relate the report to earlier ones.

### 3. A run ends with a summary and an optional report

- A run ends with a result checked against one JSON schema ([taskRunResult.ts](../../../../src/main/ai/agents/taskRunResult.ts)): a required `summary`, one sentence for the user that states the run's result, and a `report`, text written for the receiving Agent, or null when the Agent decides nothing needs the user's attention. Cherry appends a fixed instruction to the run prompt that explains both fields.
- The summary is stored in the run record (§7) and shown on the management page, and it never enters a conversation. The report is for the Agent; the user reads the relay reply instead (§4).
- Each runtime enforces the schema at the end of the turn: Claude Code through the Agent SDK's `outputFormat`, Codex through `outputSchema` on `turn/start` for prompt turns ([protocol.ts](../../../../packages/agent-runtime-codex/src/protocol.ts)), and Pi Durable through a `cherry.task-result` yield hook on the root session that asks for one correction. On Claude Code, a turn that exhausts the SDK's structured-output retries finishes as a run without a valid result, not as a failure. ACP has no output schema, so ACP Agents return the same object as JSON in the final reply, which relies on the prompt alone.
- A run that finishes its work without a valid result keeps its trimmed final reply as the report, so a malformed result never drops a report, and it records no summary. An empty final reply counts as a run without a report.
- A completed run whose report is null settles as `completed` without a report and delivers nothing.
- Failed, cancelled, timed-out, skipped, coalesced and missed runs deliver nothing. They appear in the audit with their reason and on the management page, and they stay out of conversation context. Failed, cancelled and timed-out runs also raise the existing failure notifications; skipped, coalesced and missed runs raise none.

### 4. Report delivery and the relay turn

- A report enters its target conversation as a durable session delivery through [AgentSessionDeliveryService.ts](../../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts). The sender is the run session. The receiver is the bound conversation (`accept` with `replyPolicy: 'none'`) or a new conversation (`acceptWithNewSession`). Accepted deliveries survive restart and dispatch when the receiver is idle, as cross-session deliveries do.
- Dispatch wakes the receiving Agent for one relay turn. The delivery carries a host-authored notice ([agentUserContent.ts](../../../../src/main/ai/runtime/agentUserContent.ts)) that makes the Agent the one who reports to the user: the user never sees the report, so the Agent tells them its content directly, in its own words, leading with what matters to them, and does not announce that a task ran, which run this is, how it started or that it repeats an earlier one unless asked. The delivery and the relay reply enter the conversation's native history, so the user's next message and the next fork both see the report. The bound conversation accumulates reports and relays, not run process. Local runtimes (Codex, ACP) receive the same envelope.
- The delivery envelope carries a typed `scheduledRun` discriminator (`taskId`, `runId`, `firedAt`) next to the delegation discriminator. The renderer shows such a delivery as a one-line marker in every message mode: "Scheduled task" followed by the task name, with a failure badge when the relay failed, linked to the run on the management page. It never shows the report text. Global search leaves reports out, and its conversation preview shows a report as its marker. The marker reads the envelope snapshot, so it stays readable after the run session is deleted, which for a completed run happens right after delivery (§7).
- New session: the conversation is created only when there is a report. It is named from the task and the fire time and listed as an ordinary conversation of the Agent. It shares the run's workspace and environment (§6). Its `taskId` stays empty; the audit row links it to the run.
- The audit link is written in the accepting transaction (`report: 'pending'`, the receiving conversation and message) and settles with the delivery's terminal write: `relayed` when the relay turn succeeds or is interrupted, such as by the user's Stop, because the report already reached the conversation, and `relay-failed` when it fails or cannot start, or when its conversation or Agent is deleted. A failed relay leaves the delivery and its error in the conversation, as any failed delivery does.
- A report whose delivery is not accepted, because its target conversation was deleted or delivery writes are paused for a backup, a trash purge or a lifecycle operation, is recorded as `undelivered`. The run still completes. Its run session holds the only copy and follows the 7-day retention.

### 5. Start time and overlap

- A run starts at its fire time unless the job system holds it: the existing `agent:<agentId>` concurrency limit, the global limit of 50 concurrent jobs, or a pause of all background jobs, such as during a backup. A held run is audited as `queued`.
- Existing-session runs are not serialized against earlier reports. A run forks the bound conversation as it stands when the run starts (§2). If the previous report is still waiting for the conversation to become idle, the fork does not include it; the relay turns in the bound conversation still see both reports.
- A run of a task does not start while another run of the same task is running. The audit start write decides this, and such a run is audited as `coalesced` and does not start. If that write fails, the run starts anyway, so an audit failure never drops a fire.
- A busy bound conversation never delays or skips a run. The run starts in its own session, and only the delivery waits for the conversation to be idle. The `session-busy` skip and the release-on-overflow of reused sessions are gone.
- `skipped` remains only for a disabled owner, where running is wrong.

### 6. Shared workspaces and list eligibility

- A system workspace is shareable by reference. A session can reference another session's system workspace without owning it: a run session references the bound conversation's workspace (§2), and a report conversation references its run session's workspace (§4). Archiving and permanent deletion pack or remove a system workspace only when no live session references it; the last reference releases it, and a workspace shared by several sessions is packed, restored and reported once. A run does not start in a workspace that an archive is converting, as with any other writer. User workspaces were already shared and are unchanged.
- The user-facing fork keeps copying, because a forked conversation is an independent branch whose files should not change under the source.
- Workspace environments were already shared by reference: a session row carries `environmentId`, and an environment is released only when no session row references it (`listUnreferenced` in [AgentWorkspaceEnvironmentService.ts](../../../../src/main/data/services/AgentWorkspaceEnvironmentService.ts)). Run sessions carry the bound conversation's `environmentId` and report conversations carry their run session's.
- `ordinaryConversationFilter` is `taskId IS NULL OR isTaskReuseTarget`. The bound conversation of an existing-session task is therefore listed with ordinary Agent conversations and included in latest-session restoration, `excludeTaskSessions` reads and Agent statistics. Report conversations are ordinary conversations without `taskId`. Unbinding clears `taskId` together with `isTaskReuseTarget`, so a conversation the task no longer reuses stays an ordinary conversation. Run sessions are `background` and never listed. Per-run conversations from earlier versions keep their `taskId` and stay out of ordinary lists and restoration; search filters only by conversation type and keeps finding them.
- Messages the user sends in either conversation are ordinary conversation activity and do not change the task's prompt or schedule.

### 7. Run audit: an `agent_task_run` table

A business table owned by the Agent task domain records every run of a task, independent of `job` GC. Migration `0058_agent_task_run` creates it.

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
| `summary` | The run's one-sentence summary for the user (§3); empty when the run did not complete or ended without a valid result. A run backfilled from before the upgrade keeps the reply excerpt its job stored |

- Write points: [AgentTaskRunService.ts](../../../../src/main/data/services/AgentTaskRunService.ts) upserts by `jobId` at enqueue, start, settlement and relay. `onMissed` writes one `missed` row per startup catch-up detection, carrying `missedCount`, the real number of due times missed (capped at 10,000), and `lastFireAt`, and executes nothing. At startup, a reconciliation pass joins job and audit rows to repair rows whose terminal write was lost and to backfill runs from before the upgrade.
- Retention: audit rows are kept for 180 days. `agentTaskJobHandler.onSettled` calls `AgentJobsService.releaseRunSession` for a completed run, which permanently deletes its session in tracked background work once the topic's terminal dispatch settles. A completed run's session is releasable unless its report is `undelivered`. The delivery lives in the receiving conversation and names its sender only by a soft reference (`deliverySenderSessionId` in [agentSessionMessage.ts](../../../../src/main/data/db/schemas/agentSessionMessage.ts)), so it relays after the deletion. Sessions of other settled runs, including failures, timeouts, interruptions, cancellations and undelivered reports, are kept for 7 days from `coalesce(finishedAt, scheduledAt)` (`RETAINED_RUN_SESSION_MS`) so the failure can be investigated. Audit rows remain with `runSessionId` cleared. Retention deletes only non-trashed `background` sessions linked by `runSessionId`, so it never deletes a bound or report conversation, and it never removes a workspace another session references (§6). Run-session deletion releases workspace environments no other session uses, as the trash purge does. A run replayed after a crash deletes the run session it replaces.
- The daily `agent.task-run-retention` job ([agentTaskRunRetentionJobHandler.ts](../../../../src/main/ai/agents/agentTaskRunRetentionJobHandler.ts)) runs at 03:30 with an after-startup catch-up and is registered once. It deletes run sessions that a busy session or a crash left behind and sessions past the 7-day limit, one at a time in batches of 50, so a busy session does not hold back the rest. It then purges audit rows planned more than 180 days ago whose run session is gone, in batches of 500.
- Deleting a task first purges its run sessions, aborting and draining any run still working in one, then deletes the schedule, and its audit rows cascade. The delete dialog offers "Also delete N related sessions", unchecked by default and shown only when the count is above zero. Related conversations are live conversations of the task's Agent that are bound to the task or, according to its run records, received one of its reports. Checked, they move to the archive with the task as any archived conversation does, so one that is still replying stops the deletion and the task stays. Unchecked, report conversations stay, and the bound conversation, which may be one the user already had (§10), is unbound without being closed and stays an ordinary conversation. Per-run conversations from earlier versions move to the archive either way, because the schedule's `ON DELETE SET NULL` would otherwise release all of them into the Agent's lists at once (`listLegacyRunConversationIds` in [AgentSessionService.ts](../../../../src/main/data/services/AgentSessionService.ts)).
- Read models read the audit table: the desktop task log, the remote Task API run list (`agentTaskQueries.ts`) and run notifications (`agentTaskNotification.ts`). The remote mapping keeps the published schema: a skipped or coalesced run maps to a completed run with a skipped outcome, an interrupted run to a failed one, and a missed fire is left out because it never ran. A completed remote run's result points at the conversation that received its report, falling back to its run session for runs from before reports. A cancelled run's `finishedAt` is when its stop was requested, as the desktop shows it, because job recovery may settle the job row only at the next launch.

### 8. Agent query surface

- The `cron` tool has a `runs` action. Given a task id, an optional status list and a cursor, it returns up to 20 of the calling Agent's audit rows, newest planned time first, including missed, skipped, failed and coalesced runs with their reasons, summary, context source and reason, report state and session ids. A task the Agent does not own is refused, and rows written while the task belonged to another Agent stay hidden. The keyset cursor is `scheduledAt:id`.
- `list` includes each paused task's `pauseReason`: `user`, `circuit-breaker`, `owner-unavailable` (an archived or disabled owner) or `missed` (a one-shot whose time passed while its Agent was archived).
- The Agent reads its own retained run sessions through `session_read`, which resolves `background` sessions.
- These tools exist only in runtimes that mount Cherry's tools, the built-in Claude Code and Pi Durable runtimes. Local runtimes do not receive Cherry tools: the CLI owns its MCP configuration ([local agent runtime](../../../../docs/dev/references/ai/local-agent-runtime.md)), and the [local agent delegation](../../proposed/feature/2026-11-09-local-agent-delegation.md) Spec keeps local Agents as targets rather than callers. Run history of a local-owned task is available in the UI.

### 9. Heartbeat retired

- The heartbeat is no longer a concept. The Agent's `heartbeat_*` settings, the heartbeat page and creation step, the `config` tool's `heartbeat` field, the `ai.agent.heartbeat.*` commands, the `/agents/:agentId/heartbeat` endpoint, schedule sync and repair, the reserved name, the runtime `heartbeat` capability and the heartbeat framing are removed. The reserved prompt stays reserved: task commands reject it, and a job that still carries it is skipped as `retired-heartbeat` without reaching the model. A periodic check is an ordinary scheduled task.
- `AgentJobsService.onInit` awaits `convertHeartbeatSchedules()` ([heartbeatConversion.ts](../../../../src/main/ai/agents/heartbeatConversion.ts)) before JobManager's startup recovery. It converts every `agent.task` schedule whose prompt trims to the reserved heartbeat prompt in place, so its id, job history, audit rows and pause state survive. A SQL migration cannot do this because `heartbeat.md` lives in the Agent's data directory.
  - A heartbeat whose checklist has content (`heartbeat.md` without HTML comments and blank lines) becomes a task whose prompt is that checklist. It is named `<Agent name> heartbeat` in the app language (`agent.task.converted_heartbeat_name`) without a leading `__`, which schedule names reserve, and made unique when the name is taken. It keeps its interval and timeout, uses the existing session option, runs in a system workspace and has no channels. An enabled heartbeat stays enabled; a paused one, including a circuit-breaker pause or an archived owner, stays paused with its reason.
  - A heartbeat whose checklist is empty, missing, unreadable or nothing but the reserved prompt, or whose Agent row is gone, has nothing to convert, so its schedule is deleted.
  - Active jobs carrying the reserved prompt are cancelled. A converted schedule no longer carries the reserved prompt, so a later startup finds nothing to convert.
  - Since v2.2.2, the release that migrates v1 data, every startup synced these schedules from the Agent's heartbeat settings, so the schedules are the complete set to convert, including heartbeats from v1.
- `heartbeat.md` stays on disk and is no longer read. Stored `heartbeat_*` keys are ignored.
- The existing session option matches what the heartbeat was meant for: runs start from the conversation's context, and reports reach one conversation instead of creating one each. As for any existing-session task created without a chosen conversation, the first run creates the bound conversation.

### 10. Binding a conversation the user chooses

- Under the existing session option, the task form lists the Agent's live conversations, marks those another task uses with that task's name, and defaults to letting the first run create one. This implements the [session picker](../../proposed/feature/2026-11-13-scheduled-task-session-picker.md) for #21190.
- The task commands take `reuseSessionId`. A chosen conversation must be a live conversation of the task's Agent that no other task uses; otherwise the command fails, naming the other task when there is one. Binding moves the task's `taskId` link from its current conversation to the chosen one in one write transaction, and the task takes the conversation's workspace. `null` drops the binding, so the next run creates a conversation; an update without `reuseSessionId` keeps it. Turning the existing session option off or changing the task's workspace also unbinds the conversation, which stays an ordinary conversation.
- The `cron` tool binds conversations too. `add` binds the calling conversation unless `reuse_session` is false; `update` with `reuse_session: true` binds the calling conversation; `session_id` names another conversation of the same Agent on either action. When the calling conversation already receives another task's results, the tool result says where this task's results go, so the Agent does not promise them in the current conversation.
- A lost binding never fails a fire (§1). The task keeps reporting, and the new conversation appears in the Agent's list.
- Archiving or permanently deleting a single bound conversation from the conversation list or history asks whether to delete its task too, unchecked by default. A deleted task goes after the conversation, as from the management page, and restoring the conversation brings back only the conversation. Bulk deletes, working directory groups and Agent deletion do not ask.
- Restoring an archived conversation, by undo or from the archive, does not restore its binding. If the task is kept, the user binds the conversation again from the task form.

### 11. Management page and the bound conversation

- The scheduled tasks page is a management page. Its pane lists Add task, Recent runs with an unread count, and the tasks grouped by state, each ending with a status (a run in progress, then unread, then failed). Recent runs lists upcoming fires, then every task's runs newest first, grouped by day and filtered to All, Completed (every completed run, whether or not it sent a message) or Failed and missed. A task's view shows its actions, its Agent, its outcomes over the last 7 days counted from the audit, where a missed record counts only its fires inside those days, and its runs. The run list takes one tab stop, and arrow keys, Home and End move between rows.
- The page embeds no conversation. A run whose report was delivered opens its conversation at the report marker in Work while that conversation is not archived. A run from an earlier version, which ran in a conversation, opens that conversation. A run with a retained background run session opens a process dialog with the run's own replies and tool calls after any history its fork copied in, a note that only runs that did not complete successfully keep their process, and the number of days until retention clears it.
- A relayed report is unread while its task-result notification is unread. Reading or dismissing the notification, or opening the conversation that received the report, marks it read. No other unread state is stored.
- A bound conversation shows its task's state. Its list row ends with a run in progress, Paused, Ended or the next run time; the row's own approval, streaming or error state comes first, and an unread row keeps the task's state with its unread dot. Its header opens the task. Above its composer, a running run is announced with its elapsed time and a queued one as about to run, and a paused or missed task offers to manage it.
- No run waits for the user (§1), so neither surface has the waiting-for-confirmation state that #27567 sketched.

| Read | Returns |
|---|---|
| `GET /agent-task-runs` | Audit rows across tasks or for one task, newest first and paged, each with its task name, Agent, report state, receiving conversation and message, and unread flag |
| `GET /agent-task-runs/attention` | Unread report counts per task, and queued or running runs with their start times |
| `GET /agent-task-runs/:runId/process` | The replies and tool calls of the background run session a run record names, after any history its fork copied in, oldest first, and when retention clears it. Session endpoints do not serve background sessions |
| `GET /agent-task-conversations` | The tasks bound to a conversation |
| `GET /agent-tasks/:taskId` | The task with its outcomes over the last 7 days |
| `GET /agent-tasks/:taskId/related-conversations` | How many conversations the delete dialog can archive with the task |

### 12. Upgrade

- Tasks need no option migration: tasks with `reuseSession` on use the existing session and keep their conversation as the bound conversation, and tasks without it use new sessions. Heartbeats are converted as described in §9.
- Migration `0058_agent_task_run` creates `agent_task_run`, and `0059_agent_session_workspace_index` indexes session workspaces for the reference checks of §6. Startup reconciliation backfills audit rows from job rows that survive GC, keeping each run's stored reply excerpt as its summary; older history cannot be recovered.
- Per-run conversations from earlier versions keep their `taskId`, stay readable and remain out of ordinary lists.
- Queued jobs carrying the old payload run under the new rules.
- Behavior changes for the release note:
  - Run process no longer appears in conversations; a conversation shows a one-line marker for each report and the Agent's reply to it.
  - IM channels receive the Agent's reply instead of the run's output.
  - Existing-session tasks on local runtimes start each run without the conversation's context.
  - New-session tasks create a conversation only when the Agent reports.
  - The Agent heartbeat is gone. A heartbeat with a checklist becomes a scheduled task named `<Agent name> heartbeat` that continues one conversation; one with an empty checklist is removed.
  - Agents set up periodic checks with the `cron` tool; the `config` tool no longer accepts `heartbeat`.

### Relationship to existing notes and work

- Meets both halves of the #25687 decision (2026-11-28, single conversation with isolated context): every result reaches one conversation, and no run carries earlier runs' process. PR #26640 implements that decision by another mechanism; which one ships must be settled on #25687.
- Partially supersedes the [scheduled tasks page](../../proposed/feature/2026-10-31-scheduled-tasks-page.md): its rule that task conversations stay out of ordinary Agent lists no longer applies to bound and report conversations, its heartbeat exclusion ends with the heartbeat, and the page is a management page that embeds no conversation (§11).
- Partially supersedes the [remote Task API](../../proposed/feature/2026-11-12-remote-task-api.md): the run list reads the run audit, a completed run points at its report conversation, a cancelled run's `finishedAt` is when its stop was requested, and the heartbeat exclusion ends with the heartbeat.
- Follows OpenClaw, which retired its heartbeat into ordinary automation jobs in 2026.11.13. Cherry's heartbeat came from that design with CherryClaw (#13359).
- Implements the [session picker](../../proposed/feature/2026-11-13-scheduled-task-session-picker.md) (§10) and partially supersedes it: a lost binding is replaced at the next run instead of failing the fire (its AC3), and its context-growth warning (its AC5) is gone because runs no longer add their process to the conversation.
- Builds on the fork boundaries of [Agent history operation boundaries](../../proposed/architecture/2026-11-08-agent-history-operation-boundaries.md) and adds a fork target that shares the source workspace instead of copying it.
- Makes PR #19747 (grouping per-run sessions) obsolete in its current form.
- Run sessions are pure execution sessions without conversation membership, in line with #20635.

### Ownership

| Location | Responsibility |
|---|---|
| `src/main/ai/agents/runAgentTask.ts`, `taskRunSession.ts`, `taskRunResult.ts`, `scheduledTriggerFraming.ts` | Every fire in a background session; fork or declared fallback; the run result and its fallback; report delivery; trigger framing |
| `src/main/ai/agents/agentTaskJobHandler.ts` | Audit upserts; `onMissed`; coalescing at start; releasing a completed run's session when the run settles |
| `src/main/ai/runtime/claudeCode/`, `packages/agent-runtime-codex/`, `src/main/ai/runtime/piDurable/` | End-of-turn output schema for a run's result |
| `src/main/ai/agentSession/fork/AgentSessionForkOperations.ts`, `src/main/data/services/AgentSessionForkService.ts` | Fork into a task-owned background session that references the source workspace |
| `src/main/ai/agentSession/AgentSessionDeliveryService.ts`, `src/main/data/services/AgentSessionMessageService.ts`, `src/main/ai/runtime/agentUserContent.ts` | Scheduled-run envelope and relay notice; relay turns that stream to the task's subscribed channels; audit link and relay outcome |
| `src/main/data/services/AgentSessionService.ts`, `src/main/ai/agents/AgentLifecycleService.ts` | Shared system workspace references; reference-aware archive and purge; `ordinaryConversationFilter`; binding facts; legacy per-run conversations; task deletion with or without related conversations |
| `src/main/data/db/schemas/`, `migrations/sqlite-drizzle/` | `agent_task_run` table and its migration; the session workspace index |
| `src/main/data/services/AgentTaskService.ts` | Run read model from the audit; recent outcomes; pause reasons; tasks bound to conversations; related conversations; run process |
| `src/main/data/services/AgentTaskRunService.ts` | Audit writes; releasable and expired run queries; an Agent's run pages; runs across tasks and attention reads; retention constants |
| `src/main/ai/mcp/servers/cherryAutonomyTools.ts` | `cron` `runs` action and pause reasons; binding from `add` and `update` |
| `src/main/ai/agents/AgentJobsService.ts` | `releaseRunSession` and `discardRunSession`; registration of the daily retention job; binding a chosen conversation; heartbeat conversion at init |
| `src/main/ai/agents/agentTaskRunRetentionJobHandler.ts` | Retention sweep in bounded batches |
| `src/main/ai/agents/heartbeatConversion.ts` | Startup conversion of heartbeat schedules into tasks |
| `src/main/data/services/NotificationRecordService.ts` | Opening a conversation marks its reports' task-result notifications read |
| `src/main/services/remoteAccess/agentTaskQueries.ts`, `src/main/ai/agents/agentTaskNotification.ts` | Read runs from the audit |
| `src/main/data/api/handlers/agents.ts`, `src/shared/data/api/schemas/agents.ts`, `src/shared/data/api/schemas/agentTaskRuns.ts`, `src/shared/ipc/schemas/ai.ts` | Management reads; `reuseSessionId` and `deleteConversations` on the task commands |
| `src/renderer/components/ScheduledTask/TaskFormDialog.tsx` | The two session options and the conversation choice |
| `src/renderer/components/ScheduledTask/TaskDeleteConfirmDialog.tsx` | Deleting a task with or without its related conversations |
| `src/renderer/components/ScheduledTask/BoundConversationDelete.tsx`, `src/renderer/components/chat/DeleteConversationOwnerConfirmDialog.tsx`, `src/renderer/pages/agents/components/sessions/Sessions.tsx`, `src/renderer/components/history/AgentHistoryRecords.tsx` | Asking whether to delete the bound task with its conversation |
| `src/renderer/pages/agents/ScheduledTasksPage.tsx`, `src/renderer/pages/agents/components/ScheduledTask*.tsx`, `src/renderer/hooks/agent/useTaskRuns.ts` | Management page, process dialog and the bound conversation's notices |
| `src/renderer/pages/agents/components/sessions/SessionItem.tsx`, `src/renderer/pages/agents/AgentChat.tsx`, `src/renderer/components/chat/messages/frame/MessageFrame.tsx` | Task state in the conversation row and header; report marker |

## Alternatives considered

| Alternative | Reason not selected |
|---|---|
| Run every fire inside the bound conversation (the previous reuse) | Run process fills the conversation and every later run's context, and a busy conversation blocks fires |
| Run in the background from empty context for every runtime | Drops the conversation context that existing-session users chose; kept only as the declared fallback |
| Insert the report without a relay turn and prepend pending reports to the next turn | Needs a second context-injection path with special handling for fork, edit and compaction; the delivery path already exists |
| Have the run write for the user and render its text in the conversation without waking the Agent | Saves one turn per report, but the text would not enter the Agent's native history without that second injection path, so the Agent could not discuss or build on it |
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
| Let a run wait for the user's approval, shown as waiting for confirmation (#27567) | A scheduled run is meant to finish while nobody watches, and the unattended rules already decide each call; a waiting run would hold its concurrency slot until the user returns |
| Tell the user in the task form and the process dialog when a run cannot fork | Exposes an implementation detail the user cannot act on; the audit records it for the Agent and for diagnosis |
| Always keep, or always delete, a task when its bound conversation is deleted | Either default is wrong for some users; the question appears only for bound conversations |
| Archive the bound conversation with its task, as before | The bound conversation may be one the user already had and keeps using; deleting a task must not take it away unless the user asks |
| Keep per-run conversations from earlier versions when their task is deleted | The schedule's `ON DELETE SET NULL` would release every one of them into the Agent's lists at once |
| Restore the binding when an archived conversation is restored | The archive would have to remember the binding, and the task may have bound another conversation meanwhile; binding again from the task form is one step |
| Fail a fire whose bound conversation is gone, as the session picker proposed | Reports would stop until the user rebinds; a new bound conversation keeps them coming and appears in the Agent's list |
| Embed the task's conversation in the management page, as the previous page did | One conversation would have two homes; reports and relays belong in Work next to the Agent's other conversations (#27567) |
| Store unread state on the run | Task-result notifications already carry read state that the notification and the conversation clear; a second flag would drift from it |
| Serve the run process through the session endpoints | They exclude background sessions on purpose; a run-scoped read exposes only the session a run record names |
| Expose task data to local CLIs through skills and the API gateway's MCP proxy | Makes external CLIs depend on Cherry's task domain, needs manual gateway setup, and has no caller identity |

## Consequences

- **Relay cost.** Each report costs one relay turn in the receiving conversation. That context holds reports and user chat rather than run process, so it stays short, but a frequent task adds a turn per report.
- **Shared workspace interference.** A run and the user's turn in the bound conversation can edit the same files at once, which in-conversation runs never did. This is accepted; #27567 may warn on tasks that edit files.
- **Shared ownership.** Reference-aware archive and purge touch every session deletion path. A missed path would pack or remove a directory another session is using; AC9's tests cover each path.
- **Fallback context gap.** Existing-session runs on local runtimes do not see the conversation; only the relay turn does. A task prompt that depends on earlier conversation must restate what it needs.
- **Fork cost.** Each fork prepares native history artifacts (a Claude Code worker or a Pi Durable same-store fork), so a frequent task forks often. A completed run deletes them with its session right after delivery; a failed run keeps them for 7 days.
- **Schema compliance on ACP.** ACP Agents return the result as JSON on prompt instructions alone. A malformed result keeps the reply as the report, so nothing is dropped, but the run has no summary. On every runtime the Agent may still report trivial results.
- **Fork without the previous report.** A run that starts while the previous report is still waiting for the bound conversation to become idle forks without it. The relay turns still see both reports.
- **Workspace of a run without a report.** A completed new-session run without a report leaves no conversation that references its system workspace, so the workspace is removed with its session. Work meant to persist belongs in a user workspace or in a report.
- **Report conversation growth.** A frequent new-session task creates a conversation per report. Deleting the task can archive them; other cleanup belongs to #27567 (#24719).
- **Local compaction gap.** Unattended relay turns in local Codex and ACP conversations cannot be compacted by Cherry and depend on native compaction or the overflow fallback, though reports grow context far more slowly than run process did.
- **Misses during sleep.** Fires missed while the system sleeps with the app running are not covered by startup catch-up; #27552 owns that case.
- **Retention IO.** Every completed run deletes its session, which touches native transcript files. Deletion runs in tracked background work after dispatch settles, and the sweep is batched.
- **Remote clients.** Remote clients receive message parts, not envelopes, so the mobile app shows a report as a user message until the remote protocol can describe a scheduled-run delivery.
- **Channels after restart.** Channel listeners are not re-attached when a relay turn is recovered after a restart, so that relay reply does not reach the task's channels.
- **Retention wording.** The process dialog says that only runs that did not complete successfully keep their process, although a completed run whose report was undelivered keeps it as well. Its day count is exact for every retained run.
- **Converted heartbeat volume.** A converted heartbeat fires as often as before but now forks, relays and notifies like any task, so a 30-minute check that reports often adds relay turns to one conversation. Notification volume belongs to #26595.
- **Empty bound conversation.** A converted heartbeat's first run creates its bound conversation, which stays in the Agent's list even when no report arrives.

## Verification

- AC1 — `taskRunSession.test.ts` (real DB) opens a `background` run session with `taskId` for new-session, fork and fresh runs; the run-session block of `runAgentTask.test.ts` and the rewritten `runAgentTask.visibility.test.ts` write no run process into a conversation; creating the run as a `conversation` turns them red.
- AC2 — `publication.test.ts` forks the newest forkable reply into a task-owned background session that shares the source workspace without a copy, and `taskRunSession.test.ts` keeps the bound workspace, environment and model. Electron: Run now on a task bound to a chosen conversation recorded `context_source = fork`.
- AC3 — `taskRunSession.test.ts` covers `runtime-unsupported`, `no-forkable-reply` and `fork-failed`, each starting fresh in the bound workspace and environment with the bound conversation still the report target, and opens no fallback when the fork fails from cancellation; `runAgentTask.test.ts` `delivers the report of an existing-session run to the bound conversation` delivers to that target. Not exercised in Electron with a local Agent.
- AC4 — `AgentSessionMessageService.scheduledRun.test.ts` (real DB) writes the envelope and audit link and settles each relay outcome; `agentUserContent.test.ts` and `localContent.test.ts` frame the report for built-in and local runtimes; `MessageGroup.test.tsx` renders the marker without the report text in every mode; the same scheduled-run test keeps reports and their forked copies out of global search, and `GlobalSearchMessagePreviewPanel.test.tsx` previews a report as its marker. Electron: three tasks delivered reports whose relay replies stated their content directly, and opening a run in Work flashed its marker. Restart survival relies on the existing durable delivery path and was not re-run for scheduled runs.
- AC5 — `runAgentTask.test.ts` delivers nothing and creates no conversation for a null report, an empty reply or a failed run, and `agentTaskJobHandler.test.ts` starts nothing for a coalesced run.
- AC6 — `taskRunResult.test.ts`, `AgentTaskRunService.test.ts` (summary only for completed runs), `agentSessionWarmup.test.ts`, Codex `session.test.ts` and `CodexSessionHost.test.ts`, `PiDurableRuntimeConnection.native.test.ts` (real Durable harness) and the Claude Code case `finishes the turn when Claude runs out of structured-output retries`; 17 fault injections each turned a test red.
- AC7 — `AgentSessionMessageService.scheduledRun.test.ts` creates exactly one ordinary conversation whose first message is the delivery, linked from the audit row, and `runAgentTask.test.ts` gives it the run's workspace and environment.
- AC8 — `AgentTaskRunService.test.ts` coalesces a start while another run of the task is running, but not across tasks or for a restarted job; `runAgentTask.test.ts` and `taskRunSession.test.ts` fork the bound conversation as it stands at start and never wait for it. Electron: runs started on schedule and from Run now while another conversation was in use; a busy bound conversation was not exercised live.
- AC9 — `AgentSharedSystemWorkspace.test.ts` (real DB), the shared-workspace block of `AgentLifecycleService.workspace.test.ts` (real DB and files) and `agentArchiveWorkspaceJobHandler.test.ts`; 10 fault injections across trash, purge, sweep, restore and archive each turned a test red.
- AC10 — `AgentSessionService.test.ts` checks bound, report, per-run and run sessions across the ordinary list, latest restore, `excludeTaskSessions` reads, `isOrdinaryConversation` and stats, and `AgentSessionVisibility.test.ts` keeps per-run conversations out; search filters only by type, so it finds bound and report conversations and still finds per-run ones (§6).
- AC11 — `AgentTaskRunService.test.ts` and `agentTaskJobHandler.test.ts` write one row per job at enqueue, start and settlement; reconciliation repairs lost terminal writes and handles 33,000 jobs without exceeding SQLite's variable limit.
- AC12 — `catchUp.test.ts` counts the real number of missed due times, and `agentTaskJobHandler.test.ts` writes one missed row from `onMissed` without running.
- AC13 — The retention block of `AgentTaskRunService.test.ts` (releasability, expiry, audit purge), the run-retention block of `AgentJobsService.test.ts` (real lifecycle, JobManager and DB: immediate release, sweep, a 51-session sweep and environment release), `runAgentTask.test.ts` `discards the session a replayed run replaces`, and `AgentSessionMessageService.scheduledRun.test.ts` relaying after the sender is deleted; `MessageGroup.test.tsx` renders the marker from the envelope alone.
- AC14 — `cherryCron.integration.test.ts` (real DB and AgentJobsService) returns only the owner's rows with reasons and pause reasons and refuses another Agent; `cherryAutonomyTools.test.ts` checks the projection, filter and cursor; `readConversation.test.ts` reads a background run session.
- AC15 — `AgentTaskService.integration.test.ts`, `agentTaskQueries.test.ts` and `agentTaskJobHandler.test.ts` read logs, remote runs and notifications from the audit, map new statuses to the published schema and point a completed remote run at its report conversation; `AgentSessionDeliveryService.test.ts` streams only the relay to the task's channels.
- AC16 — `runAgentTask.upgrade.test.ts` seeds a database before `0058_agent_task_run`, migrates and reconciles it, keeps the reuse task's conversation bound and listed, leaves the per-run conversation and its messages unchanged and unlisted, and runs old-payload jobs as background runs that request a fork of the bound conversation and hand their reports to delivery, with the runtime fork and delivery mocked.
- AC17 — `AgentJobsService.test.ts` and `AgentLifecycleService.workspace.test.ts` delete audit rows and run sessions (aborting a busy one), keep report conversations, unbind the bound conversation and keep it ordinary, archive per-run conversations from earlier versions, and archive related conversations only when asked, refusing while one is still replying and refreshing another task whose bound conversation is archived; `ai.test.ts` passes that refusal to the renderer; `TaskDeleteConfirmDialog.test.tsx` shows the count and passes the choice.
- AC18 — `heartbeatConversion.test.ts` and the init-order test in `AgentLifecycleService.recovery.test.ts`; 12 of 12 fault injections turned a test red.
- AC19 — The heartbeat code, endpoint, commands, capability, form fields, page and creation card are removed; `pnpm typecheck` passes, `i18n:unused:check` reports no unused keys. The reserved prompt stays reserved: `AgentJobsService.test.ts` refuses it on create and update, and `runAgentTask.test.ts` skips a job carrying it without opening a session.
- AC20 — `runAgentTask.test.ts` `completes a run whose report could not be accepted and records the report as undelivered`, the deleted-conversation case of `AgentSessionMessageService.scheduledRun.test.ts`, and the never-accepted case of the retention block, which keeps the session.
- AC21 — `AgentJobsService.test.ts` binds a chosen conversation on create and update, takes its workspace, rejects another task's or Agent's conversation and drops the binding on `null`; `cherryCron.integration.test.ts` binds the calling conversation on `add` and `update`, and a conversation the Agent names with `session_id`, never another Agent's or one another task uses. Electron: the picker listed the Agent's conversations and marked one another task used.
- AC22 — `AgentTaskRunService.test.ts` lists runs of every task newest first under each filter and counts the last 7 days' outcomes, a missed record only by its fires in the window; `ScheduledTasksPage.test.tsx` and `ScheduledTasksPage.endStates.test.tsx` open a report at its message and a retained run in the process dialog; `AgentTaskService.integration.test.ts` reads the run process oldest first with its `clearsAt`, starts a forked run's steps after the history it inherited, and opens an earlier version's run in its conversation instead. Electron: Recent runs, the filters, the process dialog of a timed-out run and opening a report in Work.
- AC23 — `AgentTaskRunService.test.ts` flags a delivered report unread until its conversation is opened, and `NotificationService.test.ts` marks it read with its notification. Electron: the unread count dropped from 4 to 1 after opening the conversation.
- AC24 — `ScheduledTaskConversation.test.tsx` (running, queued, paused and missed notices, header, row end) and `SessionItem.test.tsx` (status priority and unread dot). Electron: row ends, the header button and the notices, including a Manage task button that responds to clicks.
- AC25 — `runAgentTask.test.ts` starts every run with `headless` and `autoApproveHeadlessTools`, and `ScheduledTasksPage.endStates.test.tsx` shows run rows and task statuses without an approval state.
- AC26 — `BoundConversationDelete.test.tsx`, `DeleteConversationOwnerConfirmDialog.test.tsx`, `Sessions.test.tsx` and `HistoryRecordsView.agent.test.tsx` ask only for bound conversations, default unchecked and delete the task after the conversation. Electron: the archive and permanent-delete dialogs of a bound conversation showed the option.

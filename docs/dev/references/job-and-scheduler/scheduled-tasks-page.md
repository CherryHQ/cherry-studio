---
description: Scheduled tasks page navigation, conversation selection, pagination, and upgrade behavior
sources:
  - src/renderer/pages/agents/ScheduledTasksPage.tsx
  - src/renderer/pages/agents/AgentChat.tsx
  - src/renderer/pages/agents/components/ScheduledTaskSidebar.tsx
  - src/renderer/components/app/sidebarIcons.tsx
  - src/renderer/components/ScheduledTask/TaskFormDialog.tsx
  - src/renderer/hooks/agent/useTaskConversation.ts
  - src/renderer/services/taskConversation.ts
  - src/main/data/services/AgentTaskService.ts
  - src/main/data/db/seeding/seeders/scheduledTasksShortcutSeeder.ts
---

# Scheduled tasks page

English | [中文](scheduled-tasks-page.zh.md)

## Use the page

Open Scheduled tasks from the global sidebar. Select a task in Active, Paused, or Completed to read its associated conversation. If the ACP agent cannot restore the session, the page keeps the history visible and offers to start a new conversation with that agent. Paused includes missed tasks, identified by “Missed scheduled time” on the row. Each group has its own pagination, total, loading state, and retry action. Settings no longer has a Scheduled tasks entry. Old settings links redirect here and preserve the selected task and notification. A run notification opens the run that produced it. The error summary belongs to that run.

Add scheduled task opens the shared creation form in the current window. Successful creation selects the returned task without an extra run command. An active or ordinary paused task with no execution shows a waiting state. A completed or missed task without an available conversation shows the unavailable-conversation feedback. Pausing affects future scheduling; it does not cancel an execution already in progress.

By default, a scheduled time that passes while Cherry Studio is closed or the computer is asleep is skipped. The form's Catch up missed runs switch changes this per task: after the next launch, the task runs once after the chosen delay in minutes, however many times were skipped. Different delays let several tasks start one after another. One-time schedules do not show the switch. The [Spec](../../../../.agents/notes/implemented/feature/2026-12-12-scheduled-task-catch-up-policy.md) owns the rationale.

Any enabled local Agent can own a scheduled task. Disabling a local Agent suspends its active schedules and prevents manual runs. Re-enabling it restores the schedules that were active before disablement. Keep Cherry Studio running on the machine that has the installed and authenticated CLI. Scheduled Codex runs use a read-only shell sandbox with shell network access and native integrations disabled. Local Claude Code uses the configured model connection and exposes read tools only. For ACP, Cherry Studio restricts delegated reads to the workspace and denies delegated writes, terminal calls, and requests that need interactive approval or user input. Tools the ACP CLI runs directly follow its native permission settings.

Each group can collapse independently without changing the open conversation. The three-dot menu offers actions for the task’s state: active tasks can pause, ordinary paused tasks can continue, and both support Run now, Edit, and Delete. Completed tasks retain history selection, conversation continuation, and Delete. Missed tasks also support Run now and Edit, without a pause/resume control. Completed means the one-shot schedule fired, not that its output succeeded. Stored records and shared APIs remain unchanged. Delete uses destructive styling and requires confirmation. The dialog shows a short title and a separate description warning that all associated conversations move to the Recycle Bin. Deletion stops pending runs and archives both reused and per-run conversations. Task deletion and conversation archival commit together; a failed transaction preserves both. Editing opens the shared form with the current task values. Deleting the selected task clears its route selection; deleting another task leaves the current conversation unchanged.

## Sidebar and conversation header

The sidebar follows the Agents page's surface, spacing, and list interaction patterns. It uses the shared background token: white in the default light theme and theme-dependent in other modes. The selected global entry uses a filled clock with contrasting hands.

Each task row shows its name, followed by its owning Agent and schedule. The secondary line shares the available width according to content instead of forcing equal halves. Long text stays on one line with an ellipsis; hovering exposes the full value. The task and its three-dot control share one hover and selection background. Actions appear on hover or keyboard focus and remain visible on touch devices.

The right-side header contains the task name, execution summary, run selector, and applicable history actions. It replaces the Agent, model, and workspace controls on this page only. Conversations that can continue use the standard Agent composer. Selecting a task or collapsing a group does not start an execution.

Task conversations stay out of desktop ordinary Agent topic lists and recent-topic restoration. Remote session discovery includes them so existing mobile clients can open scheduled results. The internal session-list query requires an explicit `ordinary` or `all-conversations` scope. After deleting a task, restoring one of its conversations from the Recycle Bin returns it to its owning Agent as an ordinary topic. Restoring a conversation does not recreate the task or change its historical run records.

## Conversation selection

- The route stores `taskId` and an optional `runId`. A URL `sessionId` is not accepted as proof of ownership.
- An explicit run must belong to the selected task. Its missing or deleted conversation is not replaced with another run.
- Otherwise, a valid bound reuse session takes priority over the most recent available execution conversation.
- Automatic lookup reads at most two pages of 50 logs. Continue searching loads one additional page. Reaching the automatic budget does not mean history is exhausted.
- A new execution offers an explicit switch; it does not replace the conversation being read or edited. Switching tasks invalidates the previous lookup.
- Conversation messages, tools, approvals, and busy-state protection use the existing Agent chat runtime. Leaving the page does not stop scheduling.

A task that reuses a session reads the General Settings compression threshold when it runs. Native compaction keeps the same session. If a reused run ends with a context-limit error or the local Agent cannot restore the conversation, the next fire can start fresh. Earlier run records still open their original sessions. A scheduled Claude tool permission denial or ACP output limit is recorded as a failed run, with any reply preserved in the conversation. A run that cannot start because its reused session is busy is shown as skipped. If this was a manual catch-up for a missed task, Run now remains available.

## Read and command boundaries

`GET /agent-tasks` accepts optional `status`: `active`, `paused`, `completed`, or `missed`, or a non-empty list of those states. Paused requests `['paused', 'missed']` and receives one combined ordering, total, and page. Omission preserves the existing unfiltered list. The service derives and filters status before counting and slicing; it still scans candidate schedules in the main process.

Each of the three task groups returns at most 50 items per page, for at most 150 displayed tasks. Group pagination, retries, and collapse are independent; state changes preserve the selected task and conversation. Only the selected task loads execution history and conversation messages. Log pages use the existing job service's SQL limit, offset, and count. Run summaries and Agent names use batch reads; the page adds no polling timer.

Creation, pause, resume, explicit execution, editing, and deletion use the existing `ai.agent.task.*` commands. Opening the menu does not execute a command. Conversation messages do not update the task prompt or schedule.

The [remote Task API](../../../../packages/remote-protocol/README.md#task-queries) reads these same business owners through an independent public schema. Its run status preserves queued work and pending cancellation, while desktop logs retain their existing presentation. No second task store is maintained.

## Shortcut upgrades

New installations receive the default `core.app` shortcut. A versioned seeder inserts it once into existing `ui.sidebar_shortcut` lists, after Chat and Agents when present, without reordering existing items. An existing task shortcut stays in place. Removing the shortcut after this upgrade is respected on restart.

The [Spec](../../../../.agents/notes/proposed/feature/2026-10-31-scheduled-tasks-page.md) owns the rationale and acceptance criteria.

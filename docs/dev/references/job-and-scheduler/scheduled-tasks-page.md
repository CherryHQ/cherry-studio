---
description: Scheduled tasks page navigation, recent runs, task detail, run process, bound-conversation status, pagination, and upgrade behavior
sources:
  - src/renderer/pages/agents/ScheduledTasksPage.tsx
  - src/renderer/pages/agents/components/ScheduledTaskSidebar.tsx
  - src/renderer/pages/agents/components/ScheduledTaskViews.tsx
  - src/renderer/pages/agents/components/ScheduledTaskRuns.tsx
  - src/renderer/pages/agents/components/ScheduledTaskConversation.tsx
  - src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx
  - src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx
  - src/renderer/pages/agents/components/AgentRightPane/SessionAutomationsSection.tsx
  - src/renderer/pages/agents/components/AgentRightPane/SessionMcpConnectorsSection.tsx
  - src/renderer/components/ScheduledTask/BoundConversationDelete.tsx
  - src/renderer/hooks/agent/useTaskRuns.ts
  - src/renderer/components/app/sidebarIcons.tsx
  - src/main/data/services/AgentTaskService.ts
  - src/main/data/services/AgentTaskRunService.ts
  - src/main/data/services/NotificationRecordService.ts
  - src/main/ai/agents/paScheduleManagement.ts
  - src/main/data/api/handlers/paSchedules.ts
  - src/renderer/pages/personalAssistant/PlanCard.tsx
  - src/main/data/db/seeding/seeders/scheduledTasksShortcutSeeder.ts
---

# Scheduled tasks page

English | [中文](scheduled-tasks-page.zh.md)

## Use the page

Open Scheduled tasks from the global sidebar. The pane lists Add scheduled task, Recent runs, and the Active, Paused, and Completed groups. Recent runs is the default view; its entry counts unread reports. Selecting a task shows its detail. The page embeds no conversation: a report and the conversation a task uses open in Work. Paused includes missed tasks, identified by “Missed scheduled time” on the row. Each group has its own pagination, total, loading state, and retry action. Settings no longer has a Scheduled tasks entry. Old settings links redirect here and preserve the selected task and run. A run notification opens the run's task and highlights that run.

Add scheduled task opens the shared creation form in the current window. Successful creation selects the returned task without an extra run command. Pausing affects future scheduling; it does not cancel an execution already in progress.

Any enabled local Agent can own a scheduled task. Disabling a local Agent suspends its active schedules and prevents manual runs. Re-enabling it restores the schedules that were active before disablement. Keep Cherry Studio running on the machine that has the installed and authenticated CLI. Scheduled Codex runs use a read-only shell sandbox with shell network access and native integrations disabled. Local Claude Code uses the configured model connection and exposes read tools only. For ACP, Cherry Studio restricts delegated reads to the workspace and denies delegated writes, terminal calls, and requests that need interactive approval or user input. Tools the ACP CLI runs directly follow its native permission settings.

Each group can collapse independently without changing the selection. The three-dot menu offers actions for the task’s state: active tasks can pause, ordinary paused tasks can continue, and both support Run now, Edit, and Delete. Completed tasks support Delete. Missed tasks also support Run now and Edit, without a pause/resume control. Completed means the one-shot schedule fired, not that its output succeeded. Stored records and shared APIs remain unchanged. Delete uses destructive styling and requires confirmation. The dialog shows a short title and says the run history is deleted. When the task has related conversations, the conversations it bound or reported into, the dialog offers to delete them too and shows how many there are. The option is off by default; when it is on, those conversations move to Archive. Otherwise they stay as they are and no longer link to the task. Deletion stops pending runs. Task deletion and the archival commit together; a failed transaction preserves both. Before that transaction, the task's background run sessions are deleted permanently. Its run records and conversation links are deleted with the task. Editing opens the shared form with the current task values. Deleting the selected task clears its route selection; deleting another task leaves the current selection unchanged.

## Sidebar and header

The sidebar follows the Agents page's surface, spacing, and list interaction patterns. It uses the shared background token: white in the default light theme and theme-dependent in other modes. The selected global entry uses a filled clock with contrasting hands.

Each task row shows its name, followed by its owning Agent and schedule. The secondary line shares the available width according to content instead of forcing equal halves. Long text stays on one line with an ellipsis; hovering exposes the full value. The task and its three-dot control share one hover and selection background. A status slot at the end of the row shows, in priority order, a run in progress, an unread report, or a failed last run. The three-dot control occupies the same slot: it covers the status on hover, on keyboard focus, or while its menu is open. On touch devices both stay visible side by side.

The header shows the current view's title. Recent runs adds a filter: All, Completed, or Failed and missed. Completed keeps every completed run, whether or not it sent a message. A task's header offers Run now, Pause or Resume, Edit, and Delete under More. Below it, a card shows the Agent, the next run or why there is none, and counts of the outcomes of runs fired in the last 7 days. The counts come from the run audit, not from the runs the list has loaded. A task that uses an existing conversation links to it in Work, or says that its first run creates it. Selecting a task or collapsing a group does not start an execution.

Task-linked conversations appear with the Agent's ordinary topics and can be restored as recent topics. Background runs and private Personal Assistant sessions stay out of these lists. Several tasks can bind one conversation through `agent_task_conversation`. Turning off reuse, changing workspace, reassigning the conversation or archiving it ends that binding. Only conversations where the task delivered a report or ran directly keep a historical link. Deleting the task removes those links. Restoring a conversation from the Recycle Bin preserves its history without recreating a binding or a task.

## Runs, reports, and run process

- The route stores `taskId` and an optional `runId`. `runId` scrolls to that run in its task and highlights it briefly.
- Recent runs lists up to three upcoming runs of active tasks, then the runs of every task grouped by day, newest first. A task's detail lists only its runs. Both load 50 runs at a time, up to 500.
- Each run shows its time, status, duration, and the summary its Agent wrote or the failure reason. A run in progress counts its minutes. A completed run whose Agent sent nothing says no attention is needed; one whose message did not reach its conversation says so, and one whose message arrived but got no reply says that the Agent could not reply. Status labels do not use the word report. A missed row gives how many fires it covers.
- A run that has something to open is clickable as a whole row; the row has no separate buttons. A run whose report reached a conversation opens that conversation at its report marker. A run in progress of a task that uses an existing conversation opens that conversation.
- Otherwise, clicking the row opens the run process dialog for a run whose run session is retained, such as a failed run within 7 days. It lists the session's reply texts and tool calls in order, then the failure. Its description says that only runs that did not complete successfully keep their process and, once the run has settled, in how many days retention clears it. While the run is in progress, the dialog refreshes every 3 seconds. A run with nothing to open is not clickable. The list is one tab stop: the arrow keys move between the clickable runs across days, Home and End jump to the first and last.
- A relayed report stays unread until its task-result notification is read or dismissed. Opening a conversation marks the notifications of every report delivered to it as read. A report delivered while the System category of the notification center is off records no notification and is never unread, and a report reads as read once its notification expires after 30 days.

A task that reuses a session starts each run from a fork of its bound conversation and never runs in the conversation itself, so a busy conversation does not skip a run. A scheduled Claude tool permission denial or ACP output limit is recorded as a failed run, with any reply preserved in its run session.

## In the bound conversation

The conversation a task uses shows the task's state in two places, and each report in it is marked:

- Its row in the Agent's conversation list ends with the task's state: a run in progress, Paused for a paused or missed task, Ended for a completed one, or the next run time. When several tasks bind it, the row shows a run in progress first, then the soonest next run, then Paused, then Ended. An unread conversation keeps the task's state and shows its unread dot in place of the alarm clock. The row's own approval, reply in progress, or error takes that place first. Hovering or focusing the row shows its actions instead.
- Session Details groups every bound task alongside MCP event watches in the Automations section, showing each task's current state (running duration, queued, paused or missed, completed, or next run) with a Manage action that opens the task on this page. When any task has a queued or running run, or is missed, the Session Details button reflects that state with its indicator dot.
- Each report starts with a one-line text button that shows Scheduled task and the task name and opens that run on this page.

Archiving or permanently deleting the conversation from the conversation list or history names the tasks bound to it and asks whether to delete them too; the option starts unchecked. Each kept task's next run creates and binds a new conversation. A deleted task goes as it would from this page, and restoring the conversation brings back only the conversation. Deleting several conversations at once, a working directory group, or an Agent does not ask.

## Read and command boundaries

`GET /agent-tasks` accepts optional `status`: `active`, `paused`, `completed`, or `missed`, or a non-empty list of those states. Paused requests `['paused', 'missed']` and receives one combined ordering, total, and page. Omission preserves the existing unfiltered list. The service derives and filters status before counting and slicing; it still scans candidate schedules in the main process.

Each of the three task groups returns at most 50 items per page, for at most 150 displayed tasks. Group pagination, retries, and collapse are independent; state changes preserve the selection. `GET /agent-task-runs` reads the run audit (`agent_task_run`) with SQL limit, offset, and count, filtered by `taskId` and by `all`, `completed`, or `problems`. Each row carries its task name, Agent, and unread flag. `GET /agent-task-runs/attention` returns unread counts per task and the runs in progress with their start times. `GET /agent-tasks/:taskId` also counts the task's settled runs fired in the last 7 days, by outcome. Missed runs count every fire a record covers, matching the run list. `GET /agent-task-conversations` lists the tasks bound to a conversation, for that conversation's state. `GET /agent-task-runs/:runId/process` reads a run's retained session, which session endpoints do not serve because it is a background session. It also returns when retention clears that session: seven days after the run settled, or none while the run is in progress. Run summaries and Agent names use batch reads. Run and notification changes refresh the lists; only the process dialog of a run in progress polls.

Creation, pause, resume, explicit execution, editing, and deletion use the existing `ai.agent.task.*` commands. Opening the menu does not execute a command.

The [remote Task API](../../../../packages/remote-protocol/README.md#task-queries) reads these same business owners through an independent public schema. Its run status preserves queued work and pending cancellation, while desktop logs retain their existing presentation. No second task store is maintained.

Personal Assistant can schedule work in the desktop app. The user can select a single file from an active project's Workspace as a live source. Main checks the selected file and the project's binding again before reading it.

For a one-time plan with no next fire, the card checks the recorded run for that occurrence. A pending run stays active. A completed run and a missed occurrence have distinct states. A failed run or an advanced clock without a matching run appears blocked. A manual run or an initial observation cannot stand in for the scheduled occurrence. Reopening the app does not resend it.

Ask Personal Assistant to schedule a reminder, check or delegated task. Open **Plans** to inspect saved instructions, execution target, time zone and delivery settings. Select a project to narrow the list. The card and coordinator use the same plan ID. Retrying the same manual run request preserves its original run ID. The card lets you edit the instruction, timing, time zone and delivery mode, or pause, resume, run or remove an eligible plan. Conditional delivery requires a condition and is available for work and coordinator plans. Switching to another delivery mode clears the condition. Editing the instruction alone keeps the next scheduled time. A run request acknowledges acceptance. Check running, queued and missed counts separately. Removing a plan keeps its conversation and earlier deliveries.

Managed plans have a separate [execution lifecycle](./overview.md#handler-owned-schedules). The ordinary task and job APIs exclude these records before counting and pagination. Remote task lists, details and run logs apply the same filtering. An eligible ordinary Agent conversation can serve as a plan target without manual linking. It retains its regular Work entry. While a plan reserves a conversation for execution, another schedule cannot reserve it for reuse. Several plans can report to the same coordinator.

## Shortcut upgrades

New installations receive the default `core.app` shortcut. A versioned seeder inserts it once into existing `ui.sidebar_shortcut` lists, after Chat and Agents when present, without reordering existing items. An existing task shortcut stays in place. Removing the shortcut after this upgrade is respected on restart.

The [Spec](../../../../.agents/notes/proposed/feature/2026-10-31-scheduled-tasks-page.md) owns the rationale and acceptance criteria.

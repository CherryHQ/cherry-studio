# Agent Note: Per-task catch-up for missed scheduled runs

Status: implemented

English | [中文](2026-12-12-scheduled-task-catch-up-policy.zh.md)

## Problem

Every agent task was saved with `catchUpPolicy: { kind: 'skip-missed' }`. A cron or interval fire that elapsed while the app was closed or the machine was asleep was dropped without a trace, so a daily 07:00 briefing on a laptop that woke at 07:30 never ran that day. The job layer already implemented `after-startup`, and `trash.purge` used it, but no task surface could choose it. The fix for interval starvation in #18684 deliberately left this open as a separate opt-in decision (#18607).

## Decision

Catch-up is an explicit per-task opt-in that defaults to the previous behavior. The task form has a "Catch up missed runs" switch with a delay in minutes. When enabled, the task is saved with `{ kind: 'after-startup', minutes }`; when disabled, with `skip-missed`. The `ai.agent.task.create` command accepts an optional `catchUpPolicy`, the edit patch can change it, and the task read model returns it so the form shows the saved value. Existing rows and tasks created through other surfaces keep `skip-missed`.

The startup sweep and its single make-up enqueue are unchanged. However many fires were missed, one launch produces at most one make-up run, delayed by the chosen minutes so several tasks can be staggered. The field is hidden for one-shot triggers, which the sweep never treats as overdue.

## Alternatives considered

A global setting would force the same answer on a billable digest and a cheap reminder, and it could not stagger tasks that share a local model. Changing the default to `after-startup` would surprise existing users with unexpected runs, which is the outcome #18684 rejects. Making up every missed fire would fire a burst of LLM turns after a week away. Showing skipped fires in run history is useful but independent, and it is left for a follow-up.

## Consequences

The make-up run starts after JobManager's 60-second startup quiet window plus the chosen delay, so the switch description promises a run after launch rather than an exact time. A make-up run and the next natural fire can land close together when the app starts shortly before the next scheduled time. The make-up run uses the task's current prompt and workspace, not the values at the missed time. Catch-up still depends on the app starting; a machine that stays off produces no run.

## Verification

- AC1 — `AgentJobsService.test.ts`: a task created without a policy is stored and returned as `skip-missed`.
- AC2 — `AgentJobsService.test.ts`: an `after-startup` policy is stored and returned on create and edit, without re-arming the timer or rewriting the job input template.
- AC3 — `AgentJobsService.test.ts`: an overdue task stored with `after-startup` yields one make-up enqueue delayed by its minutes; in an isolated Electron profile, a task missed while the app was closed ran once after relaunch while a `skip-missed` task did not.
- AC4 — `scheduleForm.test.ts` and `AgentTasksPage.test.tsx`: the form round-trips the saved policy, sends only a changed policy in the edit patch, and saves a cleared delay as zero minutes.
- AC5 — `pnpm i18n:check`: every renderer locale carries the new strings.

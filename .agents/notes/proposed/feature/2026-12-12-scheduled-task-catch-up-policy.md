# Agent Note: Per-task catch-up for missed scheduled runs

Status: proposed

English | [中文](2026-12-12-scheduled-task-catch-up-policy.zh.md)

## Problem

Every agent task is saved with `catchUpPolicy: { kind: 'skip-missed' }`. A cron or interval fire that elapses while the app is closed or the machine is asleep is dropped without a trace, so a daily 07:00 briefing on a laptop that wakes at 07:30 never runs that day. The job layer already implements `after-startup`, and `trash.purge` uses it, but no task surface can choose it. The fix for interval starvation in #18684 deliberately leaves this open as a separate opt-in decision (#18607).

## Proposal

Make catch-up an explicit per-task opt-in that defaults to the current behavior. The task form gains a "Catch up missed runs" switch with a delay in minutes. When enabled, the task is saved with `{ kind: 'after-startup', minutes }`; when disabled, with `skip-missed`. The create command accepts an optional `catchUpPolicy`, the edit patch can change it, and the task read model returns it so the form shows the saved value. Existing rows and tasks created through other surfaces keep `skip-missed`.

The startup sweep and its single make-up enqueue stay unchanged. However many fires were missed, one launch produces at most one make-up run, delayed by the chosen minutes so several tasks can be staggered. The field is hidden for one-shot triggers, which the sweep never treats as overdue.

## Alternatives considered

A global setting would force the same answer on a billable digest and a cheap reminder, and it could not stagger tasks that share a local model. Changing the default to `after-startup` would surprise existing users with unexpected runs, which is the outcome #18684 rejects. Making up every missed fire would fire a burst of LLM turns after a week away. Showing skipped fires in run history is useful but independent, and it is left for a follow-up.

## Acceptance criteria

- AC1 — A task created without a policy, including through existing commands and agent tools, is stored as `skip-missed`. (verification: unit; owner: implementation)
- AC2 — A task created or edited with `after-startup` stores that policy and the delay, returns it in the task read model, and leaves the armed timer and job input template untouched. (verification: unit; owner: implementation)
- AC3 — An overdue task stored with `after-startup` yields one make-up enqueue delayed by its minutes in the startup catch-up decision. (verification: unit; owner: implementation)
- AC4 — The task form shows the saved policy, sends only a changed policy in the edit patch, and saves a cleared delay as zero minutes. (verification: renderer; owner: implementation)
- AC5 — Every renderer locale carries the new strings. (verification: docs gate; owner: implementation)

## Risks

A make-up run and the next natural fire can land close together when the app starts shortly before the next scheduled time. The make-up run uses the task's current prompt and workspace, not the values at the missed time. Catch-up still depends on the app starting; a machine that stays off produces no run.

# Agent Note: Several cron rules in one schedule

Status: proposed

English | [中文](2026-12-09-scheduled-task-cron-rule-sets.zh.md)

## Problem

A job schedule has exactly one trigger, and a cron trigger has exactly one expression. Cron fields combine, so one expression cannot run at 09:00 and 18:30: minute `0,30` with hours `9,18` also runs at 09:30 and 18:00. It cannot run at 09:00 on weekdays and 11:00 on weekends either. The only workaround is a second task that repeats the prompt and settings, drifts when one copy is edited, and keeps its results apart. The agent `cron` tool accepts one expression, so an agent asked for "9:00 and 18:30" creates two jobs.

[#26739](https://github.com/CherryHQ/cherry-studio/issues/26739) splits the work: Part 1 lets one schedule hold several cron rules and leaves the task form unchanged; Part 2 designs how users edit the rules. This Spec covers Part 1.

## Proposal

*Trigger.* `CronTriggerSchema` replaces `expr: string` with `exprs: string[]`, holding at least one expression and no duplicates. `timezone` and `limit` stay on the trigger and apply to the whole list. Interval and one-time triggers keep one rule each: they measure elapsed time or name one instant, so combining them with calendar rules has no clear meaning. `triggersEqual` compares the lists in order. Renaming the field makes the compiler flag every consumer that read one expression.

*Storage.* `job_schedule.trigger` stays a JSON text column, so the table needs no DDL change. `JobScheduleService` writes every cron trigger with `exprs`. Its read path also accepts today's `{ "kind": "cron", "expr": … }` and loads it as a one-item `exprs`. The column's `$type` names both shapes, so the compiler rejects a read that skips this normalization. No migration rewrites existing rows: a stored row keeps `expr` until its trigger is next saved. No other code reads the column or queries its JSON fields, so only `JobScheduleService` sees the old shape.

*Scheduling.* `SchedulerService` runs every cron schedule, one rule or several, on one timer of its own:

- Croner stays the calculator. Each rule gets a `Cron` instance without a callback, which arms no timer, as `validateTrigger` already constructs them. The schedule's next run is the earliest next occurrence across the rules, in the trigger's timezone.
- When the timer reaches that time, the callback runs once and the timer re-arms from the current time. Rules due at the same moment therefore produce one run. Five-field expressions are due on whole minutes, so this is the "same minute" rule of #26739. Until then the timer keeps the due time it computed: when the wall clock moves back, recomputing would repeat a fired due time. A restart re-arms from the current time, as a new Croner instance does. Inside a DST fall-back hour Croner 10.0.1 can return a due time that already passed; the scheduler steps past it, so each wall-clock time fires once, as with Croner's own timer.
- The timer waits at most 30 seconds before it reads the wall clock again, as Croner does. Timers measure elapsed time on a clock that can stop during system sleep, so one long wait would fire hours late after a wake. A schedule whose due times passed during sleep calls back once within 30 seconds of the wake, as one Croner instance does today. Whether that late fire runs is the job layer's decision: `JobManager` drops it for a `skip-missed` schedule unless one of its due times lies within the minute before it ([#27552](https://github.com/CherryHQ/cherry-studio/pull/27552)).
- `limit` counts the schedule's runs. A due time reached while the schedule is paused, or while its previous callback still runs, is skipped and does not count. Resuming does not replay it, also when no timer check reached it before the resume. Croner 10.0.1 instead runs one missed due time within 30 seconds of `resume()` when the job has run before; the [job overview](../../../../docs/dev/references/job-and-scheduler/overview.md) already documents missed cron fires as skipped, and the scheduler now matches it.
- `pause`, `resume`, `triggerNow`, and `getNextRun` keep their contracts. `triggerNow` runs the callback once, outside pause and the quota, as Croner's `trigger()` does. `getNextRun` returns the earliest next run, or `null` once the quota is spent.

`JobManager` needs no change in behavior. It already treats one schedule id as one schedule, persists the scheduler's next run after each fire, and drives catch-up from that persisted value, so catch-up sees the earliest rule. Its comments that cite Croner internals move to the scheduler's contract.

*Validation.* The trigger schema rejects an empty list and duplicate rules. `validateTrigger` checks each rule in the trigger's timezone. A rule that does not parse or has no future occurrence rejects the trigger, and the error names the rule.

*Agent `cron` tool.* `cron` takes a list of expressions. A single string is still accepted and treated as a one-item list. `add` creates one job; `update` with `cron` replaces the job's whole rule list. `list` already returns the stored trigger, which now shows every rule.

*Task form and summaries.* Part 1 keeps the interface unchanged:

- `triggerToFormState` and `getTriggerSummary` read the first rule, so the form, the task list, the task card, and the profile activity show it.
- Saving without touching the schedule sends no trigger, as today, and keeps every rule.
- Changing the schedule to another cron schedule replaces the first rule and keeps the others, dropping a later rule equal to the new first one.
- Changing it to an interval or one-time schedule replaces every rule.
- The renderer's copy of `triggersEqual` is removed in favor of the shared one.

*Remote task API.* The wire format does not change. `TaskTrigger.expr` carries the first rule and `nextRunAt` already carries the earliest run across rules. Exposing every rule to remote clients belongs to Part 2. The [Remote Task API Spec](2026-11-12-remote-task-api.md) gains this projection rule.

## Alternatives considered

- **One iCalendar RRULE per task instead of a rule list.** One RRULE can hold several times on the same days through `BYSETPOS`: python-dateutil expands `FREQ=DAILY;BYHOUR=9,20;BYMINUTE=0,30;BYSETPOS=1,-1` to 09:00 and 20:30, also from a midday start. Different times on different days need `FREQ=WEEKLY` with positions counted across the week. Weekdays at 09:00 and weekends at 11:00 is `BYSETPOS=1,3,5,7,9,12,14`; from a Tuesday `DTSTART`, python-dateutil counted from the partial first week and ran the first Saturday at 09:00. Agent-written combinations need dozens of positions, and editing one time renumbers them. An RRULE trigger also needs a new library and a new timer path, while cron stays for existing rows. It remains the route for "every N weeks" if that is requested.
- **One Croner instance per rule sharing the callback.** Croner keeps `protect` and `maxRuns` per instance, so a shared running flag and a shared quota need wrapper state anyway. Rules due at the same moment call back twice unless the wrapper deduplicates by time, and after sleep each rule fires its own passed run on wake.
- **Croner's own timer for one rule and the new timer only for several.** Existing schedules would keep their timer, but two implementations of pause, quota, and overlap would have to stay in step. The existing `JobManager` pause tests drive one-rule crons, quota included, through fake timers and cover the new timer for that case.
- **A union of patterns in Croner.** Croner 10.0.1 has no such API. The timer it would replace is small, and Croner remains the date calculator.
- **A migration that rewrites every cron row to `exprs`.** Reads could then drop `expr`. As in the [local runtime ACP decision](../../implemented/architecture/2026-12-07-local-runtime-acp-encapsulation.md), a read-boundary alias handles the legacy rows, so rewriting stored JSON in every user database is not worth its upgrade risk.
- **Keep writing `expr` for a one-rule cron.** An older build could then still read one-rule tasks written by this build. This Spec does not protect running an older build on a newer database, and keeping that shape would leave two write formats with no end date.
- **Keep `expr` as the first rule and add an optional list of further rules.** No consumer would need to change, which is the problem: each one that reads `expr` silently ignores the other rules, and the first rule gets a position that Part 2 does not want.
- **Merge runs within the same minute.** It matches the wording of #26739, but it would also merge a single seconds-level rule's runs; `JobManager` tests schedule `* * * * * *`. Merging runs due at the same moment gives the same result for five-field expressions.

## Acceptance criteria

- AC1 — A cron trigger accepts one or more distinct expressions sharing one timezone and limit; an empty list, a duplicate expression, or an expression without a future occurrence fails validation when a schedule is registered or updated. (verification: unit, owner: this PR)
- AC2 — A schedule with `0 9 * * *` and `30 18 * * *` runs at 09:00 and 18:30 each day, reports the earlier pending time as its next run, and runs once when two rules are due at the same moment. (verification: unit, owner: this PR)
- AC3 — When the wall clock passes several due times while no timer elapses, as in system sleep, the scheduler calls back once within 30 seconds and the schedule's next run moves past the current time. A wall clock moved back while the timer runs, or a DST fall-back hour, does not repeat a fired due time; after a restart the timer re-arms from the current time. (verification: unit, owner: this PR)
- AC4 — `limit` counts runs across all rules; due times of every rule reached while paused are skipped, do not count, and are not replayed on resume, also when no timer check reached them first; a due time reached while a run is in flight is skipped; `triggerNow` runs while paused and does not count; once the quota is spent the next run is `null`. (verification: unit, owner: this PR)
- AC5 — Through `JobManager`, a multi-rule schedule persists the earliest next run across its rules, which startup catch-up reads; run-now creates one job; a natural fire creates one job and moves the persisted next run to the next rule's time. (verification: unit, owner: this PR)
- AC6 — A cron schedule is stored with `exprs`, whether it has one rule or several; a stored `{ "kind": "cron", "expr": … }` loads as a one-item `exprs` and is written back with `exprs` when its trigger is next saved. (verification: unit with production migrations, owner: this PR)
- AC7 — The agent `cron` tool creates one job from several expressions, still accepts a single string, replaces the rule list on update, and lists every rule. (verification: unit, owner: this PR)
- AC8 — For a multi-rule task, the form and every task summary show the first rule; saving without touching the schedule sends no trigger; changing to another cron schedule replaces only the first rule; changing to an interval or one-time schedule replaces every rule. (verification: renderer unit, owner: this PR)
- AC9 — The remote task API returns the first rule as `expr` and the earliest run across rules as `nextRunAt` for a multi-rule task. (verification: unit, owner: this PR)
- AC10 — In a development build, asking an agent for a task every day at 09:00 and 18:30 creates one task with both rules, and its next run is the earlier pending time. (verification: Electron, owner: this PR)

## Risks

- Every cron schedule, including internal ones such as the daily trash cleanup, moves from Croner's timer to the scheduler's own. One-rule behavior is covered by the existing `JobManager` pause and quota tests and by new scheduler tests; Croner timing behavior those tests do not reach could still differ. The replay after `resume()` described under Scheduling is an intended difference. Review found two more, now fixed to match Croner: a wall clock moved back, or a DST fall-back hour, repeated a fired due time.
- An older build cannot read a cron trigger this build wrote, including a one-rule one. It falls back to its once-at-epoch sentinel: the task runs once at startup and then stops. Downgrades are out of scope, so this is accepted.
- Until Part 2, the form, the task list, the task card, and remote clients show only the first rule, so a task that also runs at 18:30 can read "daily at 09:00". Its next run is still correct.
- Until Part 2, a user cannot see or remove the other rules in the form. Only switching to an interval or one-time schedule clears them.

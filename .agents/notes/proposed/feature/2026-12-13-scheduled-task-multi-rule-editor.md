# Agent Note: Editing several schedule rules in the task form

Status: proposed

English | [中文](2026-12-13-scheduled-task-multi-rule-editor.zh.md)

## Problem

[Part 1](2026-12-09-scheduled-task-cron-rule-sets.md) lets one schedule hold several cron rules, but the task form edits only the first rule and every summary shows only the first. A task that also runs at 18:30 reads "Daily at 09:00", and a user cannot see, remove, or add the 18:30 rule without an agent.

The form also splits one idea, a time on some days of the week, across four frequency kinds: daily, weekdays, weekly with one day, and cron. "Monday, Wednesday, and Friday at 09:00" needs a cron expression.

[#26739](https://github.com/CherryHQ/cherry-studio/issues/26739) Part 2 designs how users edit the rules. This Spec covers Part 2.

## Proposal

*Modes.* A segmented control picks one of four modes: Set times, Hourly, Custom interval, and One time. Hourly, interval, and one-time keep today's controls and store one trigger each. Set times holds the rule list.

*Rows.* In Set times, each rule is a row:

- A time row is an hour and a minute selector and seven day-of-week pills, starting on the locale's first day of the week. After the pills, a label names a preset day set (Daily, Weekdays, Weekends) or warns "No days" in the destructive color. Other day sets have no label: the pills already show them.
- A rule a time row cannot show stays a cron row: a text field holding the expression. A time row shows `M H[,H…] * * DOW` with one numeric minute, numeric hours, and numeric days or day ranges.
- "Add time" appends a time row one hour after the last time row, on the same days, so a new row never repeats the last one. "Cron expression" appends an empty cron row.
- Each row has a remove button while the list has more than one row.
- Below the rows, the next three runs across every rule preview the result, in the trigger's timezone and within its limit, as saving keeps both. A row that cannot be saved yet is left out of the preview.

*Reading and saving.* Opening a task turns each stored rule into rows. A rule with several hours, such as `0 9,18 * * 1-5`, becomes one row per hour. Saving merges time rows with the same minute and days back into one expression at the position of the first such row, so an untouched `0 9,18 * * 1-5` saves back as written. A cron row saves its trimmed text. A schedule whose only rule is `0 * * * *` opens in Hourly.

Saving without touching the schedule still sends no trigger. Changing the schedule replaces the whole rule list and keeps the trigger's timezone and limit. This replaces Part 1's interim rule that an edit replaces only the first rule.

*Validation.* Saving is refused while a time row has no days or a cron row does not parse. The field lists each distinct reason, and an invalid cron row is marked.

*Summaries.* `getTriggerSummary` summarizes every rule, joined by a separator from the locale catalog: "Daily at 09:00; Weekdays at 18:30". A time rule on other days names them, Monday first: "Every Monday, Wednesday at 09:00". A cron rule shows its expression, as today. The task list, the task card, the profile activity, and the `cron` tool card use this summary.

*Removed.* The daily, weekdays, weekly, and cron kinds and the multi-hour `TaskTimeSelect` combobox go away, since Set times covers them. So do the i18n keys only they used.

*Out of scope.* The remote task API keeps returning the first rule as `expr` (Part 1 AC9). The agent `cron` tool already writes rule lists.

## Alternatives considered

Three layouts were prototyped in the task dialog with the same three samples: a new task, a task at 09:00 and 18:30, and an agent-created task with weekdays at 09:00, weekends at 11:00, and `*/40 8-11 * * *`. The prototype is on the throwaway branch [`eurfelux/scheduled-task-multi-rule-prototype`](https://github.com/CherryHQ/cherry-studio/tree/eurfelux/scheduled-task-multi-rule-prototype), and the screenshots are on the [prototype comparison page](https://eurfelux.github.io/github-drafts/cherry-studio/scheduled-task-multi-rule/). The chosen layout is B.

- **A — Rule rows.** Each row repeats today's control: a frequency menu (daily, weekdays, weekly, cron) and a time. It keeps the current vocabulary, but every row still picks a single day kind, so "Monday, Wednesday, and Friday" and "weekends" still need cron rows. In the agent sample, two of three rows were raw cron.
- **C — Day groups with time chips.** Each group picks its days once and holds any number of time chips. Several times on the same days read well, but the days are chosen from a menu, so other day sets still need cron. Each group is a bordered card inside the dialog, and the list nests cards in cards.
- **Keep the frequency menu and add a list under the cron kind.** It keeps the old form for one-rule tasks, but the form would show two editors for the same rules, and an agent-created task would open in the expert path.
- **Show the extra rules read-only.** It is a smaller change, but users still could not remove or add a rule.

## Acceptance criteria

- AC1 — Opening a multi-rule task shows every rule: time rules as time rows (one per hour) with their days, and any other cron expression as a cron row; saving without touching the schedule sends no trigger. (verification: renderer unit, owner: this PR)
- AC2 — Saving writes every row back as one rule list in row order, merges time rows with the same minute and days into one expression, keeps the trigger's timezone and limit, and saves an untouched `0 9,18 * * 1-5` unchanged. (verification: renderer unit, owner: this PR)
- AC3 — "Add time" appends a time row one hour after the last time row on its days, "Cron expression" appends an empty cron row, and a row can be removed while more than one remains. (verification: renderer unit and Electron, owner: this PR)
- AC4 — A time row with no days or an invalid cron row blocks saving, and the form names each distinct problem. (verification: renderer unit and Electron, owner: this PR)
- AC5 — The task list and other summaries show every rule of a task. (verification: renderer unit and Electron, owner: this PR)
- AC6 — The preview lists the next three runs across every valid rule in time order, once per minute, in the trigger's timezone and within its limit. (verification: renderer unit and Electron, owner: this PR)
- AC7 — Hourly, interval, and one-time schedules keep their current input and validation. (verification: renderer unit and Electron, owner: this PR)

## Risks

- Saving an edited time rule can rewrite how its expression is spelled, such as `0 9 * * 1,2,3,4,5` becoming `0 9 * * 1-5`. The runs are the same, and a rule is rewritten only when the schedule is edited.
- A cron row has no help beyond its placeholder. Writing raw cron stays an expert path, as the cron kind is today.
- The user guide's screenshot of the task dialog shows the old frequency menu until it is retaken.

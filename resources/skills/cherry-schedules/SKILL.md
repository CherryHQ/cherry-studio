---
name: cherry-schedules
description: 'Create, change, pause, or troubleshoot Cherry scheduled jobs and their delivery using cron.'
version: 1.0.0
---

# Scheduled tasks

Use the live Cherry `cron` tool and its schema. Tool names vary by runtime. If the
tool is unavailable, stop and tell the user. A change can execute without an
approval card, so check that the user requested the effect before changing a job.

Schedules work **inside Cherry**. Never use OS `crontab`, `at`, or a background shell
loop for user-facing schedules — Cherry owns execution, delivery, and lifecycle.

Actions:

- **`add`** — a recurring or one-time job. A job needs **exactly one trigger shape**
  (recurring expression, interval, or a single future timestamp) — consult the schema
  for which fields express that.
- **`update`** — edit an existing job by ID. Supply only changed fields; omitted fields
  keep their values. Use this to edit prompts instead of removing and re-creating jobs.
- **`list`** — existing jobs owned by the current Agent. A paused or missed job carries
  `pauseReason`: `user`, `circuit-breaker` (repeated failures), `owner-unavailable` (the
  Agent was archived) or `missed`.
- **`remove`** — delete a job.
- **`pause`** / **`resume`** — stop a job from firing and start it again, keeping its
  prompt, schedule and bound conversation. Pause instead of removing when the user only
  wants a job stopped for now; to start a job paused, `add` it and then `pause` it. A
  completed one-time job or a missed job cannot resume.
- **`runs`** — a job's run history, newest first, including missed, skipped, failed and
  coalesced runs with their reason, summary, context source and report state. Filter
  with `status` and page with `next_cursor`. If `session_read` is available, use the retained
  `runSessionId` to inspect a failed run. Otherwise work from the run summary.

When the user asks why a job did not run or what it reported, check `runs` before
guessing.

`reuse_session` on `add` / `update` makes each run start from the context of one bound
conversation instead of empty context. A run whose runtime cannot fork that conversation
starts from empty context instead, so the prompt should not depend on earlier turns. It
defaults to true on add; omission on update preserves the setting.
For delivery, omitting `channel_ids` on update preserves recipients; `[]` clears them.

Names are unique across all Agents, including disabled jobs. If a name conflict is
not visible in `list`, choose a different name or inspect the Scheduled Tasks page in the sidebar.
Use `update` with an owned job ID when editing an existing task.

Jobs can deliver their results to channels, so scheduling a
report that lands in Telegram is a single `cron` job, not a hand-rolled OS cron entry
plus a separate send.

Omit `channel_ids` to save this turn's configured recipients on the task; use `[]` for
no channel delivery. Use only authorized recipients. A desktop turn cannot authorize explicit channel IDs.
A task created without channels has no notification recipients until the user adds
channels in the scheduled-task editor's "Send to Channels" field.

## Example

**Schedule a report and notify on completion**
> "Every weekday morning, summarize my unread items and send it to Telegram."

From the Telegram channel's conversation, use `config` (`status`)
to confirm the channel is connected →
`cron` (`add`) a recurring weekday job whose prompt builds the summary,
omitting `channel_ids` to save that channel as its recipient. The scheduled run does the
work and delivery; you don't hand-roll an OS cron entry.

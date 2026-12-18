---
name: cherry-notifications
description: 'Send a requested message or workspace file to the recipients authorized for this turn.'
version: 1.0.0
---

# Notifications

Check the live tool schema and confirm the intended recipients before sending.
A notification may run without an approval card. Never send a second copy of a
scheduled result that Cherry already delivers.

## Notification — `mcp__cherry-tools__notify`

Proactively sends the user a message and/or a workspace file through **connected
channels** — use it to push a result, status update, or produced file without waiting to
be asked.

- **Requires configured recipients for this turn.** `notify` is absent otherwise:
  desktop turns and brand-new Sessions have none. A channel-originated Session uses
  its source channel; a scheduled run uses exactly the task's configured channels,
  snapshotted at run start. An offline configured channel does not hide the tool,
  but delivery requires a connection.
- **Omit `channel_id` to deliver to all configured recipients**, listed in the tool
  description. An explicit ID outside that set is refused with a policy error, never
  silently redirected. Only a channel-originated Session may additionally select
  another live channel owned by the same Agent.
- **File support varies by channel** — some forward any file, some images only, some
  none yet. The tool reports per-channel outcomes; relay them honestly.

`notify` pushes a message/file *through a channel*. To merely register a produced file as
a deliverable in the Cherry UI, use `report_artifacts` if available. Otherwise link
the file in your reply.

## Recovery

If the tool is missing, verify that this turn has recipients and the plugin is
enabled. Do not substitute a different destination. If an authorized channel is
offline, report the delivery failure. Check per-channel results before retrying
to avoid sending a duplicate to recipients who already received it.

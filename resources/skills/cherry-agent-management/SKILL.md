---
name: cherry-agent-management
description: 'Configure Agents, create Assistants and connect or troubleshoot messaging channels.'
version: 1.0.0
---

# Agent management

Use only the operations exposed in the live session. Ask for the intended change
before mutating settings or connecting a channel. Some changes run without an
approval card. Never print credentials or reuse them with a different adapter.

Create an Agent for autonomous work or an Assistant for a chat persona only on
explicit request. For updates, pass just the requested changes. A protected Agent
may lack self-update tools. Respect that restriction and stop on denied approval.

## Channels & self-config — `mcp__cherry-tools__config`

Inspects and manages the agent's own configuration.

**Always `status` first.** It lists current channels (with connection state), the model,
and the adapter types you can add — so you act on real IDs instead of guessing.

Then:

- **`add_channel`** — connect a new IM channel (Telegram, Feishu, Discord, Slack,
  WeChat, QQ). Credential-based types need their fields; WeChat/Feishu can use QR mode.
- **`update_channel`** / **`remove_channel`** — change or delete an existing channel by
  ID.
- **`reconnect_channel`** — re-establish a dropped channel; for WeChat/Feishu this
  re-issues a QR code to re-scan (expired session or failed initial setup).
- **`rename`** the agent only when the user requests a name change.

**When a channel needs a QR scan**, the tool returns the QR image — display it to the
user and let them scan; the connection completes out of band. Confirm with a follow-up
`status`.

## Examples

**Connect an IM channel**
> "Hook me up to Slack so you can message me there."

`mcp__cherry-tools__config` (`status`) to see supported types and existing channels →
`mcp__cherry-tools__config` (`add_channel`, type Slack) with the required credentials from
the schema → confirm it shows connected in a follow-up `status`. Connecting a channel does not grant a desktop turn notification recipients.

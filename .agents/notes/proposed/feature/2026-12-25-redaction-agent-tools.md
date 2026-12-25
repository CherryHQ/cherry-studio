# Agent Note: Redaction controls for Cherry Studio and ACP agents

Status: proposed

English | [中文](2026-12-25-redaction-agent-tools.zh.md)

## Problem

A user asks an agent to turn on redaction and check how often it ran this week. The Cherry assistant can link to the settings page, but ordinary agents and third-party ACP agents have no shared way to carry out the request. Returning audit samples to a model could expose the very data the user wants to protect.

## Proposal

Expose three MCP tools to interactive desktop agents through the [built-in components](../../implemented/architecture/2026-12-18-builtin-agent-components.md) and to [ACP clients](../../../../docs/dev/references/ai/local-agent-runtime.md) that accept session MCP servers. Both paths call the same main-process operations for [privacy redaction](../../implemented/feature/2026-12-23-privacy-redaction.md). The settings page can stay closed.

- `redaction_status` reports the master switch, layer switches, local model readiness, local exemption, failure mode, retention and counts of custom rules, whitelist entries and exemptions.
- `redaction_overview` returns numeric counters for 7 or 30 days, capped at the configured retention period. It reports the actual window used.
- `redaction_update` accepts a nonempty patch of `enabled`, `layers` (`secrets`, `rules`, `localModel`), `exemptLocalModels`, `failureMode` and `retentionDays`. Cherry asks the user to approve each write, even in automatic approval modes. After approval, merge into the latest preference, preserve unrelated fields and return the effective status. Reject attempts to enable an unavailable local model.

Use a separate session-scoped MCP lease for ACP, independent of browser automation. Respect [runtime sharing](../../implemented/architecture/2026-12-23-desktop-runtime-sharing.md) and withdraw access when the session ends. Check component and session permissions on calls. Keep raw values, previews, rules, identifiers, provider names and internal errors out of tool results. Managing individual exceptions, viewing originals, installing models and clearing history stay in the UI.

## Alternatives considered

- Page automation requires a visible window and gives the agent access to audit details.
- A generic settings writer would let a caller change unrelated preferences. A bounded patch also makes the approval request easier to inspect.

## Acceptance criteria

- AC1 — An ordinary desktop agent can discover the three tools without gaining unrelated host tools. Disabling the component revokes access. (verification: main runtime tests, implementer)
- AC2 — With the browser disabled, a compatible ACP session can list and call only the three tools on its redaction endpoint. Closing the lease revokes it and unsupported clients still start. (verification: ACP and loopback MCP tests, implementer)
- AC3 — Status and overview return only allowed fields. A 30-day request under 7-day retention reports 7 days and no audit samples. (verification: MCP result tests, implementer)
- AC4 — Both paths require Cherry approval for each update. Denied, cancelled, read-only and unattended calls leave settings unchanged. (verification: permission and session tests, implementer)
- AC5 — An approved patch updates the preference used by the page and preserves concurrent edits to other fields. Empty or unknown fields and an unavailable local layer fail without writes. (verification: preference and tool tests, implementer)

## Risks

Switching off a layer or choosing `fail-open` can send unprotected content on later requests. The approval must show the requested change. A third-party client can cache a tool list, so cached handles must lose authority when access changes. Aggregate counts still describe activity and belong only to authorized sessions.

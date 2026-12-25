# Agent Note: Redaction controls for Cherry Studio and ACP agents

Status: implemented

English | [中文](2026-12-25-redaction-agent-tools.zh.md)

## Problem

A user asks an agent to turn on redaction and check how often it ran this week. The Cherry assistant can link to the settings page, but ordinary agents and third-party ACP agents have no shared way to carry out the request. Returning audit samples to a model could expose the very data the user wants to protect.

## Decision

Cherry exposes three MCP tools to interactive desktop agents through the [built-in components](../architecture/2026-12-18-builtin-agent-components.md) and to [ACP clients](../../../../docs/dev/references/ai/local-agent-runtime.md) that accept session MCP servers. Both paths call the same main-process operations for [privacy redaction](../../proposed/feature/2026-12-23-privacy-redaction.md). The settings page can stay closed.

- `redaction_status` reports the master switch, layer switches, local model readiness, local exemption, failure mode, retention and counts of custom rules, whitelist entries and exemptions.
- `redaction_overview` returns numeric counters for 7 or 30 days, capped at the configured retention period. It reports the actual window used.
- `redaction_update` accepts a nonempty patch of `enabled`, `layers` (`secrets`, `rules`, `localModel`), `exemptLocalModels`, `failureMode` and `retentionDays`. Cherry asks the user to approve each write, even in automatic approval modes. After approval, Cherry merges the patch into the latest preference, preserves unrelated fields and returns the effective status. It rejects attempts to enable an unavailable local model.

ACP uses a separate session-scoped MCP lease, independent of browser automation. Cherry respects [runtime sharing](../architecture/2026-12-23-desktop-runtime-sharing.md) and withdraws access when the session ends. Each call checks component and session permissions. Tool results omit raw values, previews, rules, identifiers, provider names and internal errors. Managing individual exceptions, viewing originals, installing models and clearing history stay in the UI.

## Alternatives considered

- Page automation requires a visible window and gives the agent access to audit details.
- A generic settings writer would let a caller change unrelated preferences. A bounded patch also makes the approval request easier to inspect.

## Consequences

Pi can discover the tools through `tool_search`. ACP clients must register the session MCP server. Clients that share registrations across sessions need isolated processes when the lease is present. Channel-linked and sealed sessions cannot access these operations. Unattended calls cannot execute them.

Turning off protection or selecting `fail-open` can expose future requests. The approval card shows the patch. The local approval message records the user's decision separately from the result delivered to the client. Disabling the component revokes access even if the client cached its tool list.

## Verification

- AC1 — `builtinAgentCapabilities.test.ts` checks the App tool subset for Pi Durable and Claude Code. In Electron, an ordinary Pi agent found only the three redaction tools on App.
- AC2 — `connections.test.ts` covers HTTP and stdio registration, headless sessions and OpenClaw. `LocalAgentMcpBridgeService.test.ts` checks discovery, revocation and lease closure over loopback HTTP with browser control disabled.
- AC3 — `LocalAgentMcpBridgeService.test.ts` uses audit rows aged one and ten days. A 30-day query with seven-day retention counted only the recent row and returned no sample text.
- AC4 — `piApprovalFacts.test.ts`, `guardRules.test.ts` and `LocalAgentMcpBridgeService.test.ts` check mandatory approval, refusal, cancellation, Plan and unattended execution. In Electron, denying the ACP request kept redaction off and retention at 30 days.
- AC5 — `LocalAgentMcpBridgeService.test.ts` checks concurrent edits, malformed patches and the unavailable local model. In Electron, approving the ACP request enabled redaction with seven-day retention. Pi then changed retention to 30 days. The settings page reflected both writes.

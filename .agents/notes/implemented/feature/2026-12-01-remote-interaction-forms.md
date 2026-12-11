# Agent Note: Desktop-driven remote interaction forms

Status: implemented

English | [中文](2026-12-01-remote-interaction-forms.zh.md)

## Problem

Remote access reduced tool approvals to two buttons and questions to flat strings. Local runtimes already offered scoped permissions, native interview actions and typed MCP forms. Flattening the requests removed choices and changed the replies those runtimes received. Configuration approvals also used different digests in detail views and live summaries. The two sides are tracked in [CherryHQ/cherry-studio#26133](https://github.com/CherryHQ/cherry-studio/issues/26133) and [CherryHQ/cherry-studio-app#2057](https://github.com/CherryHQ/cherry-studio-app/issues/2057).

## Decision

Desktop advertises `agentInteractionFormsVersion: 1` and projects pending runtime requests into forms with read-only previews, typed fields and ordered actions. The runtime request owns the available choices and their meaning. The remote client renders the form and submits an action ID and field values. Desktop checks the interaction revision, execution and input digest, validates the action and values, then dispatches through the runtime approval path.

Live summaries, stored message cards and responses share one digest calculation. A pending configuration preview contributes to the digest alongside the original input. Large forms use the existing revision-bound content read. Desktop accepts legacy responses, attributes explicit denial reasons to the user and converts flat answers into native replies for requests that expect them.

## Alternatives considered

- Runtime-specific rendering and reply generation in Mobile would require a Mobile release for each new Desktop option and duplicate decision translation.
- Putting complete forms in events and checkpoints would put large commands, diffs and schemas on the replay path. Summaries advertise form availability and clients fetch details on demand.

## Consequences

Remote forms cover regular and Local Agent approvals, configuration changes, classic questions, native interviews and JSON Schema elicitation through LocalConnection, including Codex MCP requests. Runtime services retain authority over execution and settlement. Standalone window-scoped MCP dialogs and Computer Use use their existing paths.

## Verification

- AC1 — `packages/remote-protocol/tests/contracts.test.ts`: covers hello compatibility, inline and referenced forms, legacy requests and command identity.
- AC2 — `src/main/services/remoteAccess/__tests__/interactionProjection.test.ts`: covers the six form families, native decision mapping and invalid submissions.
- AC3 — `src/main/services/remoteAccess/__tests__/agent.test.ts`: covers digest parity, stale rejection, legacy replies, receipt replay and UTF-8 form reads for live and persisted cards.

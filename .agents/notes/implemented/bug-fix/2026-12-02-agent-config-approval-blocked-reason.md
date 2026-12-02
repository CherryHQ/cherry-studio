# Agent Note: Explain blocked Agent configuration approvals

Status: implemented

English | [中文](2026-12-02-agent-config-approval-blocked-reason.zh.md)

## Problem

When an Agent configuration preview could not be built, Deny still worked while Allow did nothing despite still showing its `Enter` badge. [Issue #26153](https://github.com/CherryHQ/cherry-studio/issues/26153) reported that symptom on Windows 11 with v2.2.5. The main process collapsed every preview failure into `{ ok: false }`, the card cached the result with `useSWRImmutable` and never retried, and the preview gate depended on the opt-in `requiresAgentConfigPreview` prop.

## Decision

Keep the approval card and classify preview failures with the six `AgentConfigPreviewFailureCode` values defined in the shared preview schema. [`src/shared/ai/agentConfigToolOutput.ts`](../../../../src/shared/ai/agentConfigToolOutput.ts)

The codes are `approval_unavailable`, `protected_builtin_agent`, `no_changes`, `forbidden_permission_mode`, `invalid_request`, and `preview_failed`.

Fetch the preview with a card-local effect and offer Retry for recoverable failures. While the preview is unavailable, disable Allow, link the localized loading status or blocked reason with `aria-describedby`, and hide the `Enter` badge. Remove `requiresAgentConfigPreview` so recognized configuration requests go through the preview gate in Agent Chat, Selection, and delegation.

## Alternatives considered

- Rejecting requests in Pi and Claude Code runtime preflight would couple the runtime gates to database-backed change planning, while persisted cards and IPC failures would still need handling in the card.
- Auto-approval and skipping preview validation would relax the requirement for a usable preview before approval.

## Consequences

Approval still requires a usable preview, and Deny remains available while the preview is blocked, subject to the usual submission guard. `preview_failed` is the only retryable code. The card presents IPC failures the same way and Retry fetches another preview without submitting a decision. A remount fetches a fresh preview even for the same approval ID, preventing reuse of stale cached results.

## Verification

- Regression — `agentConfigTools.integration.test.ts` passed 50 tests, `PermissionRequestComposer.test.tsx` passed 57, and `AgentChatSettingsPanel.test.tsx` passed 20. The suites cover preview failure classification and approval gating in the renderer.
- Regression — With only product sources reverted to `d8130a12` and the new tests kept, the composer suite had 14 failures and 43 passes. The main integration suite had 3 failures and 47 passes.

`pnpm typecheck:node`, `pnpm typecheck:web`, and `pnpm i18n:check` passed. The original Windows 11 report could not be reproduced.

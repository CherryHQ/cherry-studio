# Agent Note: Codex automatic approval in the permission menu

Status: implemented

English | [中文](2026-12-04-codex-auto-review.zh.md)

## Problem

Codex supports native automatic approval. Cherry Studio's conversation menu exposed workspace editing and full access, so users who wanted Codex to review approval requests had to configure the native reviewer separately.

## Decision

Expose Codex's native automatic reviewer through the shared agent permission menu. Like Cursor, the Codex adapter advertises its native option through the shared `auto` permission mode. Cherry Studio persists the selection through the existing agent settings flow, and Codex applies it on the next turn. Automatic review and explicit user review both use on-request approval and the existing workspace write policy.

The previous Auto Accept Edits setting follows Codex's configured reviewer. When restoring an old session, read the current configuration for its working directory because the resume response can still contain the previous turn's reviewer. Continue offering the workspace option to Codex versions that do not report reviewer support.

## Alternatives considered

- Use full access. That would remove the workspace write policy and the approval step.
- Implement a second reviewer in Cherry Studio. Codex already owns the approval contract and the decision for native tools.
- Reuse the saved Auto Accept Edits value for explicit user review. Existing configurations rely on that value inheriting the native reviewer.

## Consequences

The same menu and saved setting serve different native implementations. In Codex automatic review mode, an ordinary write outside the workspace can still be denied, and the reviewer may approve a specific request for extra access. Selecting automatic approval leaves the default writable roots and network policy in place.

## Verification

- AC1 — `permissionModeTool.test.tsx` and `localAgentLabels.test.ts` cover displaying the option, saving the shared mode, and retaining the existing permission menu behavior.
- AC2 — `packages/agent-runtime-codex/tests/session.test.ts` covers next-turn reviewer selection and reading the current reviewer when the same thread resumes.
- AC3 — Windows Electron with Codex 0.173.0 recorded an actual automatic approval. A separate default-permission control wrote inside the temporary workspace and received access denied outside it. Native resume runs switched reviewers while retaining the same writable workspace and network restriction.

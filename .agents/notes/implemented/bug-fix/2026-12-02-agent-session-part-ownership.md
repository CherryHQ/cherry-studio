# Agent Note: Enforce single-owner message part IDs in agent session replies

Status: implemented

English | [中文](2026-12-02-agent-session-part-ownership.zh.md)

## Problem

[Issue #26157](https://github.com/CherryHQ/cherry-studio/issues/26157) failed agent session persistence with `"Agent session message part IDs must be unique"` and misclassified that failure in the UI as a provider/request error. Three structural issues allowed the duplicate IDs and misclassification:

1. A single reply's parts were split across uncoordinated per-session stores (`replySources`, `pendingTools`, `extras`, and approval retirements) inside `RootMessageProjection`. Reused `toolCallId` values across steps/retries, duplicate `data-*` IDs, multi-group legacy merges, and cross-turn `pendingTools` lookups could emit the same `partId` twice in one reply.
2. Persistence APIs (`replaceAgentSessionMessagePartsTx`, `AgentSessionMessageService.replaceMessageParts`, and `AgentSessionMessageBackend`) accepted loose parallel `parts[]`, `partIds[]`, and `positions[]` arrays that could drift in length, order, or uniqueness without compile-time checks.
3. `PersistenceListener` serialized database/invariant errors without marking `errorSource: 'local'`, so downstream error classification treated them like model/provider stream failures when `streamStage === 'response-stream'`.

## Decision

Enforce single-owner part identity and persistence error classification across four boundaries:

1. **Shared contract types + opaque `MessagePartBody`**: Define branded identity types (`MessagePartId`, `AgentReplyId`, `NativeSourceId`, `ToolCallId`) and the structural `ReadonlyMessagePartBody` interface in [messagePartBody.ts](../../../../src/shared/data/types/messagePartBody.ts), backed at runtime by the opaque [MessagePartBody](../../../../src/main/data/services/MessagePartBody.ts) class (`ReadonlyMap<MessagePartId, PositionedMessagePart>`). Narrow `replaceAgentSessionMessagePartsTx` and `AgentSessionMessageService.replaceMessageParts` to accept a discriminated union (`{ body: MessagePartBody }` or `{ parts, partIds?: never; positions?: never }`), eliminating loose parallel arrays at compile time.
2. **Per-reply `ReplyLedger`**: Refactor [RootMessageProjection](../../../../src/main/ai/agentSession/RootMessageProjection.ts) into a thin session router over per-reply [ReplyLedger](../../../../src/main/ai/agentSession/ReplyLedger.ts) instances. Each ledger owns one authoritative `slots: Map<MessagePartId, PartSlot>` with mutually exclusive `PartOwner` (`source | pending-tool | extra`) and `MessagePartId`-scoped approval tracking.
3. **`LocalInvariantError`**: Introduce [LocalInvariantError](../../../../src/main/data/services/LocalInvariantError.ts) with `errorSource = 'local' as const` and redaction-safe formatting (`in session "...", message "...", part "..."`) so session IDs remain inspectable after log redaction.
4. **Local persistence error boundary**: Tag serialized persistence errors in [PersistenceListener](../../../../src/main/ai/streamManager/listeners/PersistenceListener.ts) with `errorSource: 'local' as const` before passing them to `toExecutionFailure` and `onPersistFailed`.

## Alternatives considered

Keeping loose parallel `parts[]` / `partIds[]` / `positions[]` arrays with point deduplication patches in `RootMessageProjection` (as attempted in [PR #26165](https://github.com/CherryHQ/cherry-studio/pull/26165)). That approach was not chosen because uncoordinated per-session maps still left gaps on multi-group legacy merges and cross-message `pendingTools` lookups, and could not prevent future parallel-array drift at compile time.

## Consequences

- Callers supplying explicit part IDs or positions to persistence must construct a `MessagePartBody`; duplicate keys during recovery or reconciliation must explicitly choose a `DuplicatePartIdPolicy` (`'error' | 'keep-first' | 'keep-last'`).
- Existing `RootMessageProjection` consumers read `partBody(messageId)` instead of `partPlacement`.

## Verification

- Regression — `pnpm test:main` (`MessagePartBody.test.ts`, `agentSessionMessageTree.test.ts`, `AgentSessionMessageService.test.ts`, `RootMessageProjection.test.ts`, `AgentSessionRuntimeService.projection.test.ts`, `ChildThreadProjection.test.ts`, `transcriptReplay.test.ts`, `AiStreamManager.test.ts`: 8 files, 490/490 passed) verifies compile-time `@ts-expect-error` assertions on loose arrays, `LocalInvariantError` emission on duplicate keys, reused `toolCallId` and multi-group legacy merges, cross-turn pending-tool isolation, and `replaceMessageParts` `MessagePartBody` persistence.
- Regression — `pnpm test:renderer src/renderer/utils/__tests__/errorClassifier.test.ts` (1 file, 184/184 passed) verifies `errorSource: 'local'` prevents part-ID invariant failures during `response-stream` from being misclassified as provider errors.
- Static checks — `pnpm exec tsrs --noEmit -p tsconfig.node.json --composite false` and `tsconfig.web.json` (0 errors), plus `oxfmt`, `oxlint --deny-warnings`, and `eslint` on all modified/created files (0 errors, 0 warnings).

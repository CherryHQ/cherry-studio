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

1. **Domain-neutral base containers vs. module-owned identities**: Keep generic `MessagePartId`, `ReadonlyMessagePartBody`, and [MessagePartBody](../../../../src/main/utils/MessagePartBody.ts) plus generic `LocalInvariantError` (`errorSource = 'local' as const` and redaction-safe formatting) in `src/main/utils/`, while keeping Agent Session projection IDs (`AgentReplyId`, `NativeSourceId`, `ToolCallId`) in [ReplyLedger](../../../../src/main/ai/agentSession/ReplyLedger.ts) and `AgentSessionPartInvariantError` in [agentSessionMessageTree](../../../../src/main/data/services/agentSessionMessageTree.ts). Narrow `replaceAgentSessionMessagePartsTx`, `AgentSessionMessageService.replaceMessageParts`, and `SaveAgentSessionMessageParams` via discriminated unions (`partBody` + `data: { parts?: never }` vs. parallel `{ message: { data: { parts } } }`), eliminating parallel-array re-zipping on terminal saves in [AgentSessionMessageBackend](../../../../src/main/ai/agentSession/persistence/AgentSessionMessageBackend.ts) and `AgentSessionRuntimeService.saveReply`.
2. **Per-reply `ReplyLedger`**: Refactor [RootMessageProjection](../../../../src/main/ai/agentSession/RootMessageProjection.ts) into a thin session router over per-reply [ReplyLedger](../../../../src/main/ai/agentSession/ReplyLedger.ts) instances with O(1) `committed(messageId, parts)` lookup. Each ledger owns one authoritative `slots: Map<MessagePartId, PartSlot>` with mutually exclusive `PartOwner` (`source | pending-tool | extra`), independent `pendingApprovals: Map<string, PendingApprovalEntry>` keyed by `approvalId` so snapshot handoffs, live-edit handoffs, and source retractions preserve unanswered approval cards, duplicate-free `sourceOrder` on `mergeSources()`, and sparse `(MessagePartId | null)[]` native slot arrays so checkpoint restore preserves native `event.part` indices across overlapping checkpoints.
3. **Part-scoped tool output archive**: Add `part_id` (`DEFAULT ''`) to `agent_session_tool_output` and key its primary key on `(message_id, tool_call_id, part_id)` via Drizzle migration `0045` (`agentSessionMessage.ts`), updating write, hydration, and RPC/range readers to match `partId` first and fall back to legacy `part_id = ''` rows when two tool calls in the same reply share `toolCallId`.
4. **Local persistence error boundary**: Tag serialized persistence errors once in [PersistenceListener](../../../../src/main/ai/streamManager/listeners/PersistenceListener.ts) with `errorSource: 'local' as const` and type `reply-delivery-failed` / `report-delivery-failure` payloads in `agentSessionRuntimeState.ts` as `SerializedError` so Work failure broadcasts preserve `errorSource: 'local'` without re-serializing plain objects through `serializeError`.

## Alternatives considered

Keeping loose parallel `parts[]` / `partIds[]` / `positions[]` arrays with point deduplication patches in `RootMessageProjection` (as attempted in [PR #26165](https://github.com/CherryHQ/cherry-studio/pull/26165)). That approach was not chosen because uncoordinated per-session maps still left gaps on multi-group legacy merges and cross-message `pendingTools` lookups, and could not prevent future parallel-array drift at compile time.

## Consequences

- Callers supplying explicit part IDs or positions to persistence must construct a `MessagePartBody`; duplicate keys during recovery or reconciliation must explicitly choose a `DuplicatePartIdPolicy` (`'reject' | 'keep-first'`).
- Existing `RootMessageProjection` consumers read `partBody(messageId)` instead of `partPlacement`.

## Verification

- Migrations — `pnpm db:migrations:check` and `pnpm db:migrations:generate` pass with zero pending diff; `agentSessionMessagePartMigration.test.ts` (4 tests) verifies populated migration `0045` table rebuild retains legacy `part_id = ''` tool outputs and allows distinct `(message_id, tool_call_id, part_id)` rows.
- Regression — `pnpm test:main` (`MessagePartBody.test.ts`, `agentSessionMessageTree.test.ts`, `AgentSessionMessageService.test.ts`, `agentSessionMessagePartMigration.test.ts`, `RootMessageProjection.test.ts`, `agentSessionRuntimeState.test.ts`, `AgentSessionRuntimeService.projection.test.ts`, `AgentSessionRuntimeService.test.ts`, `AgentSessionMessageBackend.test.ts`, `ChildThreadProjection.test.ts`, `AgentSessionArchivePersistence.integration.test.ts`, `PersistenceListener.test.ts`, `AiStreamManager.test.ts`: 13 files, 783/783 passed) verifies `@ts-expect-error` compile-time rejection on loose arrays/duplicate tracks, `AgentSessionPartInvariantError` emission, unanswered approval survival across snapshot/live-edit handoffs and source retraction, reused `toolCallId` archival & reopening by `partId` with legacy `part_id = ''` fallback, coexisting/overlapping checkpoint restores, and `errorSource: 'local'` preservation from `PersistenceListener` through Work failure broadcasts.
- Static checks — `pnpm typecheck:node` and `tsconfig.web.json` (0 errors), `oxfmt` / `oxlint --deny-warnings` / `eslint` on all changed files (0 errors, 0 warnings), and `pnpm docs:check`.

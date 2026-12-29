# Agent Note: Cross-session attention inbox and incremental catalog sync

Status: implemented

English | [中文](2026-12-28-remote-attention-catalog-sync.zh.md)

## Problem

Remote clients could only list pending tool approvals for one subscribed Session at a time via `agent.interactions.list`, and `sessionSchema` exposed no `pendingInteractionCount`. Discovering blocked approvals or Desktop-side Agent and Session changes forced clients to poll every Session individually, risking N+1 SQLite scans and unnecessary journal allocations on Desktop.

## Decision

Add cross-session attention discovery and incremental catalog sync as a strictly pull-based v1 extension under the existing Agent grant without adding a new `connection.hello` capability flag. Older hosts return JSON-RPC `METHOD_NOT_FOUND` for the new methods, and `sessionSchema.pendingInteractionCount` is optional. Because v1 `agentNotificationSchema` is a closed union (`agent.events` and `resetRequired`), hosts emit zero unsolicited catalog or attention notifications in v1; connection-wide push (`agent.catalog.changed`) is deferred to protocol v2 (#26918).

Add modular protocol definitions in `packages/remote-protocol/src/agent/attention.ts` and optional `sessionSchema.pendingInteractionCount` in `packages/remote-protocol/src/agent/resources.ts`:

- `agent.attention.list` returns `catalogEpoch`, `catalogRevision`, `attentionRevision`, a byte-budgeted page of discriminated `attentionItemSchema` items (pending `interaction` entries carrying compact `interactionSummarySchema` snapshots followed by active foreground `execution` entries carrying the live stream's attempt-unique `runId` and foreground-only `awaiting-approval` state), and a page-one `summary` (`pendingInteractionCount`, `activeExecutionCount`). Clients can answer unsubscribed pending approvals directly through `agent.interactions.respond` or cancel discovered Desktop-started executions via `agent.executions.cancel` using the exact execution ID without subscribing or allocating session journals during listing.
- `agent.catalog.sync` answers incremental change checks from an in-memory `RemoteCatalogTracker` bounded to a 256-entry ring buffer and 256 `changedSessionIds`, paired with a bounded `attentionRevision`-invalidated attention-count cache. Unchanged revisions (and non-attention catalog changes) return cached counts without rescanning SQLite, the live approval registry, or active streams; missing or mismatched `catalogEpoch`, invalid `sinceRevision`, or history/ID overflow returns `truncated: true` so clients perform a full refresh.

Keep Main-process owner services authoritative with zero database migrations:

- `AgentSessionMessageService.listPendingApprovalParts` and batch `listPendingApprovalIdsBySessionIds` query the existing `agent_session_message_part_approval_requested_idx` partial index while enforcing all four eligibility predicates (`type = 'conversation'`, non-deleted Session, non-null `agentId`, and non-deleted Agent).
- `ToolApprovalRegistry.listPending` exposes live approvals with `requestedAt` and `providerMetadata` while excluding desktop-only `'application'`-presentation prompts. `'message'`-presentation approvals present in both live memory and SQLite are deduplicated by `approvalId` so each appears and counts once.
- `sessionSyncBridge.ts` subscribes to `AgentSessionService`, `AgentService`, `PinService`, `ToolApprovalRegistry`, and `AiStreamManager.onTopicActivityChanged` to advance `RemoteCatalogTracker` (including Agent and Session pin/unpin/reorder mutations) and refresh `pendingInteractionCount` on subscribed journals without bumping `historyRevision`. Both attention RPC handlers stay synchronous so grant revocation cannot race with reads.

## Alternatives considered

- Adding a flat per-feature `connection.hello` capability flag was rejected to prevent hello flag sprawl (following [Remote Task API](2026-11-12-remote-task-api.md)), since new methods and opt-in subscriptions degrade via JSON-RPC `METHOD_NOT_FOUND` on older hosts and `pendingInteractionCount` degrades via optional field presence.
- Polling `listPersistedInteractions(sessionId)` across every Session was rejected because it causes N+1 SQLite scans when `agent_session_message_part_approval_requested_idx` already answers cross-session queries in O(pending approvals).
- Adding a new unsolicited notification to v1 `agentNotificationSchema` was rejected because v1 clients validate a closed notification union and would break on unknown methods; `RemoteCatalogTracker` is structured so protocol v2 (#26918) can emit push notifications from the same state machine.
- Allocating `RemoteAgentHub` session journals during `agent.attention.list` was rejected because listing across many Sessions would exhaust `MAX_JOURNALS`; read-only `peekJournal` avoids allocation.

## Verification

- AC1 — `packages/remote-protocol/src/agent/attention.ts`, `packages/remote-protocol/src/agent/resources.ts`, `packages/remote-protocol/src/agent/methods.ts`, `packages/remote-protocol/src/agent.ts`, `packages/remote-protocol/tests/attention.test.ts`, and `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` expose optional `pendingInteractionCount`, validate `agent.attention.list` and `agent.catalog.sync` without adding a new `connection.hello` flag, emit zero unsolicited notifications, and preserve legacy v1 payload compatibility.
- AC2 — `src/main/services/remoteAccess/agentAttentionQueries.ts`, `src/main/services/remoteAccess/agentAttentionHandlers.ts`, `src/main/services/remoteAccess/agentHandlers.ts`, `src/main/services/remoteAccess/agentJournal.ts`, `src/main/ai/streamManager/AiStreamManager.ts`, `src/main/ai/streamManager/api/startAgentSessionRun.ts`, and `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` list unsubscribed approvals and active foreground executions via read-only `peekJournal`, expose attempt-unique cancelable `runId` identities consistent with `agent.executions.cancel`, derive foreground `awaiting-approval` solely from the foreground execution's pending approvals, support direct `agent.interactions.respond` without journal allocation, and enforce `agentId`/`kinds` filters and page-one `summary` rules.
- AC3 — `src/main/data/services/AgentSessionMessageService.ts`, `src/main/data/services/AgentSessionService.ts`, and `src/main/data/services/__tests__/AgentSessionMessageService.test.ts` query `listPendingApprovalParts` and batch `listPendingApprovalIdsBySessionIds` through `agent_session_message_part_approval_requested_idx` (verified by `EXPLAIN QUERY PLAN`) while enforcing conversation, non-deleted Session, non-null `agentId`, and non-deleted Agent predicates.
- AC4 — `src/main/ai/toolApproval/ToolApprovalRegistry.ts`, `src/main/ai/toolApproval/__tests__/ToolApprovalRegistry.test.ts`, `src/main/services/remoteAccess/agentAttentionQueries.ts`, `src/main/services/remoteAccess/agentQueries.ts`, and `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` deduplicate `'message'`-presentation approvals across memory and SQLite, exclude `'application'` approvals, and update `pendingInteractionCount` without bumping `historyRevision`.
- AC5 — `src/main/services/remoteAccess/RemoteCatalogTracker.ts`, `src/main/services/remoteAccess/sessionSyncBridge.ts`, `src/main/ai/streamManager/AiStreamManager.ts`, `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`, `src/main/data/services/AgentService.ts`, `src/main/data/services/AgentSessionService.ts`, `src/main/data/services/PinService.ts`, `src/main/data/services/__tests__/PinService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` track `agents`, `sessions`, and `attention` revisions (including pin membership/order mutations) in a bounded 256-entry ring buffer with cached O(1) unchanged syncs and `truncated: true` fallback on overflow or epoch mismatch.
- AC6 — `src/main/services/remoteAccess/agentAttentionHandlers.ts`, `src/main/services/remoteAccess/agentHandlerContext.ts`, and `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` keep attention handlers synchronous and reject revoked devices with `GRANT_REVOKED`.

## Consequences

Remote clients on v1 must poll `agent.catalog.sync` to discover background changes until protocol v2 (#26918) adds push notifications, and handle JSON-RPC `METHOD_NOT_FOUND` when talking to older hosts. Because `RemoteCatalogTracker` is in-memory and bounded to 256 entries, a Desktop restart changes `catalogEpoch` and burst activity beyond 256 revisions sets `truncated: true`, prompting clients to perform a full catalog refresh. Mobile consumes `@cherrystudio/remote-protocol`, so its adoption must follow the minor protocol package release.

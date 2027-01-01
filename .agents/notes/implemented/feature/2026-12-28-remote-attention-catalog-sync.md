# Agent Note: Cross-session attention inbox and incremental catalog sync

Status: implemented

English | [中文](2026-12-28-remote-attention-catalog-sync.zh.md)

## Problem

Remote clients previously discovered pending tool approvals only one subscribed Session at a time through `agent.interactions.list`, and `sessionSchema` exposed no `pendingInteractionCount`. Learning whether any Session had a blocked approval, an active foreground execution, or Desktop-side Agent, Session, or pin changes required polling every Session individually, causing N+1 SQLite scans and unnecessary `RemoteAgentHub` journal allocations on Desktop.

## Bounded context and domain model

This feature spans four Main-process bounded contexts without adding database tables or migrations:

- **Attention Inbox (Remote Access projection)** — A read-only, cross-session snapshot served by `agent.attention.list`. Its items are a discriminated union of pending `interaction` summaries (compact `interactionSummarySchema` without inline form or input payloads) and active foreground `execution` records, ordered deterministically (interactions by descending `requestedAt`, then `sessionId`, then `interactionId`; executions by descending `updatedAt`, then `sessionId`) and bounded by the 62,279-byte item page budget (`PAGE_ITEM_BYTES`).
- **Catalog Revision Log (`RemoteCatalogTracker`)** — A bounded, in-memory circular buffer (256 revisions, 256 `changedSessionIds`, and a 256-entry `attentionRevision`-invalidated count cache) keyed by a per-process `catalogEpoch`. It tracks monotonic `catalogRevision` and `attentionRevision` watermarks across three catalog domains: `agents`, `sessions`, and `attention`.
- **Foreground Execution Identity (`AiStreamManager`)** — Each live foreground `ActiveStream` (`agent-session:<sessionId>`, excluding `/context/` subagent streams) owns an attempt-unique UUID `runId` (caller-reserved for remote runs via `startAgentSessionRun`, freshly generated for Desktop runs and chained `startRuntimeTurn` follow-ups) and foreground-only `awaitingApproval` state derived from `pendingApprovalToolCallIds`.
- **Approval & Catalog Authority (Data Services & `ToolApprovalRegistry`)** — `AgentSessionMessageService` owns persisted `approval-requested` parts indexed by `agent_session_message_part_approval_requested_idx`; `ToolApprovalRegistry` owns live in-memory pending approvals (`stream`, `message`, and desktop-only `application` presentations) with `requestedAt` and `providerMetadata`; `AgentService`, `AgentSessionService`, and `PinService` own durable Agent, Session, and pin mutations.

## Ownership and boundaries

| Owner | Writes | Consumers |
| --- | --- | --- |
| `@cherrystudio/remote-protocol` (`packages/remote-protocol/src/agent/attention.ts`, `resources.ts`, `methods.ts`) | Additive v1 RPC schemas (`agent.attention.list`, `agent.catalog.sync`) and optional `sessionSchema.pendingInteractionCount` | Main remote handlers, mobile clients, protocol contract tests |
| `AiStreamManager` (`src/main/ai/streamManager/AiStreamManager.ts`) | Attempt-unique `ActiveStream.runId`, foreground `awaitingApproval`, `onTopicActivityChanged`, and per-attempt listener isolation across `startRuntimeTurn` | `agentAttentionQueries`, `agentJournal`, `agentHandlers`, `sessionSyncBridge` |
| `ToolApprovalRegistry` (`src/main/ai/toolApproval/ToolApprovalRegistry.ts`) | Live pending approvals (`requestedAt`, `providerMetadata`) and `onSessionChanged` / `onAborted` / `onAutoResolved` events | `agentAttentionQueries`, `agentQueries`, `agentHandlers`, `sessionSyncBridge` |
| `AgentSessionMessageService`, `AgentSessionService`, `AgentService`, `PinService` | Persisted approval queries (`listPendingApprovalParts`, `listPendingApprovalIdsBySessionIds`), session eligibility batch lookup, and owner mutation events (including message deletion, delivery session creation, offline `setLocalModel`, and pin mutations) | `agentAttentionQueries`, `agentQueries`, `sessionSyncBridge` |
| `RemoteAccess` (`sessionSyncBridge.ts`, `RemoteCatalogTracker.ts`, `agentAttentionQueries.ts`, `agentAttentionHandlers.ts`, `agentJournal.ts`, `agentHandlers.ts`) | Synchronous RPC reads, read-only journal peeks, journal execution-generation handoff, and bounded revision tracking | Paired devices holding the existing `agent` capability grant |

## Invariants

1. **Additive v1 wire compatibility** — No new `connection.hello` capability flag is added, `sessionSchema.pendingInteractionCount` is optional, and v1 hosts emit zero unsolicited catalog or attention notifications so existing clients validating the closed v1 `agentNotificationSchema` union stay compatible.
2. **Zero journal allocation during discovery** — `agent.attention.list`, `agent.catalog.sync`, `agent.sessions.list`, `agent.sessions.get`, and direct unsubscribed `agent.interactions.respond` never allocate `SessionJournal` instances (using `hub.peekJournal` and `AiStreamManager.getActiveStreamRunId`), preventing `MAX_JOURNALS` exhaustion across large Session catalogs.
3. **Attempt-unique execution identity across chained turns** — `AiStreamManager.getActiveStreamRunId` is the single authority for live foreground `executionId`. `startRuntimeTurn` never carries per-attempt `remote:*` listeners into a successor stream, `SessionJournal.onTerminal` finalizes Turn A even when `isTopicDone === false` during queued follow-up chaining, `SessionJournal.poll` retires any stale listener whose `executionId` disagrees with `getActiveStreamRunId`, and `agent.executions.cancel` validates `expectedExecutionId` against the authoritative live `runId` inside `abortAndDrain`'s dispatch lock.
4. **Eligibility, deduplication, and foreground isolation** — Persisted and live attention items enforce all four eligibility predicates (`type = 'conversation'`, non-deleted Session, non-null `agentId`, non-deleted Agent), exclude desktop-only `'application'` approvals, deduplicate `'message'`-presentation approvals across memory and SQLite by `approvalId`, and derive execution `awaiting-approval` solely from the foreground stream's own pending approvals rather than subagent/background cards.
5. **Non-journal registry approvals remain answerable across foreground turn transitions** — Registry-only pending approvals not owned by a journal's `execution.approvals` (including unsubscribed and subagent stream approvals) use stable `pending:<approvalId>` execution identity in both `agent.attention.list` and `interactionsOf`, so foreground turn completion or chaining cannot cause spurious `CONFLICT` on `agent.interactions.respond`.
6. **Cache consistency and bounded byte-budgeted reads** — Every Agent, Session, pin, message, offline `setLocalModel`, delivery session creation, approval, and foreground stream mutation advances `RemoteCatalogTracker` and invalidates cached attention counts whenever `attention` is affected. Unchanged and non-attention `agent.catalog.sync` polls serve cached counts in O(1) without rescanning SQLite, memory, or streams, while `agent.attention.list` enforces `PAGE_ITEM_BYTES` via `pageOf` and keeps both attention RPC handlers synchronous to avoid grant-revocation TOCTOU races.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Start["Desktop or Remote Turn A (runId A)"] --> Discover["agent.attention.list / agent.catalog.sync"]
  Discover --> Sub{"Journal attached?"}
  Sub -->|No| Direct["Direct respond or cancel(A) via authoritative owner"]
  Sub -->|Yes| Bound["RemoteAgentListener bound to runId A"]
  Bound --> Chain["Turn A ends (isTopicDone=false) -> startRuntimeTurn opens Turn B (runId B)"]
  Chain --> Retire["onTerminal finalizes A; remote:* excluded from carriedListeners"]
  Retire --> Rebind["onTopicActivityChanged(active=true) -> peekJournal.poll() binds runId B"]
  Rebind --> RejectA["cancel(A) rejected with CONFLICT inside dispatch lock; B stays active"]
  Discover -->|Epoch mismatch or >256 revisions| Truncated["catalog.sync returns truncated=true -> client full refresh"]
  Discover -->|Grant revoked| Revoked["Synchronous handler rejects with GRANT_REVOKED"]
```

- **Host restart or burst overflow** — Restarting Desktop mints a new `catalogEpoch`; more than 256 catalog revisions or more than 256 distinct `changedSessionIds` exceeds the ring buffer. In both cases `agent.catalog.sync` returns `changed: true, truncated: true` (omitting `changedSessionIds`) so clients execute a full catalog refresh.
- **Stale listener fallback** — If a live stream is replaced without delivering the predecessor's terminal callback, `agent.attention.list` still reports `active.executionId` directly, `agent.executions.cancel` rejects the stale ID inside the dispatch lock, and the next `journal.poll()` retires the superseded listener via `abandonExecution` before attaching to the new `runId`.
- **Grant revocation** — Both `agent.attention.list` and `agent.catalog.sync` execute synchronously under `registerHandlerMap` immediately after `access.requireAgent()`, eliminating async revocation windows.

## Falsifiable assumptions and revisit conditions

- Pull-based `agent.catalog.sync` polling is assumed to satisfy v1 mobile latency and battery targets until protocol v2 (#26918) introduces push notifications (`agent.catalog.changed`). If mobile UX requires sub-second cross-session push before v2 ships, or if v1 clients adopt extensible notification envelopes, revisit the pull-only v1 transport boundary.
- The 256-entry ring buffer and 256-ID delta cap assume normal interactive Desktop cadence between client sync polls. If automated multi-agent workloads routinely trigger `truncated: true` on consecutive polls, increase or coalesce per-session ring entries.
- `SessionJournal` assumes foreground Agent sessions are always single-model so every terminal callback (`onDone`/`onPaused`/`onError`, including `isTopicDone: false` chaining) terminates the listener's execution attempt. If Agent sessions ever support multi-model parallel executions on one topic, execution lifecycle must become keyed per `(runId, modelId)`.

## Alternatives considered

- Adding a flat per-feature `connection.hello` capability flag was rejected to prevent hello flag sprawl (following [Remote Task API](2026-11-12-remote-task-api.md)), since new methods degrade via JSON-RPC `METHOD_NOT_FOUND` on older hosts and `pendingInteractionCount` degrades via optional field presence.
- Polling `listPersistedInteractions(sessionId)` across every Session was rejected because it causes N+1 SQLite scans when `agent_session_message_part_approval_requested_idx` already answers cross-session queries in O(pending approvals).
- Adding an unsolicited notification to v1 `agentNotificationSchema` was rejected because v1 clients validate a closed notification union and reject unknown methods; `RemoteCatalogTracker` is structured so protocol v2 (#26918) can drive push notifications from the same state machine.
- Allocating `RemoteAgentHub` session journals during `agent.attention.list` or `agent.sessions.list` was rejected because enumerating many Sessions would exhaust `MAX_JOURNALS`; read-only `peekJournal` and `AiStreamManager.getActiveStreamRunId` avoid allocation.
- Retaining `RemoteAgentListener` across chained `startRuntimeTurn` calls was rejected because it binds successor execution B to predecessor execution ID A, letting a stale `agent.executions.cancel(A)` abort B in violation of attempt-unique execution identity.

## Decision

Ship cross-session attention discovery and incremental catalog sync as an additive, strictly pull-based v1 extension under the existing `agent` grant with zero database migrations:

- Add `packages/remote-protocol/src/agent/attention.ts` and optional `sessionSchema.pendingInteractionCount` in `packages/remote-protocol/src/agent/resources.ts`, exporting `agent.attention.list` and `agent.catalog.sync` through `agentMethods`.
- Serve `agent.attention.list` and `agent.catalog.sync` synchronously from `agentAttentionHandlers.ts` and `agentAttentionQueries.ts`, backed by `RemoteCatalogTracker` (256-entry ring buffer, 256-ID cap, `attentionRevision`-invalidated summary cache) and `pageOf` byte-budget enforcement.
- Keep Main-process owners authoritative: `AgentSessionMessageService` queries `agent_session_message_part_approval_requested_idx` for cross-session and batched per-session pending approvals and notifies on message deletion and delivery session creation; `AgentSessionService` provides batched eligible metadata lookup and notifies on offline `setLocalModel`; `ToolApprovalRegistry` exposes non-`application` pending approvals with `requestedAt` and `providerMetadata`; `PinService` emits typed pin membership and ordering events; `AiStreamManager` exposes attempt-unique `runId`, foreground `awaitingApproval`, and `onTopicActivityChanged` while excluding `remote:*` listeners from `startRuntimeTurn` carry-over.
- Wire all owner events in `sessionSyncBridge.ts` to advance `RemoteCatalogTracker`, rebind already-open journals on new foreground stream activity via `peekJournal(sessionId)?.poll()`, and refresh subscribed journals' `pendingInteractionCount` without bumping `historyRevision`.

## Consequences

Remote clients on v1 must poll `agent.catalog.sync` to discover background changes until protocol v2 (#26918) adds push notifications, and handle JSON-RPC `METHOD_NOT_FOUND` against older hosts. Because `RemoteCatalogTracker` is in-memory and bounded to 256 entries, Desktop restarts rotate `catalogEpoch` and burst activity beyond 256 revisions sets `truncated: true`, prompting full catalog refreshes. Mobile consumes `@cherrystudio/remote-protocol`, so mobile adoption follows the minor protocol package release.

## Verification

- AC1 — `packages/remote-protocol/tests/attention.test.ts` and `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` validate `agent.attention.list`, `agent.catalog.sync`, optional `pendingInteractionCount`, zero new `connection.hello` flags, zero unsolicited notifications, and strict `@cherrystudio/remote-protocol-v0` checkpoint/event backward compatibility.
- AC2 — `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` and `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` verify read-only `peekJournal` listing, zero journal allocation on busy `agent.sessions.list`, attempt-unique `runId` discovery and `agent.executions.cancel` across initial, replacement, and chained queued follow-up turns (`isTopicDone: false` -> `startRuntimeTurn`, proving `cancel(A)` rejects with `CONFLICT` while B stays active), foreground-only `awaiting-approval`, direct unsubscribed and subagent `agent.interactions.respond`, `agentId`/`kinds` filtering, page-one `summary` rules, and multibyte UTF-8 pagination byte-budget shortening within `remoteLimits.recordBytes`.
- AC3 — `src/main/data/services/__tests__/AgentSessionMessageService.test.ts` verifies `listPendingApprovalParts` and batch `listPendingApprovalIdsBySessionIds` use `agent_session_message_part_approval_requested_idx` (via `EXPLAIN QUERY PLAN`) and enforce conversation, non-deleted Session, non-null `agentId`, and non-deleted Agent predicates.
- AC4 — `src/main/ai/toolApproval/__tests__/ToolApprovalRegistry.test.ts` and `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` verify `'message'`-presentation deduplication across memory and SQLite, `'application'` exclusion, and `pendingInteractionCount` updates without bumping `historyRevision`.
- AC5 — `src/main/services/remoteAccess/__tests__/agentAttention.test.ts`, `src/main/data/services/__tests__/PinService.test.ts`, and `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` verify `agents`/`sessions`/`attention` revision tracking across Agent, Session, pin, message deletion, `createSessionWithDelivery`, offline `setLocalModel`, approval, and stream mutations, cached O(1) unchanged syncs without owner rescans, and `truncated: true` fallback on overflow or epoch mismatch.
- AC6 — `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` verifies synchronous attention handlers reject revoked devices with `GRANT_REVOKED`.

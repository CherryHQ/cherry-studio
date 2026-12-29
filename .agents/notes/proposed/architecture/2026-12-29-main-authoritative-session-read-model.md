# Agent Note: Main-authoritative conversation revision read model

Status: proposed

English | [中文](2026-12-29-main-authoritative-session-read-model.zh.md)

## Problem

Open an Agent session tab, switch away so React 19 `<KeepAliveActivity mode="hidden">` suspends it, start or continue a turn in the background (or switch to a recovered secondary context `:ctx:<ctxId>`), and switch back. Today, the renderer displays a view stitched together from three uncoordinated caches with no shared version space: `DataApi` / SWR history pages, `SharedCache` stream status and stream-topic routing keys, and `MessageProjectionService` (`ai.projection.*`) live parts.

Because those three planes advance independently and use edge-triggered invalidations without a durable version cursor, hiding a tab can miss membership notifications within SWR's `dedupingInterval`, a secondary context's `streamTopicId !== sessionTopicId` lets stale `SharedCache` status veto live `ProjectionRowLayout` updates, and every turn completion triggers renderer-side reconciliation (`useHistoryRowUpdates`, `readAppendedPages`, `useHistoryReplies`, `mergeLiveReplies`) to reconstruct Main's persisted state. This also blocks headless Agent Runtime operation because state handoff and context routing still depend on renderer hooks.

Conversation transcripts must have a single Main-authoritative, entity-addressed revision read model that stays linearizable across `<Activity>` suspend/resume, secondary contexts, multi-window views, and headless execution—while preserving every existing fine-grained resource optimization (`deferToolOutputs: true`, on-demand `ToolResultService` reads, stateless `loadOlder` pagination, and O(1) `LivePartPatch` rendering).

## Current behavior and evidence

Phase 0 code audit of the current producer and consumer surface across `src/main/` and `src/renderer/` established the exact coupling footprint:

| Surface | Current implementation | Structural defect |
| --- | --- | --- |
| Durable Agent writes | All direct `sessionMessagesTable` writes live inside `src/main/data/services/AgentSessionMessageService.ts` (13 `notifyDataApiDataChange` sites), plus `AgentChatContextProvider.ts` (`notifyReservedMessages`), `AiUsageRecordService.ts` (usage backfill), and `AgentSessionService.ts` (`notifyPurged`). | Emits untyped neutral `membership` / `projection` pulses without versions. Three sites already drift (`saveSessionCost` and `updateSessionMessage` omit `entityIds`; `createSessionWithDelivery` omits `routeParams.sessionId`). |
| Durable Home writes | `src/main/data/services/MessageService.ts` (8 sites), `TopicService.ts` (`setActiveNode`, `notifyPurged`), and `AiUsageRecordService.ts`. | Same neutral invalidation model, forcing SWR infinite page revalidation (`#24827` measured 9.5 GB allocated across 6 rounds of full-page re-reads). |
| Stream status & routing cache | Single writers in Main: `ChatStreamLifecycle.ts` (`topic.stream.statuses.<topicId>`), `AgentSessionRuntimeService.ts` (`agent.session.stream_topic.<sessionId>` and `AGENT_SESSION_TURN_ORIGIN_CACHE_KEY`). | Breaks canonical addressing (`sessionId` vs `:ctx:<ctxId>`). Active transcripts subscribe per-message to `turnOrigin` and let stale `SharedCache` status veto live projections. |
| Live overlay projection | `MessageProjection.ts` / `TopicMessageProjection.ts` → `ai.projection.*` → `MessageProjectionService.ts`. | Covers only the active turn overlay, not saved history; flushes coalesced `LivePartPatch` frames every 80 ms. `MessageProjectionService` also listens to `dataApiService.onDataChanged` separately to invalidate `ToolResultService`. |
| Renderer reconciliation | `useAgentSessionParts.ts`, `useTopicMessages.ts`, `useHistoryRowUpdates.ts`, `useHistoryReplies.ts`, `useAgentChatRuntimeState.ts`, `useChatRuntimeState.ts`. | Reconstructs Main state inside fixed-size SWR `SessionPage[]` arrays via `readAppendedPages`, `keepHistoryPageLayout`, `pageReads` serialization tickets, `WeakRef` handoffs, and `mergeLiveReplies(..., 'omit')`. Also leaks `streamTopicId` into `ai.stream.abort` and `ai.tool.respond_approval`. |
| Remote access (`#26918`) | `src/main/services/remoteAccess/agentJournal.ts`. | Maintains a separate turn-scoped journal because no shared Main canonical session change feed covers both active turns and out-of-turn updates (async subagent approvals and task cards). |

Investigation of PR `#30838` (tactical renderer fixes, closed unmerged in favor of this root-cause architecture), `#24827`, `#26918`, and `#17144` confirms that renderer-side patching cannot eliminate cross-channel torn reads or entity-addressing drift.

### Decision reconciliation with existing Agent Notes

- **[Message-list subscriptions](../../implemented/architecture/2026-11-09-message-list-subscriptions.md) (partial replacement):** Retains independent `agent_session_message_part` storage, parallel Home `partIds`, `ProjectionRowLayout`, per-part `onDone` persistence, and AC1–AC20 guarantees. Its Section 4–5 renderer history handoff (`useHistoryReplies` + SWR history hooks) is superseded by `SessionViewService` and `SessionViewStore` once each surface cuts over.
- **[Tool-result projection boundaries](../../implemented/architecture/2026-11-09-tool-result-projection-boundaries.md) (retained):** Retains `deferToolOutputs: true`, `AcceptedToolResults`, latest-output overwrite, and bounded on-demand `ToolResultService` (`ai.tool.get_result`) reads. Only the invalidation carrier shifts from `dataApiService.onDataChanged` to `delta.invalidatedToolResults`.
- **[Agent session timeline and context transfer](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md) (retained):** Retains Agent run/timeline placement, source identity, and secondary-context ownership. Secondary context routing (`:ctx:<ctxId>`) becomes strictly internal to Main.
- **[Agent history boundary model](../../implemented/architecture/2026-12-27-agent-session-history-boundary-model.md) (retained):** Retains Main-owned `readHistoryActions` (`resolveForkAvailability` / `resolveEditAvailability`). Audit of `src/main/ai/agentSession/fork/readHistoryActions.ts` confirms it is a pure SQLite boundary query (no filesystem probes or `turnBusy` reads), so Main computes it directly for affected IDs inside batched delta assembly.

## Bounded context and domain model

A **conversation transcript view** is a single linearizable read model addressed strictly by domain entity identity: `SessionEntityId` (`sessionId` for Agent Sessions, `topicId` for Home Topics). Secondary runtime contexts (`ScopedStreamTopicId` containing `:ctx:<ctxId>`) are internal execution addresses inside Main and never part of the transcript read or active-command contract.

Each entity's authoritative observable state in Main is a layered tuple:

```text
SessionViewState(E) = (epoch, historyRevision, H(historyRevision), liveRevision, LiveMap(liveRevision))
```

- **`SessionViewEpoch` (`epoch`):** Opaque monotonic/UUID generation assigned when Main allocates a coordinator entry. Changes on Idle LRU eviction-and-recreation, database restore, or process restart.
- **`HistoryRevision` (`historyRevision`):** Monotonic integer incremented only on committed SQLite mutations affecting the entity's active branch (or session purge/reset). Indexed by a bounded metadata-only delta log containing `{ historyRev, kind: 'append' | 'update' | 'reset', messageIds, invalidatedToolResults }` (zero message bodies buffered).
- **`LiveRevision` (`liveRevision`):** Ephemeral contiguous sequence incremented on high-frequency live overlay updates (`LivePartPatch` and execution-state updates). Strictly separated from `historyRevision` so 80 ms streaming flushes never evict durable history delta entries.
- **`LiveMap` (`LiveOverlaySnapshot`):** Multi-execution map keyed by `messageId`, supporting both Agent single-root runs and Home Chat `@mention` parallel multi-model executions. Every baseline response carries `live: { liveRevision, executions } | null`, explicitly naming the `liveRevision` covered by that snapshot. Each execution entry carries execution identity, attempt ID, status (`'active' | 'awaiting-approval' | 'unresolved'`), `turnOrigin`, and compact live parts with `partIds`.
- **Process-local vs. shared types (`docs/dev/references/architecture/shared-layer.md`):** Only cross-process wire contracts and cursor brands (`SessionEntityId`, `SessionViewEpoch`, `HistoryRevision`, `LiveRevision`, `AttachRequest`, `AttachResponse`, `SessionViewFrame`, `LiveOverlaySnapshot`) live in `src/shared/ai/sessionView.ts`. Main-only `ScopedStreamTopicId` stays in `src/main/ai/sessionView/`; renderer-only `AssistantRowBinding` (`{ kind: 'live', layout, reader } | { kind: 'settled', parts, partIds }`, collapsing the prior 3-channel Cartesian product into two mutually exclusive states) stays beside its renderer readers (`src/renderer/types/` or `src/renderer/services/aiTransport/`).
- **Consumer surface classification:**
  - **Active transcripts (migrated):** Agent Chat (`useAgentSessionParts`, `useAgentChatRuntimeState`, `AgentSessionMessages`, `agentMessageListAdapter`, `MessagePartsRenderer`, `SelectionAgentConversation`) and Home Chat (`useTopicMessages`, `useChatRuntimeState`, `useTopicMessagesCache`, `useToolApprovalBridge`).
  - **Lightweight summaries & lifecycle guards (kept off full transcripts):** Sidebar indicators (`useAgentSessionStreamStatuses`, `TopicListBody`, `Topics`), history lists (`AgentHistoryRecords`, `AssistantHistoryRecords`), `AgentBrowserRuntimeService`, and Main's `ComposerFollowupQueueService`.
  - **Stateless cold readers (kept on DataApi `GET`):** `GlobalSearchMessagePreviewPanel`, `MinimalAgentList` (`AgentResultPreview`), `forkTargets` (`readForkTip`), export, and search.
  - **Ephemeral DB-less streams (kept on lightweight `ai.projection.*`):** `QuickAssistantView`, `ActionGeneral` (Selection window), and `translateText`.

## Ownership and boundaries

```text
  [SQLite Write Layer]                    [Runtime & Execution Layer]
  • AgentSessionMessageService (13 sites) • AgentSessionRuntimeService (:ctx: internal)
  • AgentChatContextProvider              • StreamManager / TopicMessageProjection
  • AiUsageRecordService / SessionService • ToolApprovalRegistry
  • (Phase 5) MessageService / TopicService
            │ post-withWriteTx domain event          │ live parts + terminal commit
            │ ('append' | 'update' | 'reset')        │ (per-part onDone suppressed while live)
            ▼                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│           SessionViewService (Main-authoritative, keyed by entityId)       │
│ • (epoch, historyRevision) + bounded metadata delta log + Idle LRU         │
│ • liveRevision + Multi-Execution LiveMap + atomic live→settled handoff     │
│ • Batch read: deferToolOutputs:true + readHistoryActions + turnOrigins     │
│ • Active-session command router: open / abort / respond_approval           │
└───────┬──────────────────────────┬──────────────────────────┬──────────────┘
        │                          │                          │
  [Desktop IPC]            [Lightweight Summary]      [Canonical Domain Feed]
  attach(epoch, rev)       SharedCache / Summary      • Remote Access (#26918)
  → 304 | delta | snapshot • Sidebar / BrowserGuard   • Future Headless CLI/WS/SDK
  + LivePartPatch          • FollowupQueue (Main)
  + stateless loadOlder
  + ai.tool.get_result
        │
========╪=====================================================================
        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│           SessionViewStore (Renderer — pure TS reducer, flat list)         │
│ • Flat ordered rows + id→index map + olderCursor (epoch/resetGen guarded)  │
│ • Discriminated live|settled binding preserving React tree & partId keys   │
│ • Home pure selector projectBranchMessages & FlowLiveState (Phase 5)       │
└────────────────────────────────────────────────────────────────────────────┘
```

- **Main (`SessionViewService` + pure `planAttachResponse`):** Sole authority for conversation history revisions, active-context routing (`:ctx:<ctxId>`), live-to-settled handoff, `readHistoryActions` attachment, `turnOrigins` attachment, and `DeferredToolResultRef` invalidation. Must abstract window delivery behind a transport-neutral `SessionSink` (not coupled to `Electron.WebContents` inside core logic) so Headless Agent Runtime adapters (Daemon / WS / CLI / SDK) reuse the same core directly.
- **Canonical domain change feed:** Shared between `SessionViewService` and Remote Access (`agentJournal.ts`, `#26918`). Wire protocols remain intentionally separate because mobile remote access requires 16 KiB framing, E2E encryption, and SHA-256 content pinning.
- **Renderer (`SessionViewStore` + pure `applySessionViewDelta`):** Ephemeral observer with zero business reconciliation state. Owns only UI presentation state (virtual viewport, selection, disclosure, drafts, and Home's pure `projectBranchMessages` grouping).
- **Non-conversation `DataApiService` collections:** Settings, assistants, workspaces, and sidebar lists continue using REST-style `DataApi` + `useDataChange` (and any general `<Activity>` catch-up stays exclusively for non-conversation CRUD collections).

## Invariants

### Protocol and consistency invariants

1. **No false 304 (`NoFalse304`):** `attach(entityId, { epoch, sinceHistoryRevision, sinceLiveRevision?, forceLiveBaseline?, pageSize })` returns `{ kind: 'unchanged' }` if and only if `epoch === currentEpoch && sinceHistoryRevision === currentHistoryRevision && !forceLiveBaseline` and the client's live cursor matches Main's current live state (`(currentLive === null && sinceLiveRevision === undefined) || (currentLive !== null && sinceLiveRevision === currentLive.liveRevision)`). Thus two windows holding identical `(epoch, historyRevision)` during a stream receive distinct answers when one missed a `LivePartPatch` (getting a `delta` with empty history arrays and a fresh `{ liveRevision, executions }` baseline) while the up-to-date window gets `unchanged`.
2. **Total partition handshake:** Every `attach` resolves to exactly one of `{ kind: 'unchanged' }`, `{ kind: 'delta', epoch, historyRevision, appended, updated, invalidatedToolResults, live }`, or `{ kind: 'snapshot', epoch, historyRevision, firstPage, live }`, where `live` is `{ liveRevision, executions } | null`. `delta` is emitted only when `epoch` matches, `sinceHistoryRevision` is within the retained delta window, and every entry in `(sinceHistoryRevision, currentHistoryRevision]` is `'append'` or `'update'` (including the zero-history-diff case where only `live` changed or `forceLiveBaseline` was requested).
3. **Layered revision isolation:** High-frequency `LivePartPatch` frames advance only `liveRevision` and never occupy or evict durable `historyRevision` delta-log slots.
4. **Atomic live-to-settled handoff (`SumTypeExclusivity`):** Terminal persistence emits one atomic frame that delivers the committed row (with `deferToolOutputs: true`, `historyActions`, and any linked user-message `historyActions` update) and removes that execution from `LiveMap`. No cross-channel `SharedCache` status may veto an active `live` row.
5. **Tool-detail invalidation across deltas and baseline recovery (`tool-detail-baseline-invalidation`):** Consecutive `delta` frames perform targeted `ToolResultService` cache invalidation via `delta.invalidatedToolResults`. Any recovery that replaces a baseline without complete invalidation history — specifically `{ kind: 'snapshot' }` (after delta-window overflow, branch reset, LRU eviction, or DB restore) or a `forceLiveBaseline` live re-attach after a `LivePartPatch` gap or invalid placement — MUST perform owner-wide (session/topic-level) `ToolResultService` detail cache invalidation before installing the baseline, preventing stale same-`partId` cached outputs (preserving `docs/dev/references/ai/execution-overlay.md:73`).
6. **No O(P²) live persistence serialization (`ComplexityBounds`):** Intermediate per-part `onDone` SQLite writes for a message currently in `LiveMap` do not emit full-row `delta.updated` broadcasts. Attached renderers receive O(1) `LivePartPatch`; resuming renderers receive the current `{ liveRevision, executions }` baseline.
7. **Concurrent pagination safety (`LoadOlderBranchSafety`):** `loadOlder(entityId, beforeCursor, limit)` carries the client's `epoch` and `resetGeneration`; any in-flight `loadOlder` response whose `epoch` or `resetGeneration` no longer matches is discarded so older pages from a previous branch can never splice into a reset view.
8. **Structural sharing and React subtree preservation:** `applySessionViewDelta` preserves `Object.is` identity for every untouched row. Switching an assistant row from `{ kind: 'live' }` to `{ kind: 'settled' }` preserves the same React component tree and `partId` keys (`mountCount === 1`, preserving scroll anchor, selection, and disclosures per AC3/AC17 of `2026-11-09-message-list-subscriptions.md`).

### Formal verification model contract (`SessionViewProtocol.tla`)

`tests/fixtures/sessionView/SessionViewProtocol.tla` must model the real asynchronous delivery and concurrency boundaries (never collapsing to an ordered synchronous queue):

- **Bounded domain:** 2 independent clients (`Clients = {1, 2}` capable of holding identical `(epoch, historyRevision)` with distinct `liveRevision`), `MaxRev = 4`, `MaxEpoch = 2`, `DeltaWindow = 2`, `MaxLiveRev = 3`, targeting 5,000–30,000 distinct states under `tla@0.0.22`.
- **Reorderable in-flight state:** Per-client bounded unordered bags/sets `inflightFrames[c]` (online `delta` and `LivePartPatch` frames eligible for reordering, late arrival, or drop), `inflightAttach[c]` (in-flight attach replies), and `inflightLoadOlder[c]` (tagged with originating `(epoch, resetGeneration)`).
- **Modeled transitions:** `AppendMsg`, `UpdateSettledMsg`, `PartOnDoneWhileLive`, `EmitLivePartPatch`, `TerminalCommitAtomic`, `TerminalPersistFail`, `BranchReset`, `EvictIdleLRU`, `DbRestore`, `ClientDetach`, `ClientAttach`, `DropOrReorderFrame`, `ForceLiveReattach` (gap or invalid placement), `DeliverOnlineFrame`, `StartLoadOlder`, and `CompleteLoadOlder`.
- **Weak-fairness liveness (`EventuallyConverges`):** Under `WF_vars` on `DeliverOnlineFrame`, `ForceLiveReattach`, `ClientAttach`, and `DeliverAttachResponse` whenever a client stays attached and Main mutations/resets quiesce, every attached client eventually converges to Main's exact `(dbRows, live)`. Following `tests/fixtures/approval/Approval.tla:56` and `scripts/__tests__/approvalModel.test.ts:158–166`, a deliberate mutation removing `WF_vars` must produce a liveness counterexample.
- **Production trace refinement alphabet:** Real SQLite + IPC integration tests must record and refine labelled edges matching `Attach304`, `AttachDelta`, `AttachSnapshot`, `OnlineDelta`, `LivePatch`, `ForceLiveReattach`, `TerminalAtomic`, `BranchReset`, `EvictLRU`, `DbRestore`, `LoadOlderCommit`, and `LoadOlderDiscard`.

### Compile-time and runtime anti-drift guardrails

- **Branded TypeScript types (respecting process ownership):** Cross-process brands `SessionEntityId`, `SessionViewEpoch`, `HistoryRevision`, and `LiveRevision` live in `src/shared/ai/sessionView.ts`; Main-only `ScopedStreamTopicId` lives in `src/main/ai/sessionView/`; Renderer-only `AssistantRowBinding` lives beside its renderer readers; `assertNever` enforces exhaustiveness on `AttachResponse` and `AssistantRowBinding`.
- **Typed write boundary:** `AgentSessionMessageService` (and later `MessageService`) routes SQLite message mutations through a typed `commitMessageMutation` helper whose `withWriteTx` callback must explicitly return `{ change: 'append' | 'update' | 'reset', messageIds, invalidatedToolResults? }`, automatically publishing after commit and eliminating missing `entityIds` or `routeParams`.
- **Custom Oxlint plugin (`scripts/lint/session-view-boundary.mjs`) & graph test:**
  - `session-view/no-stream-topic-in-renderer`: forbids `AGENT_SESSION_STREAM_TOPIC_CACHE_KEY`, `useAgentSessionStreamTopic`, and `:ctx:` construction in renderer outside explicit B-category allowlist (`useAgentSessionStreamStatuses`, `AgentHistoryRecords`, `AgentBrowserRuntimeService`).
  - `session-view/no-cross-channel-transcript-read`: forbids active transcript components/hooks from reading `useTopicStreamStatus`, `topic.stream.statuses`, `AGENT_SESSION_TURN_ORIGIN_CACHE_KEY`, or message-route `useDataChange`.
  - `session-view/single-mutation-publisher`: forbids direct ad-hoc `notifyDataApiDataChange` calls for `/agent-sessions/:sessionId/messages` (and `/topics/:topicId/messages` in Phase 5) outside the canonical post-commit publisher.
  - Extend `scripts/lint/incremental-projection.mjs` (`addressed-writes`) to cover `SessionViewService` live hot-path writers so whole-message reads/broadcasts fail lint statically.
  - Add `scripts/lint/__tests__/session-view-graph.test.ts` (following `mcp-graph.test.ts`) to lock all cross-boundary transcript read/write edges against an audited allowlist.
- **Runtime invariant self-checks & formal coupling:**
  - Keep `planAttachResponse` (Main) and `applySessionViewDelta` (Renderer) zero-runtime-import pure modules (following `src/main/ai/toolApproval/nativeDecision.ts`) directly model-checked by `tla-ts` (`tla@0.0.22`).
  - Runtime continuity check in `SessionViewStore` (`frame.epoch === state.epoch && frame.baseHistoryRevision === state.historyRevision`): throws in dev/test, logs and self-heals via `snapshot` re-attach in production.
  - Runtime `append` guard in Main: verifies `parentId === activeBranchHead` before recording `'append'`, automatically downgrading non-tail writes to `'reset'` (or ignoring off-branch writes).

## Lifecycle, failure, and recovery

| Event | Main behavior | Renderer behavior |
| --- | --- | --- |
| Initial mount (`attach` with no cursor) | Lazily allocates coordinator `(epoch, historyRevision = 1)` if absent; reads hot window (`firstPage`, `deferToolOutputs: true`, `historyActions`, `turnOrigins`) + current `LiveMap`; registers sink lease. | Installs `snapshot` into flat ordered list + ID index + `olderCursor`; subscribes `ProjectionRowLayout` for any live rows. |
| `<Activity mode="hidden">` (detach) | Removes delivery lease; retains coordinator metadata in bounded **Idle LRU** (256–512 detached entities, metadata only, zero message payloads). Active runs continue unaffected. | Detaches IPC subscription while retaining local flat list, `(epoch, historyRevision)`, and last applied `liveRevision` (or `undefined` if idle). |
| `<Activity mode="visible">` (resume, unchanged) | Matches `epoch`, `historyRevision`, and `sinceLiveRevision` (both idle or same `liveRevision`) with `!forceLiveBaseline` → returns `{ kind: 'unchanged' }` (0 SQLite reads, 0 serialization). | Re-registers online listener; zero state update, zero re-render. |
| `<Activity mode="visible">` (resume, background appends/updates or mid-turn live progress) | Coalesces affected IDs in `(sinceHistoryRevision, currentHistoryRevision]`; if non-empty, executes a bounded O(1) constant set of batched SQLite reads (`WHERE id IN (...)` with `deferToolOutputs: true` + boundary facts using coordinator-cached session `agentId` eligibility, zero full-page re-reads); if only `live` advanced while hidden, skips SQLite completely and returns `{ kind: 'delta', appended: [], updated: [], invalidatedToolResults: [], live: { liveRevision, executions } }`. | Runs `applySessionViewDelta`: appends tail rows, replaces updated rows by ID (including loaded older rows; ignores unloaded older IDs), invalidates `ToolResultService` from `delta.invalidatedToolResults`, and installs the covered `{ liveRevision, executions }` baseline. |
| `<Activity mode="visible">` (branch switch, delete, LRU eviction, or DB restore) | `DbRestore` clears the entire Idle LRU and bumps active epochs; branch switch/delete records `'reset'`. `attach` returns `{ kind: 'snapshot', epoch, historyRevision, firstPage, live }`. | Performs owner-wide `ToolResultService` detail invalidation, replaces loaded list with `firstPage`, resets `olderCursor`, installs `live` baseline, and bumps `resetGeneration` (discarding any in-flight `loadOlder`). |
| Streaming part `onDone` while `live` | Persists part to `agent_session_message_part`; suppresses full-row `delta.updated` broadcast; continues O(1) `LivePartPatch` under `liveRevision`. | Updates single part subscriber via `ProjectionRowLayout`; untouched parts never re-render. |
| Turn terminal persistence succeeds | Inside post-`withWriteTx`, advances `historyRevision`, loads compact settled row + affected `historyActions`, removes execution from `LiveMap`, emits one atomic `delta` frame to all attached sinks. | `applySessionViewDelta` atomically updates settled row and drops live execution; `MessagePartsRenderer` switches binding without remounting `partId` subtrees. |
| Turn terminal persistence fails | Retains readable content in `LiveMap` with `status: 'unresolved'` and `persistenceError`; emits execution update (no DB handoff claimed). | Keeps readable live content visible with recoverable error UI. |
| `LivePartPatch` revision gap or invalid placement | Receives `attach` with current `(epoch, historyRevision)` and `forceLiveBaseline: true`; skips SQLite if `historyRevision` matches and returns `{ kind: 'delta', appended: [], updated: [], invalidatedToolResults: [], live: { liveRevision, executions } }`. | Performs owner-wide `ToolResultService` detail invalidation and installs fresh `{ liveRevision, executions }` baseline without re-reading unchanged history. |
| Active-session command (`ai.stream.abort`, `ai.tool.respond_approval`) | Accepts `sessionId` (or canonical `agent-session:<id>`), resolves current active/secondary context internally, executes command, and broadcasts resulting state transitions via the same view stream. | Dispatches command by `sessionId` with no `streamTopicId` lookup or `SharedCache` turn-end polling. |
| Multi-window / zero-window (Headless) | Multiple windows share one coordinator and receive identical immutable frames from one read; zero attached windows still advance revisions and run to completion with zero IPC framing overhead. | All attached windows converge to the exact same `(epoch, historyRevision)` state. |

## Falsifiable assumptions and revisit conditions

- **Small-window delta sufficiency:** Assumes a bounded per-entity delta log (e.g., 64–128 durable entries) and Idle LRU (256–512 detached entities) satisfy >99% of `<Activity>` hide/show resumes via `unchanged` or `delta`. If telemetry or benchmarks show frequent `snapshot` fallbacks from LRU churn, widen the LRU cap (metadata is ~1–2 KB/entity) without changing the wire contract.
- **Bounded O(1) `historyActions` SQLite budget:** Current `readHistoryActions` (`src/main/ai/agentSession/fork/readHistoryActions.ts:14–17`) performs nested reads across `AgentService` (`AgentService.ts:746–759`) and `AgentSessionMessageService.ts:2261–2279` (active head, boundary rows, and possible history fallback). To meet a strict bounded O(1) statement budget independent of history length $N$ and delta size $|\Delta|$, Layer 3 must cache session-level agent existence on the coordinator (invalidated on agent/session mutation) and read affected message rows plus their fork/edit boundary facts in a fixed constant number of batched queries (and test the real total SQLite statement count across all nested calls, including the boundary fallback path). If future runtime rules make `historyActions` depend on live runtime `turnBusy`, pass a single session-level `turnBusy` boolean in the view state rather than recomputing all rows.
- **Batched `WHERE id IN (...)` short-circuit:** Assumes coalesced resume deltas stay well below page size; if unique affected IDs in `(sinceHistoryRevision, currentHistoryRevision]` exceed `pageSize`, Main should short-circuit directly to `snapshot`.
- **Revisit condition for Home multi-model optimistic writes:** Home Chat's `useTopicMessagesCache` and `TopicMessageFlowLiveState` currently mutate SWR cache optimistically. During Phase 5 (`#30863`), verify whether Main reservation acks eliminate the need for renderer optimistic writes or whether `SessionViewStore` needs a bounded optimistic reservation overlay.

## Alternatives considered

1. **Extend PR `#30838` renderer-side reconciliation (256-entry `DataApiService` replay buffer + `useAgentChatRuntimeState` live-reply refresh + passive `MessageProjectionService` row liveness):** Rejected as the permanent architecture because it leaves three uncoordinated state planes, preserves SWR fixed-page layout juggling (`readAppendedPages`, `pageReads`, `useHistoryReplies`), keeps `:ctx:<ctxId>` leaking into renderer commands, and leaves headless execution coupled to renderer reconciliation hooks.
2. **Use a single unified `revision` for both durable SQLite writes and 80 ms `LivePartPatch` frames:** Rejected because a 30-second streaming turn emits ~375 live flushes, immediately evicting durable history entries from a bounded delta log and breaking `<Activity>` delta resume, while replaying transient token patches on resume is strictly inferior to sending the current `live` baseline.
3. **Replace all `DataApi` collections (settings, assistants, sidebar lists) with custom projection services:** Rejected as over-engineering; low-frequency CRUD collections do not suffer from 3-channel live-overlay torn reads, and keeping `DataApi` (+ bounded sequence catch-up where needed) avoids unnecessary churn.
4. **Unify desktop IPC and Remote Access (`agentJournal.ts`) into one wire protocol:** Rejected because mobile remote access enforces 16 KiB frame limits, E2E encryption, and SHA-256 content pinning; sharing only Main's canonical domain change feed gives `#26918` out-of-turn events without compromising either transport.
5. **Project Home Chat's multi-model sibling grouping (`projectBranchMessages`) inside Main:** Rejected to keep Main UI-agnostic; Main serves canonical `BranchMessage` rows and `LiveMap`, while Home keeps its pure `projectBranchMessages` selector in the renderer.

## Proposal

Execute in a 5-layer `gh-stack` sequence rooted on this Spec PR:

1. **Layer 1 (`#30860`, this PR — docs-only Spec):** Establish the domain model, wire contract, anti-drift guardrails, formal verification contract, and `AC1`–`AC14`.
2. **Layer 2 (`#30861` Part A — Shared Protocol + Pure Core + `tla-ts` Verification):**
   - Add `src/shared/ai/sessionView.ts` strictly for cross-process wire contracts and cursor brands (`SessionEntityId`, `SessionViewEpoch`, `HistoryRevision`, `LiveRevision`, `AttachRequest`, `AttachResponse`, `SessionViewFrame`, `LiveOverlaySnapshot`). Keep Main-only `ScopedStreamTopicId` in `src/main/ai/sessionView/` and Renderer-only `AssistantRowBinding` beside its renderer readers (`src/renderer/types/` or `src/renderer/services/aiTransport/`).
   - Add zero-runtime-import pure core modules (`planAttachResponse` + delta coalescing, `applySessionViewDelta` + `loadOlder` `resetGen` guard).
   - Add bounded native `tests/fixtures/sessionView/SessionViewProtocol.tla` (with unordered per-client `inflightFrames[c]`, `inflightAttach[c]`, `inflightLoadOlder[c]`, two clients with identical durable cursors and distinct live cursors, and explicit `WF_vars`), production-importing `sessionViewCore.tla.ts`, and `scripts/__tests__/sessionViewModel.test.ts` (pinning `tla@0.0.22`) proving Safety (`NoFalse304`, `SumTypeExclusivity`, `LoadOlderBranchSafety`, `OnlineConvergence`), Ghost-Counter complexity bounds (`unchanged ⇒ dbReads == 0`, `delta(history-only-unchanged) ⇒ dbReads == 0`, `delta(history-changed) ⇒ batchedO1Reads`, `PartOnDoneWhileLive ⇒ rowBroadcasts == 0`), Liveness (`EventuallyConverges`), and 5 deliberate `exit 12` mutation negative tests (dropping `epoch`, dropping `sinceLiveRevision` / `forceLiveBaseline`, dropping `resetGen`, splitting atomic handoff / enabling live per-part broadcasts, and removing `WF_vars` to produce a liveness counterexample).
3. **Layer 3 (`#30861` Part B — Main `SessionViewService` + Write Consolidation + Command Routing):**
   - Wrap all 13 `AgentSessionMessageService` write paths (fixing the 3 audited missing `entityIds`/`routeParams` gaps) plus `AgentChatContextProvider`, `AiUsageRecordService`, and `AgentSessionService.notifyPurged` into one typed post-`withWriteTx` canonical session change feed (`'append' | 'update' | 'reset'`, off-branch filtered, `parentId === activeBranchHead` runtime guard).
   - Implement `SessionViewService` behind a transport-neutral `SessionSink` (Idle LRU cleared on DB restore, multi-execution `LiveMap`, per-part `onDone` live suppression, atomic `live → settled` / `unresolved` handoff, `deferToolOutputs: true`, `readHistoryActions`, `turnOrigins`, `invalidatedToolResults`).
   - Route `ai.stream.abort` and `ai.tool.respond_approval` by `sessionId` in Main; expose the canonical domain feed for `#26918`.
   - Add Oxlint rule `session-view/single-mutation-publisher`, extend `scripts/lint/incremental-projection.mjs`, and add SQLite (`setupTestDatabase()`), deterministic query/broadcast count assertions, and `SessionViewProtocol.tla` trace-refinement tests.
4. **Layer 4 (`#30862` — Agent Session Renderer Cutover):**
   - Add `SessionViewStore` (flat ordered list + ID index + `olderCursor`, consuming `applySessionViewDelta` with runtime continuity self-healing).
   - Migrate `useAgentSessionParts`, `useAgentChatRuntimeState`, `AgentSessionMessages`, `agentMessageListAdapter`, `MessagePartsRenderer`, `SelectionAgentConversation`, and speech/completion hooks to `sessionId`-only addressing, removing `useAgentSessionStreamTopic`, per-message `turnOrigins` `SharedCache` subscriptions, `waitForApprovalTurnEnd`, and `dataApiService.onDataChanged` inside `MessageProjectionService` for migrated sessions.
   - Add Oxlint rules `session-view/no-stream-topic-in-renderer` and `session-view/no-cross-channel-transcript-read`, `Object.is` structural sharing tests, `mountCount === 1` subtree preservation tests, and real Electron `<Activity>` / secondary-context / multi-window verification.
5. **Layer 5 (`#30863` — Home Topics Convergence, Legacy Glue Retirement & Spec Transition):**
   - Extend `SessionViewService` to Home Topics (`topicId`, `BranchMessage` rows, `@mention` concurrent multi-execution `LiveMap`, dynamic anchor-rail `pageSize`, `MessageService`/`TopicService` write consolidation).
   - Migrate `useTopicMessages` and `useChatRuntimeState` (retaining pure `projectBranchMessages` and `TopicMessageFlowLiveState`), delete dead `useHistoryRowUpdates` / `useHistoryReplies` / `mergeLiveReplies` glue, lock all transcript/side-channel edges in `scripts/lint/__tests__/session-view-graph.test.ts`, run the `#24827` Main allocation benchmark, and move this Spec triplet to `implemented/`.

## Compatibility and migration

- **Zero SQLite schema migrations required:** Reuses existing `agent_session_message`, `agent_session_message_part`, `message`, and split tool-output storage unchanged.
- **Additive phased cutover:** Layers 2 and 3 ship alongside existing renderer paths with zero behavioral impact until Layer 4 flips Agent Sessions and Layer 5 flips Home Topics.
- **Preserved surfaces:** Existing DataApi `GET` endpoints stay intact for cold readers (`GlobalSearchMessagePreviewPanel`, `MinimalAgentList`, `forkTargets`, export/search); `ai.projection.*` stays intact for DB-less ephemeral surfaces (`QuickAssistantView`, `ActionGeneral`) and child projections (`ChildThreadProjection`); `SharedCache` stream status stays intact for sidebar summaries and lifecycle guards (`AgentBrowserRuntimeService`, `ComposerFollowupQueueService`).
- **Rollback:** Layers 4 and 5 can each be reverted independently without touching SQLite data or persisted user sessions.

## Acceptance criteria

- AC1 — Native `SessionViewProtocol.tla` (with bounded unordered in-flight frame/attach/loadOlder sets, 2 clients with divergent live cursors, and explicit `WF_vars`) and production-importing `sessionViewCore.tla.ts` exhaustively verify `NoFalse304`, `SumTypeExclusivity`, `LoadOlderBranchSafety`, `OnlineConvergence`, `ComplexityBounds` ghost counters, and `EventuallyConverges` liveness under `tla@0.0.22`, and all five deliberate fault mutations (including removing `WF_vars`) fail with exit code 12 and the expected violation (verification: unit)
- AC2 — Re-attaching a detached `<Activity mode="hidden">` session whose `epoch`, `historyRevision`, and `liveRevision` (or idle state) all match with `!forceLiveBaseline` returns `{ kind: 'unchanged' }` via the Main Idle LRU with zero SQLite queries, zero payload serialization, and zero renderer row re-renders; when two windows share `(epoch, historyRevision)` during streaming but one missed a `LivePartPatch`, only the stale window receives a fresh `{ liveRevision, executions }` live baseline (with zero SQLite queries) while the up-to-date window receives `{ kind: 'unchanged' }` (verification: unit)
- AC3 — Re-attaching after background `append` or `update` mutations within the retained delta window coalesces affected IDs and completes within a bounded O(1) constant SQLite statement budget counted across all nested service calls including `historyActions` and its boundary fallback path (`deferToolOutputs: true`, `turnOrigins`, zero full-page scans and O(1) independent of history size $N$ and $|\Delta|$), preserves `Object.is` identity for untouched renderer rows, and updates loaded older rows in place while ignoring unloaded older IDs (verification: unit)
- AC4 — Branch switch, deletion, Idle LRU eviction (`epoch` mismatch), delta-window overflow, or DB restore cleanly returns `{ kind: 'snapshot' }` and increments `resetGeneration`, causing any in-flight `loadOlder` from a prior branch to be discarded without splicing stale rows (verification: unit)
- AC5 — Intermediate per-part `onDone` SQLite writes for an actively `live` message emit zero full-row `delta.updated` broadcasts, while `LivePartPatch` updates only the addressed part subscriber in O(1) across 20,000+ settled parts (verification: renderer)
- AC6 — Terminal persistence emits one atomic `live → settled` frame delivering the committed row (and linked user-message `historyActions`) while removing the live execution; persistence failure retains readable output under `status: 'unresolved'`; across `live → settled`, `MessagePartsRenderer` preserves React tree identity and `partId` keys with `mountCount === 1` and zero scroll-anchor or selection loss (verification: Electron)
- AC7 — Active Agent Session subscriptions and commands (`ai.stream.abort`, `ai.tool.respond_approval`, speech, completion) address `sessionId` exclusively while Main routes secondary `:ctx:<ctxId>` contexts internally, eliminating `streamTopicId` and per-message `turnOrigin` `SharedCache` lookups from the message-list data path (verification: Electron)
- AC8 — Consecutive `delta` frames invalidate `ToolResultService` detail caches strictly from `delta.invalidatedToolResults`, while any baseline replacement lacking complete invalidation history (`snapshot` recovery or `forceLiveBaseline` live re-attach after a gap/invalid placement) triggers owner-wide `ToolResultService` detail invalidation (verified with a same-`partId` output replacement followed by `snapshot` recovery), keeping `deferToolOutputs: true` and on-demand `ai.tool.get_result` (`preview`, `text-range`, `full`) intact and removing `dataApiService.onDataChanged` from `MessageProjectionService` for migrated sessions (verification: renderer)
- AC9 — Two concurrent windows attached to the same session converge to identical `(epoch, historyRevision)` views from a single Main delta read, and a zero-window headless session advances revisions and completes turns without any renderer attached (verification: unit)
- AC10 — Real SQLite + IPC execution traces refine `SessionViewProtocol.tla` without undocumented state transitions, and runtime `append` guards automatically downgrade non-tail writes (`parentId !== activeBranchHead`) to `'reset'` while ignoring off-branch writes (verification: unit)
- AC11 — Compile-time anti-drift guardrails pass across the repository: process-scoped Branded types (`SessionEntityId`, `SessionViewEpoch`, `HistoryRevision`, `LiveRevision` in `src/shared/ai/sessionView.ts`; Main-only `ScopedStreamTopicId`; Renderer-only `AssistantRowBinding`), typed `commitMessageMutation`, Oxlint plugin `scripts/lint/session-view-boundary.mjs`, extended `scripts/lint/incremental-projection.mjs`, and `scripts/lint/__tests__/session-view-graph.test.ts` edge allowlist (verification: unit)
- AC12 — Home Topics converge onto the same Main revision protocol preserving `@mention` parallel multi-execution `LiveMap`, `BranchMessage` sibling groups via pure renderer `projectBranchMessages`, dynamic anchor-rail `pageSize`, and `TopicMessageFlowLiveState`, retiring dead `useHistoryRowUpdates`, `useHistoryReplies`, and `mergeLiveReplies` glue (verification: Electron)
- AC13 — Comparable before/after Main-process allocation benchmarks on the `#24827` large-session workload (including multi-part streaming turns) confirm elimination of full-page re-reads and absence of O(P²) per-part serialization (verification: unit)
- AC14 — Sidebar summaries (`useAgentSessionStreamStatuses`, `TopicListBody`, `AgentBrowserRuntimeService`), cold DataApi readers (`GlobalSearchMessagePreviewPanel`, `MinimalAgentList`, `forkTargets`), and ephemeral DB-less projections (`QuickAssistantView`, `ActionGeneral`) continue operating without attaching full transcript read models (verification: renderer)

## Risks

- **Missed write path in Main:** Any SQLite mutation bypassing `commitMessageMutation` would leave `historyRevision` stale and cause a false 304. Mitigated by the Phase 0 audit showing all `sessionMessagesTable` writes already live inside `AgentSessionMessageService`, plus `session-view/single-mutation-publisher` lint enforcement and `session-view-graph.test.ts`.
- **Subtree remount on `live → settled`:** Splitting `MessagePartsRenderer` into separate live vs. settled component branches would remount Markdown/tool subtrees on turn end. Mitigated by making the sum type govern data/subscription binding only and enforcing `mountCount === 1` in renderer tests.
- **Home Chat optimistic reservation divergence:** Home Topics have richer optimistic write and Flow Canvas interactions than Agent Sessions. Mitigated by keeping Agent Sessions first (Layers 3–4) and validating Home's optimistic reservation boundary explicitly before Layer 5 cutover.
- **TLA+ state-space explosion:** Unbounded revisions, live frames, or message sets would stall CI. Mitigated by pinning small symmetric bounds (`Clients = {1, 2}`, `MaxRev = 4`, `MaxEpoch = 2`, `DeltaWindow = 2`, `MaxLiveRev = 3`, bounded per-client unordered in-flight bags) targeting 5,000–30,000 distinct states in a few seconds, matching `approvalModel.test.ts`.

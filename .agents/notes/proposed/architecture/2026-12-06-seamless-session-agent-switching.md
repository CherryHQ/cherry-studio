# Agent Note: Seamless Agent Switching on Non-Empty Agent Sessions

Status: proposed

English | [中文](2026-12-06-seamless-session-agent-switching.zh.md)

## Problem

[The thread and harness ownership spec](./2026-12-02-agent-thread-harness-ownership.md) introduced lazy `PATCH` reassignment (`AgentLifecycleService.reassignSession`), `ExecutionPlan` (`reuse` vs. `create_fresh`), and `agent_session_context.status` (`pending | active | reclaimable`). Five gaps prevent seamless, lossless Agent switching on non-empty sessions:

1. **Cross-backend cutover destroys prior native threads on first send.** In [AgentSessionContextService](../../../../src/main/data/services/AgentSessionContextService.ts), `activateContextTx` invokes `supersedeIncompatibleRootsTx`, marking every prior non-reclaimable root context with a different `runtimeKind`, `localProviderId`, or Claude `configDir` as `reclaimable` and triggering post-commit scoped autoGC. Switching `A -> B` and sending one turn on `B` permanently unlinks `A`'s Durable `.sqlite` or Claude `.jsonl` state, forcing `B -> A` onto a lossy `create_fresh` summary handoff.
2. **No `resume_with_delta` plan or branch-divergence guard exists.** Even if `A`'s `active` context remained on disk, [resolveBranchContextTx](../../../../src/main/data/services/AgentSessionContextService.ts) stops at `B`'s latest message on the branch, so [resolveExecutionTransition](../../../../src/main/ai/agentSession/threadOwnership.ts) classifies `B -> A` as `create_fresh`. Moreover, if `A`'s native thread later diverged onto a sibling branch outside the current branch's ancestry (for example via edit-and-resend), resuming `A` natively without a branch-divergence guard would leak off-branch native turns.
3. **Pi Durable deduplicates repeated context-sync writes.** In [PiDurableRuntime](../../../../packages/agent-runtime-pi-durable/src/runtime.ts), `initializeContext(text)` submits `{ type: 'write', requestId: 'cherry.reference-context' }`. Because Pi Durable deduplicates write entries by `requestId` per conversation, any second `cherry.reference-context` injection on an existing Durable thread (`A -> B -> A` or `A -> B -> A -> B -> A`) is silently ignored.
4. **Eager connection teardown, sticky channel bindings, and missing child-archive guard.** `reassignSession` in [AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) unconditionally calls `closeSessionForArchive(sessionId)`, discarding warm connections on `A -> B (no send) -> A`. Meanwhile, [AgentSessionService](../../../../src/main/data/services/AgentSessionService.ts) clears scheduled-task reuse (`taskId`) on reassignment but leaves `agent_channel_session.isActive` true, and [AgentChannelService](../../../../src/main/data/services/AgentChannelService.ts) `findBySessionId` omits `isActive = true`, keeping reassigned channel sessions hijacked by future inbound channel traffic. Standalone reassignment on child archives (`ownerSessionId !== null`) also lacks an explicit rejection guard.
5. **UI blocks non-empty switching and lacks inline transition markers.** [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx) sets `agentTriggerMode` to `'edit'` once messages exist, offers no read-only transition preview IPC, and has no pending `afterMessages` divider or persisted `data-handoff` timeline marker on the triggering user message.

This note extends and partially supersedes [the thread and harness ownership spec](./2026-12-02-agent-thread-harness-ownership.md): it replaces §4 / AC4's session-wide `supersedeIncompatibleRootsTx` with per-backend retention (`supersedeUnreferencedSameBackendRootsTx`), adds `resume_with_delta` to `ExecutionPlan`, defers runtime connection teardown until turn cutover, and adds channel deactivation, transition preview, and timeline handoff UX. It also refines [the timeline and context transfer spec](./2026-11-19-agent-session-timeline-and-context-transfer.md) §5 so `A -> B -> A` reuses `A1` natively with bounded delta catch-up instead of always allocating `A2`.

## Proposal

### 1. Per-backend active context retention (`supersedeUnreferencedSameBackendRootsTx`)

Retain up to one `active` root context (`parentContextId IS NULL`) **per runtime backend** per Session branch segment until `/clear` or session deletion/purge, while preserving referenced same-backend sibling, edit, and fork roots:

1. **Replace `supersedeIncompatibleRootsTx` with `supersedeUnreferencedSameBackendRootsTx`:** Inside `AgentSessionContextService.activateContextTx`, when `supersedeSession` applies (`parentContextId === null`), transition to `reclaimable` only prior non-reclaimable root contexts in the same `sessionId` that share the **same backend tuple** as the newly activated context `row` AND hold no retained `contextId`/`inputContextId` messages or active child contexts:
   - `candidate.runtimeKind === row.runtimeKind`
   - `row.runtimeKind !== 'local' || candidate.localProviderId === row.localProviderId`
   - `row.runtimeKind !== 'claude-code' || (candidate.runtimeMeta?.configDir ?? null) === (row.runtimeMeta?.configDir ?? null)`
   - `!isRootContextReferencedTx(tx, row.sessionId, candidate.id)`
2. **Preserve other backends' `active` contexts and native files:** Switching `A -> B` and activating `H_B` leaves `H_A` in `status = 'active'` with its `nativeThreadId` and `durableStoreId` intact. Because `agentOrphanSweep` derives its keep-set from `pending` and `active` rows in `agent_session_context`, `H_A`'s `.sqlite` store or `.jsonl` transcript remains protected from scoped autoGC and orphan sweep.
3. **Explicit reclamation boundaries:** All prior root contexts across backends in a Session become `reclaimable` (and trigger post-commit scoped autoGC) only when:
   - the user issues `/clear` (persisting a `data-clear` boundary via [AgentSessionMessageService](../../../../src/main/data/services/AgentSessionMessageService.ts), which detaches prior branch contexts across backends once settled); or
   - the Session is deleted/purged via `AgentLifecycleService`.
   - Missing-file rebuild (`rebuildFileBranch`) continues to mark only the missing context `reclaimable`.

### 2. `resume_with_delta` execution plan and branch-divergence guard

Extend `ExecutionPlan` in [threadOwnership.ts](../../../../src/main/ai/agentSession/threadOwnership.ts) with a third variant alongside `reuse` and `create_fresh`:

```typescript
export type ExecutionPlan =
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'reuse'
      readonly target: TargetAgentRuntime
      readonly context: ActiveHarnessContext
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'resume_with_delta'
      readonly target: TargetAgentRuntime
      readonly context: ActiveHarnessContext
      readonly lastSeenMessageId: ProductMessageId
      readonly deltaMessageCount: number
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'create_fresh'
      readonly target: TargetAgentRuntime
      readonly handoffCutoffMessageId: ProductMessageId | null
      readonly supersedesPriorSessionContexts: boolean
    }
```

Transition resolution rules via `resolveBranchContextsTx` and `planSessionTransitionTx`:

1. **Direct reuse (`reuse`):** When `!hasVisibleHistory` and `matchingActiveContext` is `active` with `!hasDivergedOutsideBranch`, or when `latestContext` (nearest non-reclaimable context along `pathRows` stopping at `root` or `data-clear`) is `active` and matches `target`'s backend tuple (`kind`, `localProviderId`, `claudeConfigDir`), or when `matchingActiveContext` is `active`, `!hasDivergedOutsideBranch`, and `deltaMessageCount === 0` (e.g. `latestContext` was `pending` from an aborted attempt), return `reuse` with zero delta injection. This covers `A -> A` and `A -> B (no send) -> A`.
2. **Target backend lookup and `hasDivergedOutsideBranch`:** In `resolveBranchContextsTx(tx, sessionId, branchHeadId, target)`, alongside `latestContext` and `lastCommittedAgent`, compute `matchingActiveContext` (most recent `status === 'active'` context along `pathRows` matching `target`'s backend tuple), `lastSeenMessageId` (most recent message on `pathRows` attributed to `matchingActiveContext` via `contextId` or `inputContextId`), and `deltaMessageCount` (settled visible `user`/`assistant` messages along `pathRows` strictly after `lastSeenMessageId`, excluding `locallyHandled`):
   - Compute `hasDivergedOutsideBranch`: `true` iff `matchingActiveContext` has any `agent_session_message` row in `sessionId` whose `id` is not in `pathRows` (indicating `matchingActiveContext` diverged onto a sibling branch).
   - If `matchingActiveContext` is `active`, `!hasDivergedOutsideBranch`, `lastSeenMessageId !== null`, and `deltaMessageCount > 0`, `planSessionTransitionTx` returns `resume_with_delta` with `lastSeenMessageId` and `deltaMessageCount`.
   - Otherwise (cold start, retired runtime, no eligible `matchingActiveContext`, or `hasDivergedOutsideBranch === true`), fall back to `create_fresh` with `handoffCutoffMessageId = hasVisibleHistory ? preTurnBranchHead : null` and `supersedesPriorSessionContexts: false`.
3. **Bounded delta catch-up (16,000-token cap):** In [sessionHistory.ts](../../../../src/main/ai/agentSession/sessionHistory.ts), `readSessionHistory(sessionId, beforeMessageId, contextId?, includeBoundary = false, options?: { afterMessageId?: string; maxTokens?: number })` defaults `maxTokens` to `16_000` (64,000-char budget). When `options?.afterMessageId` is supplied for `resume_with_delta`, it bypasses `hasContextModelInput` / `handoffStatus === 'delivered'` / `prefix.some(contextId)` early returns, slices settled `user` and `assistant` turns strictly after `afterMessageId` up to `maxEnd` (stopping at `data-clear`, stripping `data-handoff`, and skipping `pending`/`streaming`/unconsumed rows), keeps the newest delta turns within budget, and inserts an omission marker if earlier delta turns are truncated.
4. **Delivery and retry idempotency:** Native submission on `resume_with_delta` binds the new user message `u_next` to `matchingActiveContext.id` (`inputContextId`). If submission fails before native admission, `releaseNativeInputBinding` clears `u_next`'s binding and `resolvePreTurnBranchHeadTx` still steps back to `preTurnBranchHead`, so retrying computes the exact same `(lastSeenMessageId, deltaMessageCount)`. Once admitted, `u_next` and its reply carry `contextId = matchingActiveContext.id`, so subsequent turns on `A` see `latestContext === matchingActiveContext` and resolve to `reuse`.

### 3. Pi Durable per-trigger `requestId` (`cherry.context-sync:<userMessageId>`)

In `packages/agent-runtime-pi-durable/src/runtime.ts` and `PiDurableRuntimeConnection`, update `initializeContext(text, requestId?)` so turn-level reference/delta context initialization passes:

```text
requestId = `cherry.context-sync:${userMessageId}`
```

Keep `entry.kind` as `'cherry.reference-context'` so Durable projection filtering (`content.ts` and `behavior/history.ts`) continues to treat context-sync entries as model-only reference context without duplicating transcript rows. Using a message-scoped `requestId` prevents Pi Durable's per-conversation `requestId` deduplication from dropping subsequent `A -> B -> A -> B -> A` delta syncs while remaining idempotent if the same `userMessageId` is retried.

### 4. Lazy runtime connection cutover, channel deactivation, and child-archive guard

1. **Lazy runtime connection cutover:** `AgentLifecycleService.reassignSession` acquires `sessionLocks`, enforces `assertSessionEditable` and `!hasUnsettledWork`, updates `agent_session.agent_id` (clearing incompatible `model` overrides and `taskId` reuse), and leaves existing warm runtime connections open.
   - Switching `A -> B (no send) -> A` keeps `A`'s warm live connection (`AgentSessionRuntimeService` entry and `ClaudeCodeWarmQueryManager` warm query) intact for immediate reuse.
   - When the user actually sends a turn (or invokes a live command) under `B`, [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) reconciles the live connection against the target Agent and `ExecutionPlan`; if incompatible, it closes or detaches the prior backend's connection at turn cutover and opens/resumes `B`'s connection.
2. **Automatic `agent_channel_session` deactivation:** Inside `AgentSessionService.updateTx`, when `reassigned` is `true`, set `agent_channel_session.isActive = false` for `sessionId` in the same synchronous write transaction. Update `AgentChannelService.findBySessionId(sessionId)` to filter `isActive = true`. Reassigned channel sessions become independent conversations under the new Agent, and the next inbound channel message starts a fresh active session for the channel's configured Agent.
3. **Reject standalone child-archive reassignment:** Reject `AgentLifecycleService.reassignSession` and standalone `AgentSessionService.update` / `PATCH /agent-sessions/:sessionId` requests targeting a child archive (`ownerSessionId !== null`). Only parent-cascaded updates in `AgentSessionService.updateTx` may update `agentId` on owned child archives.

### 5. Read-only transition preview IPC (`ai.agent.session.get_transition_preview`)

Add `'ai.agent.session.get_transition_preview'` to [shared AI IPC schemas](../../../../src/shared/ipc/schemas/ai.ts) and [AI IPC handlers](../../../../src/main/ipc/handlers/ai.ts):

- **Input:** `{ sessionId: string, branchHeadId?: string }`
- **Semantics:** Pure read-only evaluation (zero SQLite writes, zero runtime/process spawns) running `planSessionTransitionTx` (`resolvePreTurnBranchHeadTx`, `resolveBranchContextsTx`, `hasDivergedOutsideBranch`, and transition policy) against the Session's current `agentId` and `lastCommittedAgent`.
- **Output:** `{ kind: 'none' | 'full' | 'delta' | 'native_reuse', fromAgent?: { id?: string, name: string, type?: string, emoji?: string, avatarFileId?: string }, toAgent?: { id, name, type?, emoji?, avatarFileId? }, deltaMessageCount?: number }` — letting the renderer distinguish no-op (`none`), full reference handoff (`full`), delta catch-up (`delta`), and native thread re-entry without delta (`native_reuse`).

### 6. Pending timeline divider, persistent `data-handoff` part, and modal-free UX

1. **Modal-free switching across non-empty, channel, and scheduled-task sessions:** Update `AgentChat` and `AgentComposer` so `agentTriggerMode` stays `'selector'` on non-empty sessions (including channel-originated and scheduled-task sessions) without a confirmation modal. `isEmptyConversation` continues to gate `canChangeWorkspace` only.
2. **Pending timeline divider (`afterMessages`):** When a non-empty Session's assigned Agent differs from the branch's last committed Agent and `ai.agent.session.get_transition_preview` returns `kind !== 'none'` (`'full' | 'delta' | 'native_reuse'`), [AgentSessionMessages](../../../../src/renderer/pages/agents/components/AgentSessionMessages.tsx) renders a pending agent-handoff divider inside `afterMessages`. Switching back `A -> B -> A` before sending returns `kind: 'none'` and removes the pending divider without writing any database rows.
3. **Persistent `data-handoff` part on the triggering user message (`MessageFrame`):** Add `ContextHandoffPartDataSchema` (`type: 'data-handoff'`, `mode: 'full' | 'delta' | 'native_reuse'`, `fromAgent*`, `toAgent*`, optional `deltaMessageCount`) in [uiParts.ts](../../../../src/shared/data/types/uiParts.ts), persisted on the triggering `user` message (via `AgentSessionMessageService` and excluded from FTS `searchableText` and model prompts via `stripContextHandoffPart`):
   - The part stores immutable transition metadata (source/target Agent display identity, transition mode, and `deltaMessageCount`) without mutable harness liveness flags.
   - [MessagePartsRenderer](../../../../src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx) returns `null` for `data-handoff` so it never renders inside the user message bubble body.
   - [MessageFrame](../../../../src/renderer/components/chat/messages/frame/MessageFrame.tsx) detects `data-handoff` on a `user` message and renders a persistent `MessageTimelineMarker` divider immediately above that message, preserving exact branch-accurate handoff markers across reloads, branch switches, and forks.

## Alternatives considered

- **Continue superseding all cross-backend contexts on activation (`supersedeIncompatibleRootsTx`):** Rejected because `A -> B -> A` loses `A`'s native KV/tool/provider state after a single turn on `B` and degrades back to `create_fresh` summary handoffs.
- **Always replay full conversation history on `A -> B -> A`:** Rejected because injecting pre-`A` turns already inside `A`'s native thread duplicates context and bloats tokens; `resume_with_delta` injects only unseen intervening turns up to 16,000 tokens.
- **Eagerly close warm connections during `PATCH` reassignment:** Rejected because exploratory switches (`A -> B -> A` without sending) would pay unnecessary CLI/process/MCP restart latency.
- **Insert a synthetic `system` divider row instead of a `data-handoff` part on the triggering `user` message:** Rejected because synthetic system rows complicate `parentId` ancestry, edit-and-resend branch replacement, and `resolvePreTurnBranchHeadTx` step-back logic. Putting `data-handoff` on the triggering user message ties the divider atomically to that branch turn.
- **Show a confirmation modal when switching Agents on non-empty sessions:** Rejected because lazy cutover + per-backend retention makes switching non-destructive and reversible before sending.

## Acceptance criteria

- AC1 — Activating a root context on backend B transitions only unreferenced prior non-reclaimable root contexts of the same backend in that Session to `reclaimable` (`supersedeUnreferencedSameBackendRootsTx`), retaining referenced same-backend sibling/edit/fork roots and other backends' `active` contexts and native files until `/clear` or session deletion/purge while orphan sweep preserves retained `active` storage. (verification: SQLite and orphan sweep integration tests — implementation owner)
- AC2 — `planSessionTransitionTx` and `resolveBranchContextsTx` select `resume_with_delta` when switching back `A -> B -> A` with an undiverged `active` context for `A`, `readSessionHistory` injects only intervening turns strictly after `lastSeenMessageId` capped at 16,000 tokens, and the planner falls back to `create_fresh` whenever `hasDivergedOutsideBranch` detects off-branch turns attributed to `A` or a `data-clear` boundary separates `A`. (verification: unit and SQLite integration tests — implementation owner)
- AC3 — `PiDurableRuntime` `initializeContext` submits `cherry.reference-context` writes with `requestId = cherry.context-sync:<userMessageId>`, delivering repeated `A -> B -> A -> B -> A` delta syncs without `requestId` deduplication drops while keeping single-turn retries idempotent. (verification: Pi Durable runtime unit and native tests — implementation owner)
- AC4 — `AgentLifecycleService.reassignSession` leaves warm live connections intact until turn cutover so `A -> B (no send) -> A` reuses `A`'s warm connection, whereas sending on `B` reconciles and switches the active runtime connection at turn dispatch. (verification: runtime unit and integration tests — implementation owner)
- AC5 — Reassigning a Session atomically sets `agent_channel_session.isActive = false` in `AgentSessionService.updateTx`, `AgentChannelService.findBySessionId` filters `isActive = true` so subsequent inbound channel messages open a fresh channel session, and standalone reassignment on child archives (`ownerSessionId !== null`) is rejected. (verification: SQLite and channel service tests — implementation owner)
- AC6 — `ai.agent.session.get_transition_preview` returns `{ kind: 'none' | 'full' | 'delta' | 'native_reuse', fromAgent?, toAgent?, deltaMessageCount? }` for `(sessionId, branchHeadId?)` read-only with zero DB writes and zero runtime spawns. (verification: IPC handler and unit tests — implementation owner)
- AC7 — Switching Agents on a non-empty Session renders a pending handoff divider in `afterMessages` when `get_transition_preview` returns `kind !== 'none'`, and switching back `A -> B -> A` before sending restores `kind: 'none'` and removes the pending divider without persisting any DB marker. (verification: renderer unit tests — implementation owner)
- AC8 — Sending a turn after an Agent switch persists a `data-handoff` part on the triggering `user` message (excluded from FTS `searchableText` and stripped from model history), suppressed in `MessagePartsRenderer`, and rendered by `MessageFrame` as a persistent `MessageTimelineMarker` above that message across reloads, branch switches, and forks. (verification: SQLite, renderer, and Electron tests — implementation owner)
- AC9 — The Agent selector remains enabled without a confirmation modal on non-empty, channel-originated, and scheduled-task sessions while workspace changes stay locked once messages exist. (verification: renderer and Electron tests — implementation owner)

## Risks

- **Multiple retained backends per Session increase disk footprint until `/clear` or deletion:** Mitigated by keeping at most one active root context per backend and reclaiming all backends cleanly on `/clear` and session deletion/purge.
- **Divergence guard false positives or misses on complex branch edits:** Mitigated by checking `context_id` and `input_context_id` attribution across the entire Session against the exact ancestor ID set `branchPathIds` (excluding unsettled `stagedFollowup` / soft-deleted rows).
- **Channel or warm-connection races during rapid `A -> B -> send` transitions:** Mitigated by serializing `reassignSession` and turn admission under `sessionLocks` and keeping `isActive = false` inside the same SQLite write transaction as `agent_session.agent_id`.

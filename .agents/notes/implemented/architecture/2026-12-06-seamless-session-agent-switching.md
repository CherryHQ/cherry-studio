# Agent Note: Seamless Agent Switching on Non-Empty Agent Sessions

Status: implemented

English | [中文](2026-12-06-seamless-session-agent-switching.zh.md)

## Problem

[The thread and harness ownership spec](2026-12-02-agent-thread-harness-ownership.md) introduced lazy `PATCH` reassignment (`AgentLifecycleService.reassignSession`), `ExecutionPlan` (`reuse` vs. `create_fresh`), and `agent_session_context.status` (`pending | active | reclaimable`). Five gaps prevented seamless, lossless Agent switching on non-empty sessions:

1. **Cross-backend cutover destroyed prior native threads on first send.** In [AgentSessionContextService](../../../../src/main/data/services/AgentSessionContextService.ts), `activateContextTx` invoked `supersedeIncompatibleRootsTx`, marking every prior non-reclaimable root context with a different `runtimeKind`, `localProviderId`, or Claude `configDir` as `reclaimable` and triggering post-commit scoped autoGC. Switching `A -> B` and sending one turn on `B` permanently unlinked `A`'s Durable `.sqlite` or Claude `.jsonl` state, forcing `B -> A` onto a lossy `create_fresh` summary handoff.
2. **No `resume_with_delta` plan or branch-divergence guard existed.** Even if `A`'s `active` context remained on disk, [resolveBranchContextTx](../../../../src/main/data/services/AgentSessionContextService.ts) stopped at `B`'s latest message on the branch, so [resolveExecutionTransition](../../../../src/main/ai/agentSession/threadOwnership.ts) classified `B -> A` as `create_fresh`. Moreover, if `A`'s native thread later diverged onto a sibling branch outside the current branch's ancestry (for example via edit-and-resend), resuming `A` natively without a branch-divergence guard would leak off-branch native turns.
3. **Pi Durable deduplicated repeated context-sync writes.** In [PiDurableRuntime](../../../../packages/agent-runtime-pi-durable/src/runtime.ts), `initializeContext(text)` submitted `{ type: 'write', requestId: 'cherry.reference-context' }`. Because Pi Durable deduplicates write entries by `requestId` per conversation, any second `cherry.reference-context` injection on an existing Durable thread (`A -> B -> A` or `A -> B -> A -> B -> A`) was silently ignored.
4. **Eager connection teardown, sticky channel bindings, and missing child-archive guard.** `reassignSession` in [AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) unconditionally called `closeSessionForArchive(sessionId)`, discarding warm connections on `A -> B (no send) -> A`. Meanwhile, [AgentSessionService](../../../../src/main/data/services/AgentSessionService.ts) cleared scheduled-task reuse (`taskId`) on reassignment but left `agent_channel_session.isActive` true, and [AgentChannelService](../../../../src/main/data/services/AgentChannelService.ts) `findBySessionId` omitted `isActive = true`, keeping reassigned channel sessions hijacked by future inbound channel traffic. Standalone reassignment on child archives (`ownerSessionId !== null`) also lacked an explicit rejection guard.
5. **UI blocked non-empty switching and lacked inline transition markers.** [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx) locked `agentTriggerMode` to `'edit'` once messages existed, prompted with a confirmation modal on switch, offered no read-only transition preview IPC, and had no pending `afterMessages` divider or persisted `data-handoff` timeline marker on the triggering user message.

This note extends and partially supersedes [the thread and harness ownership spec](2026-12-02-agent-thread-harness-ownership.md): it replaces §4 / AC4's session-wide `supersedeIncompatibleRootsTx` with per-backend retention (`supersedeUnreferencedSameBackendRootsTx`), adds `resume_with_delta` to `ExecutionPlan`, defers runtime connection teardown until turn cutover, and adds channel deactivation, transition preview, and timeline handoff UX. It also refines [the timeline and context transfer spec](2026-11-19-agent-session-timeline-and-context-transfer.md) §5 so `A -> B -> A` reuses `A1` natively with bounded delta catch-up instead of always allocating `A2`.

> **Proposed follow-up refinement:** [Unified Agent Handoff Lifecycle, Capacity Budgeting, and Inline Delivery Guards](../../proposed/architecture/2026-12-29-agent-handoff-lifecycle-and-budgeting.md) proposes adding branch-scoped cross-backend manual `/compact` retirement and branch-safe pre-admission capacity rollover for near-full `resume_with_delta` contexts while preserving this note's per-backend retention, sibling-branch retention, lazy cutover, preview IPC, and timeline markers. Until that stack lands, the shipped rules below remain authoritative.

## Decision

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

Transition resolution & handover coordination across [threadOwnership.ts](../../../../src/main/ai/agentSession/threadOwnership.ts) (`resolveBranchContextsTx`, `planSessionTransitionTx`, `resolveBranchContextAllocationTx`) and [sessionTransition.ts](../../../../src/main/ai/agentSession/sessionTransition.ts) (`resolveTargetAgentRuntime`, `previewSessionTransition`, `resolveTurnHandover`, `HistoryDirective`):

1. **Direct reuse (`reuse`):** When `!hasVisibleHistory` and `matchingActiveContext` is `active` with `!hasDivergedOutsideBranch`, or when `latestContext` (nearest non-reclaimable context along `pathRows` stopping at `root` or `data-clear`) is `active` and matches `target`'s backend tuple (`kind`, `localProviderId`, `claudeConfigDir`), or when `matchingActiveContext` is `active`, `!hasDivergedOutsideBranch`, and `deltaMessageCount === 0` (e.g. `latestContext` was `pending` from an aborted attempt), return `reuse` with zero delta injection. This covers `A -> A` and `A -> B (no send) -> A`.
2. **Target backend lookup and `hasDivergedOutsideBranch`:** In `resolveBranchContextsTx(tx, sessionId, branchHeadId, target)`, alongside `latestContext` and `lastCommittedAgent`, compute `matchingActiveContext` (most recent `status === 'active'` context along `pathRows` matching `target`'s backend tuple), `lastSeenMessageId` (most recent message on `pathRows` attributed to `matchingActiveContext` via `contextId` or `inputContextId`), and `deltaMessageCount` (settled visible `user`/`assistant` messages along `pathRows` strictly after `lastSeenMessageId`, excluding `locallyHandled`):
   - Compute `hasDivergedOutsideBranch`: `true` iff `matchingActiveContext` has any `agent_session_message` row in `sessionId` whose `id` is not in `pathRows` (indicating `matchingActiveContext` diverged onto a sibling branch).
   - If `matchingActiveContext` is `active`, `!hasDivergedOutsideBranch`, `lastSeenMessageId !== null`, and `deltaMessageCount > 0`, `planSessionTransitionTx` returns `resume_with_delta` with `lastSeenMessageId` and `deltaMessageCount`.
   - Otherwise (cold start, retired runtime, no eligible `matchingActiveContext`, or `hasDivergedOutsideBranch === true`), fall back to `create_fresh` with `handoffCutoffMessageId = hasVisibleHistory ? preTurnBranchHead : null` and `supersedesPriorSessionContexts: false`.
3. **Bounded delta catch-up (`HistoryDirective`, 16,000-token cap):** In [sessionTransition.ts](../../../../src/main/ai/agentSession/sessionTransition.ts), `resolveTurnHandover` turns the resolved branch state, bound/rebuilt context identity, and target runtime into an explicit `HistoryDirective` (`none` | `full` | `delta`), consumed by `readHistoryForDirective` in [sessionHistory.ts](../../../../src/main/ai/agentSession/sessionHistory.ts). `readSessionHistory(..., options?: { afterMessageId?: string; maxTokens?: number })` defaults `maxTokens` to `16_000` (64,000-char budget); for `delta`, it bypasses `hasContextModelInput` / `handoffStatus === 'delivered'` / `prefix.some(contextId)` early returns, slices settled `user` and `assistant` turns strictly after `afterMessageId` up to `maxEnd` (stopping at `data-clear`, stripping `data-handoff`, and skipping `pending`/`streaming`/unconsumed rows), keeps the newest delta turns within budget, and inserts an omission marker if earlier delta turns are truncated. For rebuilt contexts (including missing Pi Durable edit forks rebuilt into a fresh store), `resolveTurnHandover` emits `full` history and the matching `full` `data-handoff` divider, whereas healthy native edit forks keep `history: { kind: 'none' }`.
4. **Delivery and retry idempotency:** Native submission on `resume_with_delta` binds the new user message `u_next` to `matchingActiveContext.id` (`inputContextId`). If submission fails before native admission, `releaseNativeInputBinding` clears `u_next`'s binding and `resolvePreTurnBranchHeadTx` still steps back to `preTurnBranchHead`, so retrying computes the exact same `(lastSeenMessageId, deltaMessageCount)`. Once admitted, `u_next` and its reply carry `contextId = matchingActiveContext.id`, so subsequent turns on `A` see `latestContext === matchingActiveContext` and resolve to `reuse`.

### 3. Pi Durable per-trigger `requestId` (`cherry.context-sync:<userMessageId>`)

In `packages/agent-runtime-pi-durable/src/runtime.ts` and `PiDurableRuntimeConnection`, update the delta context write (now `syncDelta(deltaId, text)`; see [the seed handoff note](../bug-fix/2026-12-27-context-seed-handoff-state.md)) so turn-level delta context initialization passes:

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
- **Semantics:** Pure read-only evaluation (zero SQLite writes, zero runtime/process spawns) delegating to `previewSessionTransition` in [sessionTransition.ts](../../../../src/main/ai/agentSession/sessionTransition.ts), running `resolveTargetAgentRuntime` (with shared `resolveClaudeConfigDirForProvider`) and `planSessionTransitionTx` against the Session's current `agentId` and `lastCommittedAgent`.
- **Output:** `{ kind: 'none' | 'full' | 'delta' | 'native_reuse', fromAgent?: { id?: string, name: string, type?: AgentType, emoji?: string, avatarFileId?: FileEntryId }, toAgent?: { id, name, type?: AgentType, emoji?: string, avatarFileId?: FileEntryId }, deltaMessageCount?: number }` (derived from `ContextHandoffAgentSchema`, which picks `{ id, name, emoji, avatarFileId }` from `MessageSnapshotSchema` and extends `type: AgentTypeSchema.optional()`) — letting the renderer distinguish no-op (`none`), full reference handoff (`full`), delta catch-up (`delta`), and native thread re-entry without delta (`native_reuse`).

### 6. Pending timeline divider, persistent `data-handoff` part, and modal-free UX

1. **Modal-free switching across non-empty, channel, and scheduled-task sessions:** Update `AgentChat` and `AgentComposer` so `agentTriggerMode` stays `'selector'` on non-empty sessions (including channel-originated and scheduled-task sessions) without a confirmation modal. `isEmptyConversation` continues to gate `canChangeWorkspace` only.
2. **Pending timeline divider (`afterMessages`):** When a non-empty Session's assigned Agent differs from the branch's last committed Agent and `ai.agent.session.get_transition_preview` returns `kind !== 'none'` (`'full' | 'delta' | 'native_reuse'`), [AgentSessionMessages](../../../../src/renderer/pages/agents/components/AgentSessionMessages.tsx) renders an inline [ContextHandoffDivider](../../../../src/renderer/components/chat/messages/frame/ContextHandoffDivider.tsx) inside `afterMessages`. Switching back `A -> B -> A` before sending returns `kind: 'none'` and removes the pending divider without writing any database rows.
3. **Persistent `data-handoff` part on the triggering user message (`MessageFrame`):** `ContextHandoffPartDataSchema` (`type: 'data-handoff'`, `mode: ContextHandoffMode`, nested `fromAgent: ContextHandoffFromAgent`, `toAgent: ContextHandoffAgent`, optional `deltaMessageCount`) in [uiParts.ts](../../../../src/shared/data/types/uiParts.ts) persists on the triggering `user` message (via `AgentSessionMessageService`, excluded from FTS `searchableText`, and stripped from model prompts and edit/resend drafts via `stripContextHandoffPart`):
   - The part stores immutable transition metadata (source/target Agent display identity, transition mode, and `deltaMessageCount`) without mutable harness liveness flags.
   - [MessagePartsRenderer](../../../../src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx) returns `null` for `data-handoff` so it never renders inside the user message bubble body.
   - [MessageFrame](../../../../src/renderer/components/chat/messages/frame/MessageFrame.tsx) extracts `data-handoff` on a `user` message and renders a persistent [ContextHandoffDivider](../../../../src/renderer/components/chat/messages/frame/ContextHandoffDivider.tsx) (`state="committed"`) built on [MessageTimelineMarker](../../../../src/renderer/components/chat/messages/blocks/MessageTimelineMarker.tsx) immediately above that message, unifying all timeline dividers (clear context, compaction, interrupted, conversation reset, and context handoff) with dashed `border-border-subtle` hairlines, muted tertiary labels, 1.5px stroke icons, and a semantic `bg-background` avatar veil that fades on hover/focus while preserving exact branch-accurate markers across reloads, branch switches, and forks.

## Alternatives considered

- **Continue superseding all cross-backend contexts on activation (`supersedeIncompatibleRootsTx`):** Rejected because `A -> B -> A` loses `A`'s native KV/tool/provider state after a single turn on `B` and degrades back to `create_fresh` summary handoffs.
- **Always replay full conversation history on `A -> B -> A`:** Rejected because injecting pre-`A` turns already inside `A`'s native thread duplicates context and bloats tokens; `resume_with_delta` injects only unseen intervening turns up to 16,000 tokens.
- **Eagerly close warm connections during `PATCH` reassignment:** Rejected because exploratory switches (`A -> B -> A` without sending) would pay unnecessary CLI/process/MCP restart latency.
- **Insert a synthetic `system` divider row instead of a `data-handoff` part on the triggering `user` message:** Rejected because synthetic system rows complicate `parentId` ancestry, edit-and-resend branch replacement, and `resolvePreTurnBranchHeadTx` step-back logic. Putting `data-handoff` on the triggering user message ties the divider atomically to that branch turn.
- **Show a confirmation modal when switching Agents on non-empty sessions:** Rejected because lazy cutover + per-backend retention makes switching non-destructive and reversible before sending.

## Consequences

- **Multiple retained backends per Session increase disk footprint until explicit retirement or deletion:** Keeping one active root context per backend (plus referenced sibling/edit/fork/pre-`/clear` roots) preserves native files for `resume_with_delta` and branch/fork edits at the cost of holding those stores/transcripts on disk until explicit retirement (`markReclaimableTx`) or session deletion/purge.
- **Strict branch-divergence fallback (`hasDivergedOutsideBranch`) protects correctness:** Checking `context_id` and `input_context_id` attribution across the entire Session against the exact ancestor ID set `pathRows` prevents off-branch native history leaks on edited/forked branches, falling back conservatively to `create_fresh` when divergence is detected.
- **Channel and connection serialization under `sessionLocks`:** Keeping `agent_channel_session.isActive = false` in the same SQLite write transaction as `agent_session.agent_id` and serializing `reassignSession` and turn admission under `sessionLocks` prevents inbound channel routing or stale warm-connection races during rapid `A -> B -> send` transitions.

## Verification

- AC1 — `AgentSessionContextService.test.ts` (7 passed), `threadOwnershipCutover.test.ts` (12 passed), `PiDurableRuntimeConnection.native.test.ts` (141 tests, 140 passed / 1 pre-existing skipped), and `agentOrphanSweep.test.ts` (12 passed) verify unreferenced same-backend root reclamation alongside retention of referenced same-backend and distinct-backend active contexts and storage.
- AC2 — `threadOwnership.test.ts` (4 passed), `sessionHistory.test.ts` (delta slicing, 16,000-token cap, `data-handoff` stripping), and `AgentSessionRuntimeService.handoff.test.ts` verify `resume_with_delta` selection, bounded delta injection, and `create_fresh` fallback across `hasDivergedOutsideBranch` and `data-clear`.
- AC3 — `pnpm --filter @cherrystudio/agent-runtime-pi-durable test` (20 files, 234 passed / 6 skipped) and `PiDurableRuntimeConnection.native.test.ts` verify `cherry.context-sync:<userMessageId>` writes deliver repeated `A -> B -> A -> B -> A` syncs without `requestId` deduplication while preserving single-turn retry idempotency.
- AC4 — `AgentLifecycleService.workspace.test.ts`, `AgentLifecycleService.recovery.test.ts`, `ClaudeCodeWarmQueryManager.test.ts`, `claudeContext.test.ts`, and `desktopRuntime.integration.test.ts` (3 files, 108 passed / 1 skipped) verify warm connection preservation on `A -> B (no send) -> A` and lazy runtime reconciliation on send.
- AC5 — `AgentSessionService.test.ts` and `AgentChannelService.test.ts` (25 passed) verify atomic `agent_channel_session.isActive = false` on reassignment, `findBySessionId` `isActive = true` filtering, and rejection of standalone child-archive (`ownerSessionId !== null`) reassignment.
- AC6 — `src/main/ipc/handlers/__tests__/ai.test.ts` (63 passed) verifies read-only `ai.agent.session.get_transition_preview` output across `none`, `full`, `delta`, and `native_reuse` without SQLite writes or process spawns.
- AC7 — `useSessionTransitionPreview.test.ts`, `AgentSessionMessages.handoff.test.tsx`, and live Electron CDP QA (`Wave3AgentSwitchQA2`) verify pending handoff divider rendering in `afterMessages` and immediate disappearance on `A -> B -> A` revert before send.
- AC8 — `uiParts.test.ts` (42 passed), `ContextHandoffDivider.test.tsx` (7 passed), `MessageFrame.handoff.test.tsx` (2 passed), `messageListItem.test.ts`, `MessagePartsRenderer.test.tsx`, `CompactionAnchorBlock.test.tsx` (6 passed), `MessageGroup.test.tsx`, `messageEditingDraft.test.ts`, live Electron QA (`Wave3AgentSwitchQA2` persisting 3 committed handoff dividers and native `pi-durable` thread reuse across reload), and Light/Dark Electron captures (`TimelinePolishQA`) verify `data-handoff` persistence, edit/resend stripping, unified dashed divider + avatar veil polish, and reload durability.
- AC9 — `AgentChatSettingsPanel.test.tsx`, `AgentConversationControls.test.tsx`, `useAgentChatRuntimeState.test.tsx`, `useSession.test.ts`, and live Electron QA verify modal-free selector switching on non-empty sessions while workspace selection remains locked.

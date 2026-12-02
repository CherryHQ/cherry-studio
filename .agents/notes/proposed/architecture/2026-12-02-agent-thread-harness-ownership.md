# Agent Note: Separate Product Thread and Harness Thread ownership

Status: proposed

English | [中文](2026-12-02-agent-thread-harness-ownership.zh.md)

## Problem

At baseline `4429e727` (`origin/main` `daf4eb1a`), Cherry Studio mixes Product Thread (`agent_session` and `agent_session_message`) and Harness Thread (`agent_session_context` and `agent_runtime_backend`) responsibilities across overlapping columns and JSON fields:

1. **`agent_session_context.anchorMessageId` is overloaded across three responsibilities.** `branchTx` in [AgentSessionContextService](../../../../src/main/data/services/AgentSessionContextService.ts) walks `parentId` ancestors with `WITH RECURSIVE ... UNION ... LIMIT 1` (without an explicit `ORDER BY depth`) to infer which Harness Thread owns a branch, while `anchorMessageId IS NULL` simultaneously encodes detached contexts across three incompatible detach paths (`detachBranchTx`, retired `pi` detachment, and session-wide detachment). Anchoring a context at `root` or another shared ancestor causes sibling branches created by in-place edits or `/clear` to collide on the same native thread.
2. **N:M checkpoint ownership is forced into a 1:1 message field plus an override map.** When an in-place **Edit and resend** creates a new branch over a shared prefix, each prefix assistant message belongs to both the original native thread and the forked native thread, with different native checkpoints in each. Storing `data.runtimeAnchor` directly on [agent_session_message](../../../../src/main/data/db/schemas/agentSessionMessage.ts) forces [AgentSessionForkOperations](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) and [AgentSessionMessageService](../../../../src/main/data/services/AgentSessionMessageService.ts) to maintain a shadow override map in `checkpointMapping.fork`.
3. **Native thread identifiers are duplicated on product messages.** `agent_session_message.runtimeResumeToken` and `data.nativeSessionId` replicate native thread ownership onto product rows, forcing dual-source lookups (`getLastRuntimeResumeToken`, `getNativeSessionId`) and dual-source orphan-sweep keep-sets (`listAllRuntimeResumeTokens`).
4. **`checkpointMapping` is an overloaded JSON bag.** In [agentSessionContext](../../../../src/main/data/db/schemas/agentSessionContext.ts), a single JSON column mixes adapter projection progress (`root`, `child`), Claude replay metadata (`claudeCodeReplay`), fork checkpoint overrides (`fork`), and handoff flags (`referenceHistory`).
5. **Cross-runtime Agent reassignment exposes conflicting ownership rules.** As seen in [PR #24304](https://github.com/CherryHQ/cherry-studio/pull/24304) and [Issue #25795](https://github.com/CherryHQ/cherry-studio/issues/25795), treating a live branch context as overriding `agent.type` collides with switching runtimes when a user reassigns a Session to an Agent of another runtime. Eagerly detaching contexts and stamping `data.runtimeHistoryOnly` across `agent_session_message` during `PATCH agentId` irreversibly destroys native resume and fork capability even if the user switches back before sending a message or if the target runtime fails on startup, and clobbers sibling branches across the whole Session.
6. **In-memory connection ownership is keyed by `sessionId` instead of `contextId`.** [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) splits connections between `entries` (keyed by `sessionId`) and `secondaryRoots` (keyed by `contextId`), complicating branch switches, background recovery adoption, and lifecycle release.

This note supplements [the runtime contract](./2026-10-17-agent-runtime-contract.md) and [history operation boundaries](./2026-11-08-agent-history-operation-boundaries.md). It partially supersedes [the timeline and context transfer spec](./2026-11-19-agent-session-timeline-and-context-transfer.md) in two specific respects: it adds an immutable `context_id` provenance column across both user and assistant messages (reversing §1's "no assistant context column" restriction), and it replaces indefinite retention of switched-off native storage in §5 with post-cutover `reclaimable` transition and scoped autoGC.

## Proposal

### 1. Core ownership invariants

1. **Product Layer owns only immutable conversation tree facts and display content.** [agent_session](../../../../src/main/data/db/schemas/agentSession.ts), `agent_session_message`, and `agent_session_message_part` store the message tree, branch selection (`activeNodeId`), timeline positions (`pos`), parts, and target Agent configuration (`agentId`, `model`). Product message rows never carry mutable harness liveness flags or tombstones.
2. **Harness Layer owns native thread identity, lifecycle state, N:M checkpoints, handoff delivery state, and storage claims.** `agent_session_context` (the Harness Thread), `agent_session_context_checkpoint`, and [agent_runtime_backend](../../../../src/main/data/db/schemas/agentRuntimeBackend.ts) hold all native execution bindings and storage claims.
3. **Separate "who owns historical provenance" from "where the next turn runs".** Historical provenance for fork, recovery, and diagnostics is resolved exclusively via `message.contextId -> context -> backend.locator.kind`. Next-turn execution routing, model filtering, and UI gating follow the Session's assigned `agent.type`, evaluated against the selected branch's current context through one pure transition policy.

#### Type-level and boundary enforcement

Enforce the invariants above across TypeScript (compile time), Oxlint (module boundaries), and SQLite (persistent runtime boundaries) rather than relying on convention:

```typescript
declare const idKind: unique symbol
type Brand<K extends string> = string & { readonly [idKind]: K }

export type ProductSessionId = Brand<'product-session'>
export type ProductMessageId = Brand<'product-message'>
export type HarnessContextId = Brand<'harness-context'>
export type HarnessBackendId = Brand<'harness-backend'>
export type NativeThreadId = Brand<'native-thread'>

export type HandoffState =
  | { readonly status: 'none'; readonly cutoffMessageId: null }
  | { readonly status: 'pending'; readonly cutoffMessageId: ProductMessageId }
  | { readonly status: 'delivered'; readonly cutoffMessageId: ProductMessageId }

export type PendingHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly backendId: HarnessBackendId
  readonly kind: LiveRuntimeKind
  readonly status: 'pending'
  readonly nativeThreadId: NativeThreadId | null
  readonly handoff: HandoffState
}

export type ActiveHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly backendId: HarnessBackendId
  readonly kind: LiveRuntimeKind
  readonly status: 'active'
  readonly nativeThreadId: NativeThreadId
  readonly handoff: Exclude<HandoffState, { status: 'pending' }>
}

export type ReclaimableHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly backendId: HarnessBackendId
  readonly kind: RuntimeKind
  readonly status: 'reclaimable'
  readonly nativeThreadId: NativeThreadId | null
}

export type HarnessContext =
  | PendingHarnessContext
  | ActiveHarnessContext
  | ReclaimableHarnessContext

export interface TargetAgentRuntime {
  readonly kind: LiveRuntimeKind
  readonly agentId: string
  readonly agentUpdatedAt: string
}

export interface HistoricalProvenance {
  readonly contextId: HarnessContextId
  readonly kind: RuntimeKind
  readonly status: HarnessContext['status']
}

declare const executionPlanProof: unique symbol
declare const checkpointProof: unique symbol
declare const reclaimProof: unique symbol

export type ExecutionPlan =
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'reuse'
      readonly target: TargetAgentRuntime
      readonly context: ActiveHarnessContext
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'create_fresh'
      readonly target: TargetAgentRuntime
      readonly handoffCutoffMessageId: ProductMessageId | null
      readonly supersedesPriorSessionContexts: boolean
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'reject'
      readonly reason: 'local_non_empty_switch' | 'runtime_unavailable'
    }

export interface VerifiedContextCheckpoint {
  readonly [checkpointProof]: true
  readonly context: ActiveHarnessContext
  readonly messageId: ProductMessageId
  readonly anchor: RuntimeForkAnchor
}

export interface VerifiedStorageReclaim {
  readonly [reclaimProof]: true
  readonly backendId: HarnessBackendId
  readonly kind: 'pi-durable' | 'claude-code'
  readonly filePath: string
}

export type ForbiddenHarnessFields = {
  runtimeHistoryOnly?: never
  runtimeAnchor?: never
  nativeSessionId?: never
  runtimeResumeToken?: never
}
```

- **Branded IDs:** `ProductSessionId`, `ProductMessageId`, `HarnessContextId`, `HarnessBackendId`, and `NativeThreadId` prevent mixing session, message, context, and native thread identities across runtime registries (`Map<HarnessContextId, RuntimeEntry>`) and DB calls.
- **State-narrowed `HarnessContext`:** `resumeNativeThread(ctx: ActiveHarnessContext)` guarantees non-null `nativeThreadId` and completed handoff at compile time; `deliverHandoff` accepts only `PendingHarnessContext` with `handoff.status === 'pending'`; `enqueueScopedAutoGc` accepts only `ReclaimableHarnessContext`.
- **Separated runtime role + capability tokens:** `TargetAgentRuntime` and `HistoricalProvenance` are distinct types. `AgentSessionRuntimeService` dispatch accepts only `Exclude<ExecutionPlan, { kind: 'reject' }>` minted by `resolveExecutionTransition`; native fork/edit accepts only `VerifiedContextCheckpoint` minted against `(context, message)` and an `active` context; physical storage unlink accepts only `VerifiedStorageReclaim` minted after shared-claim, live-connection, recovery, and sidecar gates pass.
- **Write-once provenance & `never` guards:** `AgentSessionMessageStoredData` intersects `ForbiddenHarnessFields` (`never`) so tombstone or native anchor properties fail type-checking. Message `contextId` is accepted only at message creation / initial `context_id IS NULL` binding and omitted from message update/patch DTOs.

| Invariant | TypeScript (compile time) | Oxlint (architecture boundary) | SQLite (persistence) |
| --- | --- | --- | --- |
| `active` context owns a `nativeThreadId` | `ActiveHarnessContext.nativeThreadId: NativeThreadId` | — | `CHECK (status != 'active' OR native_thread_id IS NOT NULL)` |
| Pending handoff owns a cutoff | `HandoffState` discriminated union | — | `CHECK (handoff_status != 'pending' OR handoff_cutoff_message_id IS NOT NULL)` |
| N:M checkpoints without dangling edges | `VerifiedContextCheckpoint` proof | Block renderer and `AgentSessionService` from importing checkpoint queries | `PRIMARY KEY (context_id, message_id)` with `ON DELETE CASCADE` on both FKs |
| Product messages stay free of harness tombstones | `ForbiddenHarnessFields` (`never`) + write-once signature | Keep `AgentSessionMessageService` independent of runtime drivers | Drop `runtime_resume_token` after cleanup |
| AutoGC preserves shared/live storage | `VerifiedStorageReclaim` proof + `ReclaimableHarnessContext` | Restrict physical unlink helper imports to `agentOrphanSweep` and scoped autoGC | Re-check zero `pending`/`active` claims and sidecars inside `SequencerByKey` |

### 2. Target data model (append-only SQLite migration)

Deliver the schema evolution through appended migrations in `migrations/sqlite-drizzle/` without rewriting shipped migrations and without adding an `agent_session.runtime_type` column:

```text
agent (target config: type, instructions, model, tools)
  │ 1:N (mutable target assignment)
  ▼
agent_session (Product Thread: id, ownerSessionId, type, agentId, workspaceId, model, activeNodeId, lastPos)
  ├── 1:N ──▶ agent_session_message
  │             + contextId (nullable FK -> agent_session_context.id, immutable provenance for user & assistant)
  │             - deprecate & drop later: runtimeResumeToken, data.nativeSessionId, data.runtimeAnchor
  │             - prohibit: data.runtimeHistoryOnly
  │
  └── 1:N ──▶ agent_session_context (Harness Thread)
                + status: 'pending' | 'active' | 'reclaimable' (CHECK: status != 'active' OR native_thread_id IS NOT NULL)
                + handoffCutoffMessageId: text nullable (points to branch cutoff message for reference history)
                + handoffStatus: 'none' | 'pending' | 'delivered'
                ~ checkpointMapping: restricted strictly to adapter projection/replay ('root', 'child', 'claudeCodeReplay')
                - deprecate & drop later: anchorMessageId, bindingState
                │
                ├── 1:N ──▶ agent_session_context_checkpoint
                │             PK (contextId, messageId), ON DELETE CASCADE to both parents
                │             checkpoint (opaque RuntimeForkAnchor JSON)
                │
                └── N:1 ──▶ agent_runtime_backend (physical storage locator & recovery flag)
```

Key table rules:

- **`agent_session_context` status replaces `bindingState` and `anchorMessageId IS NULL`:**
  - `pending`: reserved intent before native storage/thread creation is confirmed.
  - `active`: bound to a live native thread (`nativeThreadId IS NOT NULL`); eligible for resume, native fork/edit, and orphan-sweep storage protection.
  - `reclaimable`: retired by runtime switch, retired `pi` migration, missing-file rebuild, or branch replacement; ineligible for resume or native fork/edit, and releases its storage claim for GC while keeping the metadata row so `agent_session_message.contextId` remains valid.
- **Explicit handoff tracking:** `handoffCutoffMessageId` and `handoffStatus` (`'none' | 'pending' | 'delivered'`) replace `checkpointMapping.referenceHistory: true`. [readSessionHistory](../../../../src/main/ai/agentSession/sessionHistory.ts) reads product history up to `handoffCutoffMessageId` when `handoffStatus === 'pending'`, and transitions `handoffStatus` to `'delivered'` atomically with native admission/activation so reference history is injected once and recovered idempotently.
- **Unified `context_id` on `agent_session_message`:** Both `user` inputs (evolving `inputContextId`) and `assistant` runs carry an immutable `context_id` referencing `agent_session_context.id` (nullable for imported history or pure local system rows), indexed by `(context_id)` for fast reference checks.
- **Composite checkpoint table `agent_session_context_checkpoint`:** Keyed by `PRIMARY KEY (context_id, message_id)` with secondary index on `(message_id)`. Both `context_id` and `message_id` enforce `ON DELETE CASCADE`, eliminating stale checkpoint entries when messages or sessions are deleted and allowing shared-prefix edits to store distinct checkpoints for `H_old` and `H_new` without mutating prior rows.

### 3. Branch context resolution and pure `resolveExecutionTransition`

Replace recursive `anchorMessageId` ancestor walking with two deterministic functions:

1. **`resolveBranchContext(sessionId, branchHead)`:** Walk backward from `branchHead` along `parentId` to the nearest message row with `contextId != null`, stopping immediately if a `data-clear` boundary is crossed. In steady state this inspects only `branchHead` (O(1)) and never collides across sibling branches anchored at a shared ancestor.
2. **Pure `resolveExecutionTransition(input)`:** Given `targetAgent` (`type`, `localProviderId`), `branchContext` (the resolved context + backend, if any), and `hasReferenceHistory`:
   - If `!branchContext` -> `{ kind: 'create_fresh', handoffCutoffMessageId: hasReferenceHistory ? branchHead : null }`.
   - If `branchContext.status !== 'active'` (e.g., retired `pi`, `reclaimable`, missing-file rebuild) -> `{ kind: 'create_fresh', handoffCutoffMessageId: hasReferenceHistory ? branchHead : null }`.
   - If `branchContext.backend.locator.kind !== targetAgent.type` (cross-runtime reassignment) -> `{ kind: 'create_fresh', handoffCutoffMessageId: hasReferenceHistory ? branchHead : null }`.
   - If `targetAgent.type === 'local'` and the provider changed -> retain existing local non-empty session restriction (`reject`) or create fresh on empty sessions.
   - Otherwise (`branchContext.status === 'active'` and runtime matches) -> `{ kind: 'reuse', context: branchContext }`.

Four previously separate mechanisms — imported history continuation, retired `pi`/`dsh` continuation, missing native storage rebuild, and cross-harness Agent switching — collapse into the single `create_fresh(handoffCutoffMessageId)` primitive.

### 4. Cross-harness reassignment and post-cutover scoped autoGC

Reassignment between `claude-code` and `pi-durable` uses lazy database cutover plus immediate post-cutover storage reclamation (no indefinite retention of switched-off native storage):

1. **On `PATCH /agent-sessions/:sessionId` (and internal `agentSessionService.update` / [AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) `reassignSession`):**
   - Acquire the Session lock, verify the Session has no unsettled active runs, queued inputs, or in-flight deliveries, and close live runtime connections whose runtime no longer matches `target.type`.
   - Update `agent_session.agentId` (and child archives' `agentId`) and clear incompatible `agent_session.model` overrides.
   - **Do NOT mutate `agent_session_context`, `agent_session_context_checkpoint`, or `agent_session_message` during `PATCH`.** Switching back before sending resumes the prior `active` context losslessly, and if the target runtime fails to initialize or submit the first turn, the prior harness thread remains untouched.
2. **On the first real turn after a runtime switch:**
   - `resolveExecutionTransition` returns `create_fresh(handoffCutoffMessageId = branchHead)`.
   - Main creates `H2` (`status = 'pending'`, `handoffStatus = 'pending'`, `handoffCutoffMessageId = branchHead`), persists the new user input with `contextId = H2.id`, and supplies reference history from `readSessionHistory(sessionId, H2.handoffCutoffMessageId)` to the target driver.
   - Once `H2` confirms native admission/activation (`status -> 'active'`, `handoffStatus -> 'delivered'`), in the **same synchronous `withWriteTx`**:
     - Transition all prior non-`H2` contexts belonging to that `sessionId` (except live subagent contexts still claimed elsewhere) to `status = 'reclaimable'`.
     - Leave all product `agent_session_message`, part, and attachment rows untouched so historical conversation content remains readable.
3. **Post-cutover scoped autoGC (outside the send hot path):**
   - Immediately after the cutover commit succeeds, enqueue an asynchronous **scoped autoGC** pass targeting only the newly `reclaimable` contexts' `backendId` / `nativeThreadId` through the owning driver's per-backend `SequencerByKey`.
   - Enforce strict shared-storage safety gates before unlinking any file on disk:
     - **Pi Durable (`reclaimable` backend store `.sqlite`):** Unlink only when zero `agent_session_context` rows with `status IN ('pending', 'active')` reference `backendId` (protecting independent Session forks and active child archives sharing the same store), no live backend owner exists in [PiDurableRuntimeDriver](../../../../src/main/ai/runtime/piDurable/PiDurableRuntimeDriver.ts), `backend.needsRecoveryCheck = false`, and no `-wal`, `-shm`, or `-journal` sidecar files exist.
     - **Claude Code (`reclaimable` transcript `.jsonl`):** Unlink only when zero `agent_session_context` rows with `status IN ('pending', 'active')` and no open runtime connections claim `nativeThreadId`.
   - Explicitly `reclaimable` DB-tracked targets bypass heuristic mtime `freshnessGateMs` used for unknown disk files; if a resource is currently locked, busy, or has unsettled sidecars, scoped autoGC leaves it on disk without error and [agentOrphanSweep](../../../../src/main/ai/agents/agentOrphanSweep.ts) reclaims it on the next scheduled pass.

### 5. Edit, Fork, Subagents, and Runtime Connection Ownership

- **In-place Edit:** Given target user input `u_target` and its preceding boundary `prev`:
  - Look up `agent_session_context_checkpoint` at `(u_target.contextId, prev.id)`.
  - If a checkpoint exists and `u_target.contextId` is `active`, call the driver's native fork, write remapped prefix checkpoints into `agent_session_context_checkpoint` for `H_new` (never modifying `H_old`'s checkpoint rows), replace the edited subtree, and record `u_new.contextId = H_new.id`.
  - If no checkpoint exists (initial input, or first input after runtime switch, `/clear`, history import, or retired `pi`), allocate a fresh `H_new` (`handoffCutoffMessageId = prev.id === root ? null : prev.id`, `handoffStatus = 'pending'`) without calling native fork.
  - When replacing an edited branch drops the last remaining references to an old branch's exclusive `contextId` (no live messages reference it), transition that orphaned context to `reclaimable` and enqueue scoped autoGC.
- **Independent Fork:** Validate that the selected assistant message `m` has a `contextId` pointing to an `active` context and a row in `agent_session_context_checkpoint(m.contextId, m.id)`. Prefixes spanning `/clear` boundaries group directly by `message.contextId`; historical segments whose context is `reclaimable` or `null` copy purely as product messages with `contextId = null`.
- **Subagents:** Child archives retain `parentContextId`, `spawnToolCallId`, and `ownerSessionId`, inherit `backendId`, and count as `pending`/`active` claims blocking premature autoGC of shared Durable stores.
- **`AgentSessionRuntimeService` convergence:** Replace the split `entries` (`Map<sessionId, ...>`) + `secondaryRoots` (`Map<contextId, ...>`) structure with a primary registry `Map<contextId, RuntimeEntry>` plus a lightweight `Map<sessionId, contextId>` active foreground pointer for UI streaming and stop actions.

### 6. Populated-DB backfill and Multi-Version Upgrade / Dirty-Data Stress Testing

Because real user databases span multiple historical schema eras (`data.parts` inline JSON, flat message lists before tree constraints, pre-context sessions, `dsh`/`pi` runtime rows, and `local` CLI providers), the migration and test plan requires explicit guarantees and stress verification:

1. **O(N) set-based backfill rules:**
   - Do NOT evaluate recursive CTEs per message row. Backfill `message.context_id` in linear passes from `agent_session_context` anchors/trees and message lineage, preserving `input_context_id` where valid.
   - Backfill `agent_session_context_checkpoint` with `fork` mappings taking precedence over `message.data.runtimeAnchor` (`INSERT ... ON CONFLICT DO UPDATE`), filtering with `WHERE EXISTS (SELECT 1 FROM agent_session_message ...)` and `json_valid(...)` guards so deleted or malformed legacy rows cannot trigger `FOREIGN KEY` or JSON parse failures.
   - Normalize `dsh` / `pi` agents to `pi-durable`, mark retired `pi` contexts and dangling-anchor contexts (`anchor_message_id` missing from `agent_session_message`) as `reclaimable`, and mark valid bound contexts as `active`.
2. **Six-baseline upgrade matrix:** Using real file-backed SQLite databases via `setupTestDatabase({ beforeMigration })` and `baselineMigrationsFolder` (following [applyMigrations.populated.test.ts](../../../../src/main/data/db/__tests__/applyMigrations.populated.test.ts) and [agentNativeContextMigration.test.ts](../../../../src/main/data/db/__tests__/agentNativeContextMigration.test.ts)), verify direct migrate-forward from all six shipped baselines:
   - `v2.1.6` (`0026_clammy_the_renegades`) — pre-context, inline `data.parts`, `dsh`/`pi`/`claude-code`, `runtime_resume_token`-only.
   - `v2.1.10` (`0029_sloppy_pandemic`) — last baseline before `0031_agent_native_contexts`.
   - `v2.2.0` (`0035_agent_session_task_ownership`) — early `agent_session_context` + `parent_id` without tree constraints, inline `data.parts`.
   - `v2.2.2` (`0037_agent_avatar`) — V1→V2 bridge baseline prior to `0039`/`0040` tree backfill/constraints and `0042` part extraction.
   - `v2.2.4` (`0043_agent_session_head_recovery`) — part storage + tree constraints + `checkpoint_mapping` (`root`/`child`/`fork`) + mixed runtimes.
   - `v2.2.6` (`0044_agent_provider_storage`) — `local` CLI provider bindings (`agent_provider`, `local_provider_id`, `local_model`).
3. **Ten dirty-data fault scenarios (injected across the baselines):**
   - Dangling `anchor_message_id` pointing to deleted/non-existent messages.
   - `checkpoint_mapping.fork` referencing deleted `message_id`s, `NULL`/`""`/`"{}"`, or malformed `runtimeAnchor` JSON.
   - Colliding `(context_id, message_id)` checkpoints present in both `message.data.runtimeAnchor` and `checkpoint_mapping.fork`.
   - Equal auto-increment Durable `conversationId` values (`"1"`) across distinct Durable backends within one Session (`/clear` or Edit).
   - Shared-ancestor `anchor_message_id` with two diverging sibling branches and mixed runtimes.
   - Orphan Sessions (`agent_id = NULL`), soft-deleted `pi`/`dsh` Agents, soft-deleted Sessions with `owner_session_id` child archives.
   - Legacy `runtime_resume_token`-only messages with zero `agent_session_context` rows.
   - Mid-flight unsettled records (`status = 'pending'`, `delivery_status IN ('accepted', 'delivering')`, `data.stagedFollowup = 1`, `needs_recovery_check = 1`, `input_context_id` pointing to a previously detached context).
   - Subagent child archives sharing a Durable backend with root and forked sessions.
   - Backup-restore replay from an older snapshot (`v2.2.2`/`v2.2.4`) onto an upgraded binary.
4. **Three verification tiers + real-DB replay:**
   - **Tier 1 (DB integrity):** `PRAGMA integrity_check = ok`, `PRAGMA foreign_key_check = []`, zero loss of message parts/attachments/FTS5 rows, and strict idempotency on double `applyMigrations` + `SeedRunner`.
   - **Tier 2 (Post-upgrade service flows):** Reading every migrated Session without error, continuing retired `pi` and imported Sessions via `handoffCutoffMessageId`, reassigning + switch-back + cutover + scoped autoGC (verifying shared-fork preservation), and native fork/edit on new turns.
   - **Tier 3 (Scale stress & query-plan verification):** Synthetic populated database with 50,000+ messages, 200,000+ parts, 1,000+ contexts, 2,000-deep chains, and 20-way sibling trees measuring migration wall-clock time (asserting linear scaling without O(N²) stalls) and verifying `EXPLAIN QUERY PLAN` avoids full table scans on hot paths (`resolveBranchContext`, `listSessionMessages`, `reclaimableDurableBackends`, `readHistoryActions`), paired with a non-destructive local `cherry.db` copy replay diagnostic script.

### 7. Phased rollout and PR #24304 alignment

1. **Step 0 (Scope PR #24304):** Remove commit `239cca65` (`data.runtimeHistoryOnly` and eager `PATCH` detachment) from PR #24304 so PR #24304 lands cleanly as legacy `pi` retirement (`AC1`–`AC4`) without writing temporary per-message tombstones into production SQLite files.
2. **Step 1 (Spec PR):** Approve and establish this Spec as the shared target contract.
3. **Step 2 (Schema, Cutover, AutoGC, and Upgrade Stress Suite):** Land the appended SQLite migration + O(N) backfill, unified `contextId` + `resolveBranchContext` + `resolveExecutionTransition`, lazy cross-harness switching + scoped autoGC, and the 6-baseline dirty-data & scale stress tests.
4. **Step 3 (Legacy Cleanup & Runtime Service Convergence):** Drop deprecated columns (`anchorMessageId`, `bindingState`, `runtimeResumeToken`), remove legacy `detach*Tx` variants and `checkpointMapping.fork` compatibility shims, and converge `AgentSessionRuntimeService` onto `Map<contextId, RuntimeEntry>`.

## Alternatives considered

- **Eager detach + `message.data.runtimeHistoryOnly` tombstones on `PATCH agentId` (PR #24304 commit `239cca65`):** Rejected because `PATCH` destructively mutates `agent_session_context` and `agent_session_message` before the target runtime runs, breaks lossless switch-back, clobbers sibling branches session-wide, and forces `runtimeHistoryOnly` filters into 10+ unrelated query paths.
- **Indefinite retention of switched-off native storage (`sealed` status in `2026-11-19` §5):** Rejected to avoid retaining orphaned multi-runtime transcripts/SQLite stores indefinitely and supporting cross-runtime native fork on superseded segments. Product messages remain readable and serve as handoff context while native storage is reclaimed after confirmed cutover.
- **Adding `agent_session.runtime_type` column:** Rejected because it introduces a third synchronized state alongside `agent.type` and `agent_runtime_backend.locator.kind`.
- **Adopting T3Code's full Event Sourcing (`orchestration_v2_events` + outbox + 15 projection tables) or dropping Cherry's in-session message tree:** Rejected as unnecessary churn for Cherry's local synchronous `better-sqlite3` engine; Cherry adopts T3Code's clean entity boundaries (`AppThread` vs `ProviderThread`, explicit lifecycle status, immutable run attribution, pure transition policy, and explicit handoff state) while keeping synchronous SQLite transactions and sibling branch trees.

## Acceptance criteria

- AC1 — Immutable `context_id` attribution on `agent_session_message` and the `(context_id, message_id)` `agent_session_context_checkpoint` table store distinct checkpoints for shared-prefix in-place edits and `/clear` segments without overwriting prior branches or using `checkpointMapping.fork`. (verification: SQLite unit and integration tests — implementation owner)
- AC2 — `resolveBranchContext` and `resolveExecutionTransition` select reuse vs. fresh-context handoff deterministically across empty sessions, imported history, retired `pi`/`dsh`, missing native files, and cross-runtime reassignment without shared-ancestor collisions across sibling branches. (verification: unit and SQLite integration tests — implementation owner)
- AC3 — Reassigning a Session between Claude Code and Pi Durable closes incompatible live connections without mutating contexts or messages; switching back before sending resumes the original native thread losslessly, and a failed first turn on the target runtime preserves the prior native thread. (verification: SQLite and runtime integration tests — implementation owner)
- AC4 — When the target runtime's first turn commits (`pending -> active` and `handoff_status = 'delivered'`), superseded contexts in that Session transition atomically to `reclaimable`, prior turns remain readable and reject native fork/edit as `legacy_history`, and eligible new turns support both fork and edit-and-resend. (verification: SQLite and Electron tests — implementation owner)
- AC5 — Scoped autoGC asynchronously reclaims `reclaimable` Claude Code transcripts and Pi Durable SQLite stores once unshared and settled, preserves storage still claimed by any `pending`/`active` context (including independent Session forks and subagents), live connections, `needs_recovery_check = 1`, or SQLite sidecars, and falls back to scheduled `agentOrphanSweep` on transient skips. (verification: SQLite and filesystem integration tests — implementation owner)
- AC6 — `agent_session_context.status` (`pending | active | reclaimable`) replaces `anchor_message_id IS NULL` liveness overloading and the three `detach*Tx` variants, and orphan sweep derives its keep-set solely from `agent_session_context` and live runtime claims without reading `agent_session_message.runtime_resume_token`. (verification: SQLite unit and orphan sweep tests — implementation owner)
- AC7 — `AgentSessionRuntimeService` indexes runtime entries by `contextId` with a foreground session pointer, removing the split `entries`/`secondaryRoots` ownership path while preserving background recovery and branch switching. (verification: runtime unit and integration tests — implementation owner)
- AC8 — Populated migrate-forward tests upgrade real file-backed SQLite databases directly from all six release baselines (`v2.1.6`/`0026`, `v2.1.10`/`0029`, `v2.2.0`/`0035`, `v2.2.2`/`0037`, `v2.2.4`/`0043`, `v2.2.6`/`0044`) seeded with all ten dirty-data fault scenarios and pass `PRAGMA integrity_check = ok`, zero `foreign_key_check` violations, full message/part/attachment/FTS preservation, and idempotent re-runs. (verification: populated SQLite migration test suite — implementation owner)
- AC9 — Post-upgrade integration checks on migrated databases pass for reading all historical sessions, continuing retired `pi` and imported sessions via handoff, reassigning + switch-back + cutover + autoGC, and native fork/edit on newly created turns. (verification: SQLite integration tests — implementation owner)
- AC10 — Scale stress testing on a synthetic 50,000+ message populated database (including 2,000-deep chains, 20-way sibling trees, and shared Durable backends) completes migration without O(N²) stalls and verifies indexed `EXPLAIN QUERY PLAN` plans on hot queries, accompanied by a non-destructive local `cherry.db` copy replay check script. (verification: stress test and local DB replay harness — implementation owner)
- AC11 — Type-level and Oxlint negative fixtures reject harness tombstones or native anchors on `AgentSessionMessageStoredData`, disallow passing `PendingHarnessContext` or `ReclaimableHarnessContext` to resume/fork paths, and reject dispatching or unlinking storage without minted `ExecutionPlan`, `VerifiedContextCheckpoint`, or `VerifiedStorageReclaim` proofs. (verification: TypeScript typecheck and local Oxlint fixtures — implementation owner)

## Risks

- Real user SQLite files from intermediate releases may contain unanticipated dirty combinations beyond the ten modeled scenarios (mitigated by testing real `cherry.db` copies with the non-destructive replay script prior to release).
- Backfilling `context_id` on deep or wide message trees could regress startup latency if implemented with per-row recursive queries instead of linear set-based or topological passes.
- Scoped autoGC could race with concurrent fork publication, backup restore, or Durable sidecar creation if unlinking bypasses the driver's per-backend `SequencerByKey` or omits re-checking DB claims and file inode/sidecar state immediately before deletion.
- Local CLI sessions retain the non-empty reassignment restriction until a dedicated local CLI handoff protocol is specified.
- During Step 2 before Step 3 cleanup removes deprecated columns, dual-read compatibility shims must not introduce write drift between `context_id` / `status` and legacy columns.

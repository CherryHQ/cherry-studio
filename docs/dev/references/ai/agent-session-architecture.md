---
description: End-to-end Agent Session architecture — Product vs. Harness Thread ownership, schema, transition policy, handoff, scoped autoGC, and module boundaries
sources:
  - src/main/ai/agentSession/threadOwnership.ts
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
  - src/main/ai/agentSession/handoffBudget.ts
  - src/main/ai/agentSession/inlineHandoffGuard.ts
  - src/main/ai/agentSession/sessionHistory.ts
  - src/main/ai/agentSession/nativeSubmission.ts
  - src/main/ai/agentSession/localContext.ts
  - src/main/ai/agentSession/persistence/AgentSessionMessageBackend.ts
  - src/main/ai/agentSession/fork
  - src/main/ai/streamManager/context/AgentChatContextProvider.ts
  - src/main/ai/agents/AgentLifecycleService.ts
  - src/main/ai/agents/agentOrphanSweep.ts
  - src/main/ai/runtime/registerDrivers.ts
  - src/main/ai/runtime/verifiedStorageUnlink.ts
  - src/main/ai/runtime/claudeCode/claudeContext.ts
  - src/main/ai/runtime/piDurable/durableContext.ts
  - src/main/ai/runtime/piDurable/PiDurableRuntimeDriver.ts
  - src/main/data/db/schemas/agentSession.ts
  - src/main/data/db/schemas/agentSessionMessage.ts
  - src/main/data/db/schemas/agentSessionContext.ts
  - src/main/data/db/schemas/agentSessionContextCheckpoint.ts
  - src/main/data/db/schemas/agentDurableStore.ts
  - src/main/data/services/AgentSessionContextService.ts
  - src/main/data/services/AgentSessionMessageService.ts
  - src/main/data/services/AgentSessionForkService.ts
  - src/main/data/services/AgentChannelService.ts
  - src/main/data/services/retiredAgentRuntimeMigration.ts
  - src/main/data/db/seeding/seeders/RetiredAgentRuntimeSeeder.ts
  - src/main/ipc/handlers/ai.ts
  - src/shared/ipc/schemas/ai.ts
  - src/shared/data/types/uiParts.ts
  - src/renderer/pages/agents/components/AgentSessionMessages.tsx
  - src/renderer/components/chat/messages/frame/MessageFrame.tsx
  - packages/agent-runtime-pi-durable/src/runtime.ts
  - migrations/sqlite-drizzle/0047_agent_thread_harness_ownership.sql
  - migrations/sqlite-drizzle/0049_remove_legacy_pi_runtime_kind.sql
  - scripts/lint/__tests__/thread-ownership-boundary.test.ts
---

# Agent Session Architecture

Architectural map of how Cherry Studio models, persists, dispatches, forks, switches, and garbage-collects Agent Sessions across the Renderer, Main AI pipeline, Runtime Drivers, and SQLite Data Layer.

## Layered overview

Agent Sessions separate user-visible conversation trees (**Product Threads**) from native runtime executions and disk state (**Harness Threads**).

```mermaid
flowchart TD
  Renderer["Renderer (useQuery, Composer, Message Tree UI)"]
  IPC["IpcApi & DataApi Handlers (ai.ts, agentSessions.ts)"]
  Stream["AiStreamManager & AgentChatContextProvider"]
  Host["AgentSessionRuntimeService, threadOwnership, sessionHistory, Fork & Delivery"]
  Drivers["runtimeDriverRegistry (PiDurable, ClaudeCode, Local) & verifiedStorageUnlink"]
  Data["Data Services (AgentSessionService, MessageService, ContextService, ForkService)"]
  Storage["SQLite Tables + On-disk Native Storage (Durable .sqlite, Claude .jsonl)"]

  Renderer --> IPC
  IPC --> Stream
  IPC --> Host
  IPC --> Data
  Stream --> Host
  Host --> Drivers
  Host --> Data
  Data --> Storage
  Drivers --> Storage
```

| Layer | Modules | Owns |
|---|---|---|
| IPC & Stream Ingress | `src/main/ipc/handlers/ai.ts`, `AgentChatContextProvider`, `AiStreamManager`, `AiService.streamText()` | Dispatch locking, pre-turn user/assistant persistence, active-stream routing, live follow-up injection vs. fresh execution |
| Session & Lifecycle Host | `AgentSessionRuntimeService`, `threadOwnership.ts`, `handoffBudget.ts`, `inlineHandoffGuard.ts`, `sessionHistory.ts`, `nativeSubmission.ts`, `RootMessageProjection`, `AgentSessionMessageBackend`, `AgentSessionForkOperations`, `AgentSessionDeliveryService`, `AgentLifecycleService` | Execution transition policy, unified handoff capacity budgeting & rollover admission, inline slash-command guards, reference-history handoff & omission manifests, projection & persistence orchestration, fork/edit coordination, archive/restore/purge/backup quiescing |
| Runtime Drivers | `runtimeDriverRegistry`, `PiDurableRuntimeDriver`, `LazyClaudeCodeRuntimeDriver`, `ClaudeCodeRuntimeDriver`, `LocalRuntimeDriver`, `verifiedStorageUnlink.ts` | Concrete SDK/process lifecycle, native thread reservation, opaque checkpoints, workspace relocation, scoped transcript/store reclamation |
| SQLite Data Layer | `AgentSessionService`, `AgentSessionMessageService`, `AgentSessionContextService`, `AgentSessionForkService` | Synchronous `better-sqlite3` transactions, message DAG & parts, `agent_session_context` lifecycle rows, N:M checkpoints, recursive claim queries (never imports `src/main/ai/**`) |

## Product Thread vs. Harness Thread model

Every Agent Session maintains two orthogonal structures with distinct lifetimes:

- **Product Thread (`agent_session`, `agent_session_message`, `agent_session_message_part`)** owns the immutable user-facing conversation tree, branch selection (`active_node_id`), ordered message parts, timeline positions (`pos`), and mutable target Agent configuration (`agent_id`, per-session `model` override).
- **Harness Thread (`agent_session_context`, `agent_session_context_checkpoint`, `agent_durable_store`)** owns runtime kind (`runtime_kind`), provider/store/configDir references (`local_provider_id`, `durable_store_id`, `runtime_meta`), native thread identities (`native_thread_id`), lifecycle state (`status`), N:M fork/edit checkpoints, reference-history handoff state, and Pi Durable SQLite store claims.

```mermaid
erDiagram
  agent ||--o{ agent_session : "agent_id (target config)"
  agent_session ||--o{ agent_session_message : "session_id"
  agent_session_message ||--o{ agent_session_message_part : "message_id"
  agent_session ||--o{ agent_session_context : "session_id"
  agent_durable_store |o--o{ agent_session_context : "durable_store_id (pi-durable)"
  agent_session_context ||--o{ agent_session_context : "parent_context_id (subagent)"
  agent_session_context ||--o{ agent_session_context_checkpoint : "context_id"
  agent_session_message ||--o{ agent_session_context_checkpoint : "message_id"
  agent_session_context ||--o{ agent_session_message : "context_id / input_context_id"
```

### Separation of provenance and routing

1. **Historical provenance stays fixed:** For fork eligibility, in-place edits, recovery, and diagnostics, a message's owning runtime is resolved strictly through `message.context_id -> agent_session_context.runtime_kind` (plus `durable_store_id` / `local_provider_id` / `runtime_meta.configDir`). Reassigning a Session to another Agent never rewrites `context_id` or existing message payloads.
2. **Next-turn routing follows the Session's Agent:** Model filtering, UI capabilities (`AGENT_RUNTIME_CAPABILITIES[agent.type]`), and next-turn runtime selection follow `agent_session.agent_id -> agent.type`, evaluated against the selected branch's current context by `resolveExecutionTransition`.

### Context lifecycle and handoff state machines

| Field | Values | Semantics |
|---|---|---|
| `agent_session_context.status` | `pending` \| `active` \| `reclaimable` | `pending` before native creation/admission is confirmed; `active` when bound to a non-null `native_thread_id` eligible for resume, fork/edit, and GC protection (up to one active root context **per backend** per Session branch segment); `reclaimable` once superseded by same-backend replacement, `/clear`, session deletion/purge, retired `pi`, branch replacement, or missing-storage rebuild while keeping metadata so `message.context_id` remains valid |
| `agent_session_context.handoff_status` | `none` \| `pending` \| `delivered` | Tracks one-time reference-history injection via `handoff_cutoff_message_id` (`none` when cold/native-only; `pending` until native admission succeeds; `delivered` atomically upon activation) |

## Compile-time, boundary, and database enforcement

Ownership boundaries are enforced at compile time, lint time, and SQLite write time:

| Invariant | TypeScript (compile time) | Lint boundary | SQLite persistence |
|---|---|---|---|
| Distinct domain identifiers | Branded types (`ProductSessionId`, `ProductMessageId`, `HarnessContextId`, `DurableStoreId`, `NativeThreadId`) in `src/main/ai/agentSession/threadOwnership.ts` | — | Foreign keys across sessions, messages, contexts, and durable stores |
| `active` context has a native thread | `ActiveHarnessContext` (`status: 'active'`, non-null `NativeThreadId`, `handoff` excludes `'pending'`) | — | `CHECK (status != 'active' OR native_thread_id IS NOT NULL)` |
| Pending handoff carries a cutoff | `HandoffState` discriminated union (`PendingHarnessContext`) | — | `CHECK (handoff_status != 'pending' OR handoff_cutoff_message_id IS NOT NULL)` |
| Valid transition & N:M checkpoints | `ExecutionPlan` (`reuse` \| `resume_with_delta` \| `create_fresh`) proof (`resolveExecutionTransition`) and `VerifiedContextCheckpoint` proof (`mintVerifiedContextCheckpoint`) | Renderer and `AgentSessionService` cannot import `agentSessionContextCheckpoint.ts`; `AgentSessionMessageService` cannot import runtime drivers | `PRIMARY KEY (context_id, message_id)` with `ON DELETE CASCADE` on both foreign keys |
| Product messages free of harness tombstones | `ForbiddenHarnessFields` (`never` for `runtimeHistoryOnly`, `runtimeAnchor`, `nativeSessionId`, `runtimeResumeToken`) on `AgentSessionMessageStoredData` | Enforced via `scripts/lint/__tests__/thread-ownership-boundary.test.ts` | Root/parent integrity check (`(role = 'root') = (parent_id IS NULL)`) |
| Safe physical storage reclamation | `VerifiedStorageReclaim` proof (`mintVerifiedStorageReclaim`) paired with `ReclaimableHarnessContext` | `unlinkVerifiedStorage` import restricted to `agentOrphanSweep.ts` and `registerDrivers.ts` / `PiDurableRuntimeDriver.ts` | Zero `pending`/`active` claims verified inside SQLite before unlink |

## Turn dispatch, branch resolution, and handoff

A normal or cross-runtime turn flows through seven coordinated steps:

1. **Dispatch persistence (`AgentChatContextProvider.persistDispatchTx`)**: On `append`, Main leaves `context_id = null` on the new `user` and `assistant(pending)` rows so execution binds the actual target context (reusing an active context, rebuilding a missing durable store, starting cold, or cutting over across runtimes/providers); only explicit edit reservations stamp `context_id` on the edited `user` input while leaving `assistant(pending)` unstamped until execution attribution.
2. **Pre-turn branch inspection (`inspectTurnBranchTx`)**: When `prepareDurableBranch` (`src/main/ai/runtime/piDurable/durableContext.ts`), `prepareClaudeBranch` (`src/main/ai/runtime/claudeCode/claudeContext.ts`), or `resolveLocalLaunch` (`src/main/ai/agentSession/localContext.ts`) runs after dispatch, `inspectTurnBranchTx` returns a structured `TurnBranchView` (`settled` | `unclaimed_pending` | `reserved_pending`). For an unsubmitted turn (`assistant(pending)` over an unbound `user` row with `inputContextId === null && nativeInputId === null && pos === null`), it always anchors `settledHead` and `hasVisibleHistory` at `parent.parentId` for fresh handoff or rebuilds, while preserving an explicit non-`reclaimable` reservation (`reserved_pending`) as `branchContext`.
3. **Branch context resolution (`resolveBranchOwnershipTx` -> `resolveBranchContextTx`)**: Walks backward along `agent_session_message.parent_id` from the settled branch head to the nearest row with `context_id != null`, stopping immediately at `root` or a `data-clear` boundary (or falling back to matching `handoffCutoffMessageId` contexts; zero cross-branch collision on shared ancestors).
4. **Pure transition policy (`planSessionTransitionTx` & `resolveExecutionTransition`)**:
   - Returns `reuse` when `latestContext` (via `resolveBranchContextsTx`) is `active` and matches `target`'s backend tuple (`runtimeKind`, `localProviderId`, `configDir`), or when `matchingActiveContext` is `active` with `!hasDivergedOutsideBranch` and `deltaMessageCount === 0`.
   - Returns `resume_with_delta` (`lastSeenMessageId`, `deltaMessageCount`) when switching back to a backend (`A -> B -> A`) that still holds a retained `active` root context `matchingActiveContext` after the latest `data-clear` boundary, has not been retired on that branch by a newer completed cross-backend manual `/compact` anchor (`trigger === 'manual'`, leaving sibling branches and automatic compactions unaffected), has `deltaMessageCount > 0`, and passes the branch-divergence guard (`!hasDivergedOutsideBranch`, meaning `matchingActiveContext` has no message rows in the session outside the current branch ancestry). Native execution resumes `matchingActiveContext` directly and injects only the intervening delta turns unless pre-admission capacity evaluation triggers a single-shot rollover to a fresh context.
   - Otherwise returns `create_fresh` with `handoffCutoffMessageId = hasVisibleHistory ? preTurnBranchHead : null` (`supersedesPriorSessionContexts: false` in `planSessionTransitionTx` so other backends' active contexts remain retained; `true` only when same-backend replacement or legacy `resolveExecutionTransition` applies) — unifying cold start, imported history, retired `pi`/`dsh`, `/clear`, cross-backend manual `/compact` retirement, missing native storage rebuild, cross-harness Agent switching, and `local` provider switching into one path.
5. **Unified handoff capacity budgeting, pre-admission rollover, clamped history & inline delivery guards (`handoffBudget.ts`, `sessionHistory.ts`, `inlineHandoffGuard.ts`, Pi Durable seeds)**: `handoffStatus` and `handoffCutoffMessageId` are the sole state for one-shot product-history handoff; no projection flag participates. Before `turn-admitted` on `resume_with_delta` (and before serialization on `full` handoffs), `evaluateHandoffBudget` in `handoffBudget.ts` evaluates effective window capacity using `ThreadContextUsage` (`free`, `reserved`, `outputReservation`, and L1 non-`messages` included categories -> L2 observed/config+baseline -> L3 fallback, never double-subtracting static overhead in delta mode) and current-turn input tokens (`estimateCurrentTurnInputTokensBpe`, covering text BPE, lightweight image header dimensions, and path-manifest token costs for path-forwarded filesystem `file://` non-image attachments). Every fresh or non-rolled-over delta decision preserves `MIN_HANDOFF_FLOOR_TOKENS = MIN_DELTA_FLOOR_TOKENS = 512` (`existingThreadBudget` on `rollover-fresh`) so conservative estimates never silently drop pending handoffs or deltas. When a `resume_with_delta` target has `deltaHeadroom < 1_024` and a fresh context provides strictly more room, `AgentSessionRuntimeService.admitTurn` performs a single-shot pre-admission rollover by passing a one-shot `excludeContextId` through `ensureConnection` -> `driver.connect` -> `resolveBranchContextAllocationTx` (`create_fresh`) without detaching `oldContextId` globally — keeping `oldContextId` `active` (and preserving `nativeThreadId`) for any sibling branch sharing it while `activateContextTx` (`supersedeUnreferencedSameBackendRootsTx` + `notifyReclaimable`) reclaims unreferenced same-backend roots automatically — and switches the turn to `full` (`contextMode: 'seed'`) while never rolling over ordinary same-agent `reuse` turns or oversized current prompts. Only while `handoffStatus === 'pending'` does `readSessionHistoryWithManifest` / `readSessionHistory` walk `agent_session_message` up to `beforeMessageId` and clamp the history slice to `Math.min(cutoffIndex + 1, before + Number(includeBoundary))`, so reference context can never replay the current prompt or later native history back to the model. On `resume_with_delta` (`options.afterMessageId`), it extracts only settled turns strictly after `afterMessageId` up to `maxEnd`. When the active history slice contains a completed non-`in-loop` `data-compaction-anchor` carrying both a non-empty `summary` and a verified `firstKeptMessageId` present in the slice, `readSessionHistoryWithManifest` folds only rows strictly before `firstKeptMessageId` into `[Compacted conversation summary]` while preserving the entire unsummarized retained suffix; anchors lacking a summary or verified cut boundary fall back to bounded product history so unsummarized turns are never discarded. Both full and delta modes consume caller-resolved budgets (or delegate to `evaluateHandoffBudget`, using `existingThreadBudget` on non-rolled-over delta calls), use authoritative remote token counts on the runtime's serving endpoint when enabled (`allowRemoteCount !== false`; disabled for local slash-command seeding such as `/goal` status) with local `o200k_base` BPE fallback, lazily hydrate deferred tool outputs from the tail, whitelist model-relevant parts while stripping `data-handoff`, `providerMetadata`, and oversized inline base64 data URLs (keeping path metadata in text plus vision-budgeted recent small/managed `FileUIPart`s for native vision owners), omit the middle at part, single-turn (always preserving a bounded excerpt of oversized final answers), and multi-turn levels, and emit a structured `omissionManifest` (`omittedTurnCount`, `firstOmittedMessageId`, `lastOmittedMessageId`, `omittedMessageIds`) whenever turns are omitted. For inline-delivery runtimes (`claude-code` and `local`), `inlineHandoffGuard.ts` consults the session's runtime-supported command catalog (`supportedCommands`), defangs only known built-in (`DEFAULT_INLINE_SLASH_COMMANDS`) and runtime-declared (`supportedCommands`) historical `/command` tokens with Unicode Word Joiner (`/\u2060`) while preserving standard POSIX/macOS root directories (`POSIX_ROOT_DIRS`, including `/private` and `/cores`), arbitrary single-segment absolute paths (`/data`, `/scratch`, `/build`), multi-component or dotted POSIX paths (`/my.app/config.yaml`, `/v1.0/users`, `/usr/bin/node`), Windows paths, and URLs untouched, and forwards explicit `contextPlacement` (`'prepend' | 'append'`) to `withAgentContext` / `buildLocalPromptContent` so drivers never re-guess placement. Unrecognized slash-shaped chat messages (such as `/model` on Codex), `/clear` with arguments or file attachments, and `/compact` on brand-new `pending` `full` handoffs or attachment-bearing turns all use `prepend` so runtimes whose native `/compact` discards arguments (such as Codex) never swallow the full handoff or attachments and `handoffStatus: 'delivered'` remains truthful; on attachment-free `delta` handoffs, recognized `/compact` suppresses inline context and marks only that turn's messages `handoffSuppressed: true` so `resolveBranchContextsTx` keeps `lastSeenMessageId` ahead of the undelivered cross-agent turns for the next ordinary turn (while `sessionHistory.ts` still preserves later independent `system` compaction checkpoints); bare argument-free `/clear` without attachments suppresses inline handoff and `data-handoff`; and other recognized slash commands (such as `/review`) stay at byte 0 (`append`) with defanged history appended. For Pi Durable (`packages/agent-runtime-pi-durable/src/runtime.ts`), out-of-band `seedReference(seedId, text)` submits a `cherry.reference-context` write with `requestId = seedId` (the context ID) and refuses once committed native model history, user input, compaction, or prior reference context exists, while `syncDelta(deltaId, text)` admits `A -> B -> A -> B -> A` cross-agent updates with per-message `requestId = cherry.context-sync:<userMessageId>`. Legacy oversized `cherry.reference-context` entries (>50% of the active model window) self-heal on `compact` and turn submission via an append-only head-tail `ContextEdit` (`cherry.reference-context-repair`), caching clean scans per conversation so healthy high-occupancy sessions avoid repeated storage scans. A confirmed seed (written, already present, or declined) settles `handoffStatus` to `delivered`; skipped seeds are not reported as delivered handoffs.
6. **Execution attribution (`AgentSessionMessageBackend` -> `saveMessage`)**: `AgentSessionRuntimeService` supplies its executing `contextId` callback to `AgentSessionMessageBackend`. When `saveMessage` settles a turn whose dispatched `existingRow.contextId` was `null`, it writes `context_id` and inserts the fork/edit checkpoint into `agent_session_context_checkpoint` under that `resolvedContextId`.
7. **Per-backend retention & atomic cutover (`AgentSessionContextService.activateContextTx`)**: When native admission activates root context `H2` (`status = 'active'`, `handoffStatus = 'delivered'`), `supersedeUnreferencedSameBackendRootsTx` in the same synchronous `withWriteTx` transitions only unreferenced prior non-reclaimable root contexts in that Session sharing the **same backend** (`pi-durable`, `claude-code` + `configDir`, or `local` + `localProviderId`) to `status = 'reclaimable'` and notifies post-commit scoped autoGC via `notifyReclaimable`. Referenced same-backend sibling/edit/fork roots and active contexts belonging to other backends remain `active` (preserving their native files for `resume_with_delta`) until `/clear` or session deletion/purge.

## Cross-harness switching, transition preview, timeline handoff, and scoped autoGC

Reassigning a Session across `claude-code`, `pi-durable`, and `local` Agents/providers uses **per-backend retention**, **lazy database and connection cutover**, and **post-reclamation scoped autoGC**:

- **At `ai.agent.session.reassign` (IpcApi → `AgentLifecycleService.reassignSession`; `PATCH /agent-sessions/:sessionId` rejects `agentId`)**: Under the Session lock, Main rejects standalone reassignment on child archive sessions (`ownerSessionId !== null`), verifies no active runs, queued inputs, or in-flight deliveries exist, updates `agent_session.agent_id` (plus owned child archives), clears an incompatible Session model override and `taskId` reuse, and atomically sets `agent_channel_session.isActive = false` (while `AgentChannelService.findBySessionId` filters `isActive = true`). Warm live runtime connections, `agent_session_context`, `agent_session_context_checkpoint`, and `agent_session_message` are **not** torn down or mutated during reassignment — switching `A -> B (no send) -> A` preserves `A`'s warm live connection, and an interrupted/failed first turn on `B` leaves `H1` untouched. Incompatible live connections are closed/swapped lazily when `B` actually dispatches a turn.
- **Read-only transition preview (`ai.agent.session.get_transition_preview`)**: Evaluates `planSessionTransitionTx` (`inspectTurnBranchTx`, `resolveBranchContextsTx`, `hasDivergedOutsideBranch`) purely read-only (zero SQLite writes, zero process spawns), returning `{ kind: 'none' | 'full' | 'delta' | 'native_reuse', fromAgent?, toAgent?, deltaMessageCount? }` for an optional `targetAgentId` (previewing a deferred handoff without mutating `agent_session.agent_id`) or the Session's current Agent.
- **Timeline handoff representation & modal-free switching**: On non-empty sessions (including channel and scheduled-task sessions), the top-bar Agent identity toggles the Agent profile pane while the composer tray (`AgentHandoffControl`) exposes modal-free deferred handoff: choosing a target Agent stores a local pending target and previews it via `ai.agent.session.get_transition_preview({ targetAgentId })`, rendering an inline cancellable pending `ContextHandoffDivider` in `AgentSessionMessages` (`afterMessages`) without moving the Session in the sidebar until the user sends the next turn (at which point the renderer commits `ai.agent.session.reassign` before dispatching the turn). Empty sessions in non-Agent grouping modes keep the top-bar Agent selector (`agentTriggerMode = 'selector'`), while empty sessions grouped by Agent open the profile pane. Once the triggering `user` turn is sent on `resume_with_delta` or `create_fresh` (or native reuse after handoff), Main persists a `data-handoff` part (excluded from FTS `searchableText` and model prompts) on that `user` message; `MessagePartsRenderer` suppresses inline rendering while `MessageFrame` renders a persistent `MessageTimelineMarker` divider above the message across reloads, branch switches, and forks.
- **After cutover commits (`runScopedAutoGc` via `AgentSessionContextService.notifyReclaimable`)**: Outside the send hot path, Main invokes the owning driver's scoped reclaim method:
  - **Pi Durable (`PiDurableRuntimeDriver.reclaimDurableBackend`)**: Serialized per `durableStoreId` (`SequencerByKey`); unlinks `<fileName>.sqlite` directly via `fs.unlink` only when no pending backup restore exists, zero `agent_session_context` rows with `status IN ('pending', 'active')` reference `durableStoreId` (protecting forks and active child archives sharing that store), no live backend owner exists in the driver, `store.needsRecoveryCheck` is `false` (ignored once no context row references the store, since no Session remains to recover into), no `-wal`, `-shm`, or `-journal` sidecars are present, and the synchronous restore/claim/owner checks still hold after stat checks. After the unlink, or when the file is already gone, it deletes the `agent_durable_store` row if no context row references it; a store that `reclaimable` contexts still reference keeps its row until the Session is permanently deleted.
  - **Claude Code (`LazyClaudeCodeRuntimeDriver.reclaimTranscript`)**: Rejects non-single-segment `nativeThreadId` values, checks direct-child path containment inside each resolved Claude `projectDir`, verifies no pending restore and no live claimed resume tokens, and checks SQLite claims before unlinking both `<nativeThreadId>.jsonl` and `<nativeThreadId>/` via `VerifiedStorageReclaim` (`mintVerifiedStorageReclaim` + `unlinkVerifiedStorage`). Both `listActiveNativeThreadIds` and `isNativeThreadClaimed` use `WITH RECURSIVE` along `parent_context_id` so any `pending`/`active` subagent child context protects its parent transcript directory from deletion.
- **Fallback sweep (`agentOrphanSweep`)**: Uses the same recursive DB claim set and live runtime token set to clean up files that were busy or blocked by sidecars during an earlier scoped pass. It offers every Pi Durable store without a `pending`/`active` context to `reclaimDurableBackend`, which covers stores whose context rows were cascade-deleted with a permanently deleted Session.

Pi Durable also compacts **claimed** stores after a noninitial edit commits. The periodic sweep retries after the whole-file pass and reclaims unreferenced durable files/sidecars left by interrupted or failed compaction. Scoped autoGC only handles reclamation. The driver serializes each rebuild with owner creation, checkpoints the filename publication before deleting the source, and rechecks the binding, retention snapshot and runtime gates before changing the filename in one database transaction. Unchanged store files are skipped on repeated sweeps until the file changes. Live owners, recovery, conflicting publications, paused writes, shutdown and pending restore defer compaction. See [edit retention](./agent-session-fork.md#edit-and-resend-within-a-session).

## In-process runtime ownership and subagents

- **Host connection maps (`AgentSessionRuntimeService`)**: Currently maintains `entries` (keyed by `sessionId`) for active foreground Session turns and `secondaryRoots` (keyed by `contextId`) for off-branch executions and recovering Pi Durable roots.
- **Subagent child archives**: Spawned subagents share their parent Session's `workspace_id`, carry `owner_session_id`, bind under `(parent_context_id, native_thread_id)` inheriting `parent.durable_store_id`, and participate in recursive claim queries so parent storage is retained while any child remains `pending` or `active`.

For subsystem behavior in depth, see:

- [Agent Session Runtime](./agent-session-runtime.md) — turn execution, follow-up/steer/queue admission, slash commands, system prompt assembly, runtime drivers, and backup quiescing
- [Agent Session Fork](./agent-session-fork.md) — independent fork publication, in-place edit/resend, checkpoint validation, and sibling navigation
- [Agent Lifecycle](./agent-lifecycle.md) — archive, restore, permanent purge, workspace compression, and backup draining
- [Local Agent Runtime](./local-agent-runtime.md) — installed CLI discovery, ACP/native connections, and provider-free execution identities
- [Adding an Agent Runtime](./adding-a-runtime.md) — capability descriptor + driver registration checklist

## Populated-DB migration and startup reconciliation

Existing databases upgrade forward cleanly via [`0047_agent_thread_harness_ownership.sql`](../../../../migrations/sqlite-drizzle/0047_agent_thread_harness_ownership.sql), [`0049_remove_legacy_pi_runtime_kind.sql`](../../../../migrations/sqlite-drizzle/0049_remove_legacy_pi_runtime_kind.sql), and `RetiredAgentRuntimeSeeder`:

1. `0047_agent_thread_harness_ownership.sql` creates `agent_durable_store` (Pi Durable SQLite stores) and `agent_session_context_checkpoint`, rebuilds `agent_session_context` with `runtime_kind`, `durable_store_id`, `local_provider_id`, `runtime_meta`, `status`, `handoff_cutoff_message_id`, `handoff_status`, `projection_state`, and `CHECK` constraints, collapses `agent_runtime_backend`, adds indexed `agent_session_message.context_id`, and drops legacy columns (`runtime_resume_token`, `anchor_message_id`, `binding_state`, `backend_id`, `local_model`).
2. `0049_remove_legacy_pi_runtime_kind.sql` detaches `agent_session_message.context_id` / `input_context_id` references pointing to retired `pi` contexts (preserving all historical messages), deletes retired `pi` contexts and their checkpoints, and narrows `agent_session_context.runtime_kind` to `('pi-durable', 'claude-code', 'local')`.
3. `RetiredAgentRuntimeSeeder` (`src/main/data/db/seeding/seeders/RetiredAgentRuntimeSeeder.ts`, version `2`) normalizes retired `dsh` and legacy `pi` agents to `pi-durable` and removes stale `agent-runtime-migration:*` rows from `app_state`.

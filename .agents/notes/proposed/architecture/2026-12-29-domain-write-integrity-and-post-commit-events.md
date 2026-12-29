# Agent Note: Domain write integrity and post-commit domain events

Status: proposed

English | [中文](2026-12-29-domain-write-integrity-and-post-commit-events.zh.md)

## Problem

Main-process business state in SQLite is currently mutated through two decoupled conventions: synchronous `DbService.withWriteTx` transactions for persistence, and manual post-commit `notifyDataApiDataChange(...)` calls (plus separate remote-access catalog notifications) for cross-window and remote read-model convergence. Nothing in the type system or linter ties a database mutation to its domain notification, nor prevents non-owning services, runtime adapters, or protocol handlers from issuing direct Drizzle `.insert` / `.update` / `.delete` writes against another aggregate's tables.

This gap repeatedly causes silent drift bugs:

1. A new write path (or an edit to an existing handler) commits SQLite changes through `withWriteTx` or direct `db.update(...)` and forgets to publish `notifyDataApiDataChange` or notify `RemoteCatalogTracker`, leaving other renderer windows and mobile remote subscribers permanently stale until a manual reload.
2. Non-owning modules write directly to core tables such as `agentSessionTable` or `agentSessionMessageTable`, bypassing the owning aggregate's invariants, derived columns, and post-commit notifications.
3. Multi-aggregate transactions (`*Tx` helpers composed inside one `withWriteTx`) have no structured way to accumulate domain events during the transaction, discard them if SQLite rolls back, and publish them once in commit order after the outermost transaction exits.

## Current behavior and evidence

On `main`, the main-process persistence and notification layers have the following verified characteristics:

| Location | Current mechanism | Observed gap |
| --- | --- | --- |
| `src/main/data/db/DbService.ts` | `withWriteTx<T>(fn: (tx: DbOrTx) => T): T` wraps `this.db.transaction(fn, { behavior: 'immediate' })` with an `isReady` guard. | Returns only `T`; carries no domain event contract and provides no outermost-commit event buffer for nested transactions. |
| `tests/__mocks__/main/DbService.ts` | `MockMainDbService.withWriteTx` mirrors `DbService.withWriteTx` for `setupTestDatabase()` and unit tests. | Must evolve in lockstep with `DbService` whenever a new transaction primitive is introduced. |
| `src/main/data/dataApiDataChange.ts` | `notifyDataApiDataChange(effects)` broadcasts `IpcChannel.DataApi_DataChanged` through `WindowManager` when `application.isReady()`. | Relies on every public mutating method manually remembering to call it after commit; omitted in methods such as `AgentWorkspaceService.reorder` and `reorderBatch`, and invisible to non-IPC consumers like remote access unless separately wired. |
| `src/main/data/services/AgentWorkspaceService.ts` | Sole writer to `agentWorkspaceTable` across the repository. Calls `withWriteTx` + manual `notifyDataApiDataChange` in `findOrCreateByPathResult` and `update`, and omits notifications in `reorder` and `reorderBatch`. | Clean exemplar aggregate with zero external table writers, suitable for validating the new transaction + event primitive first. |
| `src/main/data/services/` & `src/main/ai/runtime/` | Direct Drizzle writes to `agentSessionTable` and `agentSessionMessageTable` exist outside `AgentSessionService` and `AgentSessionMessageService` (for example `GroupService.ts`, `modelDeletionEffects.ts`, `AgentSessionForkService.ts`, `AiUsageRecordService.ts`, and `claudeContext.ts`). | `scripts/lint/transaction-boundary.mjs` prevents ambient `getDb()` inside `*Tx` helpers, and `scripts/lint/tool-media-boundary.mjs` guards raw message writes in specific helpers, but no lint rule enforces single-owner table write boundaries across `src/main/`. |

Related active decisions:

- `src/main/data/dataApiDataChange.ts` defines the hard fences for post-commit notifications (never inside a transaction, never rolling back committed writes, never carrying external side effects into data services). This architecture preserves all of those fences and enforces them structurally.
- `scripts/lint/transaction-boundary.mjs` enforces `tx-boundary/no-ambient-db-in-tx` so `*Tx` helpers accept `tx: DbOrTx` instead of reaching for ambient `DbService`. This proposal complements it by guarding which module may write to a given table and requiring outermost domain transactions to declare post-commit events.

## Bounded context and domain model

This architecture introduces two cooperating concepts inside the Main Data & Domain Infrastructure bounded context:

1. **Aggregate Table Ownership**: Each core SQLite table belongs to a single authoritative owning data service (its aggregate write owner). Other modules may issue read queries (`.select().from(...)`) when projections or cross-aggregate lookups require them, or call the owner's public methods / `*Tx` composition methods, but may never mutate the table directly.
   - `agentWorkspaceTable` → `src/main/data/services/AgentWorkspaceService.ts`
   - `agentSessionTable` → `src/main/data/services/AgentSessionService.ts`
   - `agentSessionMessageTable` → `src/main/data/services/AgentSessionMessageService.ts`
   - `agentTable` → `src/main/data/services/AgentService.ts`
   - `jobScheduleTable` → `src/main/data/services/JobScheduleService.ts`
   - `agentTaskConversationTable` → `src/main/data/services/AgentTaskConversationService.ts`
   - `pinTable` → `src/main/data/services/PinService.ts`
2. **Post-Commit Domain Events (`DomainEvent` & `DomainEventBus`)**: A discriminated union of immutable, serializable domain facts emitted when an aggregate state transition commits (for example `workspace.created`, `workspace.updated`, `workspace.deleted`, `workspace.reordered`, and extensible namespaces for `session.*`, `agent.*`, `task.*`, `pin.*`). Events represent committed business facts (aggregate identity and minimal projection metadata), never SQL statements, full entity dumps, or imperative commands.
3. **Domain Write Transaction (`DbService.withDomainTx`)**: A synchronous transaction wrapper whose callback returns `DomainTxResult<T>`:
   - `{ result: T; events: readonly DomainEvent[]; silentReason?: string }`
   - By making `events` a required return property at compile time, a mutating service method cannot silently omit event declaration; an explicit empty array (`events: []`) documents an intentional no-op or silent path (optionally paired with `silentReason`).

## Ownership and boundaries

```text
Transport / Protocol / UI callers (IPC, DataApi, Remote Access, Plugins)
                        | typed domain commands (no raw table writes)
                        v
            Owning Aggregate Data Service
      (enforces invariants + builds DomainEvent[])
                        |
                        v
         DbService.withDomainTx((tx) => { result, events })
          - BEGIN IMMEDIATE (sync better-sqlite3)
          - Buffers events per nesting depth
          - Discards buffered events on throw/rollback
          - Flushes FIFO ONLY when outermost tx commits
                        |
                        v  (after SQLite commit, outside write lock)
                 DomainEventBus
           (isolated per-listener dispatch)
              /                       \
             v                         v
  DataApiDataChange projector    RemoteCatalogTracker / other projectors
  (WindowManager IPC broadcast)  (remote subscription convergence)
```

- **Write authority**: Only the designated owning data service may execute `.insert`, `.update`, `.delete`, `insertWithOrderKey`, or `applyMoves` against a protected table. System bootstrap seeding (`src/main/data/db/seeding/**`), database restore (`src/main/data/db/restore/**`), and test/mock files are explicit infrastructure exemptions.
- **Transaction boundary**: `DbService.withDomainTx` owns transaction depth tracking, rollback-safe event buffering, and post-commit handoff to `domainEventBus`. `*Tx` helpers remain pure synchronous DB operations that never publish directly.
- **Event delivery boundary**: `DomainEventBus` is a lightweight named singleton (`domainEventBus` in `src/main/data/db/domainEvents.ts`, with no long-lived OS handles or lifecycle startup cost). Projectors subscribe to `domainEventBus` to translate domain facts into transport-specific signals (`WindowManager` broadcasts, remote catalog deltas, cache invalidations).
- **Hard fence preservation**: Listeners on `domainEventBus` run strictly after SQLite has committed and released the write lock. A listener exception is logged via `loggerService.withContext('DomainEventBus')` and never rolls back committed rows or blocks sibling listeners.

## Invariants

- **INV-DATA-WRITE-01 (Single Table Owner)**: No production module under `src/main/` outside the table's registered owning service (excluding `seeding/`, `restore/`, and shrinking legacy entries in `table-ownership-baseline.mjs`) may write to a protected core table via `.insert(...)`, `.update(...)`, `.delete(...)`, `insertWithOrderKey(...)`, or `applyMoves(...)`, even through aliased imports.
- **INV-DATA-WRITE-02 (Compile-Time Event Declaration)**: Every `DbService.withDomainTx` callback must return `{ result, events }` synchronously; omitting `events` is a TypeScript compile error.
- **INV-DATA-WRITE-03 (Atomic Commit-Only Publish)**: Events returned inside `withDomainTx` are published if and only if the outermost SQLite transaction commits. Any exception inside an inner or outer transaction rolls back SQLite writes and discards all events buffered since that transaction began.
- **INV-DATA-WRITE-04 (Nested Coalescing & FIFO Order)**: Nested `withDomainTx` calls defer publication until the outermost `withDomainTx` exits cleanly, preserving inner-before-outer FIFO order. Re-entrant `withDomainTx` calls triggered by a post-commit listener execute as a fresh outermost transaction because the depth counter and event queue are drained before `domainEventBus.publish(...)` runs.
- **INV-DATA-WRITE-05 (Fault Isolation)**: A throwing `DomainEventBus` subscriber never propagates into the write caller, never rolls back committed data, and never prevents remaining subscribers from receiving the same batch of events.

## Lifecycle, failure, and recovery

| Scenario | Expected behavior |
| --- | --- |
| `withDomainTx` called before `DbService.init()` completes | Readiness guard throws immediately (`Database is not initialized, please call init() first!`), touching neither SQLite nor `domainEventBus`. |
| Single `withDomainTx` commits with `events: [e1, e2]` | SQLite `BEGIN IMMEDIATE` commits; `domainTxDepth` returns to `0`; queue is drained; `domainEventBus.publish([e1, e2])` delivers `e1` then `e2` in FIFO order; returns `result`. |
| Single `withDomainTx` throws after writing rows and before returning (or outer throws after inner `withDomainTx` returned events) | SQLite rolls back all writes; `pendingDomainEvents` truncates back to `savedLength`; zero events are published; original error propagates to caller. |
| Nested `withDomainTx` (inner succeeds with `[e1]`, outer succeeds with `[e2]`) | Inner appends `e1` without publishing; outer appends `e2`, commits SQLite, resets depth to `0`, and publishes `[e1, e2]` once in FIFO order. |
| Post-commit listener throws synchronously | `DomainEventBus.publish` catches and logs the error with `loggerService.withContext('DomainEventBus')`, continues notifying all remaining listeners, and returns normally to the write caller. |
| Post-commit listener invokes another `withDomainTx` (re-entrancy) | Because the outer transaction committed, reset `domainTxDepth` to `0`, and drained its local batch before invoking `publish`, the re-entrant `withDomainTx` runs cleanly as an independent transaction and publishes its own events after its own commit. |
| Idempotent find-or-create hits an existing row | Callback returns `{ result, events: [], silentReason: 'existing-workspace' }`; zero events are published and no unnecessary refetch is broadcast. |

## Falsifiable assumptions and revisit conditions

1. **Synchronous single-connection SQLite**: Assumes `better-sqlite3` remains synchronous on a single Main-process connection, so an in-memory `domainTxDepth` + `pendingDomainEvents` buffer on `DbService` cannot interleave across concurrent transactions. **Revisit condition**: If Main ever introduces asynchronous worker-thread DB writers or multiple write connections sharing one `DbService` instance, replace instance-level depth state with per-connection/AsyncLocalStorage transaction contexts.
2. **In-process best-effort projections**: Assumes local read-model projectors (`WindowManager` IPC broadcasts, `RemoteCatalogTracker`) tolerate best-effort, non-durable delivery (matching `notifyDataApiDataChange`'s accepted contract). **Revisit condition**: If a future consumer requires guaranteed crash-survivable delivery across app restarts, add a transactional SQLite outbox table fed by `withDomainTx`.
3. **Static import tracking covers real write bypasses**: Assumes non-owner writes import table schemas from `@data/db/schemas/*` or relative `*/db/schemas/*` paths and mutate through Drizzle builders or `orderKey` helpers. **Revisit condition**: If raw SQL (`sqlite.prepare`, `sql.raw`) bypasses appear for protected tables, extend `table-ownership` with raw-SQL table-name checks (mirroring `tool-media/no-raw-message-table-sql`).

## Alternatives considered

1. **Status quo (manual `withWriteTx` + manual `notifyDataApiDataChange` + PR review)**: Low upfront code, but repeatedly fails under AI-assisted and multi-contributor development because forgetting a notification compiles cleanly and passes single-service tests. Rejected because drift bugs have already occurred across remote access and workspace mutations.
2. **SQLite triggers / `better-sqlite3` update hooks**: Automatically capture every row change at the DB engine level, but operate on raw rows without domain semantics (cannot distinguish an atomic reorder batch, an idempotent touch, or cross-table business intent like workspace rename affecting session projections), and fire inside the write lock where dispatching listeners violates `DataApiDataChange` fences. Rejected as the primary event source.
3. **Big-bang migration of all services and open PRs in one commit**: Would eliminate legacy baseline entries immediately, but would touch dozens of files across active feature branches (including open Remote Access P0 PRs), creating severe merge conflicts and review risk. Rejected in favor of a phased Spec-first stack with a shrinking lint baseline (`table-ownership-baseline.mjs`).
4. **Making `DomainEventBus` a lifecycle-managed service in `ServiceContainer`**: Adds startup ordering constraints and makes pure data unit tests heavier without owning any OS handle or teardown resource. Rejected per `docs/dev/references/lifecycle/README.md`; a named singleton with `clearForTests()` matches `dataServiceRegistry` and `AgentWorkspaceService`.

## Proposal

Deliver the architecture incrementally across stacked layers so each layer is small, reviewable, and conflict-free with in-flight feature branches:

1. **Layer 1 (Foundation & Exemplar — A1)**:
   - Add `src/main/data/db/domainEvents.ts` defining the `DomainEvent` discriminated union, `DomainTxResult<T>`, and the `DomainEventBus` class + `domainEventBus` named singleton with per-listener fault isolation.
   - Add `DbService.withDomainTx<T>` in `src/main/data/db/DbService.ts` with nesting depth tracking, rollback truncation, and post-commit FIFO flush, and mirror it faithfully in `tests/__mocks__/main/DbService.ts` (documented in `tests/__mocks__/README.md`).
   - Add Oxlint plugin `scripts/lint/table-ownership.mjs` (`table-ownership/owner-only-write`) and shrinking baseline `scripts/lint/table-ownership-baseline.mjs`, registered in `oxlint.config.mts` and documented in `scripts/lint/README.md`, protecting the 7 core aggregate tables against new non-owner writes (including aliased imports and `insertWithOrderKey` / `applyMoves`).
   - Migrate `src/main/data/services/AgentWorkspaceService.ts` as the zero-conflict exemplar aggregate (`findOrCreateByPathResult`, `update`, `reorder`, `reorderBatch`) to `withDomainTx`, emitting `workspace.created`, `workspace.updated`, and `workspace.reordered` while preserving existing `notifyDataApiDataChange` behavior.
2. **Layer 2 (Unified Projectors & Handler Delegation — A2–A3)**:
   - Wire `DataApiDataChange` and `RemoteCatalogTracker` as `DomainEventBus` subscribers so migrated services no longer duplicate per-consumer notification calls.
   - Migrate `AgentSessionService`, `AgentService`, `JobScheduleService`, `AgentTaskConversationService`, and `PinService` public write methods to `withDomainTx`, keeping `src/main/remoteAccess/` and `src/main/ipc/` handlers as thin adapters that delegate writes to owning services.
3. **Layer 3 (Baseline Burn-Down & Reference Docs — A4–A5)**:
   - Eliminate all remaining entries in `scripts/lint/table-ownership-baseline.mjs` by routing cross-aggregate mutations (`GroupService`, `modelDeletionEffects`, `AgentSessionForkService`, `AiUsageRecordService`, `claudeContext`, and related callers) through owning service `*Tx` methods.
   - Update `docs/dev/references/data/database-patterns.md` (English/Chinese pair) to document `withDomainTx`, `DomainEventBus`, and `table-ownership`, and transition this Agent Note to `implemented/`.

## Compatibility and migration

- `DbService.withWriteTx` remains unchanged and fully supported during incremental migration so existing callers, plugins, and open PRs experience zero breaking changes.
- `AgentWorkspaceService` continues calling `notifyDataApiDataChange` alongside `withDomainTx` events in Layer 1 so existing renderer convergence and tests remain 100% compatible until Layer 2 wires the unified `DataApiDataChange` projector.
- Existing non-owner table writes on `main` are captured in `scripts/lint/table-ownership-baseline.mjs` with exact per-file, per-table counts so CI stays green while strictly blocking any new non-owner write immediately.
- Rollback of Layer 1 is self-contained: reverting the Layer 1 PR restores `AgentWorkspaceService` to `withWriteTx` and removes `domainEvents.ts`, `withDomainTx`, and the `table-ownership` plugin without any schema or disk migration.

## Acceptance criteria

- AC1 — `DbService.withDomainTx` executes synchronously inside `BEGIN IMMEDIATE`, flushes emitted `DomainEvent` records through `DomainEventBus` in FIFO order only after the outermost transaction commits, discards queued events on rollback, and isolates listener failures without rolling back committed rows or blocking sibling listeners. (verification: unit)
- AC2 — `table-ownership/owner-only-write` rejects direct and order-key helper writes (`.insert`, `.update`, `.delete`, `insertWithOrderKey`, `applyMoves`, including aliased imports) against protected core tables outside their owning data services while allowing read queries and audited baseline entries. (verification: unit)
- AC3 — `AgentWorkspaceService` routes its public transactional mutations (`findOrCreateByPathResult`, `update`, `reorder`, `reorderBatch`) through `withDomainTx`, emitting `workspace.created`, `workspace.updated`, and `workspace.reordered` only after commit, emitting nothing on idempotent no-op hits or rolled-back writes, and preserving existing `DataApiDataChange` broadcast contracts. (verification: unit)
- AC4 — `MockMainDbService` mirrors `withDomainTx` semantics (nested buffering, rollback discard, outermost post-commit flush) so SQLite-backed unit and integration tests using `setupTestDatabase()` exercise the same transaction-and-event contract as production `DbService`. (verification: unit)
- AC5 — `DataApiDataChange` and `RemoteCatalogTracker` subscribe to `DomainEventBus` as read-model projectors so migrating a data service mutation to `withDomainTx` updates both Electron windows and remote catalog streams without manual per-caller broadcast calls. (verification: unit)
- AC6 — Public command handlers in `src/main/remoteAccess/` and `src/main/ipc/` delegate domain mutations to aggregate services through typed command boundaries, eliminating duplicated ad-hoc SQLite writes and shrinking non-owner write paths. (verification: unit)
- AC7 — `pnpm lint` passes with zero `table-ownership-baseline.mjs` exemptions for `agentWorkspaceTable`, `agentSessionTable`, `agentSessionMessageTable`, `agentTable`, `jobScheduleTable`, `agentTaskConversationTable`, and `pinTable`, and `docs/dev/references/data/database-patterns.md` documents the shipped write-integrity and domain-event contract. (verification: docs gate)

## Risks

- **Dual-broadcast window during Layer 1 → Layer 2**: If a projector subscribes to `workspace.*` events before manual `notifyDataApiDataChange` calls are removed from `AgentWorkspaceService`, Electron windows could receive duplicate refetch signals. Mitigation: Layer 1 adds no `DataApiDataChange` subscriber yet; Layer 2 swaps manual broadcasts to the projector per aggregate in the same PR.
- **Over-broad empty `events: []` usage**: Developers could mechanically pass `events: []` to satisfy TypeScript without emitting real events. Mitigation: Require `silentReason` by review convention whenever a mutating `withDomainTx` returns `events: []`, and assert emitted domain events in aggregate unit tests.
- **Baseline stagnation**: Leaving entries in `table-ownership-baseline.mjs` indefinitely would dilute single-owner enforcement. Mitigation: Track exact per-file occurrence counts (preventing new writes even inside baseline files) and make zero baseline entries an explicit `AC7` gate for completing this Spec.

# Agent Note: Generic plugin persistence, entity association, and secret storage

Status: implemented

English | [中文](2026-12-03-plugin-persistence.zh.md)

## Problem

Cherry Studio's plugin foundation ([2026-12-02-plugin-module-boundaries.md](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md), PR #26301) originally provided ephemeral `memoryCache` and disposable `persistCache` for plugins, but no durable SQLite persistence or isolated credential storage. Without a host-managed persistence substrate:

1. **First-party plugins are forced into per-plugin host tables**: adding dedicated SQLite tables and Drizzle migrations under `src/main/data/db/schemas/` per plugin couples core DB migrations to plugins and violates the Second-Plugin Test.
2. **Third-party plugins have no durable entity-attached storage**: external plugins cannot edit Cherry Studio's source code or run DDL against the main SQLite database, yet need durable global settings, entity-attached metadata (on `session`, `workspace`, `agent`, `topic`, `assistant`, `knowledge`, `model`), and isolated secrets.
3. **Sync `better-sqlite3` transactions cannot be held across async plugin calls**: `DbService.withWriteTx(fn)` requires synchronous callbacks; passing a `tx` handle into async or sandboxed plugins would either fail or allow slow/faulty plugins to deadlock Cherry's main SQLite write lock.

## Decision

Introduce a domain-agnostic, host-managed plugin persistence layer covering both first-party (Bucket 0) and third-party (Bucket 1 / 2..k) plugins identically, with zero per-plugin DDL and full same-transaction atomicity.

### 1. Single source of truth for `EntityType` (`@cherrystudio/protocol/domain/entity`)

- Define the canonical `EntityType` union (`'assistant' | 'topic' | 'model' | 'agent' | 'knowledge' | 'session' | 'workspace' | 'workspace_environment'`) in zero-runtime `packages/protocol/src/domain/entity.ts` (`@cherrystudio/protocol/domain/entity`), where `'workspace_environment'` serves [plugin-provisioned workspace environments](2026-12-03-plugin-derived-workspaces.md).
- [entityType.ts](../../../../src/shared/data/types/entityType.ts) imports and re-exports `EntityType` from `@cherrystudio/protocol/domain/entity`, asserting exact compile-time equivalence with `EntityTypeSchema` (`z.enum(...)`) so host schemas and protocol types cannot drift.
- `@cherrystudio/plugin-sdk/server` derives `PluginEntityType` directly from `EntityType` (`export type PluginEntityType = EntityType`) instead of maintaining a separate duplicated enum.
- Every `entityId` stored in plugin persistence must reference an immutable entity primary key (UUID or canonical `EntityId`), never a mutable filesystem path or display title.

### 2. Three host-managed SQLite tables (one schema, one migration forever)

Add `src/main/data/db/schemas/pluginStorage.ts` with three domain-agnostic tables (generated via a single appended `pnpm db:migrations:generate` migration). Mirroring [pin.ts](../../../../src/main/data/db/schemas/pin.ts) and [tagging.ts](../../../../src/main/data/db/schemas/tagging.ts), `plugin_entity_state` is polymorphic with no outward foreign keys; core domain services enforce same-transaction cleanup via `pluginStorageService.purgeForEntity(ies)Tx`.

| Table | Primary key & indexes | Columns | Ownership & semantics |
| --- | --- | --- | --- |
| `plugin_kv` | PK `(plugin_id, key)`; index `(plugin_id)` | `value_json`, `revision` (integer, default `1`), `created_at`, `updated_at` | Durable plugin-global state (configuration, cursors, `__schema_version`). |
| `plugin_entity_state` | PK `(plugin_id, entity_type, entity_id, namespace, key)`; indexes `(entity_type, entity_id)`, `(plugin_id, entity_type, namespace, entity_id)`, `(plugin_id)` | `value_json`, `revision` (integer, default `1`), `created_at`, `updated_at` | Durable records attached to core entities; supports same-transaction cascade purge, entity ID remap, and batch hydration for list UIs without cross-table SQL JOINs. |
| `plugin_secret` | PK `(plugin_id, key)`; index `(plugin_id)` | `secret_value`, `created_at`, `updated_at` | Main-only isolated credentials (matching VS Code `SecretStorage` and Cherry's unified Main-process SQLite credential convention). Raw values never leave Main, never enter Renderer state or logs, and inherit future unified DB encryption in one place. |

### 3. Async SDK handles and declarative transactions (`@cherrystudio/plugin-sdk/server`)

Extend `ServerPluginContext` with `storage: PluginStorageHandle` and `secrets: PluginSecretsHandle`. Every method returns a `Promise` so the exact same contract works in Bucket 0 and across Bucket 1 / 2..k sandbox RPC, enforces the plugin's monotonic `generation` anti-zombie fence (stale handles reject with `PluginError(UNAVAILABLE)`), and enforces payload/batch guardrails (max 256 KiB UTF-8 per JSON value or secret, max 100 operations per batch, bounded key/namespace lengths):

```typescript
export interface PluginStoredRecord<T = unknown> {
  readonly value: T
  readonly revision: number
  readonly updatedAt: number
}

export type PluginStorageBatchOp =
  | { readonly op: 'assertKvRevision'; readonly key: string; readonly expectedRevision: number | null }
  | { readonly op: 'setKv'; readonly key: string; readonly value: unknown }
  | { readonly op: 'deleteKv'; readonly key: string }
  | {
      readonly op: 'assertEntityRevision'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly expectedRevision: number | null
    }
  | {
      readonly op: 'setEntity'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly value: unknown
    }
  | {
      readonly op: 'deleteEntity'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
    }

export interface PluginStorageHandle {
  readonly kv: {
    get<T = unknown>(key: string): Promise<PluginStoredRecord<T> | undefined>
    set<T>(key: string, value: T): Promise<{ readonly revision: number }>
    delete(key: string): Promise<void>
    list(prefix?: string): Promise<readonly { readonly key: string; readonly record: PluginStoredRecord }[]>
  }
  readonly entity: {
    get<T = unknown>(
      entityType: PluginEntityType,
      entityId: string,
      namespace: string,
      key: string
    ): Promise<PluginStoredRecord<T> | undefined>
    set<T>(
      entityType: PluginEntityType,
      entityId: string,
      namespace: string,
      key: string,
      value: T
    ): Promise<{ readonly revision: number }>
    delete(entityType: PluginEntityType, entityId: string, namespace: string, key: string): Promise<void>
    listByEntity(
      entityType: PluginEntityType,
      entityId: string,
      namespace?: string
    ): Promise<readonly { readonly namespace: string; readonly key: string; readonly record: PluginStoredRecord }[]>
    listByEntities(
      entityType: PluginEntityType,
      entityIds: readonly string[],
      namespace: string,
      key?: string
    ): Promise<Readonly<Record<string, readonly { readonly key: string; readonly record: PluginStoredRecord }[]>>>
  }
  batch(ops: readonly PluginStorageBatchOp[]): Promise<void>
}

export interface PluginSecretsHandle {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  has(key: string): Promise<boolean>
  listKeys(): Promise<readonly string[]>
}

export interface PluginEntityWriteIntent {
  readonly target: 'created-session' | 'created-workspace' | 'created-environment'
  readonly namespace: string
  readonly key: string
  readonly value: unknown
}
```

#### Two-mode same-transaction atomicity without leaking `tx` handles

1. **Plugin-internal atomic multi-write (`ctx.storage.batch`)**: plugins submit a pure-JSON operation array (optionally guarded by `assertKvRevision` / `assertEntityRevision`, where `expectedRevision: null` asserts absence). Host executes the entire array inside one synchronous `DbService.withWriteTx(tx)` in microseconds; any failed assertion throws `PluginError(CONFLICT)` and rolls back the whole batch.
2. **Same-transaction commit with core host entity creation (`PluginEntityWriteIntent`)**: transform hooks or provisioners running before a core write transaction (such as `session.create.before` or `AgentWorkspaceProvisioner.provision`) run asynchronously outside SQLite locks and return declarative `PluginEntityWriteIntent[]`. Host stamps each intent with the hook/provisioner owner's verified `pluginId` and commits the core row plus `pluginStorageService.applyEntityWriteIntentsTx(tx, ...)` (mapping `'created-session'`, `'created-workspace'`, and `'created-environment'`) inside the same synchronous `DbService.withWriteTx(tx)`.

#### Async RPC correctness guarantees & boundaries

Keeping `ctx.storage` and `ctx.secrets` asynchronous over `@cherrystudio/sandbox` stdio JSON-RPC preserves persistence correctness by terminating every concurrency, atomicity, and lifecycle boundary inside Main's synchronous SQLite write path:

- **No lost updates or stale retries**: host-owned monotonic `revision` + `ctx.storage.batch([assert*Revision, ...])` serializes read-modify-write and timeout-retry (`RpcError.outcome === 'unknown'`) paths inside one `BEGIN IMMEDIATE` transaction; conflicting writers or late retries fail with `PluginError(CONFLICT)` and roll back cleanly.
- **No torn multi-key or cross-entity state**: multi-key updates commit atomically in a single `batch` RPC frame; initial entity bindings commit with core entity creation via `PluginEntityWriteIntent`; permanent entity deletion runs `purgeForEntity(ies)Tx` directly inside the host's delete transaction without any async RPC to the plugin.
- **No zombie resurrection after disable/clear/uninstall**: host storage write handlers execute **synchronously with zero `await`** between checking the plugin's monotonic `generation` fence and executing `DbService.withWriteTx`. Because `Disable`, `Clear Data`, and `Uninstall` bump `generation` synchronously before purging, late in-flight RPC frames are guaranteed to see the bumped generation and reject with `PluginError(UNAVAILABLE)`.
- **Explicit boundary for external side effects**: SQLite transactions cannot roll back non-DB side effects executed before a write transaction (such as `git worktree add` on disk inside `session.create.before`), regardless of whether RPC is sync or async. Hooks that create external resources must handle compensation or orphan reconciliation explicitly when the subsequent core write fails.

### 4. Host `PluginStorageService`, cascade purge, migrations, and lifecycle semantics

The [Server query contract](2026-12-30-github-server-queries.md) covers live reads and disposable snapshots. Review session links determine which PR can open or delete a session, so they live in `ctx.storage` and survive Clear Cache. The retention rules for business state, credentials and protected paths below still apply.

Implement `src/main/data/services/PluginStorageService.ts` as a direct-import singleton (matching [PinService.ts](../../../../src/main/data/services/PinService.ts) and [TagService.ts](../../../../src/main/data/services/TagService.ts)), chunking `inArray` queries at 500 IDs:

- **Same-transaction cascade purge on permanent entity deletion**: wire `pluginStorageService.purgeForEntityTx` / `purgeForEntitiesTx` into every `EntityType`'s permanent-delete transaction (`AgentSessionService`, `AgentWorkspaceService`, `AgentWorkspaceEnvironmentService`, `AgentService`, `TopicService`, `AssistantService`, `KnowledgeBaseService`, `ModelService`, `ProviderService`). Soft-delete (moving to Trash) deliberately preserves `plugin_entity_state` so restoring from Trash restores plugin metadata cleanly.
- **Upstream entity migration & legacy-table backfill**: expose `remapEntityTx(tx, entityType, fromEntityId, toEntityId)` for host entity merges or ID remaps within one write transaction. When a previously host-owned feature table migrates into plugin storage, use an appended idempotent `INSERT OR IGNORE` Drizzle migration rather than editing historical migrations.
- **Plugin self-migration**: plugins version their own records via `schemaVersion` inside `value_json` and/or `__schema_version` in `plugin_kv`, using read-time upcasting for small shape tweaks and activation-time `ctx.storage.batch([assertKvRevision, ...])` for multi-key upgrades.
- **Four-tier lifecycle data retention**:
  - **Disable**: bump `generation` fence and dispose runtime; preserve `plugin_kv`, `plugin_entity_state`, and `plugin_secret`.
  - **Clear Cache** (`plugin.clear_cache`) resets live queries and discards memory entries and persistent snapshots. It preserves SQLite records and credentials.
  - **Clear Data** (`plugin.clear_data`): purge `plugin_kv`, `plugin_entity_state`, and caches for that `pluginId`; keep `plugin_secret` by default unless `includeSecrets: true` is explicitly requested. Host-owned lifecycle state on `agent_workspace_environment.provisioner_state_json` and any host-registered protected paths under `feature.plugins.data` (such as active or `keepFiles`-retained workspace environments) survive `Clear Data`.
  - **Uninstall** (external plugins): Quiesce (`generation` bump) -> dispose runtime -> purge `plugin_secret`, `plugin_kv`, `plugin_entity_state`, caches, and any Tier 3 private directory (`feature.plugins.data/<pluginId>`).
- **Tier 3 private directory**: register `'feature.plugins.data'` in [pathRegistry.ts](../../../../src/main/core/paths/pathRegistry.ts) (in `NO_ENSURE`) for future heavy plugins requiring standalone SQLite or vector indexes, without exposing raw filesystem access on `ServerPluginContext` until a real Tier 3 consumer lands.

### 5. Enforcement matrix (compile-time, lint, tests, and runtime)

Persistence invariants are mechanically enforced across four layers rather than relying on documentation alone:

| Enforcement layer | Concrete mechanism | Invariant guaranteed |
| --- | --- | --- |
| **Compile-time (TypeScript types, interfaces, functions, classes)** | Bidirectional exactness check `AssertExact<z.infer<typeof EntityTypeSchema>, EntityType>` in `entityType.ts` + `export type PluginEntityType = EntityType` in `@cherrystudio/plugin-sdk/server` | `EntityType`, Zod schema, and SDK `PluginEntityType` cannot drift |
| **Compile-time** | Exhaustive `Record<EntityType, ...>` cascade-purge coverage map in the database cascade test suite | Adding a new `EntityType` immediately fails `typecheck` until its permanent-delete cascade path and `setupTestDatabase()` test case are wired |
| **Compile-time** | Sync-only Tx helper signatures (`purgeForEntityTx`, `purgeForEntitiesTx`, `remapEntityTx`, `applyEntityWriteIntentsTx`) accepting synchronous `DbType` / `Pick<DbType, 'delete'>` and returning `void` (never `Promise`) | Prevents introducing `async`/`await` inside Drizzle `withWriteTx` helpers |
| **Compile-time** | Capability-scoped handles: `ServerPluginContext` exposes only `readonly storage` / `readonly secrets` (no `db`, `tx`, or paths); handle methods physically omit `pluginId` (bound privately by host `createPluginContext`); the renderer’s `UiPluginContext` does not expose storage or secrets; closed discriminated unions for `PluginStorageBatchOp` and `PluginEntityWriteIntent['target']` | Plugins cannot access raw SQLite/`tx`, spoof another `pluginId`, read secrets from Renderer UI, or emit unsupported write-intent targets |
| **Lint (`oxlint.config.mts`, `oxlint --deny-warnings`)** | `plugins/**/*.{ts,tsx}` bans `better-sqlite3`, `drizzle-orm/**`, `electron`, `@data/*`, `@main/*`, `@shared/*`, `@application`, relative `src/**`, and direct `@cherrystudio/protocol` imports | Plugins cannot bypass `ctx.storage` / `ctx.secrets` or the SDK boundary |
| **Lint** | Main and the Server cannot import `@cherrystudio/protocol/ui/**`. The renderer and `plugins/*/src/worker/**` exclude Server and Node runtime imports. | Storage and secret handles stay on the Server. |
| **Lint** | `src/main/data/**` (and all `src/main/**` outside the 2 bootstrap allowlist files) bans `@cherrystudio/plugin-*` and `plugins/**` | `PluginStorageService` and core entity services stay domain-agnostic with zero plugin coupling |
| **Tests & CI gates** | `packages/protocol` boundary test (empty JS after type erasure, zero deps); `packages/plugin-sdk` boundary test (type-only `@cherrystudio/protocol` import + Second-Plugin Test); `pnpm db:migrations:check`; `setupTestDatabase()` exhaustive `Record<EntityType, ...>` cascade suite; IPC schema tests confirming no `plugin.secret.*` read route | Guards zero-runtime protocol, clean forward migrations, actual SQLite cascade behavior across all 8 entity types, and secret non-exposure |
| **Runtime guardrails (`PluginStorageService` & `PluginRegistryService`)** | Pre-Tx validation (`<= 256 KiB` UTF-8 per value/secret, non-empty `key`/`namespace` `<= 512` chars, `<= 100` ops per `batch`, strict JSON serializability) -> `PluginError(INVALID_INPUT)`; optimistic `revision` CAS inside `BEGIN IMMEDIATE` `withWriteTx` -> `PluginError(CONFLICT)`; synchronous zero-`await` `generation` check before `withWriteTx` -> `PluginError(UNAVAILABLE)`; `500`-ID `inArray` chunking | Bounds DB payload size, prevents lost updates and zombie resurrections, and avoids SQLite bind-parameter overflow |

## Alternatives considered

- **Inject Drizzle `tx` handle into `ServerPluginContext` hooks**: rejected because `better-sqlite3` forbids `await` inside transactions, cross-process sandbox plugins cannot hold a host `tx` object, and awaiting untrusted/slow code under a `BEGIN IMMEDIATE` write lock would stall the entire app database.
- **Make cross-process sandbox RPC synchronous (blocking wait / shared memory)**: rejected because `packages/sandbox` runs isolated `ELECTRON_RUN_AS_NODE=1` OS child processes over stdio pipes serviced by Electron Main's single libuv event loop. Blocking Main to wait on a sandbox pipe deadlocks the event loop itself (and would hold SQLite write locks indefinitely on slow/hung plugins), OS sandboxes block cross-process shared memory (`SharedArrayBuffer` only works across same-process workers), bidirectional host↔plugin calls deadlock on re-entry, and blocking the guest blocks `sandbox.shutdown` / `$/cancelRequest` control frames. High-frequency read-only settings can optionally use a host-pushed local read snapshot with async writes if needed later.
- **Add per-plugin SQLite tables (`vcs_worktree_binding`, `code_hosting_account`) in `src/main/data/db/schemas/`**: rejected for plugin-owned state because third-party plugins cannot edit host schemas; first-party plugins must dogfood the same `ctx.storage` + `ctx.secrets` substrate.
- **Maintain a separate `PluginEntityType` enum inside `packages/plugin-sdk`**: rejected because duplicating `EntityType` invites drift; placing `EntityType` in zero-runtime `@cherrystudio/protocol/domain/entity` lets `src/shared/data/types/entityType.ts` and `packages/plugin-sdk` share a single source of truth.
- **Store plugin secrets inside `plugin_kv` JSON**: rejected because separating `plugin_secret` enables strict `Clear Data` vs credential-revocation separation, prevents accidental secret export/dumping through `kv.list()`, and provides one dedicated seam for future encryption.

## Verification

- AC1 — `packages/protocol/src/domain/entity.ts` exports zero-runtime `EntityType`, `src/shared/data/types/entityType.ts` asserts compile-time exactness with `EntityTypeSchema`, and `packages/plugin-sdk/src/server/index.ts` derives `PluginEntityType`; covered by `packages/protocol/tests/boundary/dependencies.test.ts` and `packages/plugin-sdk/tests/boundary/dependencies.test.ts`.
- AC2 — `src/main/data/db/schemas/pluginStorage.ts` and `migrations/sqlite-drizzle/0053_plugin_storage.sql` define `plugin_kv`, `plugin_entity_state`, and `plugin_secret`; covered by `src/main/data/services/__tests__/PluginStorageService.test.ts` and `src/main/data/services/__tests__/PluginStorageCascade.test.ts` under `setupTestDatabase()`.
- AC3 — `src/main/data/services/PluginStorageService.ts` implements KV/entity CRUD, chunked `listByEntities`, `executeBatch` with optimistic `revision` CAS, `applyEntityWriteIntentsTx`, `remapEntityTx`, `purgeForEntity(ies)Tx`, `purgeForPluginTx`, and secret CRUD; covered by `src/main/data/services/__tests__/PluginStorageService.test.ts`.
- AC4 — `src/main/services/plugins/PluginRegistryService.ts` and `src/main/ipc/handlers/plugin.ts` inject scoped `ctx.storage` / `ctx.secrets` with generation fencing, size limits, and `plugin.clear_data` vs `plugin.clear_cache` separation; covered by `src/main/services/plugins/__tests__/PluginRegistryService.test.ts` and `packages/plugin-sdk/tests/unit/sdk.test.ts`.
- AC5 — Permanent deletion transactions across all `EntityType` services invoke `pluginStorageService.purgeForEntity(ies)Tx` while soft-delete preserves rows; exhaustively verified in `src/main/data/services/__tests__/PluginStorageCascade.test.ts`.

## Consequences

- **Oversized JSON payloads in `plugin_kv` / `plugin_entity_state`**: plugins misusing SQLite KV for multi-megabyte blobs or caches could bloat the main DB. Mitigate with strict per-value byte limits (256 KiB), per-batch op caps (100 ops), and documenting `ctx.cache` for disposable data and Tier 3 private files for large indexes.
- **Missing cascade purge on future entity types**: adding a new value to `EntityType` requires wiring `pluginStorageService.purgeForEntity(ies)Tx` in that entity's delete path (identical to `PinService` and `TagService`). Mitigate mechanically via the compile-time exhaustive `Record<EntityType, ...>` map in the `setupTestDatabase()` cascade test suite (so adding an `EntityType` fails `typecheck` until its permanent-delete cascade test is wired), alongside clear service JSDoc.
- **Unencrypted SQLite secrets until unified encryption lands**: `plugin_secret` follows Cherry's current unified Main-process SQLite credential convention (matching `userProvider.authConfig`, without per-table `safeStorage`). Isolating secrets in a dedicated table ensures the future unified encryption upgrade covers all plugins automatically.

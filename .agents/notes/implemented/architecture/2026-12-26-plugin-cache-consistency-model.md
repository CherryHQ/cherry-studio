# Agent Note: Plugin cache consistency, typed events, and query refresh architecture

Status: implemented

English | [中文](2026-12-26-plugin-cache-consistency-model.zh.md)

This note owns the host lifecycle barrier, per-key UI storage and typed events. The [Server query contract](2026-12-30-github-server-queries.md) supersedes the renderer query bridge and the asynchronous Server cache loader. It preserves those host guarantees for Git and GitHub.

## Problem

Two windows can update different keys in the same plugin. A whole-bucket write loses one edit. A late write from a disabled activation can also restore an entry the user just cleared. The host needs a stable way to identify both the activation and the latest clear, even after evicting every value.

## Current behavior and evidence

The original [baseline](https://github.com/CherryHQ/cherry-studio/tree/3da48c81def5) had process-local caches, unchecked event payloads and shared buckets. The [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) now tracks clears separately from values. The [renderer bridge](../../../../src/renderer/components/plugins/CherryPluginUiHostProvider.tsx) synchronizes individual UI keys. Slot, page and tool reads share a Server client even when no renderer stays open.

## Bounded context and domain model

```mermaid
flowchart LR
  subgraph C1["1. Host Lifecycle & Cache Barrier"]
    REG["PluginRegistryService<br/>(generation, cacheEpoch)"]
    UIREG["UiPluginRegistry<br/>(renderer mirror)"]
    REG -->|"plugin.state_changed /<br/>plugin.storage_cleared"| UIREG
  end

  REG -->|per activation| Queries["Server ctx.query"]
  REG -->|fence namespace handles| KV["Server ctx.cache"]
  KV -->|memory| Memory["Private CacheService scope"]
  KV -->|persist| Disk["PluginPersistCacheStore"]
  Queries -->|revision| Views["Slots and WebViews"]
  UIREG -->|fence setters| UI["Shared and persistent UI keys"]
  SDK["Typed plugin event"] -->|validate and broadcast| REG
  REG -->|workspace notification| Native["Native controls"]
  Native -->|authorized RPC| Queries
```

### Core domain entities and state machines

- **Host Barrier Tuple `(pluginId, generation, cacheEpoch)`**: Two independent monotonic integers owned by `PluginRegistryService`. `generation` advances on activation/disable/uninstall/clear-data; `cacheEpoch` advances on `clearPluginCache`, `clearPluginData`, disable, and uninstall. Stored strictly outside any bounded data cache.
- **Snapshot handle.** Captures the current epoch. A later clear stops it reading or writing. A new handle reads the current namespace.
- **Key-Scoped UI Cache Entry**: One logical `(pluginId, key)` entry. `useSharedCache` maps each `(pluginId, key)` to an individual template key on the existing host `CacheService` read through zero-side-effect `useSharedCacheValue`; `usePersistCache` stores per-plugin logical-epoch metadata in `cherry.plugin.ui_persist_meta.<hexPluginId>` and each `(pluginId, key)` in an epoch-rotated `localStorage` entry (`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`) synced per key over `window.api.cache`. Reading an absent key returns `initialValue` locally without mutating or broadcasting store state.
- **Wire-Contract Event Token (`PluginEventToken<TPayload>`)**: Unforgeable frozen token created by `defineEvents` (or legacy `defineEvent`), binding `(pluginId, event, visibility)` to an idempotent synchronous Standard Schema (`StandardSchemaV1<TPayload, TPayload>`) and optional `PluginEventMeta` (`eventId`, `occurredAt`, `source`, `version`).

### Ordering writes and notifications

The Server first retires affected reads. Git then publishes the workspace change so native controls read current state. GitHub sends a revision when a subscribed result changes. An isolated page rechecks access and refreshes after any active approval or command. The view keeps its edits.

## Ownership and boundaries

| Fact or concern | Authoritative writer | Read-only / scoped consumers | Explicit non-owners |
| --- | --- | --- | --- |
| Activation generation and cache epoch | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) | [UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts), namespace handles and UI setters | Evictable entries or a separate plugin counter |
| Durable plugin business state & secrets | `ctx.storage` / `ctx.secrets` (SQLite, per [plugin persistence](2026-12-03-plugin-persistence.md)) | Server plugin handlers | `ctx.cache`, `usePersistCache`, `useSharedCache` |
| Live Git or GitHub result | Server `ctx.query` | Authorized RPC, page, slot and tool calls | A second renderer query cache |
| Cross-window ephemeral UI state | Host [CacheService](../../../../src/renderer/data/CacheService.ts) via per-`(pluginId, key)` template key + fenced setter | `useSharedCache` consumers via `useSharedCacheValue` | Whole-bucket `Record<string, unknown>` overwrites; writable mount-default hooks; window-local error-boundary teardowns |
| Per-plugin persistent UI preferences/drafts | Per-plugin logical-epoch metadata (`cherry.plugin.ui_persist_meta.<hexPluginId>`) + epoch-rotated per-`(pluginId, key)` `localStorage` entries (`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`) with epoch-tagged key-level `window.api.cache` sync + `useSyncExternalStore` | `usePersistCache` consumers | Shared global `plugin.ui_persist_cache` bucket (`cs_cache_persist`); single per-plugin whole-snapshot `localStorage` blobs; unversioned cross-window prefix deletes |
| Event envelope types (`PluginEventSource`, `PluginEventMeta`) | `@cherrystudio/protocol` (zero-runtime shared contract) | `@cherrystudio/plugin-sdk`, `src/shared/ipc/schemas/plugin.ts` | Duplicated per-package union declarations |
| Event runtime validation & broadcast | `PluginRegistryService.events.emit` (single emit validation) + `PluginScopeProvider` (receive validation) | Plugin server emitters & renderer subscribers | `defineEvents.emit` helper (must not pre-validate before host emit) |

The [ownership contract](2026-12-16-plugin-ownership-and-lifecycle.md) assigns installation policy to `PluginManagerService`, activation and barriers to `PluginRegistryService`, and window-local disposal to `UiPluginRegistry`.

## Invariants

- **I1.** Only the host advances `generation` and `cacheEpoch`. Capacity eviction cannot affect either counter.
- **I2.** Each Server snapshot has one owner, memory or disk. A failed replacement cannot expose a previous value.
- **I3.** Invalidating a query fences late replies before notifying readers. Query refresh cannot replay a write.
- **I4 (Exact Disk Quota & Atomic Legacy Migration)**: Main `persist-cache.json` enforces `PLUGIN_PERSIST_CACHE_MAX_BYTES` against the exact serialized UTF-8 file byte length (including keys, syntax, and braces) so no accepted write can produce a file rejected on reload. Renderer legacy `plugin.ui_persist_cache` migration runs only while `meta.e === 0 && !meta.r`, writes and verifies every missing per-key `localStorage` entry (rolling back only newly written keys on `QuotaExceededError`), and synchronously marks `meta.r = 1` in `localStorage` before cleaning up tombstones or relying on debounced legacy bucket retirement.
- **I5 (Per-Key UI Cache Isolation, Logical Epoch Fencing & Read-Only Mounts)**: `useSharedCache` (ephemeral tier backed by host `CacheService` + `useSharedCacheValue`) converges concurrent multi-window writes to different keys in memory across active windows without surviving restarts; `usePersistCache` (persistent tier backed by per-plugin persistent `logicEpoch` metadata + epoch-rotated per-`(pluginId, key)` `localStorage` entries + epoch-tagged `window.api.cache` sync) converges concurrent multi-window writes to different keys both in memory and across restarts, enforces JSON-safe values via write-through commits before mutating memory, fences captured setters against `expectedEpoch` (dropping stale async writes when another window has already advanced `logicEpoch`), and advances `logicEpoch` idempotently on `(bootId, cacheEpoch)` clear tokens returned by clear IPC routes and broadcast on `plugin.storage_cleared` so delayed clears only GC entries with `entryEpoch < currentEpoch` and can never delete newer-epoch writes. Mounting either consumer never writes or broadcasts `initialValue`, invalid/non-transportable values fail before mutating local state, and window-local teardown never clears cross-window state.
- **I6 (Single-Pass Wire Event Validation & Transport Clone Safety)**: Event schemas are idempotent synchronous wire contracts (`StandardSchemaV1<TPayload, TPayload>`). Emit validates once at the host boundary, checks Electron IPC + `contextBridge` lossless transportability (V8 `ValueSerializer` subset) on the **post-schema output** using O(N) DAG traversal (`visiting` + `visited`, inspecting `Array`, plain objects, `Map`, `Set`, and rejecting `Function`, `Symbol`, `Promise`, `WeakMap`, `WeakSet`, `Blob`, `File`, `URL`, `Error`, circular graphs, and depth > 32), and attaches `.catch(() => {})` before rejecting async schemas. Receive validates before invoking subscribers, keeping subscriber execution outside the validation `try/catch`.
- **I7.** A window owns its subscriptions and drafts. Closing one window leaves other consumers active.
- **I8.** Activations have separate query clients and KV scopes. Multi-account plugins check the current identity before reusing a result or displaying a saved preview.

## Lifecycle, failure, and recovery

| Trigger / Failure Scenario | Required transition and recovery behavior |
| --- | --- |
| **Plugin Clear Cache (`plugin.clear_cache`)** | Main bumps `cacheEpoch`, clears private memory and resets live queries, removes `{cacheDir}/persist-cache.json`, purges cache dir, broadcasts `plugin.storage_cleared` with `{ pluginId, scope: 'cache', cacheEpoch, bootId }`, and returns `{ bootId, cacheEpoch }` from the IPC call. Old namespace handles reject writes, and Main `CacheService` drops incoming renderer `plugin.ui_shared_cache.*` writes carrying a stale `cacheEpoch` before mutating Main shared state or relaying to other windows. Every window (and any Settings completion handler receiving the same `{ bootId, cacheEpoch }`) deduplicates clear delivery per `(pluginId, scope, bootId, cacheEpoch)` (so duplicate delivery of the same clear neither wipes newly written keys nor advances the renderer barrier a second time, while distinct overlapping `cache` and `data` clears still notify their respective scope listeners): on first delivery it releases obsolete subscriptions, clears ephemeral shared keys, fences previously captured setters (both `(generation, cacheEpoch)` and `expectedEpoch`), removes `plugin.ui_persist_cache[pluginId]` from `CacheService` memory, directly rewrites the already-persisted `cs_cache_persist` entry on disk (without flushing unrelated pending `CacheService` writes, reserving space and strictly shrinking `cs_cache_persist` whenever `localStorage` is writable), removes any legacy unsuffixed per-plugin single-bucket entry, and idempotently applies `(bootId, cacheEpoch)` to `cherry.plugin.ui_persist_meta.<hexPluginId>`. Once updated metadata (`logicEpoch = N+1`, `r: 1`, `b`, `c`) is durably committed, duplicate or delayed handlers in other windows seeing `(b, c)` already applied refresh memory from `N+1` without advancing again, and GC deletes only keys strictly older than `logicEpoch`, never touching `N+1` writes; if metadata cannot be persisted (`QuotaExceededError` or `SecurityError`), the persistent epoch cannot advance durably, so a later window handling the same clear once space returns may still advance `logicEpoch` and supersede writes made before metadata persistence succeeded. |
| Disable, uninstall or Clear Data | Main closes admission, advances the barriers and releases the activation client and memory scope. The renderer fences setters before disposing the activation. Disable preserves durable data. Clear Data and uninstall also advance the persistent UI epoch and collect older entries. |
| A view crashes or unmounts | Release only its listeners, requests and timers. Other subscribers keep their shared reads. |
| **Concurrent Multi-Window Writes to Different Keys** | Window A writes `k1` and Window B writes `k2` simultaneously before either receives the other's IPC message. Ephemeral `useSharedCache` addresses distinct per-key entries on `CacheService` and converges in memory across active windows (discarded on restart). Persistent `usePersistCache` writes each JSON-safe key to its own epoch-rotated `localStorage` entry (`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`) with epoch-tagged key-level IPC notifications, converging `{ k1, k2 }` across every window and across application restarts while discarding delayed notifications from older logical epochs. |
| **Uncloneable Value Passed to `useSharedCache` or `events.emit`** | Rejected synchronously with `PluginError(INVALID_ARGUMENT, { outcome: 'not-dispatched' })` **before** mutating local state or calling IPC. Existing keys and subsequent valid writes remain unaffected. |
| Disk quota, corrupt file or write failure | Reject invalid entries and oversized writes. Retire any previous value for a failed replacement. If rewriting the deletion fails, discard that plugin’s disposable file where possible. |
| **Renderer `localStorage` `QuotaExceededError` During Legacy Migration** | Any failed per-key `setItem` rolls back only keys newly written in that migration attempt (leaving pre-existing per-key entries intact) and returns `false`; migration aborts without setting `meta.r = 1` or deleting `plugin.ui_persist_cache[pluginId]`. Even if the user later persists a smaller key before restarting, subsequent loads merge only legacy keys still absent from `e0` storage (newer per-key values and write-through tombstones take precedence) and synchronously write `meta.r = 1` once all missing keys persist (or advance `meta.e` + set `meta.r = 1` on explicit clear), decoupling legacy retirement from `CacheService`'s 350ms debounced save. |

## Falsifiable assumptions and revisit conditions

| ID | Assumption | Falsification metric / test | Revisit condition |
| --- | --- | --- | --- |
| A1 | Per-key IPC sync on `CacheService` (for `useSharedCache`) and `window.api.cache` (for `usePersistCache`) adds negligible IPC overhead for UI state (tabs, selections, filters). | Measure IPC message rate during active multi-window GitHub review sessions (`< 20 msg/s` steady state) and verify zero whole-bucket serialization. | If a plugin uses `useSharedCache` for high-frequency state (e.g., cursor/scroll streaming), add per-key coalescing or require window-local state for high-frequency telemetry. |
| A2 | Synchronous, idempotent schemas cover current typed events. | Check the official Git and GitHub events and SDK event tests. | If a real payload needs asymmetric decoding, introduce explicit encoding and decoding steps before adding a lossy transform. |
| A3 | Sharing reads in the Server limits duplicate work. | Compare CLI counts in two windows and after suspension. | If a second window doubles the count, check key scope and subscription lifetime. |
| A4 | Recomputing exact serialized JSON bytes for `persist-cache.json` stays fast (`< 5 ms` per write) for typical plugin disposable caches. | Benchmark incremental key+entry byte accounting against `Buffer.byteLength(JSON.stringify(bucket), 'utf8')` with 500–4,096 keys. | If large caches cause synchronous main-thread stalls, switch persist writes to debounced async atomic writes or per-namespace files. |

## Alternatives considered

- The original SDK coordinator (#30189) duplicated cancellation and retry logic. The subsequent `usePluginQuery` bridge centralized SWR inside a window but left separate runtimes for other windows, WebViews and headless tools. Moving that boilerplate into each plugin would repeat the problem.
- **Whole-bucket `Record<string, unknown>` sync over writable `useSharedCache` (`#30181` prototype)**: Rejected. Proven to cause cross-window concurrent key loss, destructive mount-time `{}` overwrites, and single-key structured-clone poisoning of unrelated keys. Reusing `CacheService` per-key template keys + read-only `useSharedCacheValue` solves all three without a new store library.
- **In-band `__plugin_cache_epoch__` sentinel inside `memoryCache` (`#30183` prototype)**: Rejected. Ordinary FIFO/LRU capacity eviction evicts the sentinel and triggers false global clears, while dual epochs in `githubAdapter` caused cross-account cache leakage.
- **Validating events three times (helper + Main + Renderer) with asymmetric `StandardSchemaV1<unknown, TPayload>` (`#30184` prototype)**: Rejected. Multi-pass validation breaks transforming schemas (`x => x + 1` becomes `x + 3`), creates compile-time input/output mismatches, and checks serializability on pre-schema input instead of post-schema output.
- A second invalidation registry can drift from query selection. The Server chooses the affected reads once. Typed events still convey independent domain changes.
- Saving regenerable API responses in SQLite or renderer storage would leave stale account data on disk. Save only an explicitly scoped preview and require a fresh authorization check before use.

## Decision

### 1. Host barrier & protocol foundations
- Add `PluginEventSource` and `PluginEventMeta` to `@cherrystudio/protocol` and re-export/consume them from `@cherrystudio/plugin-sdk` and `src/shared/ipc/schemas/plugin.ts`.
- Add monotonic `cacheEpoch: number` to `PluginRecord` and a process-lifetime `bootId: string` to `PluginRegistryService`, expose `cacheEpoch` and `bootId` on `PluginStorageClearedEvent` and on the return values of `plugin.clear_cache` / `plugin.clear_data` / `plugin.uninstall`, and mirror `(generation, cacheEpoch)` with barrier subscription hooks in `UiPluginRegistry`.

### 2. Per-key plugin UI shared cache (reusing `CacheService`) & isolated persist caches
- Expose `useSharedCache<T>(key, initialValue)` through `BoundPluginScope` backed by host `CacheService` per-key template keys (`plugin.ui_shared_cache.<encodedPluginAndKey>`), read through zero-side-effect `useSharedCacheValue` (never writing `initialValue` on mount), with pre-commit Electron IPC transportability validation (rejecting `Blob`, `File`, `URL`, `Error`, functions, etc.), `(generation, cacheEpoch)` setter fencing, and isolation from window-local React teardown.
- Replace global `plugin.persist_cache` (Main) with per-plugin `{cacheDir}/persist-cache.json` using exact serialized UTF-8 byte accounting (`PLUGIN_PERSIST_CACHE_MAX_BYTES` safety ceiling).
- Replace global `plugin.ui_persist_cache` (Renderer) with per-plugin persistent logical-epoch metadata (`cherry.plugin.ui_persist_meta.<hexPluginId>` storing `{ e, r?, b?, c? }`) plus epoch-rotated disjoint per-`(pluginId, key)` `localStorage` entries (`cherry.plugin.ui_persist_cache.<hexPluginId>.e<e>.<hexKey>`) backed by an in-memory `Map` (safe for `__proto__`), JSON-safe write-through commits fenced by `expectedEpoch` (storage succeeds before mutating RAM or notifying, and stale async setters captured at an older `logicEpoch` are dropped rather than adopting a newer epoch), epoch-tagged key-level sync over `window.api.cache` + `useSyncExternalStore`, idempotent clear-epoch rotation (preserving prior `(b, c)` even on tokenless clears, synchronously flushing legacy bucket removal before writing metadata, and GCing only `entryEpoch < currentEpoch`), and write-verified atomic migration (with rollback on `QuotaExceededError` and synchronous `meta.r = 1` retirement) from legacy `plugin.ui_persist_cache`.

### 3. Server reads and snapshots

The [Server implementation](../../../../src/main/services/plugins/pluginCache.ts) separates `ctx.query` from `ctx.cache`. The former shares live answers across consumers. The latter records values explicitly. [Review links](../../../../plugins/github/src/server/pageAgent.ts) control access to sessions and stay in `ctx.storage` when the user clears caches.

### 4. Schema-typed semantic events (`defineEvents`)
- Add `defineEvents(pluginId, definitions)` and optional `schema` on `defineEvent` using idempotent synchronous wire schemas (`StandardSchemaV1<TPayload, TPayload>`), keeping legacy `defineEvent<TPayload>` and string-event overloads type-compatible without `NoInfer` regressions on string events or non-optional phantom runtime fields.
- Validate once at `PluginRegistryService.events.emit` (respecting `options.scope` fallback when explicit `scope` is omitted), run O(N) post-schema structured-clone validation (covering `Map`/`Set`/DAGs and guarding async schema rejections), and validate once on Renderer receive outside the subscriber `try/catch`.

## Compatibility and migration

- **Legacy renderer `plugin.ui_persist_cache` migration**: On first access for `pluginId`, load `cherry.plugin.ui_persist_meta.<hexPluginId>` (defaulting to `{ e: 0 }`) and any existing `e<e>` per-key entries first; then only when `e === 0 && !r` and `plugin.ui_persist_cache[pluginId]` (or an earlier unversioned/single-bucket per-plugin `localStorage` entry) still exists, merge only the keys absent from `e0` per-key storage (so newer per-key writes and write-through tombstones always take precedence), write and verify every missing `e0` entry (rolling back only newly written keys on `QuotaExceededError`), and synchronously persist `meta.r = 1` **before** cleaning up tombstones or retiring the legacy bucket. On `QuotaExceededError` or blocked storage, preserve `meta.r` unset and leave the legacy bucket untouched so a subsequent small write before restart never blocks recovery of the remaining legacy keys once space is freed. During explicit plugin clear, remove `plugin.ui_persist_cache[pluginId]` from `CacheService` memory, directly perform a surgical rewrite of the already-persisted `cs_cache_persist` JSON on disk (never flushing unrelated pending `CacheService` writes), and remove any legacy unsuffixed per-plugin single-bucket entry (`cherry.plugin.ui_persist_cache.<hexPluginId>`) **before** persisting updated `meta`. When `localStorage` is writable but full (`QuotaExceededError`), removing those legacy representations strictly shrinks disk usage so neither legacy format can resurrect on restart even if `meta` still fails to fit (for example, when a small legacy entry frees fewer bytes than the metadata key + JSON); explicit clear also removes any reclaimable isolated entries for that plugin, clears in-memory state, and logs a warning without claiming metadata durability or cross-window epoch advancement succeeded. When `localStorage` itself is unavailable or blocked (`SecurityError`), no durable disk mutation (`cs_cache_persist` rewrite, single-bucket removal, or `meta` write) is possible; explicit clear logs a warning, clears in-memory state best-effort without falsely adopting uncommitted metadata, and accepts that persisted legacy entries remain on disk until storage access is restored.
- The [earlier event and query design](../../archived/architecture/2026-12-25-plugin-cache-events-query.md) remains archived. The [Server query contract](2026-12-30-github-server-queries.md) replaces only the query and snapshot decisions here.
- **Legacy main `plugin.persist_cache` retirement**: Main persist cache entries are disposable remote/UI caches; removing the global `plugin.persist_cache` schema key cleanly falls back to cold regeneration in per-plugin `persist-cache.json` files with zero durable data loss.
- **Legacy `defineEvent` & string events**: Existing `defineEvent<TPayload>(pluginId, name)` and string-based `usePluginEvent('event', handler)` callers remain source- and runtime-compatible; schema validation activates whenever a token carries a registered schema.

## Consequences

- Per-key UI replication and Server queries have separate lifetimes. A cache clear must fence both, even if a window receives its local acknowledgement and the broadcast in either order.
- **Per-key shared-cache cardinality growth**: Bounded by `PLUGIN_UI_SHARED_CACHE_MAX_KEYS` (`256`) per plugin in the host bridge while reserving `useSharedCache` strictly for lightweight UI state.

## Verification

- AC1 — Verified by `src/main/services/plugins/__tests__/PluginRegistryService.test.ts`, `src/main/features/plugins/__tests__/PluginManagerService.test.ts`, `src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx`, and `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx` (monotonic out-of-band `(generation, cacheEpoch)` barriers, `(bootId, cacheEpoch)` propagation on `plugin.storage_cleared`, fencing across Clear Cache, disable, and uninstall).
- AC2 — Verified by `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`, `src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx` (end-to-end token-bearing broadcast-first Settings + `CherryPluginUiHostProvider` deduplication), `src/main/services/plugins/__tests__/PluginRegistryService.test.ts` (Main-side `CacheService` shared-cache `cacheEpoch` write fencing), and `src/main/services/plugins/__tests__/pluginPersistCache.test.ts` (ephemeral per-key `useSharedCache` convergence and read-only default mounts via host `CacheService` with Main-side `cacheEpoch` validation, persistent `logicEpoch` metadata + epoch-rotated per-`(pluginId, key)` `localStorage` convergence across concurrent multi-window writes and restarts, per-scope clear deduplication distinguishing overlapping `cache`/`data` clears while skipping duplicates, `expectedEpoch` stale async setter fencing, direct surgical shrink of `cs_cache_persist` + unsuffixed single-bucket removal reserving quota for clear metadata without flushing unrelated pending `CacheService` writes, honest `SecurityError` blocked-storage warning without faking epoch advance, write-through JSON-safe commits with retryable tombstone quota recovery, synchronous `meta.r = 1` legacy retirement decoupled from debounced `CacheService`, pre-commit Electron V8 IPC rejection of `Blob`/`File`/`URL`/`Error`/`Date`, `__proto__`-safe storage, exact UTF-8 byte ceiling on `persist-cache.json`, atomic write-before-delete legacy migration with rollback on `QuotaExceededError`, and recovery of remaining legacy keys after intervening per-key writes).
- AC3 — `packages/plugin-sdk/tests/unit/cache.test.ts` and `src/main/services/plugins/__tests__/pluginPersistCache.test.ts` cover explicit reads, expiry, failed replacements, quota and restart. The Server query tests now cover concurrent reads and replacement ordering.
- AC4 — Verified by `packages/protocol/tests/boundary/dependencies.test.ts`, `packages/plugin-sdk/tests/unit/events.test.ts`, and `packages/plugin-sdk/tests/unit/sdk.test.ts` (shared `PluginEventMeta`/`PluginEventSource` in `@cherrystudio/protocol`, single emit/receive validation isolating subscriber throws, O(N) post-schema Electron V8 IPC checks rejecting `Proxy`/`Blob`/`File`/`URL`/`Error`, legacy string/schema-less typing).
- AC5 — `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx` verifies that cache clears and activation changes fence late native replies. `src/renderer/data/hooks/__tests__/useDataApi.test.ts` still verifies host SWR. The [original tests](https://github.com/CherryHQ/cherry-studio/blob/f203fd161164ed37c412004d116b7efc915293aa/src/renderer/components/plugins/__tests__/PluginQuery.test.tsx) covered the retired window-local SWR bridge.
- AC6 — `plugins/github/src/server/__tests__/githubAdapter.test.ts` and `plugins/github/src/server/__tests__/surfaces.test.ts` cover shared reads, scoped invalidation, isolation after account changes and revision delivery.
- AC7 — Verified by `packages/plugin-sdk/tests/boundary/dependencies.test.ts`, `plugins/github/src/server/__tests__/moduleBoundaries.test.ts`, `src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx`, `packages/plugin-cli/tests/vite.test.ts`, and `pnpm docs:check` (updated `docs/dev/references/plugin/README.{md,zh.md}` with `INV-PLUGIN-07`–`INV-PLUGIN-09` and archived superseded `2026-12-25-plugin-cache-events-query`).

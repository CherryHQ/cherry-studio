# Agent Note: Plugin cache consistency, typed events, and query refresh architecture

Status: proposed

English | [中文](2026-12-26-plugin-cache-consistency-model.zh.md)

## Problem

Plugin freshness, cross-window caching, and event-driven UI updates currently lack a unified cache consistency model. Four coupled structural defects compound across host, SDK, and built-in plugins:

1. **Fragmented per-slot ownership causes UI divergence and duplicated remote traffic.** GitHub's five UI surfaces (`GitHubPrSidebarBadge`, `GitHubPrSummarySection`, `GitHubHeaderControl`, `GitHubPrRightPanel`, and `GitHubPrInboxPage`) each own separate fetch triggers, local React state, TTL heuristics, and manual refresh wiring, so the same PR can display conflicting states across slots.
2. **Coarse shared buckets and uncoordinated persistence violate isolation and durability.** Both renderer `plugin.ui_persist_cache` and main `plugin.persist_cache` pack all plugins into global JSON buckets where one plugin's write rewrites every plugin's entries; meanwhile cross-window shared UI cache is not exposed to plugins at all, and disposable remote results risk leaking into durable or unisolated storage.
3. **No shared consistency fence spans Main caches, Renderer caches, and async UI queries.** `PluginStorageClearedEvent` carries `generation` for `scope: 'data'` but no monotonic cache epoch for `scope: 'cache'`. Without one host-authoritative `(generation, cacheEpoch)` barrier, server adapters invent private epoch sentinels inside bounded cache maps, captured UI setters can resurrect stale data after Clear Cache or disable, and concurrent cross-window writes silently clobber unrelated keys.
4. **Events and in-flight queries lack runtime schema boundaries, causal ordering, and host-backed reuse.** Event payloads are unvalidated at runtime, non-serializable values fail asynchronously during Electron structured-clone broadcast, and hand-rolling a custom frontend query state machine duplicates `swr` already shipped in the host renderer while re-introducing subtle concurrency bugs (in-flight event loss, observer clobbering, remount poll stalls, and unbounded cache retention).

## Current behavior and evidence

Measured against `main@3da48c81def5` (full supersession of [2026-12-25-plugin-cache-events-query.md](../../implemented/architecture/2026-12-25-plugin-cache-events-query.md), which will be archived as `superseded` when the final stacked layer moves this Spec to `implemented/`) across host plugin services, `CacheService`, `useDataApi`, `@cherrystudio/plugin-sdk`, and `plugins/github`:

| Area | Current implementation in source | Observed consistency / boundary gap |
| --- | --- | --- |
| Main plugin caches | [PluginRegistryService.ts](../../../../src/main/services/plugins/PluginRegistryService.ts) allocates a 500-entry FIFO `Map` (`memoryCache`) per plugin and writes `persistCache` into the global `plugin.persist_cache` key in [CacheService.ts](../../../../src/main/data/CacheService.ts). | No unified memory+persist primitive, no single-flight/force ordering, no per-plugin disk file or exact serialized byte ceiling, and `clearPluginCache` broadcasts `{ pluginId, scope: 'cache' }` with no `cacheEpoch` ([plugin.ts](../../../../src/shared/ipc/schemas/plugin.ts)). |
| Host shared cache relay | [useCache.ts](../../../../src/renderer/data/hooks/useCache.ts) provides both `useSharedCache` (writes default on mount when absent) and zero-side-effect `useSharedCacheValue` (read-only snapshot); [CacheService.ts](../../../../src/main/data/CacheService.ts) relays `Cache_Sync` per concrete key one-way without merging multi-key object buckets. | Packing multiple plugin keys into one shared-cache bucket and calling writable `useSharedCache` causes concurrent writes from two windows to erase unrelated keys, lets mount-time default writes wipe another window's live bucket, and allows one uncloneable value to poison all future whole-bucket broadcasts. Reusing per-key template keys with `useSharedCacheValue` avoids all three. |
| Host renderer query stack | [useDataApi.ts](../../../../src/renderer/data/hooks/useDataApi.ts) and [InfiniteQueryCacheManager.ts](../../../../src/renderer/data/InfiniteQueryCacheManager.ts) already run on `swr` (`^2.3.6`, locked `2.3.8`) with `LRUCache`-bounded retention, and [GitRefPickerPopover.tsx](../../../../plugins/vcs/src/ui/GitRefPickerPopover.tsx) uses `swr` inside `plugins/vcs`. | Plugins have no host-owned query bridge wired to `(generation, cacheEpoch)` barriers and `plugin.event` invalidation; [docs/dev/references/plugin/README.md](../../../../docs/dev/references/plugin/README.md) currently conflates local UI libraries (such as virtual lists) with platform-level query consistency. |
| Renderer plugin persist cache | [CherryPluginUiHostProvider.tsx](../../../../src/renderer/components/plugins/CherryPluginUiHostProvider.tsx) reads/writes `plugin.ui_persist_cache` in `CacheService`; [uiPluginRegistry.ts](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) clears only that global key on `plugin.storage_cleared`. | Global bucket couples all plugins; no per-plugin `localStorage` isolation; captured setters have no `(generation, cacheEpoch)` fence. |
| Plugin events | [packages/plugin-sdk/src/shared/index.ts](../../../../packages/plugin-sdk/src/shared/index.ts) (`defineEvent`) registers unforgeable tokens with compile-time-only phantom payload types; [PluginRegistryService.ts](../../../../src/main/services/plugins/PluginRegistryService.ts) broadcasts raw payloads with no schema validation, serializability guard, or envelope metadata. | Untrusted or buggy producers can emit invalid or uncloneable payloads; consumers cannot distinguish mutation, poll, manual, or future webhook origins. |
| GitHub server adapter | [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts) implements a private `createManagedCacheNamespace` and stores `__cache_epoch__` inside `memoryCache`. | Private epoch sentinel occupies a normal FIFO slot (capacity eviction can mimic a host clear), and splitting namespaces across two epoch mechanisms risks cross-account cache leakage after Clear Cache. |
| GitHub UI surfaces | [githubDataCache.ts](../../../../plugins/github/src/ui/githubDataCache.ts) maintains 8 module-level `createSwrCache` instances (`authStatusCache`, `workspaceStatusCache`, `sessionPrListCache`, `prInboxCache`, `prDetailCache`, `prDiffCache`, `issueListCache`, `issueDetailCache`) consumed independently by 5 UI slots. | Each slot manages its own fetch/refresh lifecycle without a shared host-managed query layer or causal invalidation handling. |

## Bounded context and domain model

The architecture decomposes plugin freshness and caching into five explicit bounded contexts linked by one causal consistency model, **reusing the host renderer's existing `CacheService` and `swr` runtime** instead of building parallel frontend state libraries:

```mermaid
flowchart LR
  subgraph C1["1. Host Lifecycle & Cache Barrier"]
    REG["PluginRegistryService<br/>(generation, cacheEpoch)"]
    UIREG["UiPluginRegistry<br/>(renderer mirror)"]
    REG -->|"plugin.state_changed /<br/>plugin.storage_cleared"| UIREG
  end

  subgraph C2["2. Server Disposable Cache (Main)"]
    PC["ctx.cache (PluginCacheFactory)"]
    NS["Singleton Namespace<br/>(L1 Memory + L2 Persist File)"]
    PC --> NS
  end

  subgraph C3["3. Plugin UI State Sync (Renderer)"]
    SC["useSharedCache<br/>(CacheService per-key + useSharedCacheValue)"]
    UP["usePersistCache<br/>(per-plugin/key localStorage + per-key sync)"]
  end

  subgraph C4["4. Typed Semantic Events"]
    PROTO["@cherrystudio/protocol<br/>(PluginEventMeta / Source)"]
    EVT["defineEvents + wire guard"]
    PROTO --> EVT
  end

  subgraph C5["5. Host-Bridged Plugin Query (Renderer)"]
    QC["usePluginQuery via PluginUiHostBridge<br/>(host swr + per-plugin LRU Cache + barrier)"]
  end

  C1 -->|"fences writes & flights"| C2
  C1 -->|"fences setters & clears"| C3
  C1 -->|"aborts & clears SWR cache"| C5
  C2 -->|"1. mutate / invalidate cache"| C4
  C4 -->|"2. semantic mutate() trigger"| C5
  C5 -->|"3. coalesced RPC read"| C2
```

### Core domain entities and state machines

- **Host Barrier Tuple `(pluginId, generation, cacheEpoch)`**: Two independent monotonic integers owned by `PluginRegistryService`. `generation` advances on activation/disable/uninstall/clear-data; `cacheEpoch` advances on `clearPluginCache`, `clearPluginData`, disable, and uninstall. Stored strictly outside any bounded data cache.
- **Server Cache Namespace (`PluginCacheNamespace<T>`)**: Singleton aggregate per `(factory, name)` combining L1 `memoryCache` and optional L2 per-plugin `persist-cache.json`. Tracks `namespaceGeneration`, active `FlightToken`s, ordinary `inFlight`, and forced `inFlightForce` maps.
- **Key-Scoped UI Cache Entry**: One logical `(pluginId, key)` entry. `useSharedCache` maps each `(pluginId, key)` to an individual template key on the existing host `CacheService` read through zero-side-effect `useSharedCacheValue`; `usePersistCache` stores each `(pluginId, key)` in its own disjoint `localStorage` entry (`cherry.plugin.ui_persist_cache.<hexPluginId>.<hexKey>`) synced per key over `window.api.cache`. Reading an absent key returns `initialValue` locally without mutating or broadcasting store state.
- **Wire-Contract Event Token (`PluginEventToken<TPayload>`)**: Unforgeable frozen token created by `defineEvents` (or legacy `defineEvent`), binding `(pluginId, event, visibility)` to an idempotent synchronous Standard Schema (`StandardSchemaV1<TPayload, TPayload>`) and optional `PluginEventMeta` (`eventId`, `occurredAt`, `source`, `version`).
- **Host-Bridged Plugin Query (`usePluginQuery`)**: A first-class SDK hook whose contract lives in `@cherrystudio/plugin-sdk/ui` (so plugin developers write only business logic) while its implementation lives in the host renderer (`CherryPluginUiHostProvider`) backed by the host's existing **`swr` (`^2.3.6`, locked `2.3.8`)** plus a **per-plugin bounded `LRUCache`-backed SWR `Cache` provider**. SWR provides shared-key state storage, `Cache` provider fan-out, request-timestamp discard for late **successes**, and falsy-value `isLoading` accuracy. Because SWR 2.3.8 commits `finalState.error` without a timestamp check in its rejection `catch` branch and dispatches focus/reconnect revalidation only through `revalidators[key][0]`, the host wrapper (`PluginQueryHostManager` / `useHostPluginQuery`) owns monotonic per-key flight-sequence fencing for late rejections, independent per-observer `poll` / `refreshOn` (`focus`/`visible`/`online`) scheduling with fresh-remount polling restoration, sync-throw normalization inside the async fetcher adapter, `(generation, cacheEpoch)` barrier aborts/cache resets, `plugin.event → mutate(key)` wiring, `AbortSignal`/`force` forwarding, and polling jitter + capped backoff.

### Causal consistency flow (Cache-First, Event-Second)

1. **Write / External Discovery**: A mutation, manual refresh, poll, or future webhook updates or invalidates the authoritative Main `ctx.cache` namespace first.
2. **Semantic Broadcast**: Main validates the event payload once at the emit boundary and broadcasts the domain event (`plugin.event`) with envelope metadata.
3. **Query Invalidation & Coalesced Read**: Each window's host SWR bridge receives the matching event, advances the key's flight sequence (fencing any older in-flight rejection), and invokes SWR's `mutate(scopedKey)` so neither a late success nor a late rejection from an older in-flight read can overwrite the post-event result.

## Ownership and boundaries

| Fact or concern | Authoritative writer | Read-only / scoped consumers | Explicit non-owners |
| --- | --- | --- | --- |
| Plugin `generation` and `cacheEpoch` | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) (Main) | `ctx.cache`, [UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts), renderer cache/query bridges | Business adapters (e.g., `githubAdapter` must not keep a second `__cache_epoch__`), bounded LRU maps |
| Durable plugin business state & secrets | `ctx.storage` / `ctx.secrets` (SQLite, per [plugin persistence](../../implemented/architecture/2026-12-03-plugin-persistence.md)) | Server plugin handlers | `ctx.cache`, `usePersistCache`, `useSharedCache` |
| Regenerable remote data (GitHub status, PRs, repos) | Main `ctx.cache.namespace` | Renderer `usePluginQuery` projections via RPC | Renderer `localStorage` (`usePersistCache`), per-slot `useState` / hand-rolled `createSwrCache` |
| Cross-window ephemeral UI state | Host [CacheService](../../../../src/renderer/data/CacheService.ts) via per-`(pluginId, key)` template key + fenced setter | `useSharedCache` consumers via `useSharedCacheValue` | Whole-bucket `Record<string, unknown>` overwrites; writable mount-default hooks; window-local error-boundary teardowns |
| Per-plugin persistent UI preferences/drafts | Per-`(pluginId, key)` `localStorage` entries (`cherry.plugin.ui_persist_cache.<hexPluginId>.<hexKey>`) with key-level `window.api.cache` sync + `useSyncExternalStore` | `usePersistCache` consumers | Shared global `plugin.ui_persist_cache` bucket (`cs_cache_persist`); single per-plugin whole-snapshot `localStorage` blobs |
| Event envelope types (`PluginEventSource`, `PluginEventMeta`) | `@cherrystudio/protocol` (zero-runtime shared contract) | `@cherrystudio/plugin-sdk`, `src/shared/ipc/schemas/plugin.ts` | Duplicated per-package union declarations |
| Event runtime validation & broadcast | `PluginRegistryService.events.emit` (single emit validation) + `PluginScopeProvider` (receive validation) | Plugin server emitters & renderer subscribers | `defineEvents.emit` helper (must not pre-validate before host emit) |
| Renderer query caching, polling & event refresh | Host SWR plugin query bridge inside `CherryPluginUiHostProvider` (per-plugin `LRUCache`-backed SWR `Cache` + `PluginUiHostBridge`) | UI slots (`GitHubPrSidebarBadge`, `GitHubPrSummarySection`, `GitHubHeaderControl`, `GitHubPrRightPanel`, `GitHubPrInboxPage`) and third-party plugins via `usePluginQuery` | Custom hand-rolled query state machines in `plugin-sdk`; per-plugin manual `SWRConfig` + `cacheEpoch` boilerplate; slot-local `fetch` / `setInterval` / `useState` |

This ownership aligns with [plugin ownership and lifecycle](../../implemented/architecture/2026-12-16-plugin-ownership-and-lifecycle.md): `PluginManagerService` owns installation/enablement policy, `PluginRegistryService` owns runtime activation and storage/cache barriers, and `UiPluginRegistry` owns window-local projection and disposal. Platform consistency primitives (`usePluginQuery`, `useSharedCache`, `usePersistCache`, `defineEvents`) are owned by the host so plugin authors focus strictly on business logic, while local UI-only libraries (virtual lists, icons) remain plugin-local dependencies.

## Invariants

- **I1 (Single Host Barrier)**: `PluginRegistryService` owns one monotonic `(generation, cacheEpoch)` per plugin stored outside any data cache map; capacity eviction of `memoryCache` never alters `cacheEpoch`, and every cache write, flight commit, or setter call checks the barrier before mutating state.
- **I2 (Namespace Singleton & Two-Tier Coherence)**: `ctx.cache.namespace(name)` returns one shared namespace instance per `(factory, name)`. Within a namespace, `set()` updates or explicitly invalidates the paired persist entry so expired memory never resurrects older disk data; `read()` hitting persist hydrates memory; `clear()` purges all namespace-prefixed keys across activations via `deletePrefix`.
- **I3 (Forced Refresh Dominance without Stampede)**: A forced server read (`force: true`) fences older flights (`seq < forceSeq`) so slower pre-force responses cannot overwrite fresher data, while concurrent forced reads for the same `(key, epoch, namespaceGeneration)` coalesce instead of stampeding upstream APIs.
- **I4 (Exact Disk Quota & Atomic Legacy Migration)**: Main `persist-cache.json` enforces `PLUGIN_PERSIST_CACHE_MAX_BYTES` against the exact serialized UTF-8 file byte length (including keys, syntax, and braces) so no accepted write can produce a file rejected on reload. Renderer legacy `plugin.ui_persist_cache` migration writes and verifies every migrated per-key `localStorage` entry (rolling back partial writes on `QuotaExceededError`) before deleting the legacy bucket.
- **I5 (Per-Key UI Cache Isolation & Read-Only Mounts)**: `useSharedCache` (backed by host `CacheService` + `useSharedCacheValue`) and `usePersistCache` (backed by disjoint per-`(pluginId, key)` `localStorage` entries + key-level `window.api.cache` sync) read, persist, and synchronize at single-key granularity so concurrent writes to different keys from different windows converge both in memory and in `localStorage` without overwriting each other; mounting a consumer never writes or broadcasts `initialValue`, uncloneable values fail before mutating local state, and window-local teardown never clears cross-window shared state.
- **I6 (Single-Pass Wire Event Validation & Clone Safety)**: Event schemas are idempotent synchronous wire contracts (`StandardSchemaV1<TPayload, TPayload>`). Emit validates once at the host boundary, checks structured-clone serializability on the **post-schema output** using O(N) DAG traversal (`visiting` + `visited`, inspecting `Array`, plain objects, `Map`, `Set`, and rejecting `Function`, `Symbol`, `Promise`, `WeakMap`, `WeakSet`, circular graphs, and depth > 32), and attaches `.catch(() => {})` before rejecting async schemas. Receive validates before invoking subscribers, keeping subscriber execution outside the validation `try/catch`.
- **I7 (Host-Managed SWR Query Consistency & Bounded Retention)**: `usePluginQuery` executes on the host renderer's `swr` runtime with a per-plugin `LRUCache`-bounded `Cache` provider. Subscribed events trigger SWR `mutate(key)` with host-managed monotonic flight-sequence fencing so neither a late success nor a late rejection from a pre-event flight can overwrite post-event state; host-owned observer hooks keep each observer's `poll`/`refreshOn` policies independent and restore polling on fresh remount; valid falsy results (`false`, `0`, `''`, `null`) are never misclassified as initial loading; synchronous fetcher throws are normalized cleanly inside the async host fetcher adapter; and host `(generation, cacheEpoch)` barriers immediately abort active `AbortController`s and purge that plugin's SWR cache.
- **I8 (Account & Cross-Plugin Isolation)**: No plugin can read, write, clear, or emit under another plugin's namespace, SWR cache, or token, and switching accounts in a multi-account adapter (such as GitHub) invalidates or partitions both memory and persist tiers under the single host barrier so account A's data never leaks to account B.

## Lifecycle, failure, and recovery

| Trigger / Failure Scenario | Required transition and recovery behavior |
| --- | --- |
| **Plugin Clear Cache (`plugin.clear_cache`)** | Main bumps `cacheEpoch`, clears `memoryCache`, removes `{cacheDir}/persist-cache.json`, purges cache dir, and broadcasts `plugin.storage_cleared` with `{ pluginId, scope: 'cache', cacheEpoch }`. Main in-flight `ctx.cache` reads from prior epochs complete without committing. Every window aborts active `AbortController`s for `pluginId`, clears `pluginId`'s isolated SWR `Cache`, deletes per-plugin UI shared/persist keys, and fences any previously captured setters. |
| **Plugin Disable / Uninstall / Clear Data** | Main closes admission, bumps `generation` and `cacheEpoch`, aborts tracked calls, and broadcasts state/storage updates. Renderer `UiPluginRegistry` disposes the activation store **after** fencing setters (so `onDispose` cannot repopulate caches), aborts all active plugin SWR fetches, clears `pluginId`'s SWR cache, and resets renderer shared/persist state as appropriate (`clear_data` and `uninstall` purge persist; `disable` clears ephemeral shared/query state without erasing durable user data). |
| **Subwindow Crash / Error Boundary Teardown** | Disposes only window-local subscriptions, timers, `AbortController`s, and that window's SWR provider state. **Never** broadcasts a clear of cross-window `useSharedCache` or `usePersistCache` state while other windows remain active. |
| **Concurrent Multi-Window Writes to Different Keys** | Window A writes `k1` and Window B writes `k2` simultaneously before either receives the other's IPC message. Because `useSharedCache` addresses distinct per-key entries on `CacheService` and `usePersistCache` persists each key to its own disjoint `localStorage` entry (`cherry.plugin.ui_persist_cache.<hexPluginId>.<hexKey>`) while syncing per-key IPC notifications, both in-memory state and persisted `localStorage` converge to `{ k1, k2 }` across every window and across application restarts. |
| **Uncloneable Value Passed to `useSharedCache` or `events.emit`** | Rejected synchronously with `PluginError(INVALID_ARGUMENT, { outcome: 'not-dispatched' })` **before** mutating local state or calling IPC. Existing keys and subsequent valid writes remain unaffected. |
| **Main Persist File Corrupted or Over Quota** | If a single `set` would push exact serialized file bytes over `PLUGIN_PERSIST_CACHE_MAX_BYTES`, the write is rejected cleanly without mutating in-memory state or corrupting disk. If an existing file on disk is corrupt JSON or oversized on boot, Main logs a warning, deletes/ignores the disposable cache file, and starts empty. |
| **Renderer `localStorage` `QuotaExceededError` During Legacy Migration** | Any failed per-key `setItem` rolls back only keys newly written in that migration attempt (leaving pre-existing per-key entries intact) and returns `false`; migration aborts without deleting `plugin.ui_persist_cache[pluginId]`. Even if the user later persists a smaller key before restarting, subsequent loads merge only legacy keys still absent from per-key `localStorage` (newer per-key values take precedence) and retire the legacy bucket once all missing keys persist (or on explicit cache/data clear). |
| **Event Arrives While Query Fetch Is In Flight (Late Resolve or Late Reject)** | Host SWR bridge invokes `mutate(scopedKey)` for matching subscribed keys, starting a newer flight stamped with a higher host `flightSeq`. If the older in-flight request later resolves, SWR discards it via `FETCH[key][1] !== startAt`; if the older request later **rejects**, the host fetcher adapter checks `isLatestFlight(key, flightSeq)` and suppresses the stale rejection before SWR's `catch` branch runs so the newer successful result is never overwritten by the older error. |
| **Synchronous Throw Inside Query `fetcher`** | Caught inside the async host fetcher adapter; transitions cleanly to SWR error state and triggers host-managed capped exponential backoff without wedging the key. |
| **GitHub Account Switch After Clear Cache** | Because `githubAdapter` uses `ctx.cache` exclusively (no separate `__cache_epoch__`) and binds account identity into cache keys or invokes unified `ctx.cache.invalidateAll()`, clearing cache and re-warming under Account A cannot erase identity history or leak Account A's repo/PR cache to Account B. |

## Falsifiable assumptions and revisit conditions

| ID | Assumption | Falsification metric / test | Revisit condition |
| --- | --- | --- | --- |
| A1 | Per-key IPC sync on `CacheService` (for `useSharedCache`) and `window.api.cache` (for `usePersistCache`) adds negligible IPC overhead for UI state (tabs, selections, filters). | Measure IPC message rate during active multi-window GitHub review sessions (`< 20 msg/s` steady state) and verify zero whole-bucket serialization. | If a plugin uses `useSharedCache` for high-frequency state (e.g., cursor/scroll streaming), add per-key coalescing or require window-local state for high-frequency telemetry. |
| A2 | Requiring idempotent wire schemas (`StandardSchemaV1<TPayload, TPayload>`) covers all semantic plugin events without needing asymmetric `Input -> Output` wire transforms. | Audit built-in plugins (`github`, `vcs`) and SDK event tests during implementation. | If a concrete plugin requires lossy or asymmetric wire decoding, introduce explicit `{ encode, decode }` codec schemas rather than running one transform twice. |
| A3 | Host-bridged `swr` polling with visibility pause (`refreshWhenHidden: false`), jitter, exponential backoff, and Main `ctx.cache` single-flight keeps GitHub API rate-limit usage bounded across open windows. | Verify duplicate-call coalescing across 2+ mounted slots and rate-limit backoff behavior in unit/renderer tests; observe steady-state GitHub API calls per minute with 2 open windows. | If multi-window deployments still amplify upstream traffic beyond acceptable GitHub rate limits, promote polling to Main-process watch leases behind the same `usePluginQuery` API. |
| A4 | Recomputing exact serialized JSON bytes for `persist-cache.json` stays fast (`< 5 ms` per write) for typical plugin disposable caches. | Benchmark incremental key+entry byte accounting against `Buffer.byteLength(JSON.stringify(bucket), 'utf8')` with 500–4,096 keys. | If large caches cause synchronous main-thread stalls, switch persist writes to debounced async atomic writes or per-namespace files. |

## Alternatives considered

- **Hand-rolling a custom `QueryCoordinator` state machine inside `packages/plugin-sdk/src/ui/query.ts` (`#30189` prototype)**: Rejected. Re-implements SWR from scratch, creates a second parallel query cache library alongside the host's `useDataApi` (`swr`), and already produced 5 blocking concurrency/lifecycle bugs (event loss during in-flight reads, last-render option overwrite, stopped polling on fresh remount, sync-throw lockup, and unbounded memory retention).
- **Omitting `usePluginQuery` from the SDK and requiring every plugin to wire its own `swr` + `cacheEpoch` + `usePluginEvent → mutate` boilerplate**: Rejected. Shifts platform consistency and lifecycle complexity onto plugin authors, duplicates boilerplate across plugins, and prevents the host from guaranteeing that Clear Cache / disable immediately purges every plugin's query cache. Providing a clean host-bridged `usePluginQuery` API lets plugin authors focus solely on business logic while the host owns stability and engine upgrades.
- **Whole-bucket `Record<string, unknown>` sync over writable `useSharedCache` (`#30181` prototype)**: Rejected. Proven to cause cross-window concurrent key loss, destructive mount-time `{}` overwrites, and single-key structured-clone poisoning of unrelated keys. Reusing `CacheService` per-key template keys + read-only `useSharedCacheValue` solves all three without a new store library.
- **In-band `__plugin_cache_epoch__` sentinel inside `memoryCache` (`#30183` prototype)**: Rejected. Ordinary FIFO/LRU capacity eviction evicts the sentinel and triggers false global clears, while dual epochs in `githubAdapter` caused cross-account cache leakage.
- **Validating events three times (helper + Main + Renderer) with asymmetric `StandardSchemaV1<unknown, TPayload>` (`#30184` prototype)**: Rejected. Multi-pass validation breaks transforming schemas (`x => x + 1` becomes `x + 3`), creates compile-time input/output mismatches, and checks serializability on pre-schema input instead of post-schema output.
- **Tag-based cache invalidation registry**: Rejected. Mechanical tag registries couple unrelated surfaces and drift as resource graphs evolve; semantic domain events + explicit subscriber rules stay clearer and directly support future webhooks.
- **Storing remote API caches in `ctx.storage` (SQLite) or `usePersistCache`**: Rejected. Remote GitHub/API responses are regenerable and belong in disposable `ctx.cache` with TTL and single-flight semantics, keeping durable storage and `localStorage` small and clean.

## Proposal

Deliver the architecture across six focused, verifiable layers stacked on this Spec:

### 1. Host barrier & protocol foundations
- Add `PluginEventSource` and `PluginEventMeta` to `@cherrystudio/protocol` and re-export/consume them from `@cherrystudio/plugin-sdk` and `src/shared/ipc/schemas/plugin.ts`.
- Add monotonic `cacheEpoch: number` to `PluginRecord` in `PluginRegistryService`, expose `cacheEpoch` on `PluginStorageClearedEvent` (`scope: 'cache'`), and mirror `(generation, cacheEpoch)` with barrier subscription hooks in `UiPluginRegistry`.

### 2. Per-key plugin UI shared cache (reusing `CacheService`) & isolated persist caches
- Expose `useSharedCache<T>(key, initialValue)` through `BoundPluginScope` backed by host `CacheService` per-key template keys (`plugin.ui_shared_cache.<encodedPluginAndKey>`), read through zero-side-effect `useSharedCacheValue` (never writing `initialValue` on mount), with pre-commit structured-clone validation, `(generation, cacheEpoch)` setter fencing, and isolation from window-local React teardown.
- Replace global `plugin.persist_cache` (Main) with per-plugin `{cacheDir}/persist-cache.json` using exact serialized UTF-8 byte accounting (`PLUGIN_PERSIST_CACHE_MAX_BYTES` safety ceiling).
- Replace global `plugin.ui_persist_cache` (Renderer) with disjoint per-`(pluginId, key)` `localStorage` entries (`cherry.plugin.ui_persist_cache.<hexPluginId>.<hexKey>`) backed by an in-memory `Map` (safe for `__proto__`), key-level sync over `window.api.cache` + `useSyncExternalStore`, same-value short-circuiting, prefix-scanned plugin clears, and write-verified atomic migration (with rollback on `QuotaExceededError`) from legacy `plugin.ui_persist_cache`.

### 3. Unified server cache primitive (`ctx.cache`)
- Provide `ctx.cache: PluginCacheFactory` in `ServerPluginContext` backed by `createPluginCache({ memoryCache, persistCache, getEpoch, isActive })`:
  - Singleton namespace registry per `name` (repeated `namespace(name)` calls share `inFlight`, `inFlightForce`, `activeFlights`, and `namespaceGeneration`).
  - Out-of-band host `cacheEpoch` fencing (zero in-band sentinel keys).
  - Coherent two-tier L1/L2 operations (`set` updates/invalidates persist; `read` persist hit hydrates memory; `clear` uses `deletePrefix` across activations).
  - Single-flight coalescing for ordinary and concurrent forced reads, plus `force` sequence dominance over older flights.

### 4. Schema-typed semantic events (`defineEvents`)
- Add `defineEvents(pluginId, definitions)` and optional `schema` on `defineEvent` using idempotent synchronous wire schemas (`StandardSchemaV1<TPayload, TPayload>`), keeping legacy `defineEvent<TPayload>` and string-event overloads type-compatible without `NoInfer` regressions on string events or non-optional phantom runtime fields.
- Validate once at `PluginRegistryService.events.emit` (respecting `options.scope` fallback when explicit `scope` is omitted), run O(N) post-schema structured-clone validation (covering `Map`/`Set`/DAGs and guarding async schema rejections), and validate once on Renderer receive outside the subscriber `try/catch`.

### 5. Host-bridged Renderer Plugin Query (`usePluginQuery` backed by host `swr`)
- Expose `usePluginQuery<T>(options)` in `@cherrystudio/plugin-sdk/ui` via `PluginUiHostBridge` (keeping `@cherrystudio/plugin-sdk` free of extra third-party runtime dependencies while shielding plugins from engine upgrades).
- Implement the bridge in `src/renderer/` on top of the host's existing **`swr` (`^2.3.6`, locked `2.3.8`)** + a per-plugin **`LRUCache`-backed SWR `Cache` provider**:
  - SWR provides shared-key state storage, `Cache` provider fan-out, request-timestamp discard for stale successes on `mutate(key)`, and falsy-value `isLoading` tracking.
  - Because SWR 2.3.8 does not fence late rejections in its `catch` branch and routes native focus/reconnect revalidation only through `revalidators[key][0]`, the host bridge disables SWR's native focus/reconnect/interval hooks and owns: monotonic per-key flight-sequence fencing that suppresses late rejections from superseded flights; independent per-observer `poll` / `refreshOn` (`focus`/`visible`/`online`) scheduling with fresh-remount polling restoration, jitter, capped exponential error backoff, and terminal-state stop; sync-throw normalization inside the async fetcher adapter; `(generation, cacheEpoch)` barrier aborts + per-plugin SWR cache clearing; `events` subscription → coalesced `mutate(key)` with partial-subscription rollback; and per-key `AbortController` + `{ signal, force }` forwarding for manual `refresh({ force })` and unmount cancellation.
- Update [docs/dev/references/plugin/README.md](../../../../docs/dev/references/plugin/README.md) alongside implementation to clarify that local UI libraries (virtual lists, icons) stay plugin-owned whereas platform consistency primitives (`usePluginQuery`, caches, events) are host-provided.

### 6. GitHub plugin migration & third-party enforcement
- Remove `githubAdapter`'s private `__cache_epoch__` and `createManagedCacheNamespace`; route all GitHub server cache namespaces through `ctx.cache.namespace(...)` with unified account isolation.
- Migrate GitHub's four session UI slots (sidebar badge, summary, header, right panel) to shared `usePluginQuery` hooks (forwarding `signal` and `force` on every RPC path, including workspace PR detail) while subscribing `GitHubPrInboxPage` to typed `githubEvents` for cross-slot cursor-paginated revalidation, retiring slot-local fetch/state/timer duplication.
- Enforce third-party guardrails centrally in the host runtime (capability scoping, schema/clone validation, exact disk quotas, bounded per-plugin SWR cache capacity, barrier fencing, cleanup on disable/clear/uninstall) and document build-time checks for `plugin-cli` / manifest validation.

## Compatibility and migration

- **Legacy renderer `plugin.ui_persist_cache` migration**: On first access for `pluginId`, load any existing per-key `cherry.plugin.ui_persist_cache.<hexPluginId>.<hexKey>` entries first, then whenever `plugin.ui_persist_cache[pluginId]` (or an earlier single-bucket per-plugin `localStorage` key) still exists, merge only the keys absent from per-key storage (so newer per-key writes always take precedence), write and verify every missing per-key entry (rolling back only newly written keys on `QuotaExceededError`) **before** retiring the legacy bucket. On `QuotaExceededError` or blocked storage, preserve the legacy bucket untouched so a subsequent small write before restart never blocks recovery of the remaining legacy keys once space is freed; explicit plugin persist-cache clear also retires any unmigrated legacy bucket so cleared data cannot resurrect on restart.
- **Superseding `2026-12-25-plugin-cache-events-query.md`**: While this Spec is `proposed`, `.agents/notes/implemented/architecture/2026-12-25-plugin-cache-events-query.{md,zh.md,i18n.yaml}` remains in place. In the final stacked implementation layer that moves this Spec to `implemented/`, archive the superseded note via `pnpm agent-notes:archive --note .agents/notes/implemented/architecture/2026-12-25-plugin-cache-events-query.md --disposition superseded --successor ".agents/notes/implemented/architecture/2026-12-26-plugin-cache-consistency-model.md"` so no conflicting active contract remains for `GitHubPrInboxPage` or the query engine.
- **Legacy main `plugin.persist_cache` retirement**: Main persist cache entries are disposable remote/UI caches; removing the global `plugin.persist_cache` schema key cleanly falls back to cold regeneration in per-plugin `persist-cache.json` files with zero durable data loss.
- **Legacy `defineEvent` & string events**: Existing `defineEvent<TPayload>(pluginId, name)` and string-based `usePluginEvent('event', handler)` callers remain source- and runtime-compatible; schema validation activates whenever a token carries a registered schema.
- **Incremental GitHub slot migration**: Land host/SDK layers (Layers 1–5) before switching all five GitHub slots, keeping adapter and UI tests green at every layer of the stack.

## Acceptance criteria

- AC1 — Host exposes monotonic `(generation, cacheEpoch)` barriers outside bounded cache maps and propagates `cacheEpoch` on `plugin.storage_cleared`, fencing late server commits, renderer cache setters, and active queries across Clear Cache, disable, and uninstall (verification: unit)
- AC2 — `useSharedCache` (reusing host `CacheService` + `useSharedCacheValue`) and `usePersistCache` (using disjoint per-`(pluginId, key)` `localStorage` entries + per-key IPC sync) isolate plugins with both in-memory and persisted per-key cross-window convergence, read-only default mounts, pre-commit cloneability rejection, `__proto__`-safe storage, exact disk quota accounting on Main `persist-cache.json`, and write-before-delete legacy UI migration that rolls back partial writes, preserves legacy data on `QuotaExceededError`, and recovers remaining unmigrated keys on restart even after intervening per-key writes (verification: unit)
- AC3 — `ctx.cache.namespace` returns singleton namespaces per name with coherent L1/L2 memory-persist updates, `deletePrefix` clears across activations, single-flight coalescing, forced-refresh dominance, and immunity to FIFO/LRU capacity eviction (verification: unit)
- AC4 — `defineEvents` shares `PluginEventMeta`/`PluginEventSource` from `@cherrystudio/protocol`, validates idempotent wire schemas once on Main emit and once on Renderer receive (isolating subscriber throws), enforces O(N) post-schema cloneability checks across containers/DAGs, and preserves legacy string/schema-less event typing (verification: unit)
- AC5 — Host-bridged `usePluginQuery` runs on the host's `swr` runtime with per-plugin `LRUCache`-bounded retention, preserves read-event causal ordering for both late resolves and late rejections via host flight-sequence fencing + `mutate()` during in-flight fetches, keeps per-observer `poll`/`refreshOn` independent in host hooks, restores polling on fresh remount, handles falsy results and sync throws, forwards `AbortSignal`/`force`, and aborts/clears on host `(generation, cacheEpoch)` barriers (verification: renderer)
- AC6 — All GitHub server cache namespaces run on `ctx.cache` with zero dual-epoch account leakage after Clear Cache, the four GitHub session UI slots (sidebar badge, summary, header, right panel) consume shared `usePluginQuery` projections without per-slot fetch/timer duplication (forwarding `signal` and `force` on every RPC path), and `GitHubPrInboxPage` subscribes to typed `githubEvents` for cross-slot revalidation (verification: renderer)
- AC7 — Third-party runtime enforcement (capability scoping, schema/clone validation, quotas, bounded SWR cache retention, barrier fencing, lifecycle cleanup) is verified centrally in the plugin host alongside updated plugin reference docs and documented build-time manifest/boundary checks (verification: unit)

## Risks

- **Rate-limit amplification across multiple open windows**: Mitigate via per-resource polling tiers, jitter, exponential error backoff, `refreshWhenHidden: false`, terminal-state stop, and Main `ctx.cache` single-flight coalescing; escalate to Main watch leases behind `usePluginQuery` if A3 is falsified.
- **Per-key shared-cache cardinality growth**: Unbounded dynamic keys in `useSharedCache` could grow `CacheService` memory over long sessions; mitigate with per-plugin key limits in the host bridge and reserve `useSharedCache` strictly for lightweight UI state.
- **SWR `AbortSignal` and `force` coordination**: Because SWR does not natively supply an `AbortSignal` or `force` flag to fetchers, the host bridge must cleanly isolate per-request `AbortController` lifecycles and forced-refresh invocations without leaking controllers on unmount or barrier reset; cover explicitly with unit/renderer tests.
- **Stacked refactor coordination across 6 layers**: Keep every layer independently green with fault-injection tests covering the exact failure modes in `Lifecycle, failure, and recovery` before rebasing upstack layers.

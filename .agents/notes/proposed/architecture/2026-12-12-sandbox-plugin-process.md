# Agent Note: Sandboxed plugin process host and egress proxy

Status: proposed

English | [中文](2026-12-12-sandbox-plugin-process.zh.md)

## Problem

The `@cherrystudio/sandbox` transport/lease upgrades and the headless `SandboxService` split are implemented in [the sandbox plugin host foundation](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md), while [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) and [the server plugin SDK](../../../../packages/plugin-sdk/src/server/index.ts) serve Bucket 0 in-process plugins. [Plugin module boundaries](2026-12-02-plugin-module-boundaries.md) and [plugin persistence](../../implemented/architecture/2026-12-03-plugin-persistence.md) define the overarching Bucket 1, Bucket 2..k, and `CapabilityRouter` boundaries, but four concrete implementation gaps remain before third-party sandboxed plugins can ship:

1. **No runtime, service-dependency, and packaging specification for Bucket 1**: There is no concrete design for the Main-process service dependency graph (`ProxyService`, `SandboxService`, `PluginHostService`, `PluginRegistryService`), `PluginExecutionRuntime`, the in-sandbox `ExtHostSupervisor`, per-plugin `worker_threads` bootstrap, or `extraResources`-shipped bundles.
2. **No cross-platform application-layer Egress Broker design**: `PluginNetworkBroker` lacks a concrete pipeline using Node `fetch` (`undici`) integrated with [ProxyService](../../../../src/main/services/proxy/ProxyService.ts) and [NodeProxyBackend](../../../../src/main/services/proxy/NodeProxyBackend.ts), zero-TOCTOU DNS/SSRF defense, host-side credential injection, and credit-backpressured streaming.
3. **No opt-in custom CA certificate design**: Users behind enterprise or self-signed HTTPS gateways need opt-in custom CA support (disabled by default) that hot-reloads without restarting and never degrades TLS verification to `rejectUnauthorized: false`.
4. **No host-layer wiring for Bucket 2..k OS-level loopback `proxy-chain`**: Host code does not yet wire `ProxyService` into `spec.network.upstreamProxyUrl`, conditionally mount read-only CA bundles when custom CAs are enabled, or formalize the Windows/Linux fail-closed boundaries and future cross-platform tunnel direction.

## Proposal

Specify the complete sandboxed plugin process host (`PluginHostService` + Bucket 1 `ExtHostSupervisor`/`worker_threads` + Bucket 2..k integration) and the dual-path egress proxy architecture with opt-in custom CA support.

### 1. Process topology and tiered isolation (Bucket 1 vs Bucket 2..k)

Electron's `utilityProcess.fork` provides crash isolation only and inherits full OS user privileges, so it must never host untrusted third-party plugins. Conversely, spawning one `ELECTRON_RUN_AS_NODE=1` OS sandbox per plugin scales linearly at ~64.6 MiB idle RSS each. Execution therefore tiers by policy:

| Tier | Process model | Isolation boundary | Target workload |
|---|---|---|---|
| Bucket 1 (default) | `O(1)` shared `@cherrystudio/sandbox` process + per-active-plugin `worker_threads.Worker` | OS sandbox (`network: 'deny'`, `write: []`, read-only `pluginsRoot`) + trusted `ExtHostSupervisor` + isolated V8 heap & `MessagePort` identity stamping | Standard third-party JS plugins using brokered HTTP, storage, hooks, and tools |
| Bucket 2..k | `O(k)` dedicated `@cherrystudio/sandbox` process per distinct OS policy | Dedicated OS sandbox instance ([SandboxSpec](../../../../packages/sandbox/src/types.ts)) | Native/Python binaries, OS-level workspace writes, `network: { mode: 'proxy', targets }`, or `isolation: 'dedicated'` |
| `utilityProcess` (not used) | Host-privileged Node child process | Crash isolation only; no OS filesystem or network containment | Internal trusted Main subsystems only; never third-party plugins |

When the host OS cannot run `@cherrystudio/sandbox`, executable third-party plugins fail closed with an explicit unavailability error and never fall back to in-process execution.

```text
Electron Main Process
├── Layer 0: SandboxService (headless) & ProxyService (proxy + NodeProxyBackend)
├── Layer 1A: PluginHostService (@DependsOn(['SandboxService', 'ProxyService']))
│   ├── CapabilityRouter (reverse plugin->host gateway, 5-step Capability Gate)
│   ├── PluginNetworkBroker (Path A: Node fetch / undici + ProxyService scoped dispatcher)
│   └── Bucket 1 / Bucket 2..k Host Adapters
│          ▲
│          │ stdio JSON-RPC (RpcPeer, bounded frames + bidirectional credit streams)
│          ▼
│   OS Sandbox Process (MXC: network: 'deny', write: [])
│   └── ExtHostSupervisor (main thread: multiplex + MessagePort identity stamp)
│          ├── MessagePort A ──► Worker (Plugin A, isolated V8 + resourceLimits)
│          └── MessagePort B ──► Worker (Plugin B, isolated V8 + resourceLimits)
├── Layer 1B: PluginRegistryService (@DependsOn(['PluginHostService']))
└── Layer 2: Domain Services (AiService, AgentSessionRuntimeService -> IoC handlers)
```

### 2. Shipping sandbox bootstrap entries via `extraResources`

Following Cherry Studio's existing `pi-acp` pattern ([electron.vite.pi.config.ts](../../../../electron.vite.pi.config.ts), [electron-builder.yml](../../../../electron-builder.yml), and [pathRegistry.ts](../../../../src/main/core/paths/pathRegistry.ts)), add a dedicated `electron.vite.sandboxPlugin.config.ts` invoked by `pnpm build:sandbox-plugin` and chained into `pnpm build:utility-process`, `pnpm build`, and `pnpm dev`. Build two flat, self-contained bundles (`externalizeDeps: false`, zero emitted `node_modules/**` subpaths) into `out/sandbox-plugin/`:

1. `extHostSupervisor.mjs`: Sandbox main-thread supervisor bundling `@cherrystudio/sandbox/rpc` (`connectSandboxRpc`).
2. `pluginWorkerBootstrap.mjs`: Per-plugin `worker_threads` entry providing the remote `ServerPluginContext` and module loader confinement.

Ship `out/sandbox-plugin` via `extraResources` (`from: "out/sandbox-plugin"`, `to: "sandbox-plugin"`) and exclude `out/sandbox-plugin/**` from `app.asar` `files`, placing the bundles directly at `process.resourcesPath/sandbox-plugin` (completely outside `app.asar` and `app.asar.unpacked`). Resolve the directory in `pathRegistry.ts` (`app.isPackaged ? path.join(appExtraResources, 'sandbox-plugin') : path.join(app.getAppPath(), 'out', 'sandbox-plugin')`), keeping a minimal read-only sandbox grant without `app.asar` to `app.asar.unpacked` path rewriting.

### 3. Service dependency graph, ownership, and `PluginHostService`

Following [the lifecycle reference](../../../../docs/dev/references/lifecycle/README.md) and [serviceRegistry.ts](../../../../src/main/core/application/serviceRegistry.ts), Cherry Studio separates `Phase.BeforeReady` from `Phase.WhenReady`:

- **`Phase.BeforeReady` (never listed in `@DependsOn` from `WhenReady`)**: `DbService`, `PreferenceService` (`@DependsOn(['DbService'])`), `CacheService`, and `IpcApiService` complete initialization before any `WhenReady` service starts, so `WhenReady` services read them without redundant cross-phase `@DependsOn` noise.
- **`Phase.WhenReady` (explicit same-phase `@DependsOn` DAG)**:
  - **Layer 0 (infrastructure)**: [SandboxService](../../../../src/main/services/SandboxService.ts) (owns `MXC_FFI_DIR` and `SandboxManager`) and [ProxyService](../../../../src/main/services/proxy/ProxyService.ts) (owns proxy settings and [NodeProxyBackend](../../../../src/main/services/proxy/NodeProxyBackend.ts), exposing two minimal public seams for the plugin host: `createScopedDispatcher({ lookup, tlsPolicy })` returning a proxy-aware `SelectiveDispatcher`, and `resolveActiveUpstreamProxyUrl()` for Bucket 2..k).
  - **Layer 1A**: `PluginHostService` (`@DependsOn(['SandboxService', 'ProxyService'])`) owns Bucket 1 and Bucket 2..k `SandboxInstance` leases, idle timers, `CapabilityRouter`, and `PluginNetworkBroker`. It must NEVER depend on `WindowManager`, `PluginRegistryService`, or Layer 2 domain services.
  - **Layer 1B**: [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) (`@DependsOn(['PluginHostService'])`) is the single domain owner of plugin install/runtime state, monotonic `generation`, `HookRegistry`, providers, and both `InProcessPluginRuntime` and `SandboxedPluginRuntime`. During `onInit()`, it registers an `isGenerationActive(pluginId, generation)` check and crash callback onto `PluginHostService` (and clears them on `onStop()`), avoiding any circular dependency.
  - **Layer 2 (domain consumers)**: `AiService`, `AgentSessionRuntimeService`, `WebSearchService`, and `McpRuntimeService` (`@DependsOn(['PluginRegistryService'])` when consuming plugins) consume hooks/providers and register thin capability handlers into `CapabilityRouter` via IoC.

```mermaid
flowchart TD
  subgraph BeforeReady["Phase.BeforeReady (auto-completed before WhenReady)"]
    DB["DbService"]
    PREF["PreferenceService"]
    CACHE["CacheService"]
    IPC["IpcApiService"]
    DB --> PREF
  end

  subgraph WhenReady["Phase.WhenReady (@DependsOn same-phase DAG; shutdown runs in reverse)"]
    SBX["Layer 0: SandboxService<br/>MXC_FFI_DIR + SandboxManager"]
    PRX["Layer 0: ProxyService<br/>proxy config + NodeProxyBackend"]
    HOST["Layer 1A: PluginHostService<br/>@DependsOn(SandboxService, ProxyService)<br/>leases, CapabilityRouter, PluginNetworkBroker"]
    REG["Layer 1B: PluginRegistryService<br/>@DependsOn(PluginHostService)<br/>lifecycle state, generation, HookRegistry, runtimes"]
    DOM["Layer 2: Domain Consumers<br/>AiService, AgentSessionRuntimeService, WebSearchService<br/>consume hooks/providers & register CapabilityRouter handlers"]

    SBX --> HOST
    PRX --> HOST
    HOST --> REG
    REG --> DOM
  end
```

Reverse-topological shutdown drains cleanly in order: Layer 2 domain services stop dispatching and drain → `PluginRegistryService` aborts active calls and deactivates plugins → `PluginHostService` closes network sockets/dispatchers and stops sandboxes (`sandbox.shutdown`) → `SandboxService.onStop()` disposes `SandboxManager` and `ProxyService.onStop()` cleans up proxy controllers.

| Ownership kind | Concrete modules | Why this ownership |
|---|---|---|
| Lifecycle `BaseService` (`@Injectable`) | `SandboxService`, `ProxyService`, `PluginHostService`, `PluginRegistryService` | Each owns long-lived processes, timers, sockets, or persistent listeners with `onInit`/`onStop` |
| Owned helper classes (not `BaseService`) | `InProcessPluginRuntime`, `SandboxedPluginRuntime`, `CapabilityRouter`, `PluginNetworkBroker` | Lifecycle owned directly by `PluginRegistryService` or `PluginHostService` |
| Pure domain modules | `lifecycleMachine.ts`, `networkPolicy.ts`, `certValidation.ts`, `pathContainment.ts`, `errorMapping.ts` | Zero Electron or IoC imports; unit-tested directly as pure functions |

- **Lazy launch and idle reclamation**: Maintain 0 sandbox processes when no third-party plugin is active. On first Bucket 1 activation, launch via `SandboxService.createNodeSpec`:
  - `ownerId: 'plugin-host:bucket-1'`, `channel: 'stdio'`, `network: { mode: 'deny' }`
  - `read: [supervisorBundleDir, pluginsRoot]`, `write: []` (compatible with Windows BaseContainer and avoids macOS writable-dir Unix socket exposure)
  - `args: [supervisorEntryPath, '--plugins-root', pluginsRoot]`, `limits: { startupTimeoutMs: 15000, stopGraceMs: 2000, stopTimeoutMs: 5000 }` (`ExtHostSupervisor` resolves `pluginWorkerBootstrap.mjs` relative to `import.meta.url` in the same directory and never forwards `--plugins-root` into Worker `process.env`).
  - Omit any global `--max-old-space-size` flag so per-Worker `resourceLimits.maxOldGenerationSizeMb` stays effective.
  - When all Bucket 1 plugins become inactive, reclaim the shared sandbox to 0 processes after an idle timeout (e.g., 5 minutes LRU).
- **`HostRpcBinding` and handshake**: Pass `{ authorize, configure }` to `sandboxService.start(spec, { rpc })`. `authorize` strictly allowlists inbound supervisor methods (`cap.*`, `plugin.event`, `plugin.log`, `plugin.crashed`). `configure(peer)` binds `CapabilityRouter` request, stream (`cap.network.stream`), and notification handlers. Await `instance.ready` (`sandbox.hello` → `sandbox.ready`) before dispatching plugin activations.

### 4. Plugin runtime implementation: runtime abstraction, `ExtHostSupervisor`, and `PluginWorkerBootstrap`

Keep all runtime and sandbox bootstrap modules cleanly split under `src/main/services/plugins/`:

```text
src/main/services/plugins/
├── PluginRegistryService.ts            # Outer coordinator delegating to PluginExecutionRuntime
├── runtime/
│   ├── types.ts                        # PluginExecutionRuntime, ActivatedPluginHandle, wire contracts
│   ├── InProcessPluginRuntime.ts       # Bucket 0: runs trusted built-in setup() in Main
│   ├── SandboxedPluginRuntime.ts       # Bucket 1 / 2..k adapter backed by PluginHostService
│   ├── PluginHostService.ts            # Owns sandbox leases, idle reclamation, and HostRpcBinding
│   ├── CapabilityRouter.ts             # 5-step Capability Gate for reverse host calls
│   ├── PluginNetworkBroker.ts          # Path A: Node fetch (undici) + NodeProxyBackend + custom CA
│   └── pure/                           # Pure domain logic: lifecycleMachine, networkPolicy, certValidation, pathContainment
└── sandboxEntries/                     # Bundled to out/sandbox-plugin/ -> extraResources/sandbox-plugin/
    ├── protocol.ts                     # MessagePort frame types and stdio RPC method constants
    ├── extHostSupervisor.ts            # Sandbox main thread: connectSandboxRpc + Worker pool + identity stamping
    ├── pluginWorkerBootstrap.ts        # Worker entry: env scrub + module.registerHooks + load plugin
    └── remoteContext.ts                # Worker-side async RPC proxies for ServerPluginContext
```

- **Unified `PluginExecutionRuntime` contract (`runtime/types.ts`)**: `PluginRegistryService` delegates activation, RPC/hook invocation, and deactivation through one interface so Renderer and `src/main/ipc/handlers/plugin.ts` remain unchanged over `plugin.rpc.call`, `plugin.rpc.cancel`, and `plugin.event`:

```ts
export interface ActivatedPluginHandle {
  readonly pluginId: string
  readonly generation: number
  readonly hookTokenIds: readonly string[]

  invokeRpc(path: readonly string[], input: unknown, ctx: CallContext): Promise<PluginRpcCallResponse>
  invokeRpcStream(path: readonly string[], input: unknown, ctx: CallContext): AsyncIterable<unknown>
  invokeHook(tokenId: string, input: unknown, ctx: CallContext): Promise<unknown>
  deactivate(opts: { reason: 'disable' | 'update' | 'uninstall' | 'reclaim' | 'shutdown'; graceMs: number }): Promise<void>
}

export interface PluginExecutionRuntime {
  activate(target: PluginActivationTarget, hostCtx: HostActivationContext): Promise<ActivatedPluginHandle>
  dispose(): Promise<void>
}
```

- **Hook bridging across processes**: During activation, the Worker returns all `hookTokenIds` tapped during `setup(ctx)`. `SandboxedPluginRuntime` registers thin proxy handlers into Main's `HookRegistry` (tracked in the plugin's `DisposableStore`) that forward execution via `handle.invokeHook(tokenId, input, ctx)`, preserving immutable `PolicyHookDecision` semantics and fail-closed timeouts.
- **Phase 1 `Provider` boundary**: This Spec delivers RPC (`call` + `stream`), Hooks, and the reverse `CapabilityRouter` substrate. Cross-process `Provider` proxying (`registerProvider`/`getProviders`) layers atop `plugin.rpc.stream` in a follow-up domain-SPI Spec; Phase 1 `SandboxedPluginRuntime` rejects unsupported `registerProvider` calls explicitly rather than silently dropping them.
- **`extHostSupervisor.ts` mechanics and constraints**:
  - Pass a **synchronous** `configure(peer)` returning `undefined` to `connectSandboxRpc` (as enforced by [packages/sandbox/src/rpc/peer.ts](../../../../packages/sandbox/src/rpc/peer.ts)), and handle `onShutdown` by concurrently terminating all active Workers before exiting with code `0`.
  - Index active Workers by `${pluginId}:${generation}` (never `pluginId` alone) so old and new generations coexist cleanly during `retireWait` updates.
  - On `plugin.activate`, validate `realpath` containment strictly inside `pluginsRoot/<pluginId>/`, allocate a dedicated `MessageChannel`, and spawn `new Worker(workerBootstrapPath, { workerData, transferList: [port2], resourceLimits })`.
  - **Unforgeable identity stamping**: Every outbound capability, event, or log message from a Worker arrives over its dedicated `MessagePort`; `ExtHostSupervisor` unconditionally overwrites `__caller: { pluginId: entry.pluginId, generation: entry.generation }` before forwarding onto stdio `RpcPeer`.
  - **Fault isolation**: Listen to each Worker's `error` and `exit` events; reject only that plugin's pending calls and emit `plugin.crashed` without disturbing sibling Workers.
- **`pluginWorkerBootstrap.ts` and `remoteContext.ts` 5-step boot**:
  1. Scrub host `process.env` before importing any plugin code.
  2. Install synchronous Node 24 `module.registerHooks({ resolve })` to block `child_process`, `worker_threads`, `cluster`, `inspector`, and `v8`, pin `@cherrystudio/plugin-sdk` imports to the bundled SDK, and enforce `realpath` containment inside `pluginRoot`.
  3. Initialize `PortRpcClient` over `MessagePort` (using V8 Structured Clone with zero-copy `Uint8Array` transfer).
  4. Replace `globalThis.fetch` with the brokered `cap.network.fetch`/`cap.network.stream` shim and construct the remote `ServerPluginContext` matching [the server plugin SDK](../../../../packages/plugin-sdk/src/server/index.ts)—reusing `PluginRpcRouterRegistry` in-Worker for oRPC validation/dispatch, local `hookMap`, async-only capability proxies (zero synchronous blocking RPC, preventing Main event-loop and SQLite write-lock deadlocks per [plugin persistence](../../implemented/architecture/2026-12-03-plugin-persistence.md)), `DisposableStore`, and LIFO `asyncCleanups`.
  5. Handle `worker.activate`, `worker.rpc.call`, `worker.hook.invoke`, and `worker.dispose`.

| Channel | Transport | Direction & methods |
|---|---|---|
| Main ↔ Supervisor | stdio JSON-RPC (`RpcPeer`, bounded frames + bidirectional credit streams) | Main → Supervisor: `plugin.activate`, `plugin.deactivate`, `plugin.rpc.call`, `plugin.rpc.stream`, `plugin.hook.invoke`, `$/cancelRequest`, `sandbox.shutdown`<br>Supervisor → Main: `cap.*` (requests & `cap.network.stream`), `plugin.log`, `plugin.event`, `plugin.crashed` (notifications) |
| Supervisor ↔ Worker | `MessagePort` (V8 Structured Clone) | Supervisor → Worker: `worker.activate`, `worker.dispose`, `worker.rpc.call`, `worker.rpc.stream`, `worker.hook.invoke`, `stream.*`, `cancel`<br>Worker → Supervisor: `cap.*`, `stream.*`, `plugin.log`, `plugin.event` (identity stamped by Supervisor) |

### 5. Plugin lifecycle state machine and transition protocol

Build on the orthogonal state types frozen in [the shared plugin SDK](../../../../packages/plugin-sdk/src/shared/index.ts): persistent `PluginInstallState` (`installed-enabled | installed-disabled | updating | uninstalling | uninstalled`) and in-memory `PluginRuntimeState` (`dormant | activating | active | draining | faulted | disposed`). Enforce two concurrency invariants across every transition:

- **Per-plugin lifecycle serialization queue**: Serialize `enable`, `disable`, `activate`, `update`, `uninstall`, and `reclaim` operations for the same `pluginId` on a per-plugin queue so concurrent transitions never interleave on the same `PluginRecord`.
- **Synchronous zero-`await` Quiesce (`generation` fence)**: Disable, permission revocation, and uninstall synchronously bump `generation += 1` immediately—without waiting for an in-flight `setup()` or `draining` phase—to invalidate stale activations and late writes (`isStale()`) immediately.

```mermaid
stateDiagram-v2
  state "installed-enabled" as s_enabled {
    s_dormant: dormant (0 Worker)
    s_activating: activating (single-flight)
    s_active: active
    s_active_retire: active + old gen draining (retireWait)
    s_faulted: faulted (circuit breaker)
  }
  state "updating" as s_updating {
    s_updating_act: new gen activating + old gen draining
    [*] --> s_updating_act
  }
  state "installed-disabled" as s_disabled {
    s_disable_drain: draining (sync Quiesce)
    s_disabled_disposed: disposed (data & grants kept)
  }
  state "uninstalling" as s_uninstalling {
    s_uninstall_drain: draining, revoking & purging
  }
  state "uninstalled" as s_uninstalled {
    s_uninstalled_end: disposed (zero residue)
    [*] --> s_uninstalled_end
  }

  [*] --> s_dormant

  s_dormant --> s_activating: first call / activationEvent
  s_dormant --> s_disabled_disposed: disable (0 Worker)
  s_activating --> s_active: setup succeeds, publish routes
  s_activating --> s_faulted: setup error or timeout
  s_activating --> s_disable_drain: disable / revoke (Quiesce + abort)

  s_active --> s_dormant: idle LRU reclaim or crash (< threshold)
  s_active --> s_faulted: consecutive crashes (trip breaker)
  s_active --> s_updating: update / config reload
  s_active --> s_disable_drain: disable / revoke (Quiesce + abort)

  s_updating_act --> s_active_retire: new gen active, switch traffic
  s_updating_act --> s_active: new gen failed, rollback
  s_updating_act --> s_disable_drain: disable / revoke (Quiesce + abort)
  s_updating_act --> s_uninstall_drain: uninstall (sync Quiesce)

  s_active_retire --> s_active: old gen drained or retireWait expired
  s_active_retire --> s_dormant: Worker crash (< threshold)
  s_active_retire --> s_disable_drain: disable / revoke (Quiesce + abort)

  s_faulted --> s_dormant: manual retry (reset counter)
  s_faulted --> s_disabled_disposed: disable (0 Worker)

  s_disable_drain --> s_disabled_disposed: graceful stop or terminate timeout
  s_disabled_disposed --> s_dormant: re-enable (restore data & grants)

  s_enabled --> s_uninstall_drain: uninstall (sync Quiesce)
  s_disabled --> s_uninstall_drain: uninstall (sync Quiesce)
  s_uninstall_drain --> s_uninstalled: revoke + purge + remove package

  classDef dormant fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
  classDef active fill:#ccfbf1,stroke:#0f766e,color:#134e4a
  classDef transition fill:#fef3c7,stroke:#d97706,color:#78350f
  classDef faulted fill:#fce7f3,stroke:#db2777,color:#831843
  classDef stopped fill:#e7e5e4,stroke:#78716c,color:#292524

  class s_dormant dormant
  class s_activating,s_updating_act,s_disable_drain,s_uninstall_drain transition
  class s_active,s_active_retire active
  class s_faulted faulted
  class s_disabled_disposed,s_uninstalled_end stopped
```

Each plugin progresses through seven concrete lifecycle phases:

1. **Discovery and registration (`dormant`, zero code execution)**: At startup, parse and validate static `plugin.json`/`manifest.json` (schema, host version compatibility, path containment) and register static `contributes`/`activationEvents`; set `runtimeState = 'dormant'` and `generation = 0` with zero sandbox processes and zero Workers.
2. **Lazy activation (`dormant → activating → active`)**: Coalesce concurrent callers onto a single `activatingPromise` (single-flight). Ensure Bucket 1 is ready (`await instance.ready`, `startupTimeoutMs: 15000`), bump `generation += 1`, create an `ActivationSession` (`DisposableStore`, `inFlightCalls`, ~10 s activation timeout), and invoke `plugin.activate` on `ExtHostSupervisor` (`realpath` check → `MessageChannel` → `new Worker` → `setup(ctx)`). Verify `!isStale()` before publishing proxy routes and transitioning to `active`; on timeout, `setup()` failure, or mid-activation disable, dispose resources, kill the Worker, and enter `faulted` (or discard the stale activation without publishing).
3. **Active execution (`active`)**: Track every host-to-plugin invocation in `activeSession.inFlightCalls` with an `AbortController` and update `lastActiveAt`; validate supervisor-stamped `(pluginId, generation)` synchronously on every reverse `CapabilityRouter` call.
4. **Disable and permission revocation (`active → draining → disposed`)**: Security revocation always preempts graceful drain. Synchronously bump `generation += 1`, update `installState`, dispose the host `DisposableStore`, abort all `inFlightCalls` (propagating `$/cancelRequest`/`$/stream.cancel` and aborting upstream `PluginNetworkBroker` HTTP sockets), and send `plugin.deactivate` (`graceMs: 2000`, calling `worker.terminate()` on timeout). Retain durable data (`plugin_kv`, `plugin_entity_state`, `plugin_secret`) and grants on disable, set `disposed`, and broadcast `plugin.state_changed`.
5. **Update and config reload (dual-generation `retireWait` swap)**: Stage and verify the candidate package and permission/`hosts` diff (prompting user approval if permissions expand) while keeping the previous revision for rollback. Activate the new generation in a fresh Worker while marking `oldSession` as `draining` (rolling back cleanly to the old session if new activation fails). Once the new generation is `active`, route all new traffic to it, let `oldSession.inFlightCalls` drain until empty or `retireWaitMs` (e.g., 5–15 s) expires, then abort remaining calls, deactivate the old Worker, and remove the old staged revision.
6. **Crash handling, circuit breaking, and two-tier idle reclamation**:
   - **Single-Worker crash**: Reject only that plugin's pending calls (`outcome: 'unknown'`) and record the timestamp in a sliding crash window (e.g., max 3 crashes in 60 s). Below the threshold, transition to `dormant` (restarting on demand without spin loops); at the threshold, trip `faulted` with a manual retry action in `Settings > Plugins`.
   - **Whole Bucket 1 sandbox exit (`instance.completion`)**: Fail in-flight calls for all hosted plugins, clear the sandbox handle, transition each plugin to `dormant` or `faulted` according to its crash window, and lazily respawn Bucket 1 on the next call.
   - **Two-tier idle reclamation**: Reclaim idle Workers via LRU (`active → dormant`) when active plugins exceed the cap (6–8) or a plugin is idle over 5 minutes with zero in-flight calls and no declared background work; stop the shared Bucket 1 sandbox (`sandboxInstance.stop()`, `sandbox.shutdown` → exit code `0`) when all plugins have left `active`/`activating` for over 5 minutes.
7. **Uninstall and app shutdown**:
   - **Uninstall (external plugins only, anti-zombie order)**: Perform synchronous Quiesce (`installState = 'uninstalling'`, `generation += 1`) → abort in-flight calls and terminate the Worker → revoke all `CapabilityGrant`s and credentials → atomically purge `plugin_secret`, `plugin_kv`, `plugin_entity_state`, caches, and private plugin directory (never touching external user assets such as Git repositories or chat history) → delete the package directory and install record → set `uninstalled`.
   - **App shutdown (reverse topological order)**: Layer 2 domain services stop dispatching and drain → `PluginRegistryService` / `PluginHostService.onStop()` aborts remaining calls and stops all sandboxes (`sandbox.shutdown`, `stopGraceMs: 2000`, `stopTimeoutMs: 5000`) → Layer 0 `SandboxService.onStop()` calls `manager.dispose()`.

- **Domain modeling (`lifecycleMachine.ts`)**: Encode runtime state as a discriminated union driven by a pure reducer (`transition(state, event) => { nextState, effects }`) rather than independent mutable booleans and nullable session fields, making invalid combinations (`dormant`/`faulted`/`disabled`/`uninstalled` holding a live Worker or retiring session) unrepresentable at compile time:

```ts
export type PluginLifecycleState =
  | { readonly kind: 'dormant'; readonly generation: number; readonly crashTimestamps: readonly number[] }
  | { readonly kind: 'activating'; readonly generation: number; readonly handlePromise: Promise<ActivatedPluginHandle> }
  | {
      readonly kind: 'active'
      readonly generation: number
      readonly handle: ActivatedPluginHandle
      readonly retiring?: { readonly generation: number; readonly handle: ActivatedPluginHandle; readonly deadlineAt: number }
    }
  | {
      readonly kind: 'updating'
      readonly generation: number
      readonly previous: { readonly generation: number; readonly handle: ActivatedPluginHandle }
      readonly nextPromise: Promise<ActivatedPluginHandle>
    }
  | { readonly kind: 'draining'; readonly generation: number; readonly target: 'disabled' | 'uninstalling' }
  | { readonly kind: 'faulted'; readonly generation: number; readonly lastError: string }
  | { readonly kind: 'disposed'; readonly generation: number; readonly reason: 'disabled' | 'uninstalled' }
```

The same domain-modeling discipline applies to network grants (`NetworkDestinationGrant` as `'manifest-host' | 'connection-origin'`) and caller authentication (`VerifiedCaller` opaque token minted only at host trust boundaries).

### 6. CapabilityRouter, five-step Capability Gate, and boundary discipline

`CapabilityRouter` is the single **reverse (plugin-to-host) capability gateway** shared across Bucket 0, `<webview>`, Bucket 1, and Bucket 2..k. Because sandboxed plugins cannot import `DbService`, `AiService`, or raw `net.fetch`, any plugin call into Cherry Studio capabilities routes through `CapabilityRouter` (complementing forward host-to-plugin dispatch in `PluginRegistryService`) and passes five mandatory gates:

1. **Unforgeable host identity binding**: Bind caller identity from `SandboxInstance.id` plus supervisor-stamped `(pluginId, generation)`. Perform a synchronous zero-`await` `generation` check immediately before any SQLite write transaction to block post-disable zombie writes.
2. **Static leaf permission check**: Verify the `pluginId` holds an active `CapabilityGrant` for the invoked method.
3. **Resource scope narrowing**: Scope storage/cache keys to `pluginId`, and constrain entity/session operations to explicitly bound `sessionId` or approved resource IDs.
4. **Quota, concurrency, and cancellation**: Enforce per-plugin concurrency and payload budgets and propagate `AbortSignal` end-to-end.
5. **Error redaction and audit**: Return sanitized `PluginError` payloads (stripping host stacks and filesystem paths) and append bounded metadata to the plugin activity log.

Phase 1 registers only the core substrate capability set (`plugin.log`, `plugin.event`, `cap.cache.*`, `cap.storage.*`, `cap.network.fetch`, and `cap.network.stream`), where `cap.storage.*` binds to the asynchronous KV/entity/batch persistence contract in [plugin persistence](../../implemented/architecture/2026-12-03-plugin-persistence.md) (keeping synchronous zero-`await` `generation` fencing before `DbService.withWriteTx`). `cap.secrets.*` and higher-level domain capabilities (`cap.ai.*`, `cap.search.*`, etc.) attach incrementally via IoC as their owning Specs ship.

Concentrate validation, type narrowing, and error normalization once at the four system boundaries; interior pure modules trust typed domain inputs without redundant re-validation or Electron dependencies:

| System boundary | Boundary adapter (validates & narrows) | Interior pure core (trusts domain types) |
|---|---|---|
| Renderer ↔ Main IPC | `src/shared/ipc/schemas/plugin.ts` + `src/main/ipc/handlers/plugin.ts` | `PluginRegistryService` + `lifecycleMachine.ts` |
| Sandbox stdio / `MessagePort` ↔ Main | `ExtHostSupervisor` identity stamp + `CapabilityRouter` 5-step Gate + `errorMapping.ts` | Registered domain capability handlers |
| Package archive & module loader | Manifest Zod schema + `realpath` check + Node 24 `module.registerHooks` | `pathContainment.ts` + Worker `ServerPluginContext` |
| Main egress & certificate import | `PluginNetworkBroker` request/DNS checks + `crypto.X509Certificate` import | `networkPolicy.ts` + `certValidation.ts` |

### 7. Dual-path Egress Proxy and opt-in custom CA certificates

#### 7.1 Path A (Default, cross-platform): `PluginNetworkBroker` on Node `fetch` (`undici`)

The sandbox stays at `network: { mode: 'deny' }`. Guest plugins call `ctx.network.fetch` or `ctx.network.stream` (optionally exposed via a restricted `globalThis.fetch` shim inside the Worker), routed over `cap.network.fetch` and `cap.network.stream`.

1. **Dual destination allowlist**:
   - **Static manifest `hosts`**: Reuse `isAllowedUrl(url, hosts)` from [miniApp network capability](../../../../src/main/features/miniApp/capabilities/network.ts): `https:` only, default port 443, no IP literals, and exact hostname matching (no wildcards or suffix matching).
   - **Dynamic `connectionEndpoints`**: When a call targets a `connectionId`, match the exact `origin` (`scheme + host + port`) of the user-configured `Connection.baseUrl` rather than granting wildcard network access. User-configured loopback endpoints are permitted only by exact `host:port` while enforcing a hardcoded denylist of Cherry Studio's own internal loopback ports (e.g., MCP OAuth callbacks, trace bridge).
2. **Method and header sanitization**:
   - Validate a legal HTTP method token and reject `TRACE`, `TRACK`, and `CONNECT` (returning `INVALID_ARGUMENT`). Rejecting these aligns with WHATWG Fetch forbidden methods and prevents `TRACE` XST responses from echoing host-injected credentials back to untrusted plugin code—explicitly not for HTTP request-smuggling defense, which `undici` and header filtering already handle. Standard methods (including `OPTIONS` or WebDAV methods where needed) are allowed without freezing an overly narrow 6-method list.
   - Reject `FORBIDDEN_HEADERS` (`host`, `connection`, `content-length`, `transfer-encoding`, `upgrade`, `origin`, `referer`, `cookie`) on requests, and strip `set-cookie`, `set-cookie2`, `proxy-*`, and hop-by-hop headers on responses.
3. **Host-side credential injection**: Validate that `pluginId` owns/uses `connectionId` and that `new URL(url).origin === new URL(connection.baseUrl).origin`. Inject `Authorization` or custom secret headers in Main right before dispatch; raw keys never enter sandbox memory, error responses, or audit logs.
4. **Zero-TOCTOU DNS/SSRF defense integrated with `NodeProxyBackend`**:
   - **Critical invariant**: Never pass a standalone `new undici.Agent(...)` directly to `fetch(url, { dispatcher })`; doing so bypasses [NodeProxyBackend](../../../../src/main/services/proxy/NodeProxyBackend.ts)'s global `SelectiveDispatcher` and ignores user proxy settings.
   - Instead, obtain a proxy-aware `Dispatcher` via `ProxyService.createScopedDispatcher({ lookup: safeLookup, tlsPolicy })`: attach `connect: { lookup: safeLookup }` to the **direct branch** (`directDispatcher`), blocking non-unicast, loopback, link-local, cloud metadata (`169.254.169.254`), IPv4-mapped IPv6, NAT64, 6to4, and Teredo addresses at TCP connect time (eliminating DNS-rebinding TOCTOU) while **exempting `198.18.0.0/15`** (Clash/Surge/Mihomo TUN fake-IP). On the **proxy branch** (`EnvHttpProxyAgent` / `socksDispatcher`), run a best-effort local DNS pre-check that tolerates `ENOTFOUND`/`EAI_AGAIN` for proxy-only corporate DNS.
   - Distinguish static manifest public `hosts` (always SSRF-blocked) from explicitly user-configured private-network `Connection.baseUrl` targets (permitted solely for that exact user-configured `origin`).
5. **Mandatory fetch safety options**: Pass `redirect: 'error'` (or a bounded `redirect: 'manual'` loop re-running steps 1 and 4 on every hop and stripping host-injected `Authorization` on cross-origin hops) and a composite `AbortSignal` binding overall request timeout, RPC cancellation, and plugin disable/Worker exit.
6. **Quotas and credit-backpressured streaming**: Enforce request body limits (e.g., 1 MiB) and non-streaming response limits (e.g., 5 MiB), calling `abort.abort()` immediately on overflow before throwing `QUOTA_EXCEEDED`. Implement `cap.network.stream` via `RpcPeer.handleStream`: push an initial `{ type: 'headers', status, headers }` frame, then push 32 KiB chunks through `sink.push` under `creditWindow` backpressure, releasing per-plugin concurrency slots in `finally`.

#### 7.2 Domain-scoped host config injection and opt-in custom CA policy (default disabled)

- **Domain-scoped config injection (without speculative abstraction)**: Do not scatter raw `PreferenceService.get(...)` calls or ad-hoc boolean checks (`customCaEnabled && customPems.length > 0`) inside `PluginNetworkBroker`, `PluginHostService`, or Bucket 2..k builders. Parse and validate host preferences once at the Main boundary, then pass each domain only its narrow, pre-validated readonly config slice (e.g., `TlsTrustPolicy` for egress/proxy/Bucket 2..k, lifecycle/quota settings for `PluginRegistryService`/`CapabilityRouter`). Keep host security and runtime settings strictly separate from plugin-owned `settingsSchema` / `plugin_kv` so plugins can never read or override host policy. Defer any generic `ConfigSource<T>` framework until multiple domains actually share reload plumbing.
- **Model custom CA as `TlsTrustPolicy` (default `{ mode: 'default' }`)**: Store custom CA enablement (default `false`) and managed PEM entries in host-owned `Preference` / Main storage. On import, parse PEMs with `new crypto.X509Certificate(pem)`, reject malformed or expired certificates, inspect the `ca` basic constraint, and display `subject`, `issuer`, `validTo`, and `fingerprint256` for explicit user confirmation.
- **Strict TLS verification and append-only roots**: Always keep `rejectUnauthorized: true`. Combine `tls.rootCertificates` with validated user PEMs in `TlsTrustPolicy` so public HTTPS roots stay intact, and wire `rootCAs` across direct, HTTP/HTTPS proxy (`requestTls` and `proxyTls`), and SOCKS5 `undici` dispatchers:

```ts
export type TlsTrustPolicy =
  | { readonly mode: 'default' }
  | {
      readonly mode: 'append-custom-ca'
      readonly rootCAs: readonly string[]
      readonly fingerprints: readonly string[]
      readonly bundleFilePath?: string
    }

const ca = policy.mode === 'append-custom-ca' ? policy.rootCAs : undefined

// 1. Direct branch (with zero-TOCTOU safeLookup)
const directDispatcher = new Agent({
  connect: {
    lookup: safeLookup,
    rejectUnauthorized: true,
    ...(ca ? { ca } : {})
  }
})

// 2. HTTP/HTTPS proxy branch (both target TLS and proxy TLS must receive ca)
const httpProxyDispatcher = new EnvHttpProxyAgent({
  noProxy: '',
  requestTls: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
  proxyTls: { rejectUnauthorized: true, ...(ca ? { ca } : {}) }
})

// 3. SOCKS5 proxy branch (pass { rejectUnauthorized: true, ...(ca ? { ca } : {}) } to socksDispatcher)
```

- **Hot reload**: Whenever `TlsTrustPolicy` or `ProxyService.appliedProxyKey` changes, rebuild the `SelectiveDispatcher`, swap the active reference, and call `close()` on the previous dispatcher without restarting Electron (Bucket 2..k picks up changes on new or `retireWait`-recreated sandboxes).

#### 7.3 Path B (Optional, Bucket 2..k dedicated OS sandbox): OS-level loopback `proxy-chain`

- **Reuse MXC loopback proxy**: Dedicated sandboxes running non-JS binaries or explicit `network: { mode: 'proxy', targets }` reuse [proxy.ts](../../../../packages/sandbox/src/backends/mxc/proxy.ts), [lease.ts](../../../../packages/sandbox/src/backends/mxc/lease.ts), and [policy.ts](../../../../packages/sandbox/src/backends/mxc/policy.ts), which bind an ephemeral `127.0.0.1:0` `proxy-chain` listener per lease and enforce exact `host:port` allowlists plus `198.18.0.0/15`-exempt DNS checks.
- **Host integration**: `PluginHostService` resolves Cherry's active upstream proxy via `ProxyService.resolveActiveUpstreamProxyUrl()` into `spec.network.upstreamProxyUrl` (which `effectivePolicy` automatically redacts via `redactProxyUrl`). When `TlsTrustPolicy` is `'append-custom-ca'`, pass `rootCAs` for upstream proxy connections and mount the read-only `bundleFilePath` into the dedicated sandbox via `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and `REQUESTS_CA_BUNDLE` (omitted completely in `'default'` mode).
- **Platform boundaries**: Windows (`identitylessLoopbackProxy` requires overly broad `ingress.hostLoopback: 'allow'` without MSIX AppContainer peer identity) and Linux (desktop environments lack guaranteed `slirp4netns`/`unshare`/`nsenter`/`iptables`) remain fail-closed (`POLICY_UNSUPPORTED`). Future cross-platform egress for native tools should keep OS `network: 'deny'` and run a trusted in-sandbox local proxy tunneling over stdio `RpcPeer.requestStream` rather than opening `hostLoopback`.

### 8. Delivery slices

| Slice | Scope & modules | Covered ACs |
|---|---|---|
| Slice 1 | Pure domain core (`lifecycleMachine`, `networkPolicy`, `certValidation`, `pathContainment`, `errorMapping`), `ProxyService` minimal seams, and `PluginNetworkBroker` | `AC5`, `AC6`, `AC7` |
| Slice 2 | `sandboxEntries` (`extHostSupervisor`, `pluginWorkerBootstrap`, `remoteContext`, `protocol`) and `extraResources` build/packaging | `AC1`, `AC3` |
| Slice 3 | `PluginHostService`, Phase 1 `CapabilityRouter` (`network`, `cache`, `log`, `storage`, `event`), `SandboxedPluginRuntime` wired into `PluginRegistryService`, Bucket 2..k host wiring, and Electron integration | `AC2`, `AC4`, `AC8` |

## Alternatives considered

- **Run third-party plugins in Electron `utilityProcess.fork`**: Rejected because `utilityProcess` only provides crash isolation and inherits full host OS user privileges without Seatbelt/BaseContainer/Bubblewrap containment.
- **Spawn one OS sandbox process per plugin (`O(n)`)**: Rejected because ~64.6 MiB idle RSS per `ELECTRON_RUN_AS_NODE=1` process scales poorly on desktop; Bucket 1 consolidates standard JS plugins into `O(1)` process plus isolated `worker_threads`.
- **Use Electron `net.fetch` for Path A instead of Node `fetch` (`undici`)**: Rejected because Chromium `net.fetch` cannot inject custom `dns.lookup` (leaving DNS-rebinding TOCTOU), lacks direct PEM `ca` array injection without error-prone `setCertificateVerifyProc` overrides, shares `defaultSession` cookies if `credentials: 'omit'` is missed, and couples unit tests to Electron. Node `fetch` trades away Chromium's native PAC/NTLM and OS trust-store integration, mitigated via `os-proxy-config` and opt-in custom CA management.
- **Pass a standalone `undici.Agent` directly to `fetch()`**: Rejected because per-request `dispatcher` arguments bypass `NodeProxyBackend`'s global `SelectiveDispatcher` and silently skip user HTTP/SOCKS5 proxy rules.
- **Use `rejectUnauthorized: false` or `NODE_EXTRA_CA_CERTS` alone for custom certificates**: Rejected because disabling verification breaks TLS authentication and environment variables cannot hot-reload without restarting processes.
- **Block `CONNECT`/`TRACE` under a request-smuggling rationale or lock a 6-method enum**: Rejected as a rationale—`undici` and forbidden-header filtering prevent smuggling, Path B `proxy-chain` requires `CONNECT`, and Path A blocks `TRACE`/`TRACK`/`CONNECT` specifically for Fetch spec alignment and preventing `TRACE` XST reflection of host-injected credentials.

## Acceptance criteria

- AC1 — `extraResources`-packaged `extHostSupervisor` and `pluginWorkerBootstrap` bundles (`out/sandbox-plugin` in dev, `process.resourcesPath/sandbox-plugin` in packaged builds) launch cleanly inside `@cherrystudio/sandbox` (`ELECTRON_RUN_AS_NODE=1`, `write: []`, `network: 'deny'`), complete `sandbox.hello`/`sandbox.ready`, and exit with code `0` on `sandbox.shutdown` (verification: unit and packaged artifact; owner: sandbox plugin host)
- AC2 — `PluginHostService` (`@DependsOn(['SandboxService', 'ProxyService'])`) and `PluginRegistryService` (`@DependsOn(['PluginHostService'])`) maintain an acyclic `WhenReady` dependency graph with reverse-topological shutdown, lazy Bucket 1 startup, per-plugin serialized `PluginLifecycleState` transitions, monotonic `generation` fencing, `retireWait` drain, crash circuit breaking, two-tier idle reclamation to 0 processes, and fail-closed rejection on unsupported hosts (verification: unit and Electron; owner: plugin host)
- AC3 — `ExtHostSupervisor` enforces `pluginsRoot/<pluginId>/` path containment, stamps trusted `(pluginId, generation)` on every outbound capability request from each Worker's dedicated `MessagePort`, and isolates single-Worker uncaught exceptions, infinite loops, and exhaustion of configured V8 Worker heap limits (`resourceLimits.maxOldGenerationSizeMb`) from sibling plugins in the same Bucket 1 process (external allocations such as `ArrayBuffer` backing memory remain outside V8 Worker `resourceLimits`, and process-wide OOM remains a shared Bucket 1 failure domain) (verification: unit and sandbox integration; owner: sandbox plugin host)
- AC4 — The same server plugin fixture produces equivalent responses, structured `PluginError` + `RpcOutcome`, and `AbortSignal` cancellation under Bucket 0 (`InProcessPluginRuntime`) and Bucket 1 (`SandboxedPluginRuntime`) over the existing `plugin.rpc.*` IPC funnel, and equivalent streaming behavior at the `PluginRegistryService` / runtime (`invokeRpcStream`) boundary (renderer streaming IPC is deferred to a follow-up change) (verification: unit and Electron; owner: plugin registry and host)
- AC5 — `PluginNetworkBroker` enforces exact manifest `hosts` + dynamic `Connection` origin allowlists, blocks `TRACE`/`TRACK`/`CONNECT` and forbidden headers, injects `Connection` credentials only in Main with zero leak to sandbox/errors/logs, and enforces `redirect: 'error'` (or per-hop re-validation stripping cross-origin auth) (verification: unit; owner: plugin network broker)
- AC6 — `PluginNetworkBroker` uses Node `fetch` (`undici`) via a proxy-aware `Dispatcher` integrated with `NodeProxyBackend` that enforces zero-TOCTOU `connect.lookup` SSRF blocking (exempting `198.18.0.0/15`), honors Cherry's HTTP/SOCKS5 proxy and bypass rules, and delivers credit-backpressured `cap.network.stream` responses that abort upstream sockets immediately on cancel/timeout/disable (verification: unit; owner: plugin network broker and proxy service)
- AC7 — Opt-in user-configured custom CA certificates default to disabled, validate imported PEMs via `crypto.X509Certificate`, preserve `rejectUnauthorized: true` and `tls.rootCertificates`, apply across direct/HTTP-proxy (`requestTls` + `proxyTls`)/SOCKS5 `undici` branches, and hot-reload without restarting Electron (verification: unit; owner: plugin network broker and proxy service)
- AC8 — Bucket 2..k dedicated sandboxes resolve `ProxyService` into `network.upstreamProxyUrl`, mount read-only custom CA bundles only when user custom CAs are enabled, redact proxy credentials in `effectivePolicy`, and remain fail-closed (`POLICY_UNSUPPORTED`) for `network: 'proxy'` on Windows and Linux (verification: unit and sandbox package tests; owner: plugin host and sandbox)

## Risks

- **Enterprise PAC scripts and NTLM/Kerberos proxies under Node `fetch`**: Node `fetch` relies on `os-proxy-config` static proxy resolution rather than Chromium's PAC/NTLM stack. Document the limitation and evaluate an optional PAC/system-CA bridge if enterprise demand requires it.
- **Custom CA trust scope combined with credential injection**: Broad or untrusted custom CAs could intercept injected credentials. Mitigate by keeping custom CAs disabled by default, requiring explicit fingerprint confirmation on import, keeping `rejectUnauthorized: true`, and blocking plugin control over CA settings.
- **`worker_threads` is not a kernel boundary against V8 0-day exploits**: Isolate OS kernel access via `@cherrystudio/sandbox`, keep raw secrets out of Bucket 1 memory, and route high-privilege or untrusted native workloads to Bucket 2..k.
- **Multi-Worker Bucket 1 RSS and latency scaling**: Only the single-sandbox 64.6 MiB baseline is benchmarked so far. Run a `1 sandbox + N workers` benchmark before shipping Unit B to finalize idle and concurrency budgets.

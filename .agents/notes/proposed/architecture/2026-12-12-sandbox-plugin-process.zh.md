# Agent Note: 沙盒插件进程宿主与 Egress Proxy 实现方案

Status: proposed

[English](2026-12-12-sandbox-plugin-process.md) | 中文

## Problem

`@cherrystudio/sandbox` 的传输与租约升级以及无头 `SandboxService` 拆分已在[沙盒插件宿主基础](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)落地，[PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) 与[服务端插件 SDK](../../../../packages/plugin-sdk/src/server/index.ts) 也已服务于 Bucket 0 同进程插件。[模块边界与统一插件系统](2026-12-02-plugin-module-boundaries.md) 与 [通用插件持久化](../../implemented/architecture/2026-12-03-plugin-persistence.md) 定义了 Bucket 1、Bucket 2..k 与 `CapabilityRouter` 的顶层边界，但在第三方沙盒插件真正交付前仍存在四处具体实现缺口：

1. **缺少 Bucket 1 的运行时、服务依赖图与打包设计**：主进程服务依赖拓扑（`ProxyService`、`SandboxService`、`PluginHostService`、`PluginRegistryService`）、`PluginExecutionRuntime`、沙盒内 `ExtHostSupervisor`、每插件 `worker_threads` 引导以及经 `extraResources` 分发的产物尚无具体落地方案。
2. **缺少跨平台应用层 Egress Broker 设计**：`PluginNetworkBroker` 尚缺基于 Node `fetch`（`undici`）并衔接 [ProxyService](../../../../src/main/services/proxy/ProxyService.ts) 与 [NodeProxyBackend](../../../../src/main/services/proxy/NodeProxyBackend.ts) 的完整流水线、零 TOCTOU DNS/SSRF 防护、宿主侧凭据注入与带信用背压的流式传输方案。
3. **缺少默认关闭的自定义 CA 证书方案**：位于企业代理或自签 HTTPS 网关后的用户需要默认关闭的可选自定义 CA 能力，要求支持热更新、无需重启且绝不退化为 `rejectUnauthorized: false`。
4. **缺少 Bucket 2..k OS 级回环 `proxy-chain` 的宿主衔接规范**：宿主层尚未明确如何把 `ProxyService` 解析进 `spec.network.upstreamProxyUrl`、如何在启用自定义 CA 时按需挂载只读 CA Bundle，以及 Windows/Linux 保持失败关闭与后续跨平台隧道演进方向。

## Proposal

明确沙盒插件进程宿主（`PluginHostService` + Bucket 1 `ExtHostSupervisor`/`worker_threads` + Bucket 2..k 集成）以及带默认关闭自定义 CA 支持的双路径 Egress Proxy 完整实现方案。

### 1. 进程拓扑与分层隔离（Bucket 1 与 Bucket 2..k）

Electron 的 `utilityProcess.fork` 仅提供崩溃隔离，子进程仍继承宿主机完整用户权限，绝不能用来承载不可信第三方插件；而为每个插件单独拉起 `ELECTRON_RUN_AS_NODE=1` OS 沙盒会导致约 64.6 MiB/进程的线性内存膨胀。因此执行层按策略分桶：

| 层级 | 进程模型 | 隔离边界 | 适用负载 |
|---|---|---|---|
| Bucket 1（默认） | `O(1)` 共享 `@cherrystudio/sandbox` 进程 + 每活跃插件独立 `worker_threads.Worker` | OS 沙盒（`network: 'deny'`、`write: []`、只读 `pluginsRoot`）+ 受信任 `ExtHostSupervisor` + 独立 V8 堆与 `MessagePort` 身份盖章 | 使用宿主代理 HTTP、存储、钩子与工具的常规第三方 JS 插件 |
| Bucket 2..k | `O(k)` 按不同 OS 策略独占 `@cherrystudio/sandbox` 进程 | 独立 OS 沙盒实例（[SandboxSpec](../../../../packages/sandbox/src/types.ts)） | 原生/Python 二进制、需要 OS 级工作区写权限、`network: { mode: 'proxy', targets }` 或声明 `isolation: 'dedicated'` |
| `utilityProcess`（不采用） | 宿主特权 Node 子进程 | 仅崩溃隔离，无 OS 文件系统或网络约束 | 仅限内部可信主进程子系统，绝不承载第三方插件 |

当宿主机 OS 不支持 `@cherrystudio/sandbox` 时，可执行第三方插件必须显式失败，绝不静默降级回同进程执行。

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

### 2. 通过 `extraResources` 分发沙盒引导入口

参照 Cherry Studio 现有的 `pi-acp` 模式（[electron.vite.pi.config.ts](../../../../electron.vite.pi.config.ts)、[electron-builder.yml](../../../../electron-builder.yml) 与 [pathRegistry.ts](../../../../src/main/core/paths/pathRegistry.ts)），新增 `electron.vite.sandboxPlugin.config.ts` 并经 `pnpm build:sandbox-plugin` 接入 `pnpm build:utility-process`、`pnpm build` 与 `pnpm dev`。将两个扁平、自包含的引导产物（`externalizeDeps: false`，不输出任何 `node_modules/**` 子路径）构建到 `out/sandbox-plugin/`：

1. `extHostSupervisor.mjs`：沙盒主线程监督器，内联 `@cherrystudio/sandbox/rpc`（`connectSandboxRpc`）。
2. `pluginWorkerBootstrap.mjs`：每插件 `worker_threads` 引导脚本，负责构造远程 `ServerPluginContext` 与收口模块加载范围。

通过 `extraResources`（`from: "out/sandbox-plugin"`、`to: "sandbox-plugin"`）分发 `out/sandbox-plugin` 并在 `app.asar` 的 `files` 中排除 `out/sandbox-plugin/**`，使打包后产物直接位于 `process.resourcesPath/sandbox-plugin`（完全独立于 `app.asar` 与 `app.asar.unpacked`）。在 `pathRegistry.ts` 中统一解析路径（`app.isPackaged ? path.join(appExtraResources, 'sandbox-plugin') : path.join(app.getAppPath(), 'out', 'sandbox-plugin')`），无需做 `app.asar` 到 `app.asar.unpacked` 的路径替换即可授予最小只读沙盒路径权限。

### 3. 服务依赖图、所有权划分与 `PluginHostService`

遵循 [生命周期参考文档](../../../../docs/dev/references/lifecycle/README.md) 与 [serviceRegistry.ts](../../../../src/main/core/application/serviceRegistry.ts)，Cherry Studio 严格区分 `Phase.BeforeReady` 与 `Phase.WhenReady`：

- **`Phase.BeforeReady`（绝不在 `WhenReady` 的 `@DependsOn` 中声明）**：`DbService`、`PreferenceService`（`@DependsOn(['DbService'])`）、`CacheService` 与 `IpcApiService` 会在所有 `WhenReady` 服务启动前完成初始化，因此 `WhenReady` 服务直接读取即可，不增加冗余跨阶段 `@DependsOn` 噪声。
- **`Phase.WhenReady`（同阶段依赖必须显式声明 `@DependsOn` DAG）**：
  - **第 0 层（基础设施）**：[SandboxService](../../../../src/main/services/SandboxService.ts)（拥有 `MXC_FFI_DIR` 与 `SandboxManager`）与 [ProxyService](../../../../src/main/services/proxy/ProxyService.ts)（拥有代理配置与 [NodeProxyBackend](../../../../src/main/services/proxy/NodeProxyBackend.ts)，并向插件宿主暴露两个最小公开接口：`createScopedDispatcher({ lookup, tlsPolicy })` 返回感知代理的 `SelectiveDispatcher`，以及供 Bucket 2..k 使用的 `resolveActiveUpstreamProxyUrl()`）。
  - **第 1A 层**：`PluginHostService`（`@DependsOn(['SandboxService', 'ProxyService'])`）拥有 Bucket 1 与 Bucket 2..k `SandboxInstance` 租约、空闲计时器、`CapabilityRouter` 与 `PluginNetworkBroker`。严禁依赖 `WindowManager`、`PluginRegistryService` 或第 2 层领域服务。
  - **第 1B 层**：[PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts)（`@DependsOn(['PluginHostService'])`）是插件安装态/运行态、单调 `generation`、`HookRegistry`、提供商注册表以及 `InProcessPluginRuntime` / `SandboxedPluginRuntime` 的唯一领域所有者。它在 `onInit()` 中向 `PluginHostService` 注册 `isGenerationActive(pluginId, generation)` 校验器与崩溃回调，并在 `onStop()` 中反注册，彻底避免循环依赖。
  - **第 2 层（领域消费方）**：`AiService`、`AgentSessionRuntimeService`、`WebSearchService` 与 `McpRuntimeService`（消费插件时声明 `@DependsOn(['PluginRegistryService'])`）消费插件钩子与提供商，并通过 IoC 向 `CapabilityRouter` 注册薄能力处理器。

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

停机严格按逆拓扑顺序安全排空：第 2 层领域服务停止派发并排空 → `PluginRegistryService` 中止在途调用并停用插件 → `PluginHostService` 关停网络 socket/分发器并停止沙盒（`sandbox.shutdown`）→ `SandboxService.onStop()` 释放 `SandboxManager`，`ProxyService.onStop()` 清理代理控制器。

| 所有权类别 | 具体模块 | 归属理由 |
|---|---|---|
| 生命周期 `BaseService`（`@Injectable`） | `SandboxService`、`ProxyService`、`PluginHostService`、`PluginRegistryService` | 均持有长驻进程、计时器、socket 或持久监听器，需要 `onInit`/`onStop` |
| 受托辅助类（非 `BaseService`） | `InProcessPluginRuntime`、`SandboxedPluginRuntime`、`CapabilityRouter`、`PluginNetworkBroker` | 生命周期直接由 `PluginRegistryService` 或 `PluginHostService` 拥有与关闭 |
| 纯领域模块 | `lifecycleMachine.ts`、`networkPolicy.ts`、`certValidation.ts`、`pathContainment.ts`、`errorMapping.ts` | 零 Electron 与 IoC 依赖，直接作为纯函数做单元测试 |

- **惰性拉起与空闲回收**：无活跃第三方插件时保持 0 沙盒进程。首个 Bucket 1 插件激活时，调用 `SandboxService.createNodeSpec` 启动：
  - `ownerId: 'plugin-host:bucket-1'`、`channel: 'stdio'`、`network: { mode: 'deny' }`
  - `read: [supervisorBundleDir, pluginsRoot]`、`write: []`（兼容 Windows BaseContainer 并规避 macOS 可写目录允许 Unix socket 的暴露面）
  - `args: [supervisorEntryPath, '--plugins-root', pluginsRoot]`、`limits: { startupTimeoutMs: 15000, stopGraceMs: 2000, stopTimeoutMs: 5000 }`（`ExtHostSupervisor` 相对于 `import.meta.url` 解析同目录下的 `pluginWorkerBootstrap.mjs`，且绝不将 `--plugins-root` 透传进 Worker 的 `process.env`）。
  - 不传全局 `--max-old-space-size` 参数，避免覆盖子 Worker 的 `resourceLimits.maxOldGenerationSizeMb`。
  - 当 Bucket 1 内所有插件都处于非活跃状态并超过空闲阈值（如 5 分钟 LRU）时，将共享沙盒回收至 0 进程。
- **`HostRpcBinding` 与握手**：向 `sandboxService.start(spec, { rpc })` 传入 `{ authorize, configure }`。`authorize` 按白名单放行监督器入站方法（`cap.*`、`plugin.event`、`plugin.log`、`plugin.crashed`）；`configure(peer)` 绑定 `CapabilityRouter` 的请求、流（`cap.network.stream`）与通知处理器；等待 `instance.ready`（`sandbox.hello` → `sandbox.ready`）完成再派发插件激活。

### 4. Plugin Runtime 实现：运行时抽象、`ExtHostSupervisor` 与 `PluginWorkerBootstrap`

全部运行时与沙盒引导模块在 `src/main/services/plugins/` 下按职责分层组织：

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

- **统一 `PluginExecutionRuntime` 契约（`runtime/types.ts`）**：`PluginRegistryService` 通过同一接口调度激活、RPC/钩子调用与停用，使渲染层与 `src/main/ipc/handlers/plugin.ts` 继续走 `plugin.rpc.call`、`plugin.rpc.cancel` 与 `plugin.event` 保持零改动：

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

- **跨进程 Hook 桥接**：激活阶段 Worker 返回 `setup(ctx)` 期间注册的全部 `hookTokenIds`。`SandboxedPluginRuntime` 在主进程 `HookRegistry` 中挂载薄代理处理器（托管在插件 `DisposableStore` 下），触发时经 `handle.invokeHook(tokenId, input, ctx)` 跨 RPC 回调 Worker，保持不可变 `PolicyHookDecision` 语义与超时 fail-closed。
- **第 1 期 `Provider` 边界**：本 Spec 交付 RPC（`call` + `stream`）、Hooks 与反向 `CapabilityRouter` 底座；跨进程 `Provider` 代理（`registerProvider`/`getProviders`）将在后续领域 SPI Spec 中叠加在 `plugin.rpc.stream` 之上，第 1 期 `SandboxedPluginRuntime` 对不支持的 `registerProvider` 调用做显式拒绝而非静默忽略。
- **`extHostSupervisor.ts` 实现机制与约束**：
  - 传入 `connectSandboxRpc` 的 `configure(peer)` 必须是**同步函数且返回 `undefined`**（由 [packages/sandbox/src/rpc/peer.ts](../../../../packages/sandbox/src/rpc/peer.ts) 强制校验），并在 `onShutdown` 中并发终止全部活跃 Worker 后以退出码 `0` 退出。
  - 活跃 Worker 映射表必须以 `${pluginId}:${generation}` 为键（绝不能只用 `pluginId`），以支持 `retireWait` 更新窗口内新旧代次并行存在。
  - 处理 `plugin.activate` 时先通过 `realpath` 校验入口严格落在 `pluginsRoot/<pluginId>/` 内，再分配专属 `MessageChannel` 并启动 `new Worker(workerBootstrapPath, { workerData, transferList: [port2], resourceLimits })`。
  - **不可伪造的身份盖章**：Worker 发出的每条能力、事件或日志消息均来自其专属 `MessagePort`；`ExtHostSupervisor` 在转发至 stdio `RpcPeer` 前无条件覆写 `__caller: { pluginId: entry.pluginId, generation: entry.generation }`。
  - **故障隔离**：监听单 Worker 的 `error` 与 `exit` 事件，仅拒绝该插件的挂起调用并上报 `plugin.crashed`，不影响兄弟 Worker。
- **`pluginWorkerBootstrap.ts` 与 `remoteContext.ts` 五步启动序列**：
  1. 在 `import` 任何插件代码前清理宿主机 `process.env`。
  2. 注册同步 Node 24 `module.registerHooks({ resolve })` 拦截 `child_process`、`worker_threads`、`cluster`、`inspector`、`v8`，将 `@cherrystudio/plugin-sdk` 固定到内联 SDK，并强制路径不逃逸出 `pluginRoot`。
  3. 基于 `MessagePort` 初始化 `PortRpcClient`（使用 V8 Structured Clone 并支持 `Uint8Array` 零拷贝传输）。
  4. 将 `globalThis.fetch` 替换为经 `cap.network.fetch`/`cap.network.stream` 代理的受限实现，构造符合[服务端插件 SDK](../../../../packages/plugin-sdk/src/server/index.ts) 的远程 `ServerPluginContext`——在 Worker 内复用 `PluginRpcRouterRegistry` 执行 oRPC 校验与路由、本地 `hookMap`、全异步能力代理（严禁同步阻塞 RPC，避免按[通用插件持久化](../../implemented/architecture/2026-12-03-plugin-persistence.md)所述锁死主进程事件循环与 SQLite 写锁）、`DisposableStore` 与 LIFO `asyncCleanups`。
  5. 响应 `worker.activate`、`worker.rpc.call`、`worker.hook.invoke` 与 `worker.dispose`。

| 通信通道 | 传输方式 | 方向与方法 |
|---|---|---|
| Main ↔ Supervisor | stdio JSON-RPC（`RpcPeer`，有界帧 + 双向信用背压流） | Main → Supervisor：`plugin.activate`、`plugin.deactivate`、`plugin.rpc.call`、`plugin.rpc.stream`、`plugin.hook.invoke`、`$/cancelRequest`、`sandbox.shutdown`<br>Supervisor → Main：`cap.*`（请求与 `cap.network.stream`）、`plugin.log`、`plugin.event`、`plugin.crashed`（通知） |
| Supervisor ↔ Worker | `MessagePort`（V8 Structured Clone） | Supervisor → Worker：`worker.activate`、`worker.dispose`、`worker.rpc.call`、`worker.rpc.stream`、`worker.hook.invoke`、`stream.*`、`cancel`<br>Worker → Supervisor：`cap.*`、`stream.*`、`plugin.log`、`plugin.event`（由 Supervisor 强制盖章身份） |

### 5. 插件生命周期状态机与流转协议

基于[共享插件 SDK](../../../../packages/plugin-sdk/src/shared/index.ts) 已冻结的两套正交状态类型实现：持久化 `PluginInstallState`（`installed-enabled | installed-disabled | updating | uninstalling | uninstalled`）与内存态 `PluginRuntimeState`（`dormant | activating | active | draining | faulted | disposed`）。所有状态流转必须遵守两条并发铁律：

- **单插件生命周期串行队列**：同一 `pluginId` 的 `enable`、`disable`、`activate`、`update`、`uninstall` 与 `reclaim` 操作全部进入每插件串行队列，避免并发流转交错改写同一个 `PluginRecord`。
- **零 `await` 同步 Quiesce（`generation` 围栏）**：停用、权限撤销与卸载在入口处立刻同步执行 `generation += 1`——无需等待在途 `setup()` 或 `draining` 结束——立即使滞后激活与迟到写回失效（`isStale()`）。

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

每个插件依次经历以下七个具体生命周期阶段：

1. **扫描发现与注册（`dormant`，零代码执行）**：启动时仅解析并校验静态 `plugin.json`/`manifest.json`（schema、宿主版本兼容、路径不逃逸），注册静态 `contributes`/`activationEvents`；置 `runtimeState = 'dormant'`、`generation = 0`，保持 0 沙盒进程与 0 Worker。
2. **惰性激活（`dormant → activating → active`）**：将并发调用方合并到同一个 `activatingPromise`（single-flight）。确保 Bucket 1 就绪（`await instance.ready`，`startupTimeoutMs: 15000`），递增 `generation += 1`，创建 `ActivationSession`（`DisposableStore`、`inFlightCalls`、约 10 秒激活超时），向 `ExtHostSupervisor` 发送 `plugin.activate`（`realpath` 校验 → `MessageChannel` → `new Worker` → `setup(ctx)`）。确认 `!isStale()` 后发布代理路由并切为 `active`；若超时、`setup()` 抛错或激活中途被停用，则释放资源、杀死 Worker 并进入 `faulted`（或直接丢弃过期激活而不发布）。
3. **运行期执行（`active`）**：为每次宿主→插件调用分配 `AbortController` 并记入 `activeSession.inFlightCalls`，同时刷新 `lastActiveAt`；在每条反向 `CapabilityRouter` 调用上同步核验监督器盖章的 `(pluginId, generation)`。
4. **停用与权限撤销（`active → draining → disposed`）**：安全撤权始终优先于优雅排空。同步执行 `generation += 1`、更新 `installState`、释放宿主 `DisposableStore`、中止全部 `inFlightCalls`（向下传 `$/cancelRequest`/`$/stream.cancel` 并立即断开 `PluginNetworkBroker` 的上游 HTTP socket），随后下发 `plugin.deactivate`（`graceMs: 2000`，超时则 `worker.terminate()`）。停用时保留持久数据（`plugin_kv`、`plugin_entity_state`、`plugin_secret`）与授权，置为 `disposed` 并广播 `plugin.state_changed`。
5. **更新与配置重载（双代次 `retireWait` 平滑切换）**：先暂存并校验候选包及权限/`hosts` 差量（权限扩大需用户确认），同时保留旧版本目录供回滚。在新 Worker 中激活新代次并将 `oldSession` 标为 `draining`（若新代次激活失败则回滚保留旧会话继续服务）。新代次到达 `active` 后立即将所有新流量切过去，等待 `oldSession.inFlightCalls` 清空或 `retireWaitMs`（如 5–15 秒）到期，再中止残留调用、停掉旧 Worker 并清理旧版本目录。
6. **崩溃处理、熔断与两级空闲回收**：
   - **单 Worker 崩溃**：仅拒绝该插件的挂起调用（`outcome: 'unknown'`），并在滑动崩溃窗口（例如 60 秒内最多 3 次）内记录时间戳。未达阈值时退回 `dormant`（下次调用按需重启，避免死循环）；达到阈值时触发 `faulted` 熔断，并在 `Settings > Plugins` 提供手动重试入口。
   - **Bucket 1 沙盒整进程退出（`instance.completion`）**：使该沙盒托管的所有插件在途调用失败并清理沙盒句柄，按各自崩溃窗口将插件置为 `dormant` 或 `faulted`，下次调用时再惰性拉起新 Bucket 1。
   - **两级空闲回收**：当活跃插件超过上限（6–8 个）或某插件空闲超过 5 分钟且无在途调用与声明式后台任务时，按 LRU 回收 Worker（`active → dormant`）；当所有插件离开 `active`/`activating` 超过 5 分钟时，调用 `sandboxInstance.stop()`（`sandbox.shutdown` → 退出码 `0`）将共享 Bucket 1 进程回收至 0。
7. **卸载与应用退出**：
   - **卸载（仅外部插件，严格防僵尸写回顺序）**：同步 Quiesce（`installState = 'uninstalling'`、`generation += 1`）→ 中止在途调用并终止 Worker → 撤销全部 `CapabilityGrant` 与凭据 → 原子清空 `plugin_secret`、`plugin_kv`、`plugin_entity_state`、缓存与插件私有目录（绝不触碰 Git 仓库或聊天记录等用户外部资产）→ 删除包目录与安装记录 → 置为 `uninstalled`。
   - **应用退出（逆拓扑顺序）**：第 2 层领域服务停止派发并排空 → `PluginRegistryService` / `PluginHostService.onStop()` 中止剩余调用并停止所有沙盒（`sandbox.shutdown`，`stopGraceMs: 2000`、`stopTimeoutMs: 5000`）→ 第 0 层 `SandboxService.onStop()` 调用 `manager.dispose()`。

- **领域建模（`lifecycleMachine.ts`）**：用判别联合与纯函数归约器（`transition(state, event) => { nextState, effects }`）编码运行态，取代分散的可变布尔标记与可空会话字段，从编译期让非法状态（如 `dormant`/`faulted`/`disabled`/`uninstalled` 仍持有活跃 Worker 或排空会话）不可表达：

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

网络目标白名单（`NetworkDestinationGrant` 判别联合：`'manifest-host' | 'connection-origin'`）与调用方身份（仅在宿主信任边界铸造的不透明令牌 `VerifiedCaller`）遵循同样的领域建模约束。

### 6. `CapabilityRouter`、五步 Capability Gate 与边界隔离规范

`CapabilityRouter` 是服务于 Bucket 0、`<webview>`、Bucket 1 与 Bucket 2..k 的统一**反向（插件调用宿主）能力网关**。因为沙盒插件不能直接导入 `DbService`、`AiService` 或原生 `net.fetch`，所有“插件反调 Cherry Studio 宿主能力”的请求都经过 `CapabilityRouter`（与 `PluginRegistryService` 负责的正向“宿主调插件”分发互补），并经过五步强制门控：

1. **宿主侧不可伪造的身份绑定**：仅采信 `SandboxInstance.id` 与监督器盖章的 `(pluginId, generation)`；在任何 SQLite 写事务之前先做零 `await` 的同步 `generation` 校验，阻断停用/卸载后的僵尸写回。
2. **静态叶子权限核验**：检查该 `pluginId` 是否持有目标方法对应的有效 `CapabilityGrant`。
3. **资源作用域收敛**：存储/缓存键自动绑定至 `pluginId`，实体或会话操作限制在显式绑定的 `sessionId` 或已批准资源 ID 内。
4. **配额、并发与取消传播**：执行每插件并发与载荷预算限制，并端到端透传 `AbortSignal`。
5. **错误脱敏与审计**：返回剥离了宿主堆栈与真实路径的 `PluginError`，并向活动日志写入有界审计元数据。

第 1 期仅内置基础能力集合（`plugin.log`、`plugin.event`、`cap.cache.*`、`cap.storage.*`、`cap.network.fetch` 与 `cap.network.stream`），其中 `cap.storage.*` 对接[通用插件持久化](../../implemented/architecture/2026-12-03-plugin-persistence.md)定义的异步 KV/实体/批量持久化契约（在进入 `DbService.withWriteTx` 前保持零 `await` 同步 `generation` 围栏）。`cap.secrets.*` 及更高层领域能力（`cap.ai.*`、`cap.search.*` 等）随各自 Spec 落地通过 IoC 渐进接入。

所有校验、类型收窄与错误归一化只在四道系统边界执行一次；内部纯领域模块信任已校验类型，不做重复判空也不引入 Electron 依赖：

| 系统边界 | 边界适配器（校验与类型收窄） | 内部纯核心（信任领域类型） |
|---|---|---|
| Renderer ↔ Main IPC | `src/shared/ipc/schemas/plugin.ts` + `src/main/ipc/handlers/plugin.ts` | `PluginRegistryService` + `lifecycleMachine.ts` |
| 沙盒 stdio / `MessagePort` ↔ Main | `ExtHostSupervisor` 身份盖章 + `CapabilityRouter` 五步 Gate + `errorMapping.ts` | 注册的领域能力处理器 |
| 插件包归档与模块加载器 | Manifest Zod Schema + `realpath` 校验 + Node 24 `module.registerHooks` | `pathContainment.ts` + Worker `ServerPluginContext` |
| Main 出网与证书导入 | `PluginNetworkBroker` 请求/DNS 校验 + `crypto.X509Certificate` 导入校验 | `networkPolicy.ts` + `certValidation.ts` |

### 7. 双路径 Egress Proxy 与默认关闭的自定义 CA 证书

#### 7.1 路径 A（默认、跨平台）：基于 Node `fetch`（`undici`）的 `PluginNetworkBroker`

沙盒 OS 层保持 `network: { mode: 'deny' }`。插件通过 `ctx.network.fetch` 或 `ctx.network.stream`（可选在 Worker 内提供受限 `globalThis.fetch` 垫片）经 `cap.network.fetch` 与 `cap.network.stream` 出网。

1. **双来源目标白名单**：
   - **静态 manifest `hosts`**：复用 [MiniApp 网络能力](../../../../src/main/features/miniApp/capabilities/network.ts) 的 `isAllowedUrl(url, hosts)`：仅允许 `https:`、默认端口 443、禁止 IP 字面量，并严格精确匹配主机名（禁止通配符与后缀匹配）。
   - **动态 `connectionEndpoints`**：当请求绑定 `connectionId` 时，仅放行用户所配置 `Connection.baseUrl` 的精确 `origin`（`scheme + host + port`），避免插件为支持自定义网关而申请全网通配。用户显式配置的本地回环端点仅按精确 `host:port` 放行，并维护 Cherry 自身内部回环端口（MCP OAuth 回调、trace bridge 等）的硬编码拒绝名单。
2. **方法与 Header 消毒**：
   - 校验合法 HTTP method token，并拒绝 `TRACE`、`TRACK`、`CONNECT`（返回 `INVALID_ARGUMENT`）。禁用这三者是为了对齐 WHATWG Fetch 禁用方法规范并防止 `TRACE` XST 响应把宿主注入的凭据回显给不可信插件，明确不是为了防 HTTP 请求走私（该部分已由 `undici` 与禁设头过滤承担）。标准方法（含按需用到的 `OPTIONS` 或 WebDAV 方法）正常放行，不再死卡在 6 个方法上。
   - 请求侧拒绝 `FORBIDDEN_HEADERS`（`host`、`connection`、`content-length`、`transfer-encoding`、`upgrade`、`origin`、`referer`、`cookie`），响应侧剥离 `set-cookie`、`set-cookie2`、`proxy-*` 与 hop-by-hop 头。
3. **宿主侧凭据注入**：校验 `pluginId` 对 `connectionId` 的使用权限以及 `new URL(url).origin === new URL(connection.baseUrl).origin`，在主进程发往上游前直接注入 `Authorization` 或自定义密钥头；原始密钥绝不进入沙盒内存、错误对象或审计日志。
4. **与 `NodeProxyBackend` 集成的零 TOCTOU DNS/SSRF 防护**：
   - **关键约束**：严禁把独立新建的 `new undici.Agent(...)` 直接传给 `fetch(url, { dispatcher })`，否则会绕开 [NodeProxyBackend](../../../../src/main/services/proxy/NodeProxyBackend.ts) 的全局 `SelectiveDispatcher`，导致忽略用户代理设置。
   - 应通过 `ProxyService.createScopedDispatcher({ lookup: safeLookup, tlsPolicy })` 获取感知代理的 `Dispatcher`：把 `connect: { lookup: safeLookup }` 挂到**直连分支**（`directDispatcher`），在 TCP 建连瞬间拦截非单播、回环、链路本地、云元数据（`169.254.169.254`）、IPv4-mapped IPv6、NAT64、6to4 与 Teredo 地址（彻底消除 DNS Rebinding TOCTOU），同时**豁免 `198.18.0.0/15`**（Clash/Surge/Mihomo TUN fake-IP）。在**代理分支**（`EnvHttpProxyAgent` / `socksDispatcher`）做尽力而为的本地 DNS 预检，并容忍仅代理端可解析的企业域名返回 `ENOTFOUND`/`EAI_AGAIN`。
   - 区分静态 manifest 公网 `hosts`（始终严格拦截私网地址）与用户显式配置的私网 `Connection.baseUrl`（仅对该精确用户配置 `origin` 放行）。
5. **必选安全参数**：传入 `redirect: 'error'`（或使用有界 `redirect: 'manual'` 循环，每一跳重跑步骤 1 与步骤 4，并在跨 origin 跳转时剥离宿主注入的 `Authorization` 头），以及合并了总超时、RPC 取消和插件停用/Worker 退出的复合 `AbortSignal`。
6. **配额与信用背压流**：限制请求体（如 1 MiB）与非流式响应体（如 5 MiB），超限时立即 `abort.abort()` 再抛 `QUOTA_EXCEEDED`。`cap.network.stream` 基于 `RpcPeer.handleStream` 实现：先推首帧 `{ type: 'headers', status, headers }`，再按 32 KiB 切片通过带 `creditWindow` 背压的 `sink.push` 回传，并在 `finally` 中释放每插件并发槽位。

#### 7.2 按域注入宿主配置与默认关闭的自定义 CA 策略

- **按域注入配置（不过度抽象）**：不在 `PluginNetworkBroker`、`PluginHostService` 与 Bucket 2..k 构造器中散落调用 `PreferenceService.get(...)` 或写死 `customCaEnabled && customPems.length > 0` 这类原始布尔判断。只在主进程边界一次性解析并校验宿主偏好设置，再按域注入窄作用域的预校验只读配置切片（例如向出网/代理/Bucket 2..k 注入 `TlsTrustPolicy`，向 `PluginRegistryService`/`CapabilityRouter` 注入生命周期与配额值）。将宿主安全与运行配置和插件自持的 `settingsSchema`/`plugin_kv` 物理隔离，确保插件绝不可读取或覆写宿主策略。仅当后续多个域确实共用热重载管道时，再按需提炼通用 `ConfigSource<T>`，当下不提前造框架。
- **以 `TlsTrustPolicy` 建模自定义 CA（默认 `{ mode: 'default' }`）**：自定义 CA 开关（默认 `false`）与受管 PEM 条目仅保存在宿主 `Preference` / 主进程存储中。导入时经 `new crypto.X509Certificate(pem)` 解析，拒绝非法或过期证书，检查 `ca` 基础约束，并展示 `subject`、`issuer`、`validTo` 与 `fingerprint256` 供用户显式确认。
- **严格 TLS 校验与追加式信任根**：始终保持 `rejectUnauthorized: true`。在边界构造 `TlsTrustPolicy` 时将 `tls.rootCertificates` 与已校验用户 PEM 合并，避免破坏公网 HTTPS 根证书，并把 `rootCAs` 统一注入直连、HTTP/HTTPS 代理（`requestTls` 与 `proxyTls`）与 SOCKS5 三个 `undici` 分支：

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

- **热更新**：当 `TlsTrustPolicy` 或 `ProxyService.appliedProxyKey` 变更时，重建 `SelectiveDispatcher` 并切换活跃引用，同时对旧实例调用 `close()`，无需重启 Electron（Bucket 2..k 对新建或 `retireWait` 重建沙盒生效）。

#### 7.3 路径 B（可选、Bucket 2..k 独占 OS 沙盒）：OS 级回环 `proxy-chain`

- **复用 MXC 回环代理**：运行非 JS 二进制或显式声明 `network: { mode: 'proxy', targets }` 的独占沙盒复用 [proxy.ts](../../../../packages/sandbox/src/backends/mxc/proxy.ts)、[lease.ts](../../../../packages/sandbox/src/backends/mxc/lease.ts) 与 [policy.ts](../../../../packages/sandbox/src/backends/mxc/policy.ts)，为每个租约绑定 `127.0.0.1:0` 临时 `proxy-chain` 监听并执行精确 `host:port` 白名单及豁免 `198.18.0.0/15` 的 DNS 检查。
- **宿主集成**：`PluginHostService` 通过 `ProxyService.resolveActiveUpstreamProxyUrl()` 解析当前上游代理填入 `spec.network.upstreamProxyUrl`（`effectivePolicy` 自动经 `redactProxyUrl` 脱敏凭据）。当 `TlsTrustPolicy` 为 `'append-custom-ca'` 时，向上游代理建连传入 `rootCAs`，并在独占沙盒中只读挂载 `bundleFilePath`，注入 `NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE` 与 `REQUESTS_CA_BUNDLE`（`'default'` 模式下完全省略）。
- **平台边界**：Windows（非 MSIX 打包缺少 `allowedProxyPeer` 身份时，`identitylessLoopbackProxy` 需放开宽泛的 `ingress.hostLoopback: 'allow'`）与 Linux（桌面环境不保证预装 `slirp4netns`/`unshare`/`nsenter`/`iptables`）保持失败关闭（`POLICY_UNSUPPORTED`）。后续若需跨平台支持原生工具出网，应保持 OS `network: 'deny'`，改由受信任沙盒内本地代理通过 stdio `RpcPeer.requestStream` 隧道回主进程出网，而非放开 `hostLoopback`。

### 8. 分阶段交付切片

| 切片 | 范围与模块 | 覆盖 AC |
|---|---|---|
| 切片 1 | 纯领域核心（`lifecycleMachine`、`networkPolicy`、`certValidation`、`pathContainment`、`errorMapping`）、`ProxyService` 最小接口与 `PluginNetworkBroker` | `AC5`、`AC6`、`AC7` |
| 切片 2 | `sandboxEntries`（`extHostSupervisor`、`pluginWorkerBootstrap`、`remoteContext`、`protocol`）与 `extraResources` 构建打包 | `AC1`、`AC3` |
| 切片 3 | `PluginHostService`、第 1 期 `CapabilityRouter`（`network`、`cache`、`log`、`storage`、`event`）、`SandboxedPluginRuntime` 接入 `PluginRegistryService`、Bucket 2..k 宿主接线与 Electron 集成测试 | `AC2`、`AC4`、`AC8` |

## Alternatives considered

- **使用 Electron `utilityProcess.fork` 承载第三方插件**：不采用，因为 `utilityProcess` 只有崩溃隔离而继承宿主机完整用户权限，缺少 Seatbelt/BaseContainer/Bubblewrap OS 隔离。
- **每插件独占一个 OS 沙盒进程（`O(n)`）**：不采用，因为单进程约 64.6 MiB 空闲 RSS 会随已装插件数线性膨胀；Bucket 1 将常规 JS 插件收口为 `O(1)` 进程加独立 `worker_threads`。
- **路径 A 选用 Electron `net.fetch` 而非 Node `fetch`（`undici`）**：不采用，因为 Chromium `net.fetch` 无法注入自定义 `dns.lookup`（遗留 DNS Rebinding TOCTOU）、不支持直接传入 PEM `ca` 数组而需高风险 `setCertificateVerifyProc` 覆写、漏配 `credentials: 'omit'` 时会携带 `defaultSession` Cookie 且单测强绑 Electron。Node `fetch` 的代价是失去 Chromium 原生 PAC/NTLM 与系统证书库支持，通过 `os-proxy-config` 与可选自定义 CA 管理缓解。
- **直接向 `fetch()` 传入独立 `undici.Agent`**：不采用，因为单次请求 `dispatcher` 会绕开 `NodeProxyBackend` 的全局 `SelectiveDispatcher`，静默跳过用户 HTTP/SOCKS5 代理规则。
- **仅靠 `rejectUnauthorized: false` 或 `NODE_EXTRA_CA_CERTS` 支持自定义证书**：不采用，前者破坏 TLS 真实性校验，后者无法在不重启进程的情况下热更新。
- **以“防请求走私”为由禁掉 `CONNECT`/`TRACE` 或死卡 6 个 HTTP 方法枚举**：不采用该理由——防走私已由 `undici` 与禁设头过滤承担，路径 B `proxy-chain` 正常需要 `CONNECT`，路径 A 拒绝 `TRACE`/`TRACK`/`CONNECT` 的真实原因是对齐 Fetch 禁用方法规范并防止 `TRACE` XST 回显宿主注入的凭据。

## Acceptance criteria

- AC1 — 经 `extraResources` 打包的 `extHostSupervisor` 与 `pluginWorkerBootstrap` 产物（开发态位于 `out/sandbox-plugin`，打包态位于 `process.resourcesPath/sandbox-plugin`）在 `@cherrystudio/sandbox`（`ELECTRON_RUN_AS_NODE=1`、`write: []`、`network: 'deny'`）内正常启动、完成 `sandbox.hello`/`sandbox.ready` 握手，并在 `sandbox.shutdown` 后以退出码 `0` 退出 (verification: unit and packaged artifact; owner: sandbox plugin host)
- AC2 — `PluginHostService`（`@DependsOn(['SandboxService', 'ProxyService'])`）与 `PluginRegistryService`（`@DependsOn(['PluginHostService'])`）维护无环 `WhenReady` 依赖图及逆拓扑停机顺序，实现 Bucket 1 惰性启动、单插件串行 `PluginLifecycleState` 流转、单调 `generation` 围栏、`retireWait` 排空、崩溃熔断、两级空闲回收到 0 进程，以及不支持宿主机上的失败关闭拒绝 (verification: unit and Electron; owner: plugin host)
- AC3 — `ExtHostSupervisor` 强制校验 `pluginsRoot/<pluginId>/` 路径不逃逸，对每插件专属 `MessagePort` 发出的全部反向能力请求强制盖章可信 `(pluginId, generation)`，并将单 Worker 的未捕获异常、死循环及已配置 V8 Worker 堆上限（`resourceLimits.maxOldGenerationSizeMb`）耗尽隔离在自身插件内，不影响同一 Bucket 1 进程内的其他插件（`ArrayBuffer` 后端内存等外部内存分配不受 V8 Worker `resourceLimits` 约束，进程级 OOM 仍属于共享 Bucket 1 故障域） (verification: unit and sandbox integration; owner: sandbox plugin host)
- AC4 — 同一服务端插件夹具运行在 Bucket 0（`InProcessPluginRuntime`）与 Bucket 1（`SandboxedPluginRuntime`）下时，通过现有 `plugin.rpc.*` IPC 漏斗产生等价的调用响应、结构化 `PluginError` + `RpcOutcome` 与 `AbortSignal` 取消行为，并在 `PluginRegistryService` / 运行时（`invokeRpcStream`）边界产生等价的流式行为（渲染进程流式 IPC 通道留待后续迭代） (verification: unit and Electron; owner: plugin registry and host)
- AC5 — `PluginNetworkBroker` 强制执行精确 manifest `hosts` 与动态 `Connection` origin 白名单，拒绝 `TRACE`/`TRACK`/`CONNECT` 与禁设请求头，仅在主进程注入 `Connection` 凭据且对沙盒、错误响应与日志零泄漏，并强制 `redirect: 'error'`（或逐跳重校验且跨 origin 剥离认证头） (verification: unit; owner: plugin network broker)
- AC6 — `PluginNetworkBroker` 通过与 `NodeProxyBackend` 集成的代理感知 `Dispatcher` 调用 Node `fetch`（`undici`），执行豁免 `198.18.0.0/15` 的零 TOCTOU `connect.lookup` SSRF 拦截，遵循 Cherry 的 HTTP/SOCKS5 代理与 bypass 规则，并通过 `cap.network.stream` 提供在取消/超时/停用时立即中止上游 socket 的信用背压流 (verification: unit; owner: plugin network broker and proxy service)
- AC7 — 默认关闭的自定义 CA 证书配置经 `crypto.X509Certificate` 校验导入 PEM，保持 `rejectUnauthorized: true` 与原有 `tls.rootCertificates` 信任链，同时作用于直连、HTTP 代理（`requestTls` + `proxyTls`）与 SOCKS5 `undici` 分支，并支持免重启 Electron 热更新 (verification: unit; owner: plugin network broker and proxy service)
- AC8 — Bucket 2..k 独占沙盒将 `ProxyService` 解析进 `network.upstreamProxyUrl`，仅在用户启用自定义 CA 时只读挂载 CA Bundle，在 `effectivePolicy` 中对代理凭据脱敏，并在 Windows 与 Linux 上对 `network: 'proxy'` 保持 `POLICY_UNSUPPORTED` 失败关闭 (verification: unit and sandbox package tests; owner: plugin host and sandbox)

## Risks

- **Node `fetch` 下企业 PAC 脚本与 NTLM/Kerberos 代理认证限制**：Node `fetch` 依赖 `os-proxy-config` 静态代理配置而非 Chromium PAC/NTLM 网络栈。需明确记录该限制，并在企业场景确实需要时评估可选 PAC/系统 CA 桥接方案。
- **自定义 CA 信任范围与凭据注入叠加风险**：过宽或不可信的自定义 CA 可能截获宿主注入的凭据。通过默认关闭、导入期指纹确认 UI、严格 `rejectUnauthorized: true` 及禁止插件修改 CA 设置来缓解。
- **`worker_threads` 并非防 V8 0-day 漏洞的内核边界**：依靠 `@cherrystudio/sandbox` 承担 OS 内核隔离，保证 Bucket 1 内存零原始密钥，并将高特权或不可信原生负载迁入 Bucket 2..k。
- **多 Worker Bucket 1 的 RSS 与延迟扩展尚未实测**：当前仅有单沙盒 64.6 MiB 基线数据；需在交付 Unit B 前补跑 `1 沙盒 + N Worker` 压测以敲定具体空闲回收与并发预算。

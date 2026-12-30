# Agent Note: 插件缓存一致性、类型安全事件与查询刷新架构

Status: implemented

[English](2026-12-26-plugin-cache-consistency-model.md) | 中文

**官方包的读取路径**。下文的 `usePluginQuery` 迁移记录描述当时的内置 UI。[官方插件](../../../../docs/dev/references/plugin/README.md)在 Server 的 `ctx.cache` 中共享资源。[宿主](../../../../src/renderer/services/SurfaceViews.ts)按窗口和会话共享插槽快照。已验证的语义事件或清缓存会使相关快照失效。[隔离页面](../../../../packages/plugin-sdk/src/page/index.ts)共用各自文档的一条通知流，只接收递增版本号。审批或执行期间暂缓通知，结束后按当前页面的权限重新读取。不同页面保留各自的编辑状态。

[SDK 查询提案](../../proposed/architecture/2026-12-30-github-server-queries.md)计划将第 3、6 节的共享加载和视图重新验证迁到 `ctx.query`。`ctx.cache` 保留命名空间内的键值操作、过期和可选持久化。各类资源验证完成前仍走现有路径。保留激活与缓存代次检查以及供独立消费者使用的类型安全事件。Git 状态和工作树文件迁移后，按 AC14 退役下文的插件专用 SWR 桥接。宿主数据查询继续使用原有的 SWR。

## Problem

插件的数据新鲜度、跨窗口缓存与事件驱动的 UI 更新目前缺乏统一的缓存一致性模型。宿主、SDK 与内置插件之间存在四个相互耦合的结构性缺陷：

1. **按 slot 分散的归属导致 UI 状态分叉与重复远端请求。** GitHub 的五个 UI 界面（`GitHubPrSidebarBadge`、`GitHubPrSummarySection`、`GitHubHeaderControl`、`GitHubPrRightPanel` 和 `GitHubPrInboxPage`）各自维护独立的 fetch 触发器、本地 React 状态、TTL 策略与手动刷新链路，导致同一 PR 在不同 slot 中显示互相矛盾的状态。
2. **粗粒度共享桶与未协同的持久化破坏了隔离性与持久性。** Renderer 的 `plugin.ui_persist_cache` 与 Main 的 `plugin.persist_cache` 都把所有插件塞进全局 JSON 桶，单个插件写入会重写全部插件条目；同时跨窗口共享 UI 缓存尚未向插件暴露，可丢弃的远端结果容易泄漏进持久或未隔离存储。
3. **Main 缓存、Renderer 缓存与异步 UI 查询之间没有共享的一致性围栏。** `PluginStorageClearedEvent` 为 `scope: 'data'` 携带 `generation`，但为 `scope: 'cache'` 没有单调的缓存 epoch。缺少宿主权威的单一 `(generation, cacheEpoch)` 屏障时，服务端适配器会在有界缓存 Map 内自造私有 epoch 哨兵，被闭包捕获的 UI setter 会在 Clear Cache 或禁用后把陈旧数据“借尸还魂”，跨窗口并发写入会静默擦除无关 key。
4. **事件与在途查询缺少运行期 schema 边界、因果顺序保证与宿主底座复用。** 事件 payload 在运行期不做校验，不可序列化值会在 Electron structured-clone 广播阶段异步失败；而在 SDK 内从零手写前端查询状态机不仅与宿主渲染进程已有的 `swr` 重复造轮子，还极易反复踩坑并发问题（在途事件丢失、多观察者选项覆盖、fresh remount 停轮询与无界内存驻留）。

## Current behavior and evidence

基于 `main@3da48c81def5`（完全取代现已归档为 `superseded` 的 [2026-12-25-plugin-cache-events-query.md](../../archived/architecture/2026-12-25-plugin-cache-events-query.md)）对宿主插件服务、`CacheService`、`useDataApi`、`@cherrystudio/plugin-sdk` 与 `plugins/github` 的实测基线：

| 维度 | 当前源码实现 | 观测到的一致性 / 边界缺口 |
| --- | --- | --- |
| Main 插件缓存 | [PluginRegistryService.ts](../../../../src/main/services/plugins/PluginRegistryService.ts) 为每个插件分配 500 条 FIFO `Map`（`memoryCache`），并将 `persistCache` 写入 [CacheService.ts](../../../../src/main/data/CacheService.ts) 的全局键 `plugin.persist_cache`。 | 缺少内存+持久化统一原语、single-flight/force 排序、按插件独立磁盘文件与精确序列化字节上限；`clearPluginCache` 广播 `{ pluginId, scope: 'cache' }` 时未携带 `cacheEpoch`（[plugin.ts](../../../../src/shared/ipc/schemas/plugin.ts)）。 |
| 宿主共享缓存中继 | [useCache.ts](../../../../src/renderer/data/hooks/useCache.ts) 同时提供 `useSharedCache`（挂载缺失时写入默认值）与零副作用的 `useSharedCacheValue`（只读快照）；[CacheService.ts](../../../../src/main/data/CacheService.ts) 按具体 key 单向中继 `Cache_Sync`，不对多键对象桶做合并。 | 把多个插件 key 打包进单个共享桶并调用可写的 `useSharedCache`，会导致两窗口并发写互相擦除无关 key、挂载默认写入清空另一窗口的实时数据、单个不可克隆值毒化后续全部整桶广播。改用键级模板 key 配合 `useSharedCacheValue` 即可一次性规避这三类问题。 |
| 宿主渲染端查询栈 | [useDataApi.ts](../../../../src/renderer/data/hooks/useDataApi.ts) 与 [InfiniteQueryCacheManager.ts](../../../../src/renderer/data/InfiniteQueryCacheManager.ts) 已基于 `swr`（`^2.3.6`，锁定 `2.3.8`）和 `LRUCache` 有界回收运行，[VcsRefPickerPopover.tsx](../../../../src/renderer/components/plugins/versionControl/VcsRefPickerPopover.tsx) 也在版本控制选择器中使用 `swr`。 | 插件缺少接入 `(generation, cacheEpoch)` 屏障与 `plugin.event` 失效机制的宿主查询桥接；[docs/dev/references/plugin/README.md](../../../../docs/dev/references/plugin/README.md) 目前将局部 UI 工具库（如虚拟列表）与平台级查询一致性混为一谈。 |
| Renderer 插件持久缓存 | [CherryPluginUiHostProvider.tsx](../../../../src/renderer/components/plugins/CherryPluginUiHostProvider.tsx) 读写 `CacheService` 中的 `plugin.ui_persist_cache`；[uiPluginRegistry.ts](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) 在收到 `plugin.storage_cleared` 时仅清理该全局键。 | 全局桶耦合所有插件；无按插件隔离的 `localStorage`；被捕获的 setter 缺少 `(generation, cacheEpoch)` 围栏。 |
| 插件事件 | [packages/plugin-sdk/src/shared/index.ts](../../../../packages/plugin-sdk/src/shared/index.ts)（`defineEvent`）注册不可伪造 token 但仅有编译期幽灵 payload 类型；[PluginRegistryService.ts](../../../../src/main/services/plugins/PluginRegistryService.ts) 直接广播原始 payload，无 schema 校验、序列化守卫或 envelope 元数据。 | 不可信或有缺陷的生产者可发出非法或不可克隆 payload；消费方无法区分 mutation、poll、manual 或未来 webhook 来源。 |
| GitHub 服务端适配器 | [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts) 私有实现了 `createManagedCacheNamespace`，并把 `__cache_epoch__` 存放在 `memoryCache` 中。 | 私有 epoch 哨兵占用普通 FIFO 槽位（容量淘汰会被误判为宿主清缓存），且将不同 namespace 拆分到两套 epoch 机制时会在 Clear Cache 后引发跨账号缓存泄漏。 |
| GitHub UI 界面 | [githubDataCache.ts](https://github.com/CherryHQ/cherry-studio/blob/3da48c81def5f6fc2f5a6c1c8a7eba3f81db7d3b/plugins/github/src/ui/githubDataCache.ts) 维护 8 个模块级 `createSwrCache` 实例（`authStatusCache`、`workspaceStatusCache`、`sessionPrListCache`、`prInboxCache`、`prDetailCache`、`prDiffCache`、`issueListCache`、`issueDetailCache`），由 5 个 UI slot 分别消费。 | 各 slot 自行管理 fetch/refresh 生命周期，缺少宿主统一托管的共享查询层与因果失效处理。 |

## Bounded context and domain model

目标架构将插件新鲜度与缓存拆分为五个显式限界上下文，由同一套因果一致性模型串联，并**直接复用宿主渲染进程已有的 `CacheService` 与 `swr` 运行时**，避免重复建设平行的前端状态订阅库：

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

### 核心领域实体与状态机

- **宿主屏障二元组 `(pluginId, generation, cacheEpoch)`**：由 `PluginRegistryService` 维护的两个独立单调递增整数。`generation` 在激活/禁用/卸载/清除数据时递增；`cacheEpoch` 在 `clearPluginCache`、`clearPluginData`、禁用和卸载时递增。二者严格存储在任何有界数据缓存之外。
- **服务端缓存命名空间（`PluginCacheNamespace<T>`）**：按 `(factory, name)` 单例化的聚合根，结合 L1 `memoryCache` 与可选的 L2 按插件独立 `persist-cache.json`。维护 `namespaceGeneration`、活跃 `FlightToken`、普通 `inFlight` 与强制刷新 `inFlightForce` 映射。
- **键级 UI 缓存条目**：单个逻辑 `(pluginId, key)` 条目。`useSharedCache` 将每个 `(pluginId, key)` 映射到现有宿主 `CacheService` 上的独立模板 key，并通过零副作用的 `useSharedCacheValue` 读取；`usePersistCache` 在 `cherry.plugin.ui_persist_meta.<hexPluginId>` 中维护按插件逻辑世代元信息，并将每个 `(pluginId, key)` 存入按世代轮转的独立 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`），通过 `window.api.cache` 按键同步。读取缺失键时仅在本地回退返回 `initialValue`，绝不修改或广播存储状态。
- **传输契约事件 Token（`PluginEventToken<TPayload>`）**：由 `defineEvents`（或旧版 `defineEvent`）生成的不可伪造冻结 token，将 `(pluginId, event, visibility)` 绑定到幂等同步 Standard Schema（`StandardSchemaV1<TPayload, TPayload>`）以及可选的 `PluginEventMeta`（`eventId`、`occurredAt`、`source`、`version`）。
- **宿主桥接插件查询（`usePluginQuery`）**。[渲染进程 Hook](../../../../src/renderer/hooks/plugins/pluginScope.ts) 使用[查询类型](../../../../src/renderer/types/pluginQuery.ts)。`CherryPluginUiHostProvider` 复用宿主的 **`swr`（`^2.3.6`，锁定 `2.3.8`）** 与 **按插件隔离的有界 `LRUCache` SWR `Cache` Provider**。SWR 负责共享 key 状态存储、`Cache` Provider 订阅分发、迟到**成功**响应的时间戳丢弃以及假值 `isLoading` 准确判断。由于 SWR 2.3.8 在拒绝 `catch` 分支不检查时间戳即提交 `finalState.error`，且其 focus/reconnect 重验证仅调用 `revalidators[key][0]`，因此由宿主封装层（`PluginQueryHostManager` / `useHostPluginQuery`）负责按 key 单调递增的 flight 序列号围栏（拦截迟到拒绝）、独立的多观察者 `poll`/`refreshOn`（`focus`/`visible`/`online`）调度及 fresh remount 轮询恢复、异步 fetcher 适配器内的同步抛错归一化、`(generation, cacheEpoch)` 屏障中止与缓存清空、`plugin.event → mutate(key)` 联动、`AbortSignal`/`force` 透传以及轮询 jitter + 有界指数退避。

### 因果一致性流向（Cache-First, Event-Second）

1. **写入 / 外部发现**：变更操作、手动刷新、轮询或未来 webhook 必须先更新或失效 Main 侧权威的 `ctx.cache` 命名空间。
2. **语义广播**：Main 在发送边界对事件 payload 做一次校验并广播领域事件（`plugin.event`）及 envelope 元数据。
3. **查询失效与合并读取**：各窗口的宿主 SWR 桥接层收到匹配事件后推进该 key 的 flight 序列号（围栏旧在途请求的迟到拒绝）并调用 SWR 的 `mutate(scopedKey)`，确保更早的在途请求无论是迟到成功还是迟到失败都绝不会覆盖事件后的新状态。

## Ownership and boundaries

| 事实或关注点 | 权威写入者 | 只读 / 受限消费方 | 明确非所有者 |
| --- | --- | --- | --- |
| 插件 `generation` 与 `cacheEpoch` | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts)（Main） | `ctx.cache`、[UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts)、渲染端缓存/查询桥接层 | 业务适配器（例如 `githubAdapter` 不得维护第二套 `__cache_epoch__`）、有界 LRU Map |
| 插件权威持久业务数据与密钥 | `ctx.storage` / `ctx.secrets`（SQLite，见 [插件持久化方案](2026-12-03-plugin-persistence.md)） | 服务端插件处理程序 | `ctx.cache`、`usePersistCache`、`useSharedCache` |
| 可重建的远端数据（GitHub 状态、PR、仓库列表） | Main `ctx.cache.namespace` | 渲染端 `usePluginQuery` 通过 RPC 获取投影 | 渲染端 `localStorage`（`usePersistCache`）、各 slot 本地 `useState` / 手写 `createSwrCache` |
| 跨窗口临时 UI 状态 | 宿主 [CacheService](../../../../src/renderer/data/CacheService.ts)（按 `(pluginId, key)` 独立模板 key + 带围栏 setter） | 通过 `useSharedCacheValue` 消费的 `useSharedCache` 调用方 | 整桶 `Record<string, unknown>` 覆盖写；挂载反写默认值的可写 hook；窗口级 Error Boundary 卸载清理 |
| 按插件持久化的 UI 偏好与草稿 | 按插件持久化逻辑世代元信息（`cherry.plugin.ui_persist_meta.<hexPluginId>`）+ 按世代轮转的单键 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`），复用带世代标签的 `window.api.cache` 键级同步与 `useSyncExternalStore` | `usePersistCache` 消费方 | 全局共享 `plugin.ui_persist_cache` 桶（`cs_cache_persist`）；按插件整桶快照覆写 `localStorage`；无版本跨窗口前缀扫删 |
| 事件 envelope 类型（`PluginEventSource`、`PluginEventMeta`） | `@cherrystudio/protocol`（零运行期共享契约） | `@cherrystudio/plugin-sdk`、`src/shared/ipc/schemas/plugin.ts` | 各包重复声明的联合类型 |
| 事件运行期校验与广播 | `PluginRegistryService.events.emit`（发送端单次校验）+ `PluginScopeProvider`（接收端校验） | 插件服务端发送方与渲染端订阅方 | `defineEvents.emit` 辅助函数（不得在宿主发送前重复预校验） |
| 渲染端查询缓存、轮询与事件刷新 | `CherryPluginUiHostProvider` 内的宿主 SWR 插件查询桥接（按插件 `LRUCache` SWR `Cache` + `PluginUiHostBridge`） | 四个 GitHub 会话 UI slot（`GitHubPrSidebarBadge`、`GitHubPrSummarySection`、`GitHubHeaderControl`、`GitHubPrRightPanel`）及第三方插件通过 `usePluginQuery` 消费（游标分页的 `GitHubPrInboxPage` 保留独立分页加载器并由带类型 `githubEvents` 驱动刷新） | `plugin-sdk` 内手写查询状态机；每个插件自行拼接 `SWRConfig` + `cacheEpoch` 样板；会话 slot 内直接 `fetch` / `setInterval` / `useState` |

上述归属与 [插件归属与生命周期](2026-12-16-plugin-ownership-and-lifecycle.md) 保持一致：`PluginManagerService` 拥有安装与启用策略，`PluginRegistryService` 拥有运行期激活与存储/缓存屏障，`UiPluginRegistry` 拥有窗口级投影与销毁。平台级一致性原语（`usePluginQuery`、`useSharedCache`、`usePersistCache`、`defineEvents`）由宿主统一承载稳定性，让插件开发者只关心业务逻辑；局部纯 UI 工具库（虚拟列表、图标等）继续由插件自行声明。

## Invariants

- **I1（单一宿主屏障）**：`PluginRegistryService` 为每个插件在任何数据缓存 Map 之外维护唯一单调的 `(generation, cacheEpoch)`；`memoryCache` 的容量淘汰绝不会改变 `cacheEpoch`，每次缓存写入、在途提交或 setter 调用在修改状态前都必须检查该屏障。
- **I2（命名空间单例与两层一致性）**：`ctx.cache.namespace(name)` 对同一 `(factory, name)` 返回唯一共享命名空间实例。在命名空间内，`set()` 必须同步更新或显式失效配对的 persist 条目，确保内存过期后绝不会复活磁盘旧值；`read()` 命中 persist 时回填内存；`clear()` 通过 `deletePrefix` 清除跨激活周期的全部命名空间前缀键。
- **I3（强制刷新主导且无惊群）**：服务端强制读取（`force: true`）会围栏更早的在途请求（`seq < forceSeq`），防止较慢的旧响应覆盖更新的数据；同时，同一 `(key, epoch, namespaceGeneration)` 上的并发强制读取会合并，避免击穿上游 API。
- **I4（精确磁盘配额与原子旧数据迁移）**：Main 侧 `persist-cache.json` 按最终落盘 JSON 文件的精确 UTF-8 字节长度（包含键名、语法字符与外层大括号）执行 `PLUGIN_PERSIST_CACHE_MAX_BYTES` 上限，使写端放行的任何文件在重启加载时都绝不会因超限被拒。Renderer 侧迁移旧 `plugin.ui_persist_cache` 仅在 `meta.e === 0 && !meta.r` 时执行，必须先逐键写入并确认全部缺失单键 `localStorage` 条目落盘成功（遇到 `QuotaExceededError` 时仅回滚本次新写入部分），并在清理墓碑或依赖防抖旧桶退场之前同步在 `localStorage` 写入 `meta.r = 1`。
- **I5（键级 UI 缓存隔离、逻辑世代围栏与只读挂载）**：`useSharedCache`（临时共享层，复用宿主 `CacheService` + `useSharedCacheValue`）在活跃窗口间实现内存态按单键并发收敛且不跨重启持久化；`usePersistCache`（持久层，基于按插件持久化 `logicEpoch` 元信息 + 按世代轮转的单键 `localStorage` 条目 + 带世代标签的 `window.api.cache` 同步）在内存态与重启后均按单键并发收敛，执行 JSON-safe 先落盘后改内存（write-through）契约，对已捕获的 setter 施加 `expectedEpoch` 围栏（另一窗口已推进 `logicEpoch` 时直接丢弃陈旧异步写入），并按清理 IPC 返回值与 `plugin.storage_cleared` 广播携带的 `(bootId, cacheEpoch)` 幂等推进 `logicEpoch`，确保迟到清理仅 GC `entryEpoch < currentEpoch` 的旧条目、绝不误删新世代写入。挂载任一消费方绝不写入或广播 `initialValue`，非法/不可传输值在修改本地状态前即同步拒绝，窗口级卸载清理绝不清空跨窗口状态。
- **I6（单次传输事件校验与跨桥克隆安全）**：事件 schema 为幂等同步传输契约（`StandardSchemaV1<TPayload, TPayload>`）。发送端在宿主边界校验一次，对 **schema 输出结果**执行符合 Electron IPC + `contextBridge` 无损传输子集（V8 `ValueSerializer` 子集）的 O(N) DAG 遍查校验（使用 `visiting` + `visited`，遍历 `Array`、普通对象、`Map`、`Set`，拒绝 `Function`、`Symbol`、`Promise`、`WeakMap`、`WeakSet`、`Blob`、`File`、`URL`、`Error`、循环引用及深度 > 32），并在拒绝异步 schema 前挂载 `.catch(() => {})`。接收端在调用订阅方前校验，且订阅方执行严格位于校验 `try/catch` 之外。
- **I7（宿主托管 SWR 查询一致性与有界回收）**：`usePluginQuery` 运行在宿主渲染进程的 `swr` 运行时及按插件 `LRUCache` 有界 `Cache` Provider 之上。订阅事件结合宿主单调 flight 序列号围栏触发 SWR `mutate(key)`，确保事件前发出的在途请求无论是迟到成功还是迟到失败都绝不覆盖事件后状态；宿主侧观察者 hook 保持各自 `poll`/`refreshOn` 策略独立并在 fresh remount 时恢复轮询；合法假值结果（`false`、`0`、`''`、`null`）绝不误判为初始加载；同步 fetcher 抛错在异步宿主 fetcher 适配器内干净归一化恢复；宿主 `(generation, cacheEpoch)` 屏障触发时立即中止活跃 `AbortController` 并清空该插件的 SWR 缓存。
- **I8（账号与跨插件隔离）**：任何插件不得读写、清理或发送属于其他插件命名空间、SWR 缓存或 token 的数据；多账号适配器（如 GitHub）在切换账号时必须在单一宿主屏障下失效或分区隔离内存与持久两层，确保账号 A 的数据绝不泄漏给账号 B。

## Lifecycle, failure, and recovery

| 触发条件 / 故障场景 | 必须保证的状态迁移与恢复行为 |
| --- | --- |
| **插件清除缓存（`plugin.clear_cache`）** | Main 递增 `cacheEpoch`，清空 `memoryCache`，删除 `{cacheDir}/persist-cache.json`，清理缓存目录，广播携带 `{ pluginId, scope: 'cache', cacheEpoch, bootId }` 的 `plugin.storage_cleared` 并在 IPC 返回值中返回 `{ bootId, cacheEpoch }`。Main 中源自旧 epoch 的在途 `ctx.cache` 读取完成时不得提交写入，且 Main 侧 `CacheService` 会在落库或向其他窗口中继前直接丢弃携带过期 `cacheEpoch` 的渲染端 `plugin.ui_shared_cache.*` 写入。每个窗口（及收到同一 `{ bootId, cacheEpoch }` 的设置页完成回调）按 `(pluginId, scope, bootId, cacheEpoch)` 对重复投递去重（同一清理的重复投递既不会误清其间新写入的 key，也不会第二次推进渲染端屏障；不同范围重叠的 `cache` 与 `data` 清理仍各自通知对应 scope 监听者）：首次投递时立即中止 `pluginId` 的活跃 `AbortController`，清空 `pluginId` 独立的 SWR `Cache`，清理临时共享键，围栏此前捕获的全部 setter（同时校验 `(generation, cacheEpoch)` 与 `expectedEpoch`），从 `CacheService` 内存中移除 `plugin.ui_persist_cache[pluginId]`、直接对磁盘上已落盘的 `cs_cache_persist` 做局部缩容重写（绝不顺带刷盘无关的 `CacheService` 待写数据，在 `localStorage` 可写时立即腾出空间并严格缩小体积）并移除任何旧版无后缀单插件整桶条目，再将 `(bootId, cacheEpoch)` 幂等应用到 `cherry.plugin.ui_persist_meta.<hexPluginId>`。一旦更新后的元信息（`logicEpoch = N+1`、`r: 1`、`b`、`c`）成功持久落盘，其他窗口中重复或迟到的处理发现 `(b, c)` 已应用时仅同步内存到 `N+1` 而不重复递增，GC 严格只删 `< logicEpoch` 的旧键、绝不触碰 `N+1` 新写入；若元信息无法落盘（`QuotaExceededError` 或 `SecurityError`），持久化世代无法推进，后续窗口在空间恢复后处理同一清理广播时仍可能推进世代并覆盖此前写入。 |
| **插件禁用 / 卸载 / 清除数据** | Main 关闭新调用准入，递增 `generation` 与 `cacheEpoch`，中止已追踪调用并广播状态/存储变更（存储清理事件携带 `bootId` 与 `cacheEpoch`）。Renderer `UiPluginRegistry` **先围栏 setter 再销毁激活 store**（防止 `onDispose` 重新写入缓存），中止该 `pluginId` 的全部活跃 SWR 请求，清空其 SWR 缓存，并按范围重置渲染端共享/持久状态（`clear_data` 与 `uninstall` 幂等推进持久化 `logicEpoch` 并 GC 旧持久条目；`disable` 清理临时共享与查询状态而不抹除持久用户数据）。 |
| **子窗口崩溃 / Error Boundary 卸载** | 仅销毁本窗口的本地订阅、定时器、`AbortController` 与本窗口 SWR Provider 状态。在其他窗口仍活跃期间，**绝不**广播清空跨窗口 `useSharedCache` 或 `usePersistCache` 状态。 |
| **多窗口并发写入不同 Key** | 窗口 A 写 `k1` 与窗口 B 写 `k2` 在收到对方 IPC 消息前同时发生。临时层 `useSharedCache` 在 `CacheService` 上寻址独立单键，在活跃窗口间实现内存态收敛（重启不保留）。持久层 `usePersistCache` 将每个 JSON-safe 键落盘到按世代轮转的独立 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`）并同步带世代标签的单键 IPC 通知，各窗口内存态与重启后持久态均收敛为 `{ k1, k2 }`，同时自动丢弃迟到的旧世代通知。 |
| **向 `useSharedCache` 或 `events.emit` 传入不可克隆值** | 在修改任何本地状态或调用 IPC **之前**同步抛出 `PluginError(INVALID_ARGUMENT, { outcome: 'not-dispatched' })`。已有 key 与后续合法写入不受影响。 |
| **Main 持久缓存文件损坏或超配额** | 若单次 `set` 会使精确序列化文件字节超过 `PLUGIN_PERSIST_CACHE_MAX_BYTES`，干净拒绝写入且不修改内存态或破坏磁盘文件。若启动时磁盘文件 JSON 损坏或超限，Main 记录告警，删除/忽略该可丢弃缓存文件并从空状态启动。 |
| **旧数据迁移期间 Renderer `localStorage` 触发 `QuotaExceededError`** | 任一单键 `setItem` 失败时仅回滚本次迁移新写入的键（不触碰已存在的单键条目）并返回 `false`；迁移中止且不设置 `meta.r = 1`、不删除 `plugin.ui_persist_cache[pluginId]`。即便用户在重启前又成功写入了某个较小的键，后续加载仍会合并尚未存在于 `e0` 单键存储中的其余旧键（新单键值与先落盘墓碑优先），并在全部缺失旧键落盘后同步写入 `meta.r = 1`（或在显式清理时推进 `meta.e` 并同步置 `meta.r = 1`），彻底脱钩 `CacheService` 350ms 防抖落盘窗口。 |
| **查询在途期间事件到达（迟到成功或迟到失败）** | 宿主 SWR 桥接层对匹配的已订阅 key 发起 `mutate(scopedKey)`，启动带有更高宿主 `flightSeq` 的新一轮重验证。旧在途请求若迟到成功，由 SWR 通过 `FETCH[key][1] !== startAt` 丢弃；若旧请求迟到**失败**，宿主 fetcher 适配器在进入 SWR `catch` 分支前通过 `isLatestFlight(key, flightSeq)` 抑制该陈旧拒绝，防止旧错误覆盖新成功结果。 |
| **Query `fetcher` 同步抛错** | 在异步宿主 fetcher 适配器内捕获；干净转为 SWR 错误状态并触发宿主管理的有界指数退避，不会锁死该 key。 |
| **Clear Cache 后切换 GitHub 账号** | 由于 `githubAdapter` 统一使用 `ctx.cache`（不再维护独立 `__cache_epoch__`），且将账号身份绑定到缓存键或调用统一的 `ctx.cache.invalidateAll()`，清缓存后在账号 A 下重新预热绝不会擦除身份历史或把账号 A 的仓库/PR 缓存泄漏给账号 B。 |

## Falsifiable assumptions and revisit conditions

| 编号 | 假设 | 证伪指标 / 测试 | 回访触发条件 |
| --- | --- | --- | --- |
| A1 | 在 `CacheService`（用于 `useSharedCache`）与 `window.api.cache`（用于 `usePersistCache`）上采用键级 IPC 同步，对 UI 状态（标签页、选中态、筛选器）带来的 IPC 开销可忽略不计。 | 在多窗口 GitHub 评审活跃场景下测量 IPC 消息速率（稳态 `< 20 msg/s`）并验证零整桶序列化。 | 若有插件将 `useSharedCache` 用于高频状态（如光标/滚动流），则补充单键合并节流，或要求高频遥测留在窗口本地状态。 |
| A2 | 要求事件使用幂等传输 schema（`StandardSchemaV1<TPayload, TPayload>`）可覆盖全部语义插件事件，无需非对称的 `Input -> Output` 传输变换。 | 在实现阶段审计内置插件（`github`、`vcs`）及 SDK 事件测试。 | 若某具体插件确需有损或非对称传输解码，则显式引入 `{ encode, decode }` codec schema，而不是把同一变换执行两遍。 |
| A3 | 宿主桥接的 `swr` 轮询结合页面隐藏暂停（`refreshWhenHidden: false`）、jitter、指数退避与 Main `ctx.cache` single-flight，可在多窗口打开时控制住 GitHub API 限流消耗。 | 在单元测试与渲染测试中验证 2+ 已挂载 slot 的请求合并与限流退避行为；观测双窗口开启时的稳态 GitHub API 每分钟调用量。 | 若多窗口部署仍放大上游流量超过可接受的 GitHub 限流预算，则在保持 `usePluginQuery` API 不变的前提下将轮询升级为 Main 进程 watch lease。 |
| A4 | 为 `persist-cache.json` 核算精确序列化 JSON 字节数在典型插件可丢弃缓存规模下足够快（单次写入 `< 5 ms`）。 | 用 500–4,096 个 key 基准对比增量键+条目字节记账与 `Buffer.byteLength(JSON.stringify(bucket), 'utf8')`。 | 若大缓存引起主线程同步卡顿，则将 persist 落盘改为防抖异步原子写或按 namespace 分文件。 |

## Alternatives considered

- **在 SDK 中从零手写自定义 `QueryCoordinator` 状态机（`#30189` 原型）**：不采用。相当于重造了一遍 SWR，在宿主已有 `useDataApi`（`swr`）旁引入第二套平行维护的前端查询缓存库，且已直接暴露 5 个 blocking 并发/生命周期缺陷（在途事件丢失、后渲染覆盖共享选项、fresh remount 停轮询、同步抛错锁死、无界内存驻留）。
- **SDK 不提供 `usePluginQuery`，要求每个插件自行编写 `swr` + `cacheEpoch` + `usePluginEvent → mutate` 样板**：不采用。会把平台级缓存一致性与生命周期复杂度转嫁给插件开发者，在各插件间制造重复样板，且宿主无法保证 Clear Cache / 禁用时必清全部插件查询缓存。通过宿主桥接提供干净的 `usePluginQuery` API，才能让开发者只关心业务逻辑、由平台统一扛住稳定性与底层引擎演进。
- **基于可写 `useSharedCache` 整桶同步 `Record<string, unknown>`（`#30181` 原型）**：不采用。已证实会导致跨窗口并发丢键、挂载时 `{}` 默认写覆盖别窗数据，以及单键不可克隆值毒化全部无关 key。复用 `CacheService` 键级模板 key + 只读 `useSharedCacheValue` 无需新建状态库即可彻底解决三类问题。
- **在 `memoryCache` 内存放带内 `__plugin_cache_epoch__` 哨兵（`#30183` 原型）**：不采用。普通 FIFO/LRU 容量淘汰会驱逐哨兵并误触发全局清理，且与 `githubAdapter` 双轨 epoch 叠加会造成跨账号缓存泄漏。
- **使用非对称 `StandardSchemaV1<unknown, TPayload>` 在三端（辅助函数 + Main + Renderer）重复校验事件（`#30184` 原型）**：不采用。多遍校验会使变换型 schema 叠加变形（`x => x + 1` 变成 `x + 3`），造成编译期输入/输出类型错位，且在 schema 前而非输出后检查可序列化性。
- **基于 tag 的缓存失效注册表**：不采用。机械式 tag 注册表会耦合无关界面并随资源图演进而漂移；语义领域事件配合显式订阅规则更清晰，并天然兼容未来 webhook。
- **将远端 API 缓存存进 `ctx.storage`（SQLite）或 `usePersistCache`**：不采用。远端 GitHub/API 响应可重建，应放进带 TTL 与 single-flight 语义的可丢弃 `ctx.cache`，保持持久存储与 `localStorage` 精简干净。

## Decision

基于本 Spec 分为六个职责单一、可独立验证的堆叠层落地：

### 1. 宿主屏障与协议基础层
- 在 `@cherrystudio/protocol` 中新增 `PluginEventSource` 与 `PluginEventMeta`，由 `@cherrystudio/plugin-sdk` 与 `src/shared/ipc/schemas/plugin.ts` 统一复用。
- 在 `PluginRegistryService` 的 `PluginRecord` 上新增单调 `cacheEpoch: number` 并为进程生成一次性 `bootId: string`，在 `PluginStorageClearedEvent` 及 `plugin.clear_cache` / `plugin.clear_data` / `plugin.uninstall` 返回值中透传 `cacheEpoch` 与 `bootId`，并在 `UiPluginRegistry` 中镜像 `(generation, cacheEpoch)` 与屏障订阅钩子。

### 2. 键级插件 UI 共享缓存（复用 `CacheService`）与按插件隔离持久缓存
- 通过 `BoundPluginScope` 暴露 `useSharedCache<T>(key, initialValue)`，底层复用宿主 `CacheService` 的键级模板 key（`plugin.ui_shared_cache.<encodedPluginAndKey>`），通过零副作用的 `useSharedCacheValue` 读取（挂载绝不写入 `initialValue`），并附带提交前 Electron IPC 可传输性校验（拒绝 `Blob`、`File`、`URL`、`Error`、函数等）、`(generation, cacheEpoch)` setter 围栏，以及与窗口级 React 卸载清理隔离。
- 用按插件独立的 `{cacheDir}/persist-cache.json` 取代 Main 全局 `plugin.persist_cache`，采用精确序列化 UTF-8 字节记账执行 `PLUGIN_PERSIST_CACHE_MAX_BYTES` 安全上限。
- 用按插件持久化逻辑世代元信息（`cherry.plugin.ui_persist_meta.<hexPluginId>`，保存 `{ e, r?, b?, c? }`）加按世代轮转的单键 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<e>.<hexKey>`）取代 Renderer 全局 `plugin.ui_persist_cache`，内存使用 `Map`（免疫 `__proto__`）、JSON-safe 先落盘后改内存（write-through）提交并带 `expectedEpoch` 围栏（另一窗口已推进 `logicEpoch` 时直接丢弃旧异步写入而不采纳新世代）、带世代标签的 `window.api.cache` 键级同步与 `useSyncExternalStore`、幂等清理推进世代（无 token 清理保留原有 `(b, c)`、写元信息前同步刷盘移除旧桶且仅 GC `< currentEpoch` 旧条目），以及写后验证并同步写 `meta.r = 1`（失败回滚）的原子迁移。

### 3. 统一服务端缓存原语（`ctx.cache`）
- 在 `ServerPluginContext` 提供 `ctx.cache: PluginCacheFactory`，由 `createPluginCache({ memoryCache, persistCache, getEpoch, isActive })` 实现：
  - 按 `name` 单例化的命名空间注册表（重复调用 `namespace(name)` 共享 `inFlight`、`inFlightForce`、`activeFlights` 与 `namespaceGeneration`）。
  - 带外宿主 `cacheEpoch` 围栏（彻底移除带内哨兵键）。
  - L1/L2 两层一致操作（`set` 同步更新或失效 persist；`read` 命中 persist 后回填 memory；`clear` 通过 `deletePrefix` 跨激活周期清理）。
  - 普通读与并发强制读的 single-flight 合并，以及 `force` 序列号对更早请求的覆盖主导。

### 4. Schema 驱动的语义事件（`defineEvents`）
- 新增 `defineEvents(pluginId, definitions)` 并为 `defineEvent` 提供可选 `schema`，采用幂等同步传输 schema（`StandardSchemaV1<TPayload, TPayload>`），保持旧版 `defineEvent<TPayload>` 与字符串事件重载类型兼容（避免 `NoInfer` 破坏字符串事件推断或声明运行期不存在的必填幽灵字段）。
- 在 `PluginRegistryService.events.emit` 执行单次发送校验（显式 `scope` 缺省时正确回退 `options.scope`），对 schema 输出执行 O(N) structured-clone 校验（覆盖 `Map`/`Set`/DAG 并兜底异步 schema 拒绝），在 Renderer 接收端做一次校验并将订阅方调用置于校验 `try/catch` 之外。

### 5. 宿主桥接的 Renderer 插件查询（基于宿主 `swr` 的 `usePluginQuery`）
- 将 `usePluginQuery<T>(options)` 和 `PluginUiHostBridge` 留在渲染进程内部，SDK 无需依赖宿主查询引擎。
- 在 `src/renderer/` 基于宿主已有的 **`swr`（`^2.3.6`，锁定 `2.3.8`）** + 按插件隔离的 **`LRUCache` SWR `Cache` Provider** 实现桥接：
  - 由 SWR 负责共享 key 状态存储、`Cache` Provider 订阅分发、`mutate(key)` 期间迟到成功响应的时间戳丢弃，以及假值 `isLoading` 判断。
  - 由于 SWR 2.3.8 不在其 `catch` 分支围栏迟到拒绝，且原生 focus/reconnect 重验证仅路由到 `revalidators[key][0]`，宿主桥接层显式关闭 SWR 原生 focus/reconnect/interval 钩子并由自身负责：按 key 单调递增的 flight 序列号围栏（抑制被替代请求的迟到拒绝）；独立的多观察者 `poll`/`refreshOn`（`focus`/`visible`/`online`）调度、fresh remount 轮询恢复、jitter、有界指数错误退避与终态停轮询；异步 fetcher 适配器内的同步抛错归一化；`(generation, cacheEpoch)` 屏障中止 + 按插件 SWR 缓存清空；`events` 订阅 → 合并后的 `mutate(key)`（含部分订阅失败回滚）；以及按 key 的 `AbortController` + `{ signal, force }` 透传（支持手动 `refresh({ force })` 与卸载取消）。
- 在实现落地时同步更新 [docs/dev/references/plugin/README.md](../../../../docs/dev/references/plugin/README.md)，明确区分插件自有的局部 UI 库（虚拟列表、图标等）与宿主统一提供的平台一致性原语（`usePluginQuery`、缓存、事件）。

### 6. GitHub 插件迁移与第三方约束落实
- 移除 `githubAdapter` 私有 `__cache_epoch__` 与 `createManagedCacheNamespace`；将全部 GitHub 服务端缓存命名空间迁至 `ctx.cache.namespace(...)` 并统一账号隔离。
- 将 GitHub 四个会话 UI 插槽（sidebar badge、summary、header、右面板）迁移到共享 `usePluginQuery` hook（确保每条 RPC 路径包括 workspace PR 详情都透传 `signal` 与 `force`），同时让 `GitHubPrInboxPage` 订阅带类型 `githubEvents` 完成跨插槽游标分页重校验，移除按 slot 重复的 fetch/state/timer。
- 在插件宿主运行期集中强制第三方约束（能力隔离、schema/克隆校验、精确磁盘配额、按插件有界 SWR 缓存容量、屏障围栏、禁用/清理/卸载回收），并完善 `plugin-cli` / manifest 构建期校验文档。

## Compatibility and migration

- **旧 Renderer `plugin.ui_persist_cache` 迁移**：首次访问 `pluginId` 时，先加载 `cherry.plugin.ui_persist_meta.<hexPluginId>`（默认 `{ e: 0 }`）以及已存在的 `e<e>` 单键条目；之后仅在 `e === 0 && !r` 且 `plugin.ui_persist_cache[pluginId]`（或更早的无版本/单插件整桶 `localStorage` 条目）仍存在时，合并尚未出现在 `e0` 单键存储中的键（确保较新的单键写入与先落盘墓碑始终优先），逐键写入并验证全部缺失 `e0` 条目落盘成功（遇到 `QuotaExceededError` 时仅回滚本次新写入部分），并在清理墓碑或退场旧桶**之前**同步持久化 `meta.r = 1`。遇到 `QuotaExceededError` 或存储受阻时保持 `meta.r` 未置位并完整保留旧桶，使重启前发生的较小单键写入绝不会阻塞释放空间后其余旧键的恢复。显式清理插件时，在持久化更新 `meta` **之前**从 `CacheService` 内存中移除 `plugin.ui_persist_cache[pluginId]`、直接对磁盘上已落盘的 `cs_cache_persist` JSON 做局部缩容重写（绝不顺带刷盘无关的 `CacheService` 待写数据），并移除任何旧版无后缀单插件整桶条目（`cherry.plugin.ui_persist_cache.<hexPluginId>`）。当 `localStorage` 可写但满配额（`QuotaExceededError`）时，移除这些旧存储严格缩小磁盘占用，使两类旧格式即便在 `meta` 仍装不下的情况下（例如极小旧条目释放的字节数少于元信息键名与 JSON）也不会在重启后复活；同时显式清理回收该插件可释放的隔离条目、清空内存态并记录告警，而不宣称元信息持久落盘或跨窗口世代推进已成功。当 `localStorage` 本身不可用或受阻（`SecurityError`）时，任何磁盘持久化修改（`cs_cache_persist` 缩容、单桶移除或 `meta` 写入）均不可行；显式清理记录告警并尽力清空内存态（不错误采纳未落盘的元信息），接受磁盘旧条目在存储恢复可写前无法退场。
- **取代 `2026-12-25-plugin-cache-events-query.md`**：早期架构记录 [2026-12-25-plugin-cache-events-query.md](../../archived/architecture/2026-12-25-plugin-cache-events-query.md) 已以 `superseded` 归档至 `.agents/notes/archived/architecture/` 并在 `.agents/notes/archived/manifest.json` 写入 SHA-256 封签，仅保留本记录作为唯一生效架构契约。
- **旧 Main `plugin.persist_cache` 退场**：Main 持久缓存条目均为可丢弃缓存；移除全局 `plugin.persist_cache` schema 键后，首次读取平滑冷启动重建到按插件 `persist-cache.json`，不造成任何持久业务数据丢失。
- **旧 `defineEvent` 与字符串事件兼容**：既有 `defineEvent<TPayload>(pluginId, name)` 与字符串形式的 `usePluginEvent('event', handler)` 保持源码与运行期兼容；当 token 注册了 schema 时自动启用运行期校验。
- **GitHub slot 渐进迁移**：先落宿主与 SDK 平台层（第 1–5 层），再切换全部五个 GitHub slot，保证栈中每一层的适配器与 UI 测试均可独立通过。

## Consequences

- **多窗口开启放大限流消耗**：已通过分资源轮询分级、jitter、指数错误退避、`refreshWhenHidden: false`、终态停轮询及 Main `ctx.cache` single-flight 合并缓解；若 A3 被证伪，仍可在 `usePluginQuery` 背后平滑升级为 Main watch lease。
- **键级共享缓存的 key 基数增长**：宿主桥接层通过 `PLUGIN_UI_SHARED_CACHE_MAX_KEYS`（`256`）按插件限制键数，并限定 `useSharedCache` 仅用于轻量 UI 状态。
- **SWR `AbortSignal`、`force` 与迟到拒绝协同**：`PluginQueryHostManager` 独立维护每次请求的 `AbortController` 生命周期、强制刷新标记与按 key 单调递增的 flight 序列号，在卸载、手动刷新与屏障重置时干净回收 controller 并围栏迟到拒绝。
- **堆叠重构协同**：平台层（第 1–5 层）与 GitHub 插件迁移（第 6 层）均以可独立变绿的堆叠 PR 交付，并配有故障注入测试。

## Verification

- AC1 — 已由 `src/main/services/plugins/__tests__/PluginRegistryService.test.ts`、`src/main/features/plugins/__tests__/PluginManagerService.test.ts`、`src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx` 与 `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx` 验证（有界缓存 Map 之外的单调 `(generation, cacheEpoch)` 屏障、`plugin.storage_cleared` 透传 `(bootId, cacheEpoch)`，以及 Clear Cache、禁用与卸载下的围栏）。
- AC2 — 已由 `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`（18 个用例）、`src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx`（先广播后解析 IPC 的设置页 + `CherryPluginUiHostProvider` 端到端令牌去重）、`src/main/services/plugins/__tests__/PluginRegistryService.test.ts`（41 个用例，含 Main 侧 `CacheService` 共享缓存 `cacheEpoch` 写入围栏）与 `src/main/services/plugins/__tests__/pluginPersistCache.test.ts` 验证（复用宿主 `CacheService` 且带 Main 侧 `cacheEpoch` 校验的临时共享层 `useSharedCache` 键级收敛与只读默认挂载、按插件持久化 `logicEpoch` 元信息 + 按世代轮转单键 `localStorage` 多窗口并发与重启持久化收敛、按 scope 区分重叠 `cache`/`data` 清理并对同范围重复投递去重、`expectedEpoch` 围栏旧异步 setter、直接局部缩容磁盘 `cs_cache_persist` 并移除无后缀单桶条目为元信息预留配额且不刷盘无关待写、`SecurityError` 阻塞存储告警且不虚报世代推进、JSON-safe 先落盘后改内存提交与墓碑配额重试、同步写 `meta.r = 1` 解耦 `CacheService` 防抖旧桶、提交前拒绝 `Blob`/`File`/`URL`/`Error`/`Date`、`__proto__` 安全存储、Main `persist-cache.json` 精确 UTF-8 字节上限、`QuotaExceededError` 下自动回滚并保留旧数据的先写后删迁移，以及中间写入新单键后重启仍恢复其余未迁移旧键）。
- AC3 — 已由 `packages/plugin-sdk/tests/unit/cache.test.ts` 验证（命名空间单例、L1/L2 一致性、跨激活 `deletePrefix` 含 `invalidateAll({ persist: false })` 后仍保留的外缀 `persistKey` 别名清理、single-flight 合并、强制刷新主导与 FIFO/LRU 容量淘汰免疫）。
- AC4 — 已由 `packages/protocol/tests/boundary/dependencies.test.ts`、`packages/plugin-sdk/tests/unit/events.test.ts` 与 `packages/plugin-sdk/tests/unit/sdk.test.ts` 验证（`@cherrystudio/protocol` 共享 `PluginEventMeta`/`PluginEventSource`、发送/接收单次校验并隔离订阅方抛错、O(N) 输出后 Electron V8 IPC 校验拒绝 `Proxy`/`Blob`/`File`/`URL`/`Error`、旧字符串/无 schema 类型兼容）。
- AC5 — 已由 `src/renderer/components/plugins/__tests__/PluginQuery.test.tsx`（18 个真实宿主 `CherryPluginUiHostProvider` + 关闭原生 focus/reconnect 扫描的 `swr` + 按插件 `LRUCache` 用例）验证（通过宿主 flight 序列号围栏同时保证在途请求的迟到成功与迟到拒绝因果顺序、按 `(swrKey, registration)` 冻结非活跃谓词防止切换 key 污染、普通事件驱逐非活跃 key 后有界保留 `force: true` 规则且按插件有界化 `pendingForceKeys`、调用非活跃 `match` 前先做 token schema 校验、在 SWR 宏任务 `FETCH[key]` 清理窗口内对在途与刚落盘请求的有界恢复、动态事件订阅与谓词更新对账、宿主侧独立多观察者 `poll`/`refreshOn`、fresh remount 轮询恢复、假值结果、同步抛错恢复、`AbortSignal`/`force` 透传与屏障中止）。
- AC6 — 已由 `plugins/github/src/server/__tests__/githubAdapter.test.ts`（93 个用例，覆盖 Clear Cache -> 账号 A -> 账号 B 切换零泄漏、`github.auth.changed` 发射、`invalidateCaches()` 不破坏已观测账号身份、持久化仓库列表仅在刷新提交时清除 `stale` 标记及认证状态并发去重）、`src/renderer/components/plugins/__tests__/PluginQuery.test.tsx`（真实宿主 SWR + 强制/谓词事件规则与屏障重置）与 [原内置 GitHub 测试](https://github.com/CherryHQ/cherry-studio/tree/dce0c7e904feea3a3b9ed938a31139f21df83c74/plugins/github/src/ui/__tests__)（65 个用例，覆盖共享 `usePluginQuery` 投影、活跃与非活跃 `vcsTargetBranchChangedEvent` 强制刷新并返回最新目标分支、跨 worktree 同一远端 PR 刷新且忽略无关仓库与非 GitHub 仓库的收件箱事件、含仓库坐标的 workspace detail key、按每条草稿/确认所属 host 精确过滤 `github.auth.changed` 以保留其他 host 未发草稿、温挂载保留 `prDefaultDraft`、workspace `pr.detail` 的 `signal`+`force` 透传及 Inbox 的 `githubEvents` 多页与序号围栏详情重校验、并在 `github.auth.changed` 确认换号时彻底围栏旧账号防止 KeepAlive `Activity` 重进 tab 复活）验证。
- AC7 — 已由 `packages/plugin-sdk/tests/boundary/dependencies.test.ts`、`plugins/github/src/server/__tests__/moduleBoundaries.test.ts`、`src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx`、`packages/plugin-cli/tests/vite.test.ts` 与 `pnpm docs:check` 验证（同步更新 `docs/dev/references/plugin/README.{md,zh.md}` 的 `INV-PLUGIN-07`–`INV-PLUGIN-09` 并归档旧记录 `2026-12-25-plugin-cache-events-query`）。

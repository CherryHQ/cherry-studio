# Agent Note: 插件缓存一致性、类型安全事件与查询刷新架构

Status: implemented

[English](2026-12-26-plugin-cache-consistency-model.md) | 中文

本文约定宿主生命周期屏障、按键隔离的 UI 存储和类型安全事件。[服务端查询契约](2026-12-30-github-server-queries.md)取代原渲染进程查询桥和服务端异步缓存加载器，Git 与 GitHub 继续遵守这些宿主约束。

## Problem

两个窗口可能同时修改同一个插件的不同键。整桶写入会覆盖另一方的编辑。已经停用的插件也可能在异步任务结束时把用户刚清掉的条目写回来。即使所有值都被淘汰，宿主仍需识别当前激活代次和最近一次清理。

## Current behavior and evidence

最初的[基线](https://github.com/CherryHQ/cherry-studio/tree/3da48c81def5)采用进程内缓存和共享整桶写入，缺少事件载荷校验。现在[注册服务](../../../../src/main/services/plugins/PluginRegistryService.ts)独立于缓存值记录清理代次，[渲染进程桥接](../../../../src/renderer/components/plugins/CherryPluginUiHostProvider.tsx)按键同步界面状态。插槽、独立页和工具共用服务端查询客户端，所有窗口关闭后仍可调用工具。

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

### 核心领域实体与状态机

- **宿主屏障二元组 `(pluginId, generation, cacheEpoch)`**：由 `PluginRegistryService` 维护的两个独立单调递增整数。`generation` 在激活/禁用/卸载/清除数据时递增；`cacheEpoch` 在 `clearPluginCache`、`clearPluginData`、禁用和卸载时递增。二者严格存储在任何有界数据缓存之外。
- **快照句柄。** 记录获取时的清理代次。清理后旧句柄无法再读写，新句柄访问当前命名空间。
- **键级 UI 缓存条目**：单个逻辑 `(pluginId, key)` 条目。`useSharedCache` 将每个 `(pluginId, key)` 映射到现有宿主 `CacheService` 上的独立模板 key，并通过零副作用的 `useSharedCacheValue` 读取；`usePersistCache` 在 `cherry.plugin.ui_persist_meta.<hexPluginId>` 中维护按插件逻辑世代元信息，并将每个 `(pluginId, key)` 存入按世代轮转的独立 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`），通过 `window.api.cache` 按键同步。读取缺失键时仅在本地回退返回 `initialValue`，绝不修改或广播存储状态。
- **传输契约事件 Token（`PluginEventToken<TPayload>`）**：由 `defineEvents`（或旧版 `defineEvent`）生成的不可伪造冻结 token，将 `(pluginId, event, visibility)` 绑定到幂等同步 Standard Schema（`StandardSchemaV1<TPayload, TPayload>`）以及可选的 `PluginEventMeta`（`eventId`、`occurredAt`、`source`、`version`）。

### 写入与通知顺序

服务端先让受影响的读取失效。Git 再发布工作区变化，原生控件据此读取当前状态。GitHub 在订阅结果变化时通知视图。独立页等审批或命令结束后重新校验访问权并刷新，视图保留编辑内容。

## Ownership and boundaries

| 事实或关注点 | 权威写入者 | 只读 / 受限消费方 | 明确非所有者 |
| --- | --- | --- | --- |
| 激活代次和清理代次 | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) | [UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts)、命名空间句柄和 UI 写入函数 | 可能被淘汰的条目或插件单独维护的计数器 |
| 插件权威持久业务数据与密钥 | `ctx.storage` / `ctx.secrets`（SQLite，见 [插件持久化方案](2026-12-03-plugin-persistence.md)） | 服务端插件处理程序 | `ctx.cache`、`usePersistCache`、`useSharedCache` |
| Git 或 GitHub 的实时结果 | 服务端 `ctx.query` | 经过授权的 RPC、页面、插槽和工具调用 | 渲染进程的第二份查询缓存 |
| 跨窗口临时 UI 状态 | 宿主 [CacheService](../../../../src/renderer/data/CacheService.ts)（按 `(pluginId, key)` 独立模板 key + 带围栏 setter） | 通过 `useSharedCacheValue` 消费的 `useSharedCache` 调用方 | 整桶 `Record<string, unknown>` 覆盖写；挂载反写默认值的可写 hook；窗口级 Error Boundary 卸载清理 |
| 按插件持久化的 UI 偏好与草稿 | 按插件持久化逻辑世代元信息（`cherry.plugin.ui_persist_meta.<hexPluginId>`）+ 按世代轮转的单键 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`），复用带世代标签的 `window.api.cache` 键级同步与 `useSyncExternalStore` | `usePersistCache` 消费方 | 全局共享 `plugin.ui_persist_cache` 桶（`cs_cache_persist`）；按插件整桶快照覆写 `localStorage`；无版本跨窗口前缀扫删 |
| 事件 envelope 类型（`PluginEventSource`、`PluginEventMeta`） | `@cherrystudio/protocol`（零运行期共享契约） | `@cherrystudio/plugin-sdk`、`src/shared/ipc/schemas/plugin.ts` | 各包重复声明的联合类型 |
| 事件运行期校验与广播 | `PluginRegistryService.events.emit`（发送端单次校验）+ `PluginScopeProvider`（接收端校验） | 插件服务端发送方与渲染端订阅方 | `defineEvents.emit` 辅助函数（不得在宿主发送前重复预校验） |

[生命周期契约](2026-12-16-plugin-ownership-and-lifecycle.md)将安装策略交给 `PluginManagerService`，将激活和屏障交给 `PluginRegistryService`，将窗口内的释放交给 `UiPluginRegistry`。

## Invariants

- **I1.** 只有宿主推进 `generation` 和 `cacheEpoch`。容量淘汰不会影响这两个计数器。
- **I2.** 每份服务端快照只归内存或磁盘一方管理。替换失败后不能再次读出旧值。
- **I3.** 查询失效时，服务端在通知读者前就阻止过期响应生效。刷新查询不能重放写入。
- **I4（精确磁盘配额与原子旧数据迁移）**：Main 侧 `persist-cache.json` 按最终落盘 JSON 文件的精确 UTF-8 字节长度（包含键名、语法字符与外层大括号）执行 `PLUGIN_PERSIST_CACHE_MAX_BYTES` 上限，使写端放行的任何文件在重启加载时都绝不会因超限被拒。Renderer 侧迁移旧 `plugin.ui_persist_cache` 仅在 `meta.e === 0 && !meta.r` 时执行，必须先逐键写入并确认全部缺失单键 `localStorage` 条目落盘成功（遇到 `QuotaExceededError` 时仅回滚本次新写入部分），并在清理墓碑或依赖防抖旧桶退场之前同步在 `localStorage` 写入 `meta.r = 1`。
- **I5（键级 UI 缓存隔离、逻辑世代围栏与只读挂载）**：`useSharedCache`（临时共享层，复用宿主 `CacheService` + `useSharedCacheValue`）在活跃窗口间实现内存态按单键并发收敛且不跨重启持久化；`usePersistCache`（持久层，基于按插件持久化 `logicEpoch` 元信息 + 按世代轮转的单键 `localStorage` 条目 + 带世代标签的 `window.api.cache` 同步）在内存态与重启后均按单键并发收敛，执行 JSON-safe 先落盘后改内存（write-through）契约，对已捕获的 setter 施加 `expectedEpoch` 围栏（另一窗口已推进 `logicEpoch` 时直接丢弃陈旧异步写入），并按清理 IPC 返回值与 `plugin.storage_cleared` 广播携带的 `(bootId, cacheEpoch)` 幂等推进 `logicEpoch`，确保迟到清理仅 GC `entryEpoch < currentEpoch` 的旧条目、绝不误删新世代写入。挂载任一消费方绝不写入或广播 `initialValue`，非法/不可传输值在修改本地状态前即同步拒绝，窗口级卸载清理绝不清空跨窗口状态。
- **I6（单次传输事件校验与跨桥克隆安全）**：事件 schema 为幂等同步传输契约（`StandardSchemaV1<TPayload, TPayload>`）。发送端在宿主边界校验一次，对 **schema 输出结果**执行符合 Electron IPC + `contextBridge` 无损传输子集（V8 `ValueSerializer` 子集）的 O(N) DAG 遍查校验（使用 `visiting` + `visited`，遍历 `Array`、普通对象、`Map`、`Set`，拒绝 `Function`、`Symbol`、`Promise`、`WeakMap`、`WeakSet`、`Blob`、`File`、`URL`、`Error`、循环引用及深度 > 32），并在拒绝异步 schema 前挂载 `.catch(() => {})`。接收端在调用订阅方前校验，且订阅方执行严格位于校验 `try/catch` 之外。
- **I7.** 窗口持有自己的订阅和草稿。关闭一个窗口不会终止其他窗口仍在使用的读取。
- **I8.** 不同激活实例隔离查询客户端和键值存储范围。多账号插件在复用结果和显示已保存的预览前核对当前身份。

## Lifecycle, failure, and recovery

| 触发条件 / 故障场景 | 必须保证的状态迁移与恢复行为 |
| --- | --- |
| **插件清除缓存（`plugin.clear_cache`）** | Main 递增 `cacheEpoch`，清空内存条目并重置查询，删除 `{cacheDir}/persist-cache.json`，清理缓存目录，广播携带 `{ pluginId, scope: 'cache', cacheEpoch, bootId }` 的 `plugin.storage_cleared` 并在 IPC 返回值中返回 `{ bootId, cacheEpoch }`。旧句柄无法再写入，且 Main 侧 `CacheService` 会在落库或向其他窗口中继前直接丢弃携带过期 `cacheEpoch` 的渲染端 `plugin.ui_shared_cache.*` 写入。每个窗口（及收到同一 `{ bootId, cacheEpoch }` 的设置页完成回调）按 `(pluginId, scope, bootId, cacheEpoch)` 对重复投递去重（同一清理的重复投递既不会误清其间新写入的 key，也不会第二次推进渲染端屏障；不同范围重叠的 `cache` 与 `data` 清理仍各自通知对应 scope 监听者）：首次投递时释放过期的视图订阅，清理临时共享键，围栏此前捕获的全部 setter（同时校验 `(generation, cacheEpoch)` 与 `expectedEpoch`），从 `CacheService` 内存中移除 `plugin.ui_persist_cache[pluginId]`、直接对磁盘上已落盘的 `cs_cache_persist` 做局部缩容重写（绝不顺带刷盘无关的 `CacheService` 待写数据，在 `localStorage` 可写时立即腾出空间并严格缩小体积）并移除任何旧版无后缀单插件整桶条目，再将 `(bootId, cacheEpoch)` 幂等应用到 `cherry.plugin.ui_persist_meta.<hexPluginId>`。一旦更新后的元信息（`logicEpoch = N+1`、`r: 1`、`b`、`c`）成功持久落盘，其他窗口中重复或迟到的处理发现 `(b, c)` 已应用时仅同步内存到 `N+1` 而不重复递增，GC 严格只删 `< logicEpoch` 的旧键、绝不触碰 `N+1` 新写入；若元信息无法落盘（`QuotaExceededError` 或 `SecurityError`），持久化世代无法推进，后续窗口在空间恢复后处理同一清理广播时仍可能推进世代并覆盖此前写入。 |
| 停用、卸载或清除数据 | 主进程停止接受调用，推进屏障，释放查询客户端和私有内存。渲染进程先阻止旧写入再销毁激活实例。停用保留持久数据。清除数据或卸载时还会推进持久 UI 代次并清理旧条目。 |
| 视图崩溃或卸载 | 只释放该视图的监听器、请求和定时器。其他订阅者继续共享读取。 |
| **多窗口并发写入不同 Key** | 窗口 A 写 `k1` 与窗口 B 写 `k2` 在收到对方 IPC 消息前同时发生。临时层 `useSharedCache` 在 `CacheService` 上寻址独立单键，在活跃窗口间实现内存态收敛（重启不保留）。持久层 `usePersistCache` 将每个 JSON-safe 键落盘到按世代轮转的独立 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<logicEpoch>.<hexKey>`）并同步带世代标签的单键 IPC 通知，各窗口内存态与重启后持久态均收敛为 `{ k1, k2 }`，同时自动丢弃迟到的旧世代通知。 |
| **向 `useSharedCache` 或 `events.emit` 传入不可克隆值** | 在修改任何本地状态或调用 IPC **之前**同步抛出 `PluginError(INVALID_ARGUMENT, { outcome: 'not-dispatched' })`。已有 key 与后续合法写入不受影响。 |
| 磁盘配额、文件损坏或写入失败 | 拒绝无效条目和超限写入。替换失败时移除被替换的旧值。若连删除都无法写入，则尽力移除该插件的可清除缓存文件。 |
| **旧数据迁移期间 Renderer `localStorage` 触发 `QuotaExceededError`** | 任一单键 `setItem` 失败时仅回滚本次迁移新写入的键（不触碰已存在的单键条目）并返回 `false`；迁移中止且不设置 `meta.r = 1`、不删除 `plugin.ui_persist_cache[pluginId]`。即便用户在重启前又成功写入了某个较小的键，后续加载仍会合并尚未存在于 `e0` 单键存储中的其余旧键（新单键值与先落盘墓碑优先），并在全部缺失旧键落盘后同步写入 `meta.r = 1`（或在显式清理时推进 `meta.e` 并同步置 `meta.r = 1`），彻底脱钩 `CacheService` 350ms 防抖落盘窗口。 |

## Falsifiable assumptions and revisit conditions

| 编号 | 假设 | 证伪指标 / 测试 | 回访触发条件 |
| --- | --- | --- | --- |
| A1 | 在 `CacheService`（用于 `useSharedCache`）与 `window.api.cache`（用于 `usePersistCache`）上采用键级 IPC 同步，对 UI 状态（标签页、选中态、筛选器）带来的 IPC 开销可忽略不计。 | 在多窗口 GitHub 评审活跃场景下测量 IPC 消息速率（稳态 `< 20 msg/s`）并验证零整桶序列化。 | 若有插件将 `useSharedCache` 用于高频状态（如光标/滚动流），则补充单键合并节流，或要求高频遥测留在窗口本地状态。 |
| A2 | 同步且幂等的模式能覆盖当前类型安全事件。 | 检查 Git、GitHub 官方插件的事件和 SDK 事件测试。 | 若实际载荷需要非对称解码，先引入显式编解码步骤，再考虑有损转换。 |
| A3 | 在服务端共享读取可限制重复请求。 | 比较双窗口及挂起后的 CLI 请求次数。 | 若第二个窗口导致请求翻倍，检查键的范围和订阅生命周期。 |
| A4 | 为 `persist-cache.json` 核算精确序列化 JSON 字节数在典型插件可丢弃缓存规模下足够快（单次写入 `< 5 ms`）。 | 用 500–4,096 个 key 基准对比增量键+条目字节记账与 `Buffer.byteLength(JSON.stringify(bucket), 'utf8')`。 | 若大缓存引起主线程同步卡顿，则将 persist 落盘改为防抖异步原子写或按 namespace 分文件。 |

## Alternatives considered

- 最初的 SDK 协调器（#30189）重复实现了取消和重试逻辑。后来的 `usePluginQuery` 在单窗口内统一了 SWR，但其他窗口、独立页面和无界面工具无法共用。把这套逻辑交给每个插件仍会遇到相同问题。
- **基于可写 `useSharedCache` 整桶同步 `Record<string, unknown>`（`#30181` 原型）**：不采用。已证实会导致跨窗口并发丢键、挂载时 `{}` 默认写覆盖别窗数据，以及单键不可克隆值毒化全部无关 key。复用 `CacheService` 键级模板 key + 只读 `useSharedCacheValue` 无需新建状态库即可彻底解决三类问题。
- **在 `memoryCache` 内存放带内 `__plugin_cache_epoch__` 哨兵（`#30183` 原型）**：不采用。普通 FIFO/LRU 容量淘汰会驱逐哨兵并误触发全局清理，且与 `githubAdapter` 双轨 epoch 叠加会造成跨账号缓存泄漏。
- **使用非对称 `StandardSchemaV1<unknown, TPayload>` 在三端（辅助函数 + Main + Renderer）重复校验事件（`#30184` 原型）**：不采用。多遍校验会使变换型 schema 叠加变形（`x => x + 1` 变成 `x + 3`），造成编译期输入/输出类型错位，且在 schema 前而非输出后检查可序列化性。
- 单独维护失效注册表容易与查询选择规则产生偏差。服务端统一选择受影响的查询，类型安全事件继续传递独立的业务变化。
- 把可重新获取的 API 响应存入 SQLite 或渲染进程存储会在磁盘上留下过期的账号数据。只有明确限定范围的预览才可落盘，使用前必须重新校验身份。

## Decision

### 1. 宿主屏障与协议基础层
- 在 `@cherrystudio/protocol` 中新增 `PluginEventSource` 与 `PluginEventMeta`，由 `@cherrystudio/plugin-sdk` 与 `src/shared/ipc/schemas/plugin.ts` 统一复用。
- 在 `PluginRegistryService` 的 `PluginRecord` 上新增单调 `cacheEpoch: number` 并为进程生成一次性 `bootId: string`，在 `PluginStorageClearedEvent` 及 `plugin.clear_cache` / `plugin.clear_data` / `plugin.uninstall` 返回值中透传 `cacheEpoch` 与 `bootId`，并在 `UiPluginRegistry` 中镜像 `(generation, cacheEpoch)` 与屏障订阅钩子。

### 2. 键级插件 UI 共享缓存（复用 `CacheService`）与按插件隔离持久缓存
- 通过 `BoundPluginScope` 暴露 `useSharedCache<T>(key, initialValue)`，底层复用宿主 `CacheService` 的键级模板 key（`plugin.ui_shared_cache.<encodedPluginAndKey>`），通过零副作用的 `useSharedCacheValue` 读取（挂载绝不写入 `initialValue`），并附带提交前 Electron IPC 可传输性校验（拒绝 `Blob`、`File`、`URL`、`Error`、函数等）、`(generation, cacheEpoch)` setter 围栏，以及与窗口级 React 卸载清理隔离。
- 用按插件独立的 `{cacheDir}/persist-cache.json` 取代 Main 全局 `plugin.persist_cache`，采用精确序列化 UTF-8 字节记账执行 `PLUGIN_PERSIST_CACHE_MAX_BYTES` 安全上限。
- 用按插件持久化逻辑世代元信息（`cherry.plugin.ui_persist_meta.<hexPluginId>`，保存 `{ e, r?, b?, c? }`）加按世代轮转的单键 `localStorage` 条目（`cherry.plugin.ui_persist_cache.<hexPluginId>.e<e>.<hexKey>`）取代 Renderer 全局 `plugin.ui_persist_cache`，内存使用 `Map`（免疫 `__proto__`）、JSON-safe 先落盘后改内存（write-through）提交并带 `expectedEpoch` 围栏（另一窗口已推进 `logicEpoch` 时直接丢弃旧异步写入而不采纳新世代）、带世代标签的 `window.api.cache` 键级同步与 `useSyncExternalStore`、幂等清理推进世代（无 token 清理保留原有 `(b, c)`、写元信息前同步刷盘移除旧桶且仅 GC `< currentEpoch` 旧条目），以及写后验证并同步写 `meta.r = 1`（失败回滚）的原子迁移。

### 3. 服务端读取与快照

[服务端实现](../../../../src/main/services/plugins/pluginCache.ts)将实时读取交给 `ctx.query`，需要显式保存的快照交给 `ctx.cache`。[评审关联](../../../../plugins/github/src/server/pageAgent.ts)用于校验会话访问权限，清缓存时仍保留在 `ctx.storage` 中。

### 4. Schema 驱动的语义事件（`defineEvents`）
- 新增 `defineEvents(pluginId, definitions)` 并为 `defineEvent` 提供可选 `schema`，采用幂等同步传输 schema（`StandardSchemaV1<TPayload, TPayload>`），保持旧版 `defineEvent<TPayload>` 与字符串事件重载类型兼容（避免 `NoInfer` 破坏字符串事件推断或声明运行期不存在的必填幽灵字段）。
- 在 `PluginRegistryService.events.emit` 执行单次发送校验（显式 `scope` 缺省时正确回退 `options.scope`），对 schema 输出执行 O(N) structured-clone 校验（覆盖 `Map`/`Set`/DAG 并兜底异步 schema 拒绝），在 Renderer 接收端做一次校验并将订阅方调用置于校验 `try/catch` 之外。

## Compatibility and migration

- **旧 Renderer `plugin.ui_persist_cache` 迁移**：首次访问 `pluginId` 时，先加载 `cherry.plugin.ui_persist_meta.<hexPluginId>`（默认 `{ e: 0 }`）以及已存在的 `e<e>` 单键条目；之后仅在 `e === 0 && !r` 且 `plugin.ui_persist_cache[pluginId]`（或更早的无版本/单插件整桶 `localStorage` 条目）仍存在时，合并尚未出现在 `e0` 单键存储中的键（确保较新的单键写入与先落盘墓碑始终优先），逐键写入并验证全部缺失 `e0` 条目落盘成功（遇到 `QuotaExceededError` 时仅回滚本次新写入部分），并在清理墓碑或退场旧桶**之前**同步持久化 `meta.r = 1`。遇到 `QuotaExceededError` 或存储受阻时保持 `meta.r` 未置位并完整保留旧桶，使重启前发生的较小单键写入绝不会阻塞释放空间后其余旧键的恢复。显式清理插件时，在持久化更新 `meta` **之前**从 `CacheService` 内存中移除 `plugin.ui_persist_cache[pluginId]`、直接对磁盘上已落盘的 `cs_cache_persist` JSON 做局部缩容重写（绝不顺带刷盘无关的 `CacheService` 待写数据），并移除任何旧版无后缀单插件整桶条目（`cherry.plugin.ui_persist_cache.<hexPluginId>`）。当 `localStorage` 可写但满配额（`QuotaExceededError`）时，移除这些旧存储严格缩小磁盘占用，使两类旧格式即便在 `meta` 仍装不下的情况下（例如极小旧条目释放的字节数少于元信息键名与 JSON）也不会在重启后复活；同时显式清理回收该插件可释放的隔离条目、清空内存态并记录告警，而不宣称元信息持久落盘或跨窗口世代推进已成功。当 `localStorage` 本身不可用或受阻（`SecurityError`）时，任何磁盘持久化修改（`cs_cache_persist` 缩容、单桶移除或 `meta` 写入）均不可行；显式清理记录告警并尽力清空内存态（不错误采纳未落盘的元信息），接受磁盘旧条目在存储恢复可写前无法退场。
- [更早的事件与查询设计](../../archived/architecture/2026-12-25-plugin-cache-events-query.md)已归档。[服务端查询契约](2026-12-30-github-server-queries.md)仅取代本文的查询与快照决策。
- **旧 Main `plugin.persist_cache` 退场**：Main 持久缓存条目均为可丢弃缓存；移除全局 `plugin.persist_cache` schema 键后，首次读取平滑冷启动重建到按插件 `persist-cache.json`，不造成任何持久业务数据丢失。
- **旧 `defineEvent` 与字符串事件兼容**：既有 `defineEvent<TPayload>(pluginId, name)` 与字符串形式的 `usePluginEvent('event', handler)` 保持源码与运行期兼容；当 token 注册了 schema 时自动启用运行期校验。

## Consequences

- 按键同步的 UI 状态与服务端查询有各自的生命周期。无论窗口先收到本地完成通知还是广播，一次清理都必须让两类旧写入失效。
- **键级共享缓存的 key 基数增长**：宿主桥接层通过 `PLUGIN_UI_SHARED_CACHE_MAX_KEYS`（`256`）按插件限制键数，并限定 `useSharedCache` 仅用于轻量 UI 状态。

## Verification

- AC1 — 已由 `src/main/services/plugins/__tests__/PluginRegistryService.test.ts`、`src/main/features/plugins/__tests__/PluginManagerService.test.ts`、`src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx` 与 `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx` 验证（有界缓存 Map 之外的单调 `(generation, cacheEpoch)` 屏障、`plugin.storage_cleared` 透传 `(bootId, cacheEpoch)`，以及 Clear Cache、禁用与卸载下的围栏）。
- AC2 — 已由 `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`、`src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx`（先广播后解析 IPC 的设置页 + `CherryPluginUiHostProvider` 端到端令牌去重）、`src/main/services/plugins/__tests__/PluginRegistryService.test.ts`（含 Main 侧 `CacheService` 共享缓存 `cacheEpoch` 写入围栏）与 `src/main/services/plugins/__tests__/pluginPersistCache.test.ts` 验证（复用宿主 `CacheService` 且带 Main 侧 `cacheEpoch` 校验的临时共享层 `useSharedCache` 键级收敛与只读默认挂载、按插件持久化 `logicEpoch` 元信息 + 按世代轮转单键 `localStorage` 多窗口并发与重启持久化收敛、按 scope 区分重叠 `cache`/`data` 清理并对同范围重复投递去重、`expectedEpoch` 围栏旧异步 setter、直接局部缩容磁盘 `cs_cache_persist` 并移除无后缀单桶条目为元信息预留配额且不刷盘无关待写、`SecurityError` 阻塞存储告警且不虚报世代推进、JSON-safe 先落盘后改内存提交与墓碑配额重试、同步写 `meta.r = 1` 解耦 `CacheService` 防抖旧桶、提交前拒绝 `Blob`/`File`/`URL`/`Error`/`Date`、`__proto__` 安全存储、Main `persist-cache.json` 精确 UTF-8 字节上限、`QuotaExceededError` 下自动回滚并保留旧数据的先写后删迁移，以及中间写入新单键后重启仍恢复其余未迁移旧键）。
- AC3 — `packages/plugin-sdk/tests/unit/cache.test.ts` 和 `src/main/services/plugins/__tests__/pluginPersistCache.test.ts` 验证显式读取、过期、替换失败、配额及重启。并发读取与更新顺序由服务端查询测试覆盖。
- AC4 — 已由 `packages/protocol/tests/boundary/dependencies.test.ts`、`packages/plugin-sdk/tests/unit/events.test.ts` 与 `packages/plugin-sdk/tests/unit/sdk.test.ts` 验证（`@cherrystudio/protocol` 共享 `PluginEventMeta`/`PluginEventSource`、发送/接收单次校验并隔离订阅方抛错、O(N) 输出后 Electron V8 IPC 校验拒绝 `Proxy`/`Blob`/`File`/`URL`/`Error`、旧字符串/无 schema 类型兼容）。
- AC5 — `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx` 验证清缓存和切换激活实例后丢弃过期回复。`src/renderer/data/hooks/__tests__/useDataApi.test.ts` 验证宿主 SWR。[原测试](https://github.com/CherryHQ/cherry-studio/blob/f203fd161164ed37c412004d116b7efc915293aa/src/renderer/components/plugins/__tests__/PluginQuery.test.tsx)覆盖已移除的单窗口 SWR 桥。
- AC6 — `plugins/github/src/server/__tests__/githubAdapter.test.ts` 和 `plugins/github/src/server/__tests__/surfaces.test.ts` 验证共享读取、按范围失效、切换账号后的隔离和变更通知。
- AC7 — 已由 `packages/plugin-sdk/tests/boundary/dependencies.test.ts`、`plugins/github/src/server/__tests__/moduleBoundaries.test.ts`、`src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx`、`packages/plugin-cli/tests/vite.test.ts` 与 `pnpm docs:check` 验证（同步更新 `docs/dev/references/plugin/README.{md,zh.md}` 的 `INV-PLUGIN-07`–`INV-PLUGIN-09` 并归档旧记录 `2026-12-25-plugin-cache-events-query`）。

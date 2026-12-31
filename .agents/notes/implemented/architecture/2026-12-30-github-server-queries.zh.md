# Agent Note: 插件 SDK 分开管理共享查询与可清除的键值条目

Status: implemented

[English](2026-12-30-github-server-queries.md) | 中文

## 问题

评审者在收件箱和会话面板里同时打开 PR #42，写下草稿，然后评论 #43。两个窗口都应保留已读到的 #42，无需重新获取。按最近活动排序的收件箱可能需要把 #43 移到顶部，筛选了其他仓库的收件箱则无需动作。在任一窗口手动刷新 #42，两个窗口都应更新，草稿仍留在原处。

过去，缓存清理和视图刷新各自判断影响范围。每次新增操作都要同步维护两套匹配规则。

断网时，两个 Git 控件仍可能同时读取同一工作树的当前分支。智能体每轮结束后，Git 插件还会记录这一轮修改了哪些文件。当前分支可以重新查询，当时的改动却无法靠重读当前分支还原。插件开发者应当从 `setup(ctx)` 就能看出这两种数据各放在哪里。

## 现状与证据

[双窗口基线](https://github.com/CherryHQ/cherry-studio/pull/31144/artifacts/1)（`637913849407`）与打包后的回放结果一致。两个窗口打开 #42 共读取一次详情，评论 #43 不增加 #42 的读取次数，手动刷新增加一次。这个计数只统计详情请求。

- [GitHub 适配器](../../../../plugins/github/src/server/githubAdapter.ts)按已核实的主机、仓库、资源类型和筛选条件确定失效范围。[观察者](../../../../plugins/github/src/server/githubQueries.ts)只通知对应结果的订阅者。[智能体上下文](../../../../plugins/github/src/server/agentContext.ts)复用同一份经过授权的工作区读取。
- [Git 服务端](../../../../plugins/vcs/src/server/index.ts)合并并发的状态和文件读取。[摘要读取器](../../../../plugins/vcs/src/server/changesReader.ts)先订阅再读取，与原生控件共享进行中的请求。[分支列表](../../../../plugins/vcs/src/server/gitRefReader.ts)允许在有效期内复用。
- [宿主](../../../../src/main/services/plugins/pluginCache.ts)为每次激活分配隔离的查询客户端和可清除的存储。[回合快照](../../../../plugins/vcs/src/server/turnSnapshots.ts)可以清除。[评审会话关联](../../../../plugins/github/src/server/pageAgent.ts)用于校验打开和删除会话的权限，因此清缓存后仍须保留。

## 限界上下文与领域模型

**查询**向本地 Git 工作树或 GitHub 等权威来源获取当前结果。**快照**记录某个时刻的观察值。清除快照后，历史记录可能出现空缺，不能用当前数据补写过去的记录。

插件服务端逐次校验读取权限，再合并等价请求。**订阅**将活跃视图与它正在展示的查询关联起来。**修订号**通知视图按自身权限重新读取。

GitHub 在同一次激活期间按已验证的主机和登录周期隔离查询。凭据变化也开启新的登录周期。使用不透明的身份标识，查询键、消息和日志中均不得包含凭据。

| 查询 | 还需区分的条件 | 哪些变化会影响它 |
| --- | --- | --- |
| PR 或 Issue 详情 | 资源类型、规范化后的所有者和仓库名、编号、请求的数据范围 | 写入该条目。跟随 PR 最新版本的差异随之更新，指定提交的比较仍绑定原来的提交。 |
| 收件箱或 Issue 列表 | 类型、可选仓库、搜索词、筛选、排序、每页数量和游标 | 可能影响成员、顺序、计数或展示字段的变化。当前页没有的条目也可能进入列表。 |
| 工作区状态 | 解析后的工作树、相关会话、实际远端、源分支和目标分支 | 该范围内的本地变化，或关联的远端 PR 和分支变化。尚无 PR 的分支也要感知 PR 创建。 |
| PR 制品 | 已验证凭据下的仓库、PR 编号和最新提交 SHA | 同一 SHA 也可能出现新报告。保留[制品读取规则](../feature/2026-12-26-github-pr-artifacts.md)。 |
| 本地 Git 分支和引用 | 解析后的工作树与所请求的引用列表，按需区分页大小、搜索词、偏移和置顶引用 | 分支切换、关联工作树变化、外部修改引用。选择器可复用观察结果，写入前必须检查 Git 实时状态。 |
| 本地 Git 状态、比较基准和文件 | 规范化工作树路径与查询范围（状态、会话基准或差异范围） | 写入可能影响多个范围。重新挂载和恢复焦点时检查外部编辑。 |

## 所有权与边界

宿主控制激活、授权、清缓存和视图生命周期。SDK 为每次激活管理独立的内存查询客户端，按插件和命名空间隔离可清除的条目。插件定义查询键、加载逻辑、有效期和每次写入的影响范围。按[插槽与页面契约](2026-12-27-plugin-ui-surfaces.md)，动作绑定和审批仍由宿主管理，草稿和选择仍由视图保留。

| 调用方的需求 | 归属 | 示例 |
| --- | --- | --- |
| 共享异步读取，来源变化后重新查询 | `ctx.query` | 本地分支、PR 详情、仓库列表 |
| 主动记录一个值，清缓存时允许丢失 | `ctx.cache` | 回合快照、上次列表偏好、仓库预览 |
| 清缓存后仍需保留业务状态 | `ctx.storage` | 插件配置、目标分支和 PR 评审会话关联 |
| 保存凭据 | `ctx.secrets` | 插件访问令牌 |

```mermaid
flowchart LR
  View["Slot or WebView"] -->|read| Host["Host authorization"]
  Controls["Native VCS controls"] -->|typed RPC| Host
  Host -->|workspace change| Controls
  Host -->|scoped read| Server["Plugin Server"]
  Agent["Agent context or MCP"] -->|authorized one-time read| Server
  Write["GitHub write"] -->|changed item| Server
  Git["Git branch event"] -->|workspace and session| Server
  Server -->|read, observe, invalidate| Client["SDK ctx.query per activation"]
  Summary["Mounted Git summary"] -->|observe before reading| GitServer["Git Server"]
  GitServer -->|status, base and files by checkout| Client
  Lifecycle["Host activation and cache epoch"] -->|create, clear, dispose| Client
  Client -->|run plugin loader once| Remote["Local Git or GitHub"]
  Server -->|explicit get, set, delete, clear| KV["ctx.cache namespace"]
  Lifecycle -->|guard access and purge| KV
  KV -->|memory per activation| Memory["CacheService private scope"]
  KV -->|opt in| Disk["PluginPersistCacheStore per plugin"]
  Server -->|settings and PR session links| Storage["ctx.storage"]
  Server -->|credentials| Secrets["ctx.secrets"]
  Client -->|changed result| Server
  Server -->|notify affected reader| Host
  Host -->|revision| View
```

## 不变量

- 每份实时结果只由一处管理。插件服务端只用 `ctx.query` 在内存中管理共享读取、在途请求和订阅。不同激活即使用了相同的键，也不会共享这些状态。已保存的预览不能满足要求最新数据的读取，也不能延长查询有效期。
- 键值条目按插件、命名空间和键隔离。只有显式开启持久化的条目才可跨重启保留。过期、删除和清理同时作用于内存和磁盘。替换失败后，旧磁盘值不能重新出现。
- 每个等价查询只有一份结果，同一时刻最多只有一次有效加载。每个调用方都要在复用前和交付前通过自己的权限检查。关闭一个视图不能中断其他消费者仍需要的读取。
- 缓存命中不授予任何权限。[MCP](2026-12-29-official-plugin-hosted-mcp.md)仍需检查挂载、审批、工作区、远端和当前账号。只有数据范围等价时才能共享，摘要不能替代详情。
- 漏收通知不能让失效结果重新变为有效。晚到的成功或失败都不能覆盖较新的结果。读取修订号本身不能产生新修订号。

## 生命周期、故障与恢复

1. 将当前可见的查询绑定到已接受的页面模型或插槽实例。更换筛选条件、页签或作用域时替换订阅。悬停预取和智能体单次读取不留常驻观察者。挂起、关闭、崩溃或最后一次退订时释放订阅。恢复时验证身份并读取当前结果。
2. 写入后，先取消受影响的旧请求或阻止其结果生效，再将相关查询标记为过期。活跃查询重新验证一次，非活跃查询等到下次读取。如果 CLI 发出请求后超时，重新读取相关数据，既不重放写入，也不报告成功。
3. 通过现有的[页面通知流](../../../../src/main/services/plugins/PageActions.ts)或插槽通知只发送最新修订号。页面正在审批或执行命令时暂缓通知。读取暂时失败时提供重试，只能保留同一查询键下仍有权查看的结果。
4. 清缓存时，宿主递增缓存代次，取消旧请求，清除该插件的查询、内存条目和磁盘快照。`ctx.storage` 和 `ctx.secrets` 保持不变。在同一客户端上恢复活跃订阅，保留草稿。登录状态或凭据变化后，GitHub 先撤销相关订阅并丢弃旧身份的结果和预览，再允许复用。
5. 初始化失败、放弃暂存、禁用、清除数据、卸载或[切换激活版本](2026-12-29-official-plugin-online-updates.md)都会结束对应的激活。即使清理失败，也要释放观察者、定时器和客户端。异步生成的快照、查询结果或修订号在提交前都要校验激活状态和缓存代次。各操作仍遵循[现有数据保留规则](2026-12-03-plugin-persistence.md)。
6. 快照缺失、格式错误或过期时按未命中处理。写入超过配额时，写入方必须能得知失败。回合快照保存失败时不发送保存成功通知。预览写入失败不影响已成功的实时查询。

## 可证伪假设与重审条件

变更通知应只唤醒当前读者。如果更换筛选条件后旧列表仍在读取，或其他无关窗口也被唤醒，先检查查询标识与订阅生命周期。调整两者中的任何一项后都要重新测量打包版的双窗口读取次数。

清除回合快照不应影响工作区。如果丢失一条记录会破坏工作区归属或导致用户创作的内容丢失，应先将这类记录迁入 `ctx.storage`，再退役原路径。

## 考虑过的替代方案

- 将客户端打进 GitHub 包可以独立升级，但每位插件作者都要自己选库、接入宿主的清理流程。若所有插件共用一个客户端，插件又能查看其他插件的数据或使其失效。
- 各页面独立使用 SWR 或 React Query 时，其他窗口、插槽和无界面调用仍需要共享的数据来源。
- 给 `ctx.cache` 增加 `invalidateWhere` 可以按条件清理条目，但通知视图仍要维护另一套事件过滤规则。在 SDK 自建查询引擎还会重复实现订阅和取消。
- 同时保留 `namespace.read` 和 `ctx.query` 会让同一次读取有两套独立的过期规则。持久化整个查询客户端还会恢复本应重新验证的账号数据。只持久化明确选定的快照。
- 只匹配屏幕上已有的行会漏掉新条目、分页重排和状态切换。在本地复刻 GitHub 搜索也无法准确判断远端独有的筛选条件。

## 决策

**开发入口。** `ServerPluginContext` 通过 `readonly query: QueryClient` 提供 TanStack 原生的 [QueryClient](https://tanstack.com/query/latest/docs/reference/QueryClient)。[SDK 指南](../../../../packages/plugin-sdk/README.md)在 `setup(ctx)` 中演示共享读取和可清除快照。本地 Git 命令与远程 API 都能作为数据源。使用客户端无需修改清单或新增权限，底层操作仍须按原有规则授权。

在已获授权的处理器中，单次读取和活跃视图复用插件定义的查询键与加载函数。加载函数使用查询自身的取消信号。写入确认成功后，让受影响的查询失效。

```ts
import { QueryObserver } from '@cherrystudio/plugin-sdk/server'

const client = ctx.query
const options = { queryKey: detailKey, queryFn: loadDetail }
const read = () => client.query(options)
const subscribe = () => new QueryObserver(client, options).subscribe(onResult)
const invalidate = () => client.invalidateQueries({ queryKey: detailKey, exact: true })
```

**可清除的条目。** 保留 `ctx.cache.namespace<T>(name, options)`，仅在该命名空间内提供同步的 `get`、`set`、`delete` 和 `clear`。默认只存内存，支持按需持久化、TTL 和容量上限。每次激活从宿主 [CacheService](../../../../src/main/data/CacheService.ts) 获取独立的进程内作用域。宿主管理内存读写、容量和过期清理。停用或回滚时释放该作用域，缓存值不会广播给窗口。

持久条目直接复用 [PluginPersistCacheStore](../../../../src/main/services/plugins/pluginPersistCache.ts) 的内存快照、独立文件、字节配额和写入结果，不再写入另一份缓存。省略 `ttlMs` 时条目不会因时间失效。传入 `0` 时立即过期，其他条目在到期时刻即不可读。现有宿主调用方的过期规则不变。未命中时直接返回 `undefined`，不触发加载。`set` 仅在写入成功时返回 `true`。

每次采集前获取命名空间。清缓存或切换激活版本后，旧句柄失效，迟到的写入会失败。下次采集时重新获取句柄即可正常保存。

```ts
const turns = ctx.cache.namespace<TurnSnapshot>('turns', { persist: true })
const snapshot = await captureTurn()
if (turns.set(turnKey, snapshot)) notifySaved(turnKey)
```

服务端公开入口已移除原始内存和磁盘句柄、`createPluginCache`、命名空间加载器、`force`、请求回调和序号计数器。只有宿主可以清空一个插件的全部缓存。删除键值条目不会触发查询。

**SDK 交付。** SDK 声明 `@tanstack/query-core` 依赖，桌面端将其与[宿主提供的服务端入口](../../../../src/main/features/plugins/package/official/link.ts)一起打包。通过 `@cherrystudio/plugin-sdk/server` 导出 [QueryObserver](https://tanstack.com/query/latest/docs/reference/QueryObserver) 和 `QueryClient` 类型。插件沿用已有的 SDK 对等依赖。SDK 共享根入口、Worker 和页面不引入查询运行时。查询键、客户端和库类型均不进入 RPC、事件或 GenUI。

查询默认 30 秒内有效，空闲保留 5 分钟，失败后不自动重试。`networkMode: "always"` 让本地 Git 离线可用。插件可按资源调整默认值。命令仍须通过审批。查询不得执行或重放写入。

**订阅边界。** 沿用[类型安全的页面调用](../../../../plugins/github/src/server/pages.ts)和[宿主的视图更新通道](../../../../src/main/services/plugins/SurfacePublication.ts)。宿主为每个活跃消费者提供限定作用域的变更回调和生命周期信号。单次请求的取消信号只对该请求有效。服务端从校验通过的读取中推导查询键，将每次订阅返回的退订函数绑定到对应消费者的生命周期。页面无法订阅任意查询键，也收不到其他页面的结果。

**结果交付。** 先订阅再读取首份快照，避免漏掉读取与订阅之间的并发写入。合并同一视图的多次变化，仅在展示的数据或错误发生变化时通知。收到修订号后读取已接受的结果，无需强制重新加载。暂缓通知不能推迟权限撤销，也不能延长审批有效期。

**写入。** 服务端用 `invalidateQueries` 统一判断受影响的查询，覆盖已验证的条目、关联工作区和结果可能变化的列表。关闭 Issue 会同时影响打开和已关闭列表。同一搜索中受影响的分页都要失效。能确定无关的主机、仓库和资源类型应排除。目标信息不全时，只在已知范围内扩大失效范围。保留有独立消费者的类型安全事件，例如 Git 的会话目标分支变化。GitHub 自己的视图不再因同一次写入的事件重复取数。

**Git 工作树。** [改动读取器](../../../../plugins/vcs/src/server/changesReader.ts)让多个窗口共享同一工作树的并发查询，按状态、会话比较基准、工作区或分支差异区分。挂载摘要时先订阅再读取。即使提交成功而推送失败，写入操作也会先移除受影响工作树的查询，再通知原生控件。读取器合并通知，不唤醒其他工作树。

**刷新。** 保留现有按钮和[用户操作校验](../../../../src/main/services/plugins/PluginPageService.ts)。当前已验证的查询和可选的焦点条目各刷新一次。页面不能请求 `force`。重新获得焦点或恢复连接时复查过期数据。保留[插槽每分钟一次的刷新](../../../../src/renderer/services/SurfaceViews.ts)，与可见页面对同一查询的检查合并。[服务端环境](https://github.com/TanStack/query/blob/main/packages/query-core/src/queryObserver.ts)不会启动浏览器的重新请求定时器，由宿主提供可见性和调度信号。保留现有容量上限，停止非活跃视图的后台任务。

## 兼容性与迁移

[插槽交互](2026-12-31-plugin-slot-interactions.md)把草稿保存在窗口中，作用域消失时解除订阅。徽标无需读取变更数据。重新挂载或聚焦时检查外部编辑。清除查询时保留 `ctx.storage` 中的评审关联。

[服务端上下文](2026-12-02-plugin-module-boundaries.md)、桌面端和 Git、GitHub 包同步调整。尚未发布的接口只保留当前实现，无兼容别名。发布插件时须按 [SDK 兼容规则](2026-12-29-official-plugin-online-updates.md)声明支持的宿主版本范围。

[缓存一致性决策](2026-12-26-plugin-cache-consistency-model.md)继续约定宿主清理代次、类型安全事件与按键保存的 UI 状态。[Git 与 GitHub 契约](../feature/2026-12-03-git-github-plugins.md)继续约定工作树和评审进度。

- **GitHub 查询。** 收件箱、Issue、详情、制品和工作区状态由 `ctx.query` 共享。智能体上下文从对应的工作区查询结果生成。冷读取仍最多等待 400 毫秒，结果在 60 秒内有效，回退到旧结果的时限仍为 10 分钟。身份变化或显式失效后禁止回退到之前的结果。
- **仓库选择器。** 实时查询各页。仅将校验通过的首页预览存入 `ctx.cache`，最多保留 24 小时，按已验证的账号、主机、仓库根目录和每页数量隔离。重新检查本地克隆状态。恢复的预览在实时读取成功前始终标为过期。只有通过账号校验的最新结果才能生成可选的工作区来源。
- **GitHub 页面。** 列表偏好按账号和路由保存在开启持久化的 `ctx.cache` 命名空间。评审会话元数据及其与账号、PR 的关联继续保存在 `ctx.storage`。打开或删除会话前校验关联。只有确认会话不存在时才移除失效的关联，暂时读取失败时保留关联以便重试。
- **本地 Git。** 分支选择器共享的探测请求和引用列表迁到 `ctx.query`。保留列表 5 秒有效期和最多 4 个工作区的限制。修改工作树前重新检查 Git。每轮的树对象 ID 和改动摘要通过持久化的 `ctx.cache` 保存，按工作树和会话区分。宿主继续管理工作树归属，插件配置和目标分支仍由 `ctx.storage` 保存。

Git 包发布可用控件并提供操作，渲染进程保留原生选择、提交草稿和差异导航。`usePluginQuery`、`useHostPluginQuery`、`PluginQueryHostManager` 和插件专属 SWR Provider 已移除。宿主的 `useDataApi` 继续使用 SWR。[插件参考文档](../../../../docs/dev/references/plugin/README.md)说明了两者各自的生命周期。

## 后果

SDK 负责原生客户端 API 的兼容性。升级时要用打包后的消费方验证。条目可能跨页移动，因此宽泛搜索仍可能需要刷新多个分页。每个页面模型保留首页以及最多 19 个后续分页的活跃订阅，更换筛选条件后释放原有订阅。详情、列表和工作区的请求量需分开统计。

## 验证

- AC1 — 打包版双窗口回放记录了打开 #42、评论 #43、手动刷新 #42 后的详情累计读取次数，依次为 1、1、2。两个标题都更新了。`trialCheck.mjs` 同时验证了独立草稿和选择恢复。
- AC2 — `githubAdapter.test.ts` 统计筛选和未筛选的收件箱与 Issue 请求，覆盖状态变化和分页。其他主机、仓库及资源类型不会重读。
- AC3 — `githubAdapter.test.ts` 覆盖空分支、关联克隆、会话目标和派生仓库的同号 PR。`agentContext.test.ts` 验证 400 毫秒冷等待、结果共享与过期上限。
- AC4 — `PluginPageService.test.ts` 和 `PluginSurface.test.tsx` 用受控时钟验证隐藏和恢复。`surfaces.test.ts` 覆盖双窗口、重叠读取、失败和关闭页签。Electron 试跑实际等待了一分钟的常规刷新。
- AC5 — `githubAdapter.test.ts` 和 `PluginRegistryService.test.ts` 验证写入、身份切换、清缓存和重新激活后迟到的响应无法生效。`PluginPageService.test.ts` 验证审批和执行期间的延迟刷新及单次派发。
- AC6 — `plugins/github/tests/build.test.ts` 在没有视图时调用打包后的服务端，检查仓库和用户身份。`PluginManagerService.test.ts` 验证 MCP 当前授权。`PluginPageService.test.ts` 拒绝缺少新用户操作的刷新。
- AC7 — `githubAdapter.test.ts` 和 `surfaces.test.ts` 验证完整和部分报告、同一提交下的手动刷新与保留上限。
- AC8 — `packages/plugin-sdk/tests/boundary/query.consumer.ts` 对指南示例执行类型检查。`packages/plugin-cli/tests/vite.test.ts` 构建并链接只依赖 SDK 的服务端。`PluginHostIntegration.test.tsx` 验证宿主事件和控件。
- AC9 — `PluginRegistryService.test.ts` 验证两个插件的同名键隔离、延迟读取期间只重置一个活跃客户端，以及回滚、失败和停用时释放订阅。
- AC10 — `query.consumer.ts` 和 `packages/plugin-sdk/tests/unit/cache.test.ts` 验证类型化快照和旧加载接口的移除。隔离 Electron 试跑安装并激活了两个插件包。
- AC11 — `CacheService.test.ts` 同时验证零 TTL、到期即失效和原有宿主行为。`pluginPersistCache.test.ts` 和 `PluginRegistryService.test.ts` 覆盖重启、配额、写入失败、隔离和清缓存后的保留范围。`turnSnapshots.test.ts` 拒绝迟到的捕获并允许下次保存。
- AC12 — `gitRefReader.test.ts` 和 `refs.test.ts` 使用本地 Git 验证离线共享读取与切换分支。`turnSnapshots.test.ts` 和 Electron 试跑覆盖保存、写入失败、重启以及工作树不受影响。
- AC13 — `githubAdapter.test.ts` 和 `PluginPageService.test.ts` 验证按账号隔离的过期预览不能用于授权克隆。`surfaces.test.ts` 验证清缓存会移除列表偏好、保留评审会话关联，并拒绝其他账号或仓库使用关联。
- AC14 — `refs.test.ts` 统计并发调用和部分写入失败后的实际 Git 命令次数。`PluginCacheBridges.test.tsx` 和 `PluginSurfaceWorker.test.tsx` 验证工作区切换、清缓存、停用、草稿和选择保留。`useDataApi.test.ts` 继续验证宿主 SWR。

# Agent Note: 插件 SDK 分开管理共享查询与可清除的键值条目

Status: proposed

[English](2026-12-30-github-server-queries.md) | 中文

## 问题

评审者在收件箱和会话面板里同时打开 PR #42，写下草稿，然后评论 #43。两个窗口都应保留已读到的 #42，无需重新获取。按最近活动排序的收件箱可能需要把 #43 移到顶部，筛选了其他仓库的收件箱则无需动作。在任一窗口手动刷新 #42，两个窗口都应更新，草稿仍留在原处。

目前，清理缓存和通知视图各自判断哪些查询受影响。每增加一种操作，都得同时维护两套规则。

断网时，两个 Git 控件仍可能同时读取同一工作树的当前分支。智能体每轮结束后，Git 插件还会记录这一轮修改了哪些文件。当前分支可以重新查询，当时的改动却无法靠重读当前分支还原。插件开发者应当从 `setup(ctx)` 就能看出这两种数据各放在哪里。

## 现状与证据

提交 `637913849407` 的[双窗口试跑](https://github.com/CherryHQ/cherry-studio/pull/31144/artifacts/1)记录了 #42 的详情请求次数。打开两个窗口共请求一次，评论 #43 后没有额外请求，手动刷新时请求一次。该试跑只统计了详情读取。迁移后应保持这些结果。

- [适配器](../../../../plugins/github/src/server/githubAdapter.ts)已按筛选条件区分列表。评论 PR 时会清空全部收件箱和工作区缓存，评论 Issue 时会清空全部 Issue 列表。[RPC 处理器](../../../../plugins/github/src/server/index.ts)另行发送事件。[视图提供方](../../../../plugins/github/src/server/surfaces.tsx)按主机匹配收件箱，按事件类型匹配 Issue 页面。
- 插槽传入 `authForHost` 时会绕过工作区缓存。[智能体上下文](../../../../plugins/github/src/server/agentContext.ts)另外维护一份映射，适配器的全局计数器一变就丢弃所有工作区的记录。
- 插件专用的 SWR 桥接只在单个窗口内共享状态。最后两个消费者是[快捷操作](../../../../src/renderer/components/plugins/versionControl/useVcsActions.ts)和[变更区](../../../../src/renderer/components/plugins/versionControl/VcsChangesSection.tsx)。两者都读状态，变更区还读取工作树文件。隔离的 WebView 有自己的运行环境。关闭所有窗口后，工具调用仍需要数据，此时两者都无法提供。
- [ServerPluginContext](../../../../packages/plugin-sdk/src/server/index.ts) 公开 `ctx.memoryCache`、`ctx.persistCache` 和 `ctx.cache`。[注册服务](../../../../src/main/services/plugins/PluginRegistryService.ts)用前两个句柄构造第三个入口。[命名缓存](../../../../packages/plugin-sdk/src/server/cache.ts)已经负责加载数据、合并请求和控制刷新顺序。[SDK 指南](../../../../packages/plugin-sdk/README.md)要求开发者自行协调失效、事件和 `shouldRefresh`。
- [Git 分支选择器](../../../../plugins/vcs/src/server/gitRefReader.ts)在内存中保留探测任务和在途请求。[回合快照](../../../../plugins/vcs/src/server/turnSnapshots.ts)和 [GitHub 列表偏好](../../../../plugins/github/src/server/pages.ts)直接使用持久缓存句柄。[评审会话关联](../../../../plugins/github/src/server/pageAgent.ts)保存在插件存储中，决定当前 PR 能打开或删除哪些会话。GitHub 保存仓库列表首页供预览，创建工作区时会拒绝过期结果。

## 限界上下文与领域模型

**查询**向本地 Git 工作树或 GitHub 等权威来源获取当前结果。**快照**记录某个时刻的观察值。清除快照后，历史记录可能出现空缺，不能用当前数据补写过去的记录。

插件服务端逐次校验读取权限，再合并等价请求。**订阅**将活跃视图与它正在展示的查询关联起来。**修订号**通知视图按自身权限重新读取。

GitHub 在同一次激活期间按已验证的主机和登录周期隔离查询。凭据变化也开启新的登录周期。使用不透明的身份标识，查询键、消息和日志中均不得包含凭据。

| 查询 | 还需区分的条件 | 哪些变化会影响它 |
| --- | --- | --- |
| PR 或 Issue 详情 | 资源类型、规范化后的所有者和仓库名、编号、请求的数据范围 | 写入该条目。跟随 PR 最新版本的差异随之更新，指定提交的比较仍绑定原来的提交。 |
| 收件箱或 Issue 列表 | 类型、可选仓库、搜索词、筛选、排序、每页数量和游标 | 可能影响成员、顺序、计数或展示字段的变化。当前页没有的条目也可能进入列表。 |
| 工作区状态 | 解析后的工作树、相关会话、实际远端、源分支和目标分支 | 该范围内的本地变化，或关联的远端 PR 和分支变化。尚无 PR 的分支也要感知 PR 创建。 |
| PR 制品 | 已验证凭据下的仓库、PR 编号和最新提交 SHA | 同一 SHA 也可能出现新报告。保留[制品读取规则](../../implemented/feature/2026-12-26-github-pr-artifacts.md)。 |
| 本地 Git 分支和引用 | 解析后的工作树与所请求的引用列表，按需区分页大小、搜索词、偏移和置顶引用 | 分支切换、关联工作树变化、外部修改引用。选择器可复用观察结果，写入前必须检查 Git 实时状态。 |
| 本地 Git 状态与工作树文件 | 解析后的工作树与数据范围（`changes.status` 或 `changes.working`） | 本地操作即使在后续步骤失败，也可能已修改这两项。重新挂载和恢复焦点时要能看到外部编辑。 |

## 所有权与边界

宿主控制激活、授权、清缓存和视图生命周期。SDK 为每次激活管理独立的内存查询客户端，按插件和命名空间隔离可清除的条目。插件定义查询键、加载逻辑、有效期和每次写入的影响范围。按[插槽与页面契约](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)，动作绑定和审批仍由宿主管理，草稿和选择仍由视图保留。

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
- 缓存命中不授予任何权限。[MCP](../../implemented/architecture/2026-12-29-official-plugin-hosted-mcp.md)仍需检查挂载、审批、工作区、远端和当前账号。只有数据范围等价时才能共享，摘要不能替代详情。
- 漏收通知不能让失效结果重新变为有效。晚到的成功或失败都不能覆盖较新的结果。读取修订号本身不能产生新修订号。

## 生命周期、故障与恢复

1. 将当前可见的查询绑定到已接受的页面模型或插槽实例。更换筛选条件、页签或作用域时替换订阅。悬停预取和智能体单次读取不留常驻观察者。挂起、关闭、崩溃或最后一次退订时释放订阅。恢复时验证身份并读取当前结果。
2. 写入后，先取消受影响的旧请求或阻止其结果生效，再将相关查询标记为过期。活跃查询重新验证一次，非活跃查询等到下次读取。如果 CLI 发出请求后超时，重新读取相关数据，既不重放写入，也不报告成功。
3. 通过现有的[页面通知流](../../../../src/main/services/plugins/PageActions.ts)或插槽通知只发送最新修订号。页面正在审批或执行命令时暂缓通知。读取暂时失败时提供重试，只能保留同一查询键下仍有权查看的结果。
4. 清缓存时，宿主递增缓存代次，取消旧请求，清除该插件的查询、内存条目和磁盘快照。`ctx.storage` 和 `ctx.secrets` 保持不变。在同一客户端上恢复活跃订阅，保留草稿。登录状态或凭据变化后，GitHub 先撤销相关订阅并丢弃旧身份的结果和预览，再允许复用。
5. 初始化失败、放弃暂存、禁用、清除数据、卸载或[切换激活版本](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)都会结束对应的激活。即使清理失败，也要释放观察者、定时器和客户端。异步生成的快照、查询结果或修订号在提交前都要校验激活状态和缓存代次。各操作仍遵循[现有数据保留规则](../../implemented/architecture/2026-12-03-plugin-persistence.md)。
6. 快照缺失、格式错误或过期时按未命中处理。写入超过配额时，写入方必须能得知失败。回合快照保存失败时不发送保存成功通知。预览写入失败不影响已成功的实时查询。

## 可证伪假设与重审条件

现有修订通知通道应足以承载更新。如果切换筛选条件后旧列表仍然活跃，或无关窗口发起查询，先核对订阅生命周期和查询键。如果打包后的服务端无法拦截晚到的结果或限制缓存容量，相关资源继续由原实现管理，直到失败用例通过。

清除回合快照不应影响工作区。如果丢失一条记录会破坏工作区归属或导致用户创作的内容丢失，应先将这类记录迁入 `ctx.storage`，再退役原路径。

## 考虑过的替代方案

- 将客户端打进 GitHub 包可以独立升级，但每位插件作者都要自己选库、接入宿主的清理流程。若所有插件共用一个客户端，插件又能查看其他插件的数据或使其失效。
- 各页面独立使用 SWR 或 React Query 时，其他窗口、插槽和无界面调用仍需要共享的数据来源。
- 给 `ctx.cache` 增加 `invalidateWhere` 可以按条件清理条目，但通知视图仍要维护另一套事件过滤规则。在 SDK 自建查询引擎还会重复实现订阅和取消。
- 同时保留 `namespace.read` 和 `ctx.query` 会让同一次读取有两套独立的过期规则。持久化整个查询客户端还会恢复本应重新验证的账号数据。只持久化明确选定的快照。
- 只匹配屏幕上已有的行会漏掉新条目、分页重排和状态切换。在本地复刻 GitHub 搜索也无法准确判断远端独有的筛选条件。

## 提案

**开发入口。** 在 `ServerPluginContext` 上通过 `readonly query: QueryClient` 提供 TanStack 原生的 [QueryClient](https://tanstack.com/query/latest/docs/reference/QueryClient)。插件服务端运行在 Cherry 内，本地 Git 命令和远端 API 都可以作为查询来源。在 SDK 指南首个 `setup(ctx)` 示例中并列展示共享查询和显式保存快照，并在两个属性的 JSDoc 中说明选择依据。开发者无需创建客户端、添加清单字段或申请额外权限。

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

将 `ctx.memoryCache` 和 `ctx.persistCache` 收回宿主内部。从公开缓存 API 移除命名空间的 `read` 方法、`force`、请求回调、序号分配和全局失效操作。SDK 服务端入口停止导出底层句柄、`createPluginCache` 和加载器类型。只有宿主能清空整个插件的缓存。删除键值条目不会触发查询。

**SDK 交付。** SDK 声明 `@tanstack/query-core` 依赖，桌面端将其与[宿主提供的服务端入口](../../../../src/main/features/plugins/package/official/link.ts)一起打包。通过 `@cherrystudio/plugin-sdk/server` 导出 [QueryObserver](https://tanstack.com/query/latest/docs/reference/QueryObserver) 和 `QueryClient` 类型。插件沿用已有的 SDK 对等依赖。SDK 共享根入口、Worker 和页面不引入查询运行时。查询键、客户端和库类型均不进入 RPC、事件或 GenUI。

SDK 为 `staleTime`、`gcTime` 和读取重试次数设置有限的默认值，插件可按资源调整。宿主仍按现有审批流程授权并执行命令。查询不得触发或重放写入。

**订阅边界。** 沿用[类型安全的页面调用](../../../../plugins/github/src/server/pages.ts)和[宿主的视图更新通道](../../../../src/main/services/plugins/SurfacePublication.ts)。宿主为每个活跃消费者提供限定作用域的变更回调和生命周期信号。单次请求的取消信号只对该请求有效。服务端从校验通过的读取中推导查询键，将每次订阅返回的退订函数绑定到对应消费者的生命周期。页面无法订阅任意查询键，也收不到其他页面的结果。

**结果交付。** 先订阅再读取首份快照，避免漏掉读取与订阅之间的并发写入。合并同一视图的多次变化，仅在展示的数据或错误发生变化时通知。收到修订号后读取已接受的结果，无需强制重新加载。暂缓通知不能推迟权限撤销，也不能延长审批有效期。

**写入。** 服务端用 `invalidateQueries` 统一判断受影响的查询，覆盖已验证的条目、关联工作区和结果可能变化的列表。关闭 Issue 会同时影响打开和已关闭列表。同一搜索中受影响的分页都要失效。能确定无关的主机、仓库和资源类型应排除。目标信息不全时，只在已知范围内扩大失效范围。保留有独立消费者的类型安全事件，例如 Git 的会话目标分支变化。GitHub 自己的视图不再因同一次写入的事件重复取数。

**原生版本控制。** Git 在同一激活实例中通过查询客户端共享 `changes.status` 和 `changes.working`。控件先订阅工作区变化，再经类型安全的 RPC 读取数据。控件管理自己的显示和请求生命周期。切换激活实例、切换工作区或卸载时，释放旧订阅并丢弃迟到响应。返回时重新读取 Git，刷新时保留提交内容和已选文件。发布变更前让对应工作树的两类查询失效，覆盖提交成功但推送失败的情形。其他工作树仍可复用原结果。

**刷新。** 保留现有按钮和[用户操作校验](../../../../src/main/services/plugins/PluginPageService.ts)。当前已验证的查询和可选的焦点条目各刷新一次。页面不能请求 `force`。重新获得焦点或恢复连接时复查过期数据。保留[插槽每分钟一次的刷新](../../../../src/renderer/services/SurfaceViews.ts)，与可见页面对同一查询的检查合并。[服务端环境](https://github.com/TanStack/query/blob/main/packages/query-core/src/queryObserver.ts)不会启动浏览器的重新请求定时器，由宿主提供可见性和调度信号。保留现有容量上限，停止非活跃视图的后台任务。

## 兼容性与迁移

此变更调整了[服务端上下文](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)。尚未发布的 SDK、宿主生命周期和 Git、GitHub 两个插件包一并交付。迁完所有调用方（包括独立适配器测试）后，移除底层句柄和旧加载器。只保留一套契约，不发布别名或备用客户端。面向已发布的宿主时，遵循 [SDK 兼容规则](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)声明所需的宿主版本范围。

按资源逐类迁移[现有缓存](../../implemented/architecture/2026-12-26-plugin-cache-consistency-model.md)和 [Git 与 GitHub 数据投影](../../implemented/feature/2026-12-03-git-github-plugins.md)。每次迁移同时移除该类资源的旧缓存和重复刷新入口。

- **GitHub 查询。** 收件箱、Issue、详情、制品和工作区状态由 `ctx.query` 共享。智能体上下文从对应的工作区查询结果生成。冷读取仍最多等待 400 毫秒，结果在 60 秒内有效，回退到旧结果的时限仍为 10 分钟。身份变化或显式失效后禁止回退到之前的结果。
- **仓库选择器。** 实时查询各页。仅将校验通过的首页预览存入 `ctx.cache`，最多保留 24 小时，按已验证的账号、主机、仓库根目录和每页数量隔离。重新检查本地克隆状态。恢复的预览在实时读取成功前始终标为过期。只有通过账号校验的最新结果才能生成可选的工作区来源。
- **GitHub 页面。** 列表偏好按账号和路由保存在开启持久化的 `ctx.cache` 命名空间。评审会话元数据及其与账号、PR 的关联继续保存在 `ctx.storage`。打开或删除会话前校验关联。只有确认会话不存在时才移除失效的关联，暂时读取失败时保留关联以便重试。
- **本地 Git。** 分支选择器共享的探测请求和引用列表迁到 `ctx.query`。保留列表 5 秒有效期和最多 4 个工作区的限制。修改工作树前重新检查 Git。每轮的树对象 ID 和改动摘要通过持久化的 `ctx.cache` 保存，按工作树和会话区分。宿主继续管理工作树归属，插件配置和目标分支仍由 `ctx.storage` 保存。

原生控件的两类读取都迁到服务端后，退役 `usePluginQuery`、`useHostPluginQuery`、`PluginQueryHostManager`、插件专用的 SWR Provider、专属类型和事件触发缓存刷新的逻辑。独立消费者共用的事件通道与宿主自身的 `useDataApi` 等 SWR 用法保留。渲染进程再维护一套查询缓存会让各窗口重新分管同一份数据。

逐项用打包产物对照基线。保留 React 页面、Worker 布局、类型安全的 RPC、身份验证和用户设置。实现交付时同步更新 SDK 指南、[插件参考文档](../../../../docs/dev/references/plugin/README.md)和相关决策。

## 验收标准

- AC1 — 两个窗口打开 #42 共读取一次详情，评论 #43 后不额外读取 #42。手动刷新 #42 一次，两个窗口共用一次请求并同时更新。保留各自的草稿和选择。（验证：打包后的 Electron 试跑）
- AC2 — 仓库 A 的写入更新受影响的筛选列表和未筛选列表，包括关闭 Issue 前后所属的两个列表及发生重排的分页。无关仓库 B、其他主机和另一种资源均无额外列表请求。（验证：GitHub 适配器请求计数）
- AC3 — 创建 PR 后，原本没有 PR 的分支及其对应的多个克隆都能看到新 PR。修改某个会话的目标分支后，无关会话和智能体摘要仍命中缓存。首次读取缓慢时，智能体遵守冷读取等待上限。（验证：工作区和智能体集成测试）
- AC4 — 隐藏或已释放的视图不会发起周期读取。数据过期后返回能看到外部变化。首次读取期间的写入能同步到两个窗口。读取途中关闭一个窗口不影响另一个窗口。修订通知不会形成刷新循环。（验证：可控制时间的 Electron 测试）
- AC5 — 写入、清缓存、凭据变更或切换激活版本后，晚到的成功或错误都不能让过期数据重新出现。超时写入只执行一次。审批期间延迟通知，不重复执行命令。（验证：延迟 CLI 响应与页面生命周期测试）
- AC6 — 所有视图关闭后，获授权的 MCP 调用仍可使用。挂载撤销、仓库变化或账号不符时无法复用旧结果。页面请求无法绕过刷新授权。（验证：MCP 和页面集成测试）
- AC7 — 两个视图复用同一已验证版本的完整制品列表。部分失败会保留该列表，手动刷新能发现同一 SHA 上的新报告，浏览量超过容量上限后保留的条目数量仍然有界。（验证：制品和缓存测试）
- AC8 — 开发者跟随 SDK 指南，在有类型提示的 `setup(ctx)` 中使用 `ctx.query`，通过服务端入口订阅。示例能通过类型检查并作为独立插件包运行，无需直接依赖或打包 TanStack，也无需额外导入宿主模块。页面收到的失效通知只有修订号。Git 控件的刷新行为保持不变。（验证：SDK 示例、包构建和宿主集成测试）
- AC9 — 两个插件使用同一查询键时各自独立加载。读取期间清空其中一个插件的缓存，仅该插件的活跃消费者刷新一次。初始化失败或放弃暂存后没有活跃订阅。重新激活时查询从空状态开始，收不到上一次的结果、错误或通知。（验证：延迟读取和可控时间下的注册服务生命周期测试）
- AC10 — SDK 使用方能存取有类型的快照，全程不触发加载。公开类型和打包后的服务端都不再暴露底层句柄或缓存加载器。Git 和 GitHub 只用这套契约即可构建和激活。（验证：SDK 正反类型用例与打包激活测试）
- AC11 — 重启后只有未过期的持久条目仍可读取。过期、删除、清空命名空间或替换被拒后，旧值不会重新出现。采集期间清缓存会阻止迟到的写入，下次采集可以正常保存。配置、工作树绑定、凭据和其他插件不受影响。插件内存条目在零时长和到期瞬间均不可读。回滚和停用会释放作用域，其他宿主调用方的过期规则不变。（验证：宿主缓存、注册服务和磁盘测试覆盖作用域隔离、过期边界、重启、配额不足和延迟写入）
- AC12 — 无网络时两个选择器共享一次本地分支读取，切换分支后都显示新分支。重开同一会话可恢复回合快照。保存失败不发送成功通知。清除快照不改变工作树。（验证：真实 Git 仓库与回合钩子测试）
- AC13 — 重启后只有匹配的账号可见过期的首页预览。预览不能授权克隆。退出或切换账号会移除预览，实时刷新会替换预览。列表偏好与关联会话只对匹配的账号恢复。清缓存会删除列表偏好，保留评审会话和关联。其他账号或 PR 不能使用该关联。（验证：仓库选择器、工作区和评审页面集成测试）
- AC14 — 同一工作树的两个原生控件和第二个窗口共用一次并发状态读取。写入部分成功时，只刷新该工作树的状态和文件，各读取一次。其他工作树没有额外读取。切换工作区、重新挂载或外部编辑后返回都能读到最新状态。清缓存或停用后的旧响应不能覆盖新状态。刷新保留提交草稿和文件选择。插件专用 SWR 桥接已移除，宿主原有 SWR 仍正常工作。（验证：Git RPC 调用计数、原生控件生命周期和宿主数据测试）

## 风险

原生 API 的兼容成本由 SDK 承担。库升级时用已打包的插件验证。宽泛搜索仍可能需要重新读取多页。应分别统计列表、工作区和详情请求，通过多窗口并发和慢网络场景排查定时器与观察者引起的重复请求。

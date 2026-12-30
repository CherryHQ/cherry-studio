# Agent Note: 插件 SDK 提供服务端查询，GitHub 各入口共享读取结果

Status: proposed

[English](2026-12-30-github-server-queries.md) | 中文

## 问题

评审者在收件箱和会话面板里同时打开 PR #42，写下草稿，然后评论 #43。两个窗口都应保留已读到的 #42，无需重新获取。按最近活动排序的收件箱可能需要把 #43 移到顶部，筛选了其他仓库的收件箱则无需动作。在任一窗口手动刷新 #42，两个窗口都应更新，草稿仍留在原处。

目前，清理缓存和通知视图各自判断哪些查询受影响。每增加一种操作，都得同时维护两套规则。

插件开发者从 `setup(ctx)` 开始写代码时，也需要知道在哪里发起共享查询。如果只有 GitHub 插件内部有范例，下一个插件的作者还得自己摸索如何复用请求、响应清缓存操作，以及在禁用时释放订阅。

## 现状与证据

提交 `637913849407` 的[双窗口试跑](https://github.com/CherryHQ/cherry-studio/pull/31144/artifacts/1)记录了 #42 的详情请求次数。打开两个窗口共请求一次，评论 #43 后没有额外请求，手动刷新时请求一次。该试跑只统计了详情读取。迁移后应保持这些结果。

- [适配器](../../../../plugins/github/src/server/githubAdapter.ts)已按筛选条件区分列表。评论 PR 时会清空全部收件箱和工作区缓存，评论 Issue 时会清空全部 Issue 列表。[RPC 处理器](../../../../plugins/github/src/server/index.ts)另行发送事件。[视图提供方](../../../../plugins/github/src/server/surfaces.tsx)按主机匹配收件箱，按事件类型匹配 Issue 页面。
- 插槽传入 `authForHost` 时会绕过工作区缓存。[智能体上下文](../../../../plugins/github/src/server/agentContext.ts)另外维护一份映射，适配器的全局计数器一变就丢弃所有工作区的记录。
- [宿主的 SWR](../../../../src/renderer/services/plugins/pluginUiQuery.ts)在单个窗口内共享状态。隔离的 WebView 有自己的运行环境。关闭所有窗口后，工具调用仍需要数据，此时两者都无法提供。
- [ServerPluginContext](../../../../packages/plugin-sdk/src/server/index.ts) 通过 `ctx.cache` 提供命名缓存。[SDK 指南](../../../../packages/plugin-sdk/README.md)要求开发者自行协调缓存失效、事件和 `shouldRefresh`。[注册服务](../../../../src/main/services/plugins/PluginRegistryService.ts)已为每次激活创建上下文并跟踪清缓存操作。

## 限界上下文与领域模型

远端数据以 GitHub 为准。GitHub 插件服务端先确认调用方可读取的内容，再把等价的读取归为同一个**查询**。**订阅**将活跃视图与它正在展示的查询关联起来。**修订号**通知视图按自身权限重新读取。

在同一次激活期间，按已验证的主机和登录周期隔离查询。凭据变化也开启新的登录周期。使用不透明的身份标识，查询键、消息和日志中均不得包含凭据。

| 查询 | 还需区分的条件 | 哪些变化会影响它 |
| --- | --- | --- |
| PR 或 Issue 详情 | 资源类型、规范化后的所有者和仓库名、编号、请求的数据范围 | 写入该条目。跟随 PR 最新版本的差异随之更新，指定提交的比较仍绑定原来的提交。 |
| 收件箱或 Issue 列表 | 类型、可选仓库、搜索词、筛选、排序、每页数量和游标 | 可能影响成员、顺序、计数或展示字段的变化。当前页没有的条目也可能进入列表。 |
| 工作区状态 | 解析后的工作树、相关会话、实际远端、源分支和目标分支 | 该范围内的本地变化，或关联的远端 PR 和分支变化。尚无 PR 的分支也要感知 PR 创建。 |
| PR 制品 | 已验证凭据下的仓库、PR 编号和最新提交 SHA | 同一 SHA 也可能出现新报告。保留[制品读取规则](../../implemented/feature/2026-12-26-github-pr-artifacts.md)。 |

## 所有权与边界

宿主控制激活、授权、清缓存和视图生命周期。SDK 为每个插件的每次激活提供独立的内存查询客户端，并负责释放。各插件定义自己的查询键、加载逻辑、有效期和每次写入的影响范围。GitHub 首先接入。按[插槽与页面契约](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)，动作绑定和审批仍由宿主管理，草稿和选择仍由视图保留。

```mermaid
flowchart LR
  View["Slot or WebView"] -->|read| Host["Host authorization"]
  Host -->|scoped read| Server["GitHub Server"]
  Agent["Agent context or MCP"] -->|authorized one-time read| Server
  Write["GitHub write"] -->|changed item| Server
  Git["Git branch event"] -->|workspace and session| Server
  Server -->|read, observe, invalidate| Client["SDK ctx.query per activation"]
  Lifecycle["Host activation and cache epoch"] -->|create, clear, dispose| Client
  Client -->|run plugin loader once| Remote["Git or GitHub"]
  Client -->|changed result| Server
  Server -->|notify affected reader| Host
  Host -->|revision| View
```

## 不变量

- 不同插件或同一插件的两次激活即使用了相同的键，结果、请求和通知也彼此隔离。同一资源只由一处管理缓存。查询结果只保留在内存中，不再向 `ctx.cache` 写入副本。
- 每个等价查询只有一份结果，同一时刻最多只有一次有效加载。每个调用方都要在复用前和交付前通过自己的权限检查。关闭一个视图不能中断其他消费者仍需要的读取。
- 缓存命中不授予任何权限。[MCP](../../implemented/architecture/2026-12-29-official-plugin-hosted-mcp.md)仍需检查挂载、审批、工作区、远端和当前账号。只有数据范围等价时才能共享，摘要不能替代详情。
- 漏收通知不能让失效结果重新变为有效。晚到的成功或失败都不能覆盖较新的结果。读取修订号本身不能产生新修订号。

## 生命周期、故障与恢复

1. 将当前可见的查询绑定到已接受的页面模型或插槽实例。更换筛选条件、页签或作用域时替换订阅。悬停预取和智能体单次读取不留常驻观察者。挂起、关闭、崩溃或最后一次退订时释放订阅。恢复时验证身份并读取当前结果。
2. 写入后，先取消受影响的旧请求或阻止其结果生效，再将相关查询标记为过期。活跃查询重新验证一次，非活跃查询等到下次读取。如果 CLI 发出请求后超时，重新读取相关数据，既不重放写入，也不报告成功。
3. 通过现有的[页面通知流](../../../../src/main/services/plugins/PageActions.ts)或插槽通知只发送最新修订号。页面正在审批或执行命令时暂缓通知。读取暂时失败时提供重试，只能保留同一查询键下仍有权查看的结果。
4. 清缓存时，宿主递增缓存代次。SDK 取消旧请求并清空对应客户端的缓存。在同一客户端上按新代次恢复活跃视图的订阅，保留草稿。检测到登录状态或凭据变化时，GitHub 先撤销相关订阅并移除该身份的结果，再允许复用。
5. 初始化失败、放弃暂存、禁用、清除数据、卸载或[切换激活版本](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)都会结束对应的激活。即使插件清理失败，也要释放这次激活的观察者、定时器和客户端。发布结果或修订号前检查激活状态和缓存代次，即使取消失败，晚到的结果也无法传到下一次激活。

## 可证伪假设与重审条件

现有修订通知通道应足以承载更新。如果切换筛选条件后旧列表仍然活跃，或无关窗口发起查询，先核对订阅生命周期和查询键。如果打包后的服务端无法拦截晚到的结果或限制缓存容量，相关资源继续由原实现管理，直到失败用例通过。

## 考虑过的替代方案

- 将客户端打进 GitHub 包可以独立升级，但每位插件作者都要自己选库、接入宿主的清理流程。若所有插件共用一个客户端，插件又能查看其他插件的数据或使其失效。
- 各页面独立使用 SWR 或 React Query 时，其他窗口、插槽和无界面调用仍需要共享的数据来源。
- 给 `ctx.cache` 增加 `invalidateWhere` 可以按条件清理条目，但通知视图仍要维护另一套事件过滤规则。在 SDK 自建查询引擎还会重复实现订阅和取消。
- 只匹配屏幕上已有的行会漏掉新条目、分页重排和状态切换。在本地复刻 GitHub 搜索也无法准确判断远端独有的筛选条件。

## 提案

**开发入口。** 在 `ServerPluginContext` 上增加 `readonly query: QueryClient`。每个插件服务端都能从 `setup(ctx)` 直接取得 TanStack 原生的 [QueryClient](https://tanstack.com/query/latest/docs/reference/QueryClient)。共享异步读取用 `ctx.query`，需要自行管理的条目用 `ctx.cache`，例如仓库选择器的持久缓存。在两个属性的 JSDoc 和 SDK 指南的第一个服务端示例中写明选择依据。开发者无需创建客户端、添加清单字段或申请额外权限。

在已获授权的处理器中，单次读取和活跃视图复用插件定义的查询键与加载函数。加载函数使用查询自身的取消信号。写入确认成功后，让受影响的查询失效。

```ts
import { QueryObserver } from '@cherrystudio/plugin-sdk/server'

const client = ctx.query
const options = { queryKey: detailKey, queryFn: loadDetail }
const read = () => client.query(options)
const subscribe = () => new QueryObserver(client, options).subscribe(onResult)
const invalidate = () => client.invalidateQueries({ queryKey: detailKey, exact: true })
```

**SDK 交付。** SDK 声明 `@tanstack/query-core` 依赖，桌面端将其与[宿主提供的服务端入口](../../../../src/main/features/plugins/package/official/link.ts)一起打包。通过 `@cherrystudio/plugin-sdk/server` 导出 [QueryObserver](https://tanstack.com/query/latest/docs/reference/QueryObserver) 和 `QueryClient` 类型。插件沿用已有的 SDK 对等依赖。SDK 共享根入口、Worker 和页面不引入查询运行时。查询键、客户端和库类型均不进入 RPC、事件或 GenUI。

SDK 为 `staleTime`、`gcTime` 和读取重试次数设置有限的默认值，插件可按资源调整。宿主仍按现有审批流程授权并执行命令。查询不得触发或重放写入。

**订阅边界。** 沿用[类型安全的页面调用](../../../../plugins/github/src/server/pages.ts)和[宿主的视图更新通道](../../../../src/main/services/plugins/SurfacePublication.ts)。宿主为每个活跃消费者提供限定作用域的变更回调和生命周期信号。单次请求的取消信号只对该请求有效。服务端从校验通过的读取中推导查询键，将每次订阅返回的退订函数绑定到对应消费者的生命周期。页面无法订阅任意查询键，也收不到其他页面的结果。

**结果交付。** 先订阅再读取首份快照，避免漏掉读取与订阅之间的并发写入。合并同一视图的多次变化，仅在展示的数据或错误发生变化时通知。收到修订号后读取已接受的结果，无需强制重新加载。暂缓通知不能推迟权限撤销，也不能延长审批有效期。

**写入。** 服务端用 `invalidateQueries` 统一判断受影响的查询，覆盖已验证的条目、关联工作区和结果可能变化的列表。关闭 Issue 会同时影响打开和已关闭列表。同一搜索中受影响的分页都要失效。能确定无关的主机、仓库和资源类型应排除。目标信息不全时，只在已知范围内扩大失效范围。保留有独立消费者的类型安全事件，例如 Git 的会话目标分支变化。GitHub 自己的视图不再因同一次写入的事件重复取数。

**刷新。** 保留现有按钮和[用户操作校验](../../../../src/main/services/plugins/PluginPageService.ts)。当前已验证的查询和可选的焦点条目各刷新一次。页面不能请求 `force`。重新获得焦点或恢复连接时复查过期数据。保留[插槽每分钟一次的刷新](../../../../src/renderer/services/SurfaceViews.ts)，与可见页面对同一查询的检查合并。[服务端环境](https://github.com/TanStack/query/blob/main/packages/query-core/src/queryObserver.ts)不会启动浏览器的重新请求定时器，由宿主提供可见性和调度信号。保留现有容量上限，停止非活跃视图的后台任务。

## 兼容性与迁移

先一并交付 SDK 入口和宿主生命周期管理，再分发依赖 `ctx.query` 的插件包。已发布的宿主遵循[宿主 SDK 兼容规则](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)，尚未发布的契约只保留一条路径。只用 `ctx.cache` 的插件继续正常工作。

迁移[缓存决策](../../implemented/architecture/2026-12-26-plugin-cache-consistency-model.md)和 [GitHub 数据投影](../../implemented/feature/2026-12-03-git-github-plugins.md)中的 GitHub 读取。宿主 SWR 桥接、仓库选择器的持久缓存、身份验证和其他插件保持不变。智能体上下文从对应的工作区查询结果生成。冷读取仍最多等待 400 毫秒，结果在 60 秒内有效，回退到旧结果的时限仍为 10 分钟。身份变化或显式失效后禁止回退到之前的结果。

每次迁移一类资源，同时移除该类资源的旧缓存和重复刷新入口。退役每条旧路径前，用打包产物对照基线。保留现有 React 页面、Worker 布局、类型安全的 RPC 和用户设置。实现交付时再更新[插件参考文档](../../../../docs/dev/references/plugin/README.md)。

## 验收标准

- AC1 — 两个窗口打开 #42 共读取一次详情，评论 #43 后不额外读取 #42。手动刷新 #42 一次，两个窗口共用一次请求并同时更新。保留各自的草稿和选择。（验证：打包后的 Electron 试跑）
- AC2 — 仓库 A 的写入更新受影响的筛选列表和未筛选列表，包括关闭 Issue 前后所属的两个列表及发生重排的分页。无关仓库 B、其他主机和另一种资源均无额外列表请求。（验证：GitHub 适配器请求计数）
- AC3 — 创建 PR 后，原本没有 PR 的分支及其对应的多个克隆都能看到新 PR。修改某个会话的目标分支后，无关会话和智能体摘要仍命中缓存。首次读取缓慢时，智能体遵守冷读取等待上限。（验证：工作区和智能体集成测试）
- AC4 — 隐藏或已释放的视图不会发起周期读取。数据过期后返回能看到外部变化。首次读取期间的写入能同步到两个窗口。读取途中关闭一个窗口不影响另一个窗口。修订通知不会形成刷新循环。（验证：可控制时间的 Electron 测试）
- AC5 — 写入、清缓存、凭据变更或切换激活版本后，晚到的成功或错误都不能让过期数据重新出现。超时写入只执行一次。审批期间延迟通知，不重复执行命令。（验证：延迟 CLI 响应与页面生命周期测试）
- AC6 — 所有视图关闭后，获授权的 MCP 调用仍可使用。挂载撤销、仓库变化或账号不符时无法复用旧结果。页面请求无法绕过刷新授权。（验证：MCP 和页面集成测试）
- AC7 — 两个视图复用同一已验证版本的完整制品列表。部分失败会保留该列表，手动刷新能发现同一 SHA 上的新报告，浏览量超过容量上限后保留的条目数量仍然有界。（验证：制品和缓存测试）
- AC8 — 开发者跟随 SDK 指南，在有类型提示的 `setup(ctx)` 中使用 `ctx.query`，通过服务端入口订阅。示例能通过类型检查并作为独立插件包运行，无需直接依赖或打包 TanStack，也无需额外导入宿主模块。页面收到的失效通知只有修订号。Git 控件的刷新行为保持不变。（验证：SDK 示例、包构建和宿主集成测试）
- AC9 — 两个插件使用同一查询键时各自独立加载。读取期间清空其中一个插件的缓存，仅该插件的活跃消费者刷新一次。初始化失败或放弃暂存后没有活跃订阅。重新激活时从空缓存开始，收不到上一次的结果、错误或通知。（验证：延迟读取和可控时间下的注册服务生命周期测试）

## 风险

原生 API 的兼容成本由 SDK 承担。库升级时用已打包的插件验证。宽泛搜索仍可能需要重新读取多页。应分别统计列表、工作区和详情请求，通过多窗口并发和慢网络场景排查定时器与观察者引起的重复请求。

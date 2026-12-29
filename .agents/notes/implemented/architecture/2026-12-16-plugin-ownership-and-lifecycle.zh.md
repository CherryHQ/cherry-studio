# Agent Note: 插件状态所有权、服务依赖与失败处理契约

Status: implemented

[English](2026-12-16-plugin-ownership-and-lifecycle.md) | 中文

[首发简化提案](../../proposed/simplification/2026-12-29-plugin-contribution-declarations.md)计划移除可执行 UI 清单及其按需启动的命令 Worker。声明式界面、代码注册的命令、窗口原子发布和激活清理规则仍然有效。

## Problem

停用一个包应保留用户对各 MCP 服务的选择、拒绝新调用，并让每个窗口撤下贡献。重构前，这些结果依赖多次独立写入。第二个 MCP 更新失败时，安装记录已停用，一个服务仍处于启用状态，窗口也没收到通知。渲染进程能在后续快捷键校验失败前看到菜单。旧 RPC 也可能在实例释放后报告成功。

本提案将[模块边界](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)落实到[渲染层贡献机制](../../implemented/architecture/2026-12-16-renderer-contribution-architecture.md)和[包投影](../../implemented/architecture/2026-12-12-skill-mcp-plugin-migration.md)。下文区分源码现状与拟议职责，接口签名以对应源码为准。外部安装包仍只能提供获准的静态 UI 元数据。可执行命令的验证使用宿主信任的测试插件。

## Decision

[官方插件提案](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)将这些所有权规则扩展到独立验证的原生包和托管 MCP 端点。普通包仍遵守静态导入限制。

### Ownership — 谁是唯一写入者，谁只能读取？

| 事实与身份 | 唯一写入者 | 只读消费者 | 状态与生命周期 |
| --- | --- | --- | --- |
| 按 `pluginId` 标识的包来源、修订及用户启用意图 | [PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) | 窗口宿主、设置页、执行宿主 | 内置项使用 Preference，安装包使用安装表。用户选择跨重启保留，目录修订号仅在同一主进程内排序。即使没有实例也能从目录确定来源。 |
| 按服务 ID 标识的 MCP 偏好 | [MCP 数据服务](../../../../src/main/data/services/McpServerService.ts) | MCP 目录、工具筛选器、连接入口 | 设置页写入用户意图。目录、工具与连接读取实际可用性。父级变化不得覆盖偏好。 |
| 按 `(pluginId, generation)` 标识的后端实例 | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) | 插件管理页、Workspace、RPC 调用方 | 每次激活独占自己的钩子、提供方、RPC 处理器及清理任务。静态包没有执行状态。 |
| 按窗口和插件标识的已发布贡献 | 窗口宿主持有的 [UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) | 菜单、快捷键、命令查询与 React 视图 | 消费者共享不可变快照。停用撤下活跃贡献，注销还会释放静态设置与语言资源注册。 |
| 单次调用及派发阶段 | 窗口内由 [CommandService](../../../../src/renderer/services/command/CommandService.ts) 持有，RPC 由后端会话持有 | 菜单和快捷键调用方、RPC 客户端 | 视图持有处理器直到卸载。每次调用独立取消，单个调用方不能取消共享激活。 |
| 环境与 Fork 发布 | [Workspace](../../../../src/main/ai/agents/WorkspaceEnvironmentService.ts) 选择提供方，[Fork](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) 持有日志和提交权 | 工作区目录、会话列表、Fork 对话框 | 提供方创建并补偿外部资源。重启恢复时保留未完成的清理记录。 |

#### 服务依赖与停机顺序

箭头从调用方指向依赖方。仅第一组表示容器生命周期依赖。普通方法调用无需新增托管服务。

```text
WhenReady
  PluginManagerService -> PluginRegistryService
                       -> McpCatalogService
                       -> McpRuntimeService

Main calls
  plugin IPC -> PluginManagerService -> PluginInstallationService
  RPC IPC -> PluginRegistryService -> ActivationSession
  AgentSessionForkOperations -> WorkspaceEnvironmentService -> PluginRegistryService

Renderer calls
  CherryPluginUiHostProvider -> UiPluginRegistry
  Menu / Keybinding -> read-only contribution index
  Selected action -> CommandService.execute
  PluginScopeProvider -> BoundPluginScope -> rendererPluginApi (api.window / api.agent)
```

保留现有[管理服务依赖](../../../../src/main/features/plugins/PluginManagerService.ts)。管理服务在依赖停机前先停止接收变更。管理服务在注册前就从启动清单保留内置插件 ID。启动和清空数据后，管理服务读取 Preference 决定激活哪些模块，并用这份偏好和 `getRuntime` 返回的运行快照组合目录。激活失败只影响运行状态，保留用户的启用意图。完成核对后再发布初始目录。注册表不反向调用管理服务查询安装策略。依赖提供方就绪的消费者应等待核对完成，或订阅激活事件并重试待清理任务。

SDK 导出类型、插件编写辅助函数和局部释放原语。宿主提供 IPC、持久化、授权和调度。版本控制插件在[服务端](../../../../plugins/vcs/src/server/surfaces.ts)声明插槽，[宿主控件](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx)绑定到发布者。其他提供方可复用同一契约。

#### 接口证据与职责变更

| 边界 | 当前源码可确认的行为 | 目标约束与验证 |
| --- | --- | --- |
| 安装与目录 | [管理服务](../../../../src/main/features/plugins/PluginManagerService.ts)的 `setEnabled` 返回 [SDK](../../../../packages/plugin-sdk/src/shared/index.ts) 的 `PluginDescriptorSummary`。[IPC 路由](../../../../src/shared/ipc/schemas/plugin.ts)用 `pluginDescriptorSummarySchema` 校验输出。管理服务给列表和变更事件标记进程内的目录修订号 `revision`。运行时单独维护激活代次 `generation`。 | 由管理服务统一发布安装变更。窗口必须能区分重装前后的事件顺序，不能把激活代次当作安装顺序。用同 ID 重装及旧列表迟到验证（I2、I5）。 |
| RPC 身份 | [IPC 处理器](../../../../src/main/ipc/handlers/plugin.ts)将调用传给[注册表](../../../../src/main/services/plugins/PluginRegistryService.ts)，取消时同时检查发送方和 `callId`。窗口销毁或回到池中时中止其待处理调用。 | 由 IPC 上下文提供发送方身份，宿主在接纳时绑定实例代次。用两个窗口同时使用相同调用 ID 验证取消归属（I5），用停用后的迟到响应验证结果归属（I6）。 |
| 环境与事务 | [Workspace](../../../../src/main/ai/agents/WorkspaceEnvironmentService.ts) 与 [Fork](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) 通过 `withForkProvisioner` 协作。[环境适配代码](../../../../src/main/ai/agentSession/fork/environment.ts)使用 Workspace 提供的操作。 | Workspace 统一选择提供方并保证调用范围覆盖补偿。Fork 独占提交和恢复日志。停用或崩溃后验证日志与外部资源（I4、I6）。 |
| 清单与 SDK | [管理服务](../../../../src/main/features/plugins/PluginManagerService.ts)的 `readUiManifest` 排除外部可执行清单。[IPC 路由](../../../../src/shared/ipc/schemas/plugin.ts)将返回值声明为 `z.unknown()`。[窗口宿主](../../../../src/renderer/services/plugins/uiPluginRegistry.ts)收到数据后调用[清单解析器](../../../../src/renderer/services/plugins/pluginManifest.ts)重新解析。 | 保留文件和 IPC 两处边界校验。公开位置及执行模式须与宿主许可一致。分开验证可信夹具和外部安装包（I7）。 |
| 窗口贡献 | [UI 注册表](../../../../src/renderer/services/plugins/uiPluginRegistry.ts)按插件持有激活记录。[投影函数](../../../../src/renderer/services/plugins/uiContributions.ts)从同一批记录生成插槽、面板、主题、设置、语言资源和[命令索引](../../../../src/renderer/services/command/contributions.ts)。 | 只有窗口宿主可以替换已发布的贡献。菜单和快捷键只读同一版本的索引，索引不保存组件引用。最后一项失败时检查所有通知，不能只检查最终状态（I3）。 |

**如何追踪一条命令。** 从[现有清单测试](../../../../src/renderer/services/plugins/__tests__/pluginActivation.test.ts)中的 `resource.context` 用例查看宿主实际接受的输入，再查看同文件的懒激活与卸载用例。前者检验菜单能否解析，后者检验命令和快捷键能否共享一次激活。两者都不能证明外部包能执行命令。跨进程协作的实现见 [VCS 后端](../../../../plugins/vcs/src/server/index.ts)与 [宿主控件](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx)。

### Invariants — 状态与实例变化时，哪些事实必须成立？

| ID | 场景 | 必须成立的事实 | 验收依据 |
| --- | --- | --- | --- |
| I1 | 启用、停用、升级 | 托管服务仅在自身偏好和父级都允许时可用。改变父级不得改写偏好。停止进程失败也不能让新调用获准。 | AC1, AC2 |
| I2 | 卸载后同 ID 重装 | 旧安装的迟到移除事件、清单或 RPC 结果不能影响新安装。更新失败时，仅在原授权有效期间允许保留原快照。 | AC4, AC6 |
| I3 | 最后一项无效、清理抛错 | 任何订阅者都看不到部分注册。清理异常不能留下阻止同 ID 重用的注册记录。 | AC5, AC6 |
| I4 | 提交或创建资源后崩溃 | 重启后从已提交的意图重建可用性。未发布的 Fork 资源在安全处置前保留恢复日志。不得把结果未知的写入当作失败重试。 | AC2, AC4, AC8 |
| I5 | 多窗口并发，其中一个关闭 | 相同调用 ID 仍代表独立请求。关闭窗口不能取消另一窗口的工作。旧列表响应不能覆盖新事件。 | AC3, AC6 |
| I6 | 超时、撤权、停机 | 最多启动一个动作。已撤权实例不能发布成功。受追踪的 Fork 补偿在完成前始终持有可用句柄。 | AC4, AC7, AC8 |
| I7 | 增加另一个实现 | 现有消费者仍使用公开位置和提供方契约。外部包提供的数据不能授予自身执行权限。 | AC8, AC9, AC10 |

#### 主进程如何维持这些约束

**启停。** 按插件串行处理变更。一次提交启用意图，即使停止连接失败也要发布已提交的修订。重试及启动时核对未停止的连接。MCP 沿用 [Skill 偏好规则](../../archived/bug-fix/2026-12-14-plugin-skill-enable-preference.md)。独立服务只看用户偏好，托管服务还要求父插件启用。父记录丢失时拒绝使用。单项读取、列表过滤、计数和连接准入共用此条件。升级保留用户偏好。数据库事务保持同步，进程 I/O 放在事务外。

**RPC。** 活跃调用按发送方和调用 ID 联合索引，拒绝重复的活跃键。完成时只删除本次记录。停用时先拒绝新调用，再发出取消信号。丢弃已撤销代次的迟到成功结果。已派发写入若结果不确定，明确返回该状态，禁止盲目重试。关闭窗口只取消该窗口的调用。上一代的迟到响应不能完成新调用。

**Fork。** 回调覆盖资源创建、发布和必要的补偿全过程。Workspace 在整个回调期间绑定提供方与上下文。Fork 只接触领域操作。停用时中止新工作，允许已追踪的补偿完成，再使句柄失效并释放会话。崩溃后依据日志恢复。提供方不可用时保留待清理项。

#### 窗口内的发布与释放顺序

1. **入口解析。** 主进程核对包完整性、来源和执行模式。渲染进程解码静态 IPC 结果。从明确对外开放的 `MenuId` 子集派生位置类型与运行时校验器。允许 `resource.context`，拒绝 `resource.other`，内部位置保持私有。UI 调用窗口或智能体能力时，由 [`PluginScopeProvider`](../../../../packages/plugin-sdk/src/ui/scope.ts) 在闭包中固定 `pluginId` 作用域，并由 [`rendererPluginApi`](../../../../src/renderer/services/plugins/rendererPluginApi.ts) 校验输入及核对激活生命周期。
2. **发布前编译。** 纯函数处理局部 ID、命令引用、条件、快捷键、归属和配额。替换前对照当前快照检查冲突。候选失败不发通知。只有旧来源及授权仍有效时才保留上一个有效快照。
3. **每个窗口一次发布。** 仅应用较新的修订，包括移除操作。撤下贡献后仍保留最后修订号以拒绝迟到响应。初始列表和事件按修订号合并。先准备好 UI 快照、菜单、快捷键和命令索引，再统一通知读者。初始化失败时不发布条目或语言资源变更。单独报告订阅者异常，保证其他读者仍能收到通知，注册方仍能拿到清理句柄。现有 React 视图继续持有局部处理器。Cherry 和原生菜单读取同一投影。
4. **只派发一次。** 调用视图处理器前核对视图。插件目标移除 `viewId`。替换命令派发前超时可以回退。派发后请求取消，必要时报告完成状态未知。不得仅因计时器到期再启动默认操作。事务命令始终排除在可替换清单外。
5. **按所有者释放。** 先摘除实例，再逆序释放活跃资源。注销时即使回调抛错也要完成静态资源清理、索引删除和通知，最后报告收集到的错误。迟到的激活只释放自己的工作线程，不得向新实例注册处理器。

### Subtraction — 删除哪些旧机制，是否引入第二份权威状态？

本次不新增权威状态或全局服务。目录修订号由管理服务生成，窗口保存的最近修订号只用于丢弃过期响应。菜单、命令和快捷键索引必须能从同一快照重建。删除所有索引再重建，查询结果应完全相同。

| 现有路径 | 替代方式与删除条件 |
| --- | --- |
| [Manager](../../../../src/main/features/plugins/PluginManagerService.ts) 和 [Registry](../../../../src/main/services/plugins/PluginRegistryService.ts) 都广播安装变化 | 管理服务串行处理变更并发布目录。注册表保留激活事件，移除 `installState`。 |
| 独立安装同步组件和清单生成的初始化函数 | 窗口宿主核对修订号。[清单解析器](../../../../src/renderer/services/plugins/pluginManifest.ts)只生成描述。[激活函数](../../../../src/renderer/services/plugins/pluginActivation.ts)负责内置插件初始化、可信 Worker 的按需创建和释放。 |
| 贡献桥、SDK 注册表和快捷键服务 | [导入检查](../../../../scripts/lint/__tests__/plugin-isolation-boundary.test.ts)将索引写入口限定在窗口注册表。菜单和快捷键只读索引。 |
| SDK 中的 Hook 与 RPC 注册表、无生产调用的服务端清单加载器 | 主进程持有 [Hook 注册表](../../../../src/main/services/plugins/HookRegistry.ts)。每次激活持有自己的 RPC 路由。SDK 提供契约和无状态调用函数。 |
| [Fork](../../../../src/main/ai/agentSession/fork/environment.ts) 直接查询提供方 | 创建与恢复统一经 Workspace。停用及恢复测试通过后移除 Fork 对 SDK 运行时的直接导入。 |

### Enforcement — 哪些约束由类型、依赖检查和运行测试保证？

| 保障手段 | 已有证据 | 仍需补齐的检查及失败信号 |
| --- | --- | --- |
| 类型 · I3, I7 | [MenuId](../../../../packages/protocol/src/ui/menu.ts) 约束从[清单校验器](../../../../src/shared/utils/pluginManifest.ts)推导的公开位置类型。 | 从校验器派生公开位置联合类型并约束为 `MenuId` 的子集。用类型反例覆盖内部位置、只读消费者尝试发布贡献、静态包声明可执行命令。反例意外通过编译时 CI 必须失败。 |
| 依赖 · I4, I7 | [SDK 依赖测试](../../../../packages/plugin-sdk/tests/boundary/dependencies.test.ts)和[插件导入规则](../../../../scripts/lint/__tests__/plugin-isolation-boundary.test.ts)已有部分约束。 | 禁止 Registry 反向导入 Manager，禁止 Fork 直接导入插件运行时。具体插件导入只允许出现在两个启动入口。临时加入违规导入验证门禁确实失败。 |
| SQLite 与重启 · I1, I4 | [包集成测试](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts)覆盖 Skill 偏好，[Fork 测试](../../../../src/main/ai/agentSession/fork/__tests__/publication.test.ts)覆盖补偿。 | 使用生产迁移，关闭两个 MCP 中的一个，中断父级停用并重启。比较单项读取、筛选计数和实际准入。在创建和发布之间停用提供方，恢复后检查日志。 |
| 宿主与 SDK · I2, I3, I5, I6 | [注册表测试](../../../../src/main/services/plugins/__tests__/PluginRegistryService.test.ts)覆盖过期初始化，[UI 测试](../../../../src/renderer/services/plugins/__tests__/pluginActivation.test.ts)覆盖懒激活。 | 显式暂停激活与 RPC 返回。让清理抛错，重装后再放行旧响应，并记录每次订阅通知。用虚拟时钟分别在派发前后触发超时。 |
| Electron · I5, I7 | 单元夹具能强制制造相同 ID，不能证明真实窗口归属正确。 | 用两个窗口并发调用，关闭一个并检查另一窗口的结果。分别观察移除前后的两种菜单。单独验证请求可执行模式的安装包被拒绝。 |

### Evolution — 接入第二、第三个插件要改哪些宿主代码？

以现有 [VCS 后端](../../../../plugins/vcs/src/server/index.ts)和[宿主控件](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) 为第一个实现。以下两个例子用于检验设计，均未交付。

| 接入场景 | 插件作者改什么 | 宿主允许改什么 | 哪些改动说明设计失效 |
| --- | --- | --- | --- |
| 第二个插件，工作区提供方 | 用独立提供方 ID 实现[工作区提供方契约](../../../../packages/plugin-sdk/src/server/agent/index.ts)和回滚。需要选项时复用已有插槽。 | 通过[服务端声明](../../../../packages/plugin-sdk/src/server/surfaces.ts)提供现有控件所需的信息。 | Fork 按提供方增加分支、Registry 增加专属表，或新增事务钩子。 |
| 第三个插件，外部声明式面板 | 在包清单中使用已有面板位置，提供本地化文案和声明式视图。 | 不改宿主生产代码，走既有安装流程。 | 需要启动入口导入、可执行加载器、专属 IPC 路由或针对该插件的清理代码。 |

新增特权操作等全新能力时，开放前要明确领域所有者、输入契约、授权规则和拒绝用例。给已有能力增加实现时，这些契约都应保持不变。

## Alternatives considered

- 全局生命周期容器会重复现有激活会话的职责，仍无法区分用户意图。资源继续由实例就地管理。
- 逐项撤销可以恢复最终状态，却收不回已经送达的通知。应先校验整个候选集合。
- 停机时等待所有 RPC 会让一个不响应取消的处理器阻塞停机。仅对需要补偿的受追踪操作强制等待。

## Verification

- AC1 — `migrations/sqlite-drizzle/0065_plugin_ownership.sql`、`src/main/data/services/McpServerService.ts` 与 `src/main/features/plugins/PluginManagerService.ts` 结合用户偏好与父插件启用状态投影 MCP 实际可用性；由 `src/main/data/services/__tests__/McpServerService.test.ts` 与 `src/main/features/plugins/__tests__/PluginManagerService.test.ts` 覆盖。
- AC2 — `src/main/features/plugins/PluginManagerService.ts` 按插件串行处理变更、先提交启用意图再发布单调 `catalogRevision` 并核对未完成的停止操作；由 `src/main/features/plugins/__tests__/PluginManagerService.test.ts` 覆盖。
- AC3 — `src/main/ipc/handlers/plugin.ts` 与 `src/main/services/plugins/PluginRegistryService.ts` 按发送方与 `callId` 索引活跃 RPC 调用，将取消与窗口关闭严格隔离到发起方；由 `src/main/services/plugins/__tests__/PluginRegistryService.test.ts` 覆盖。
- AC4 — `src/main/services/plugins/PluginRegistryService.ts` 维护激活代次围栏，确保停用重启用后的迟到 RPC 无法发布成功或删除新调用；由 `src/main/services/plugins/__tests__/PluginRegistryService.test.ts` 覆盖。
- AC5 — `src/renderer/services/plugins/uiPluginRegistry.ts` 与 `src/renderer/services/plugins/pluginActivation.ts` 在清理抛错后仍允许同 ID 重注册并在反复注册/注销循环中准确释放工作线程；由 `src/renderer/services/plugins/__tests__/uiPluginRegistry.test.ts` 与 `src/renderer/services/plugins/__tests__/pluginActivation.test.ts` 覆盖。
- AC6 — `src/renderer/services/plugins/uiPluginRegistry.ts` 按插件记录 `revisions` 以拒绝迟到的列表与移除事件，并在原子发布前完整校验候选贡献；由 `src/renderer/services/plugins/__tests__/uiPluginRegistry.test.ts` 覆盖。
- AC7 — `src/renderer/services/command/CommandService.ts` 校验活跃视图、从插件目标移除 `viewId` 并强制派发前后单次执行与超时规则；由 `src/renderer/services/command/__tests__/contributions.test.ts` 覆盖。
- AC8 — `src/main/ai/agents/WorkspaceEnvironmentService.ts`（`withForkProvisioner`）、`src/main/ai/agentSession/fork/AgentSessionForkOperations.ts` 与 `src/main/ai/agentSession/fork/environment.ts` 将 Fork 补偿与日志恢复与插件运行时隔离；由 `src/main/ai/agentSession/fork/__tests__/publication.test.ts` 与 `scripts/lint/__tests__/plugin-isolation-boundary.test.ts` 覆盖。
- AC9 — `packages/protocol/src/ui/menu.ts`、`src/shared/utils/pluginManifest.ts` 与 `src/main/features/plugins/PluginManagerService.ts` 约束公开菜单位置（`resource.context`）并拒绝外部可执行清单；由 `src/renderer/services/plugins/__tests__/pluginActivation.test.ts` 与 `src/main/features/plugins/__tests__/PluginManagerService.test.ts` 覆盖。
- AC10 — `packages/plugin-sdk/tests/boundary/dependencies.test.ts`、`scripts/lint/__tests__/plugin-isolation-boundary.test.ts` 与 `src/renderer/services/plugins/__tests__/uiPluginRegistry.test.ts` 验证依赖边界、启动入口隔离与派生索引重建一致性。

## Consequences

历史 MCP 记录可能已经丢失用户偏好。保留已知的关闭状态，不能从父级启用推断用户同意。只要仍可能收到过期响应，卸载重装前后的修订就必须保持顺序。迁移激活职责前先验证提供方延迟就绪的启动场景。内置消费者与包边界测试通过前保留原有 SDK 接口。

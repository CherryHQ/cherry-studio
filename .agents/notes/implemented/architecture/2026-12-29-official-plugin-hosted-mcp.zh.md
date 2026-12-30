# Agent Note: 按智能体挂载官方插件的 MCP 工具

Status: implemented

[English](2026-12-29-official-plugin-hosted-mcp.md) | 中文

## 问题

用户安装 GitHub 插件后，给智能体 A 挂载评审服务，让它查询当前工作区的 PR 42。智能体 B 也使用这个工作区，但只有 A 和它委派的子任务应该看到查询工具。如果用户在等待审批时取消挂载，之后即使同意旧请求，也不能再调用 GitHub。整个过程中，GitHub 页面都应正常使用。

## 当前行为与证据

[官方清单](../../../../src/main/features/plugins/__tests__/officialManifest.test.ts)拒绝 `contributes.mcpServers`。[社区包预览](../../../../src/main/features/plugins/package/community.ts)只检查服务键。通过验证的插件在初始化时使用[服务端 SDK](../../../../packages/plugin-sdk/src/server/index.ts)注册工厂。安装事务提交后，[注册表](../../../../src/main/services/plugins/PluginRegistryService.ts)才公开该工厂。

[智能体桥接层](../../../../src/main/ai/runtime/agentMcpServers.ts)通过[当前挂载](../../../../src/main/ai/mcp/hostedMount.ts)解析已选服务。普通聊天和未选择该服务的智能体无法取得挂载。[托管连接](../../../../src/main/ai/mcp/hostedMcp.ts)可以同时服务两个工作区，无需打开插件页面或共享可变的当前会话。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 |
| --- | --- |
| 托管服务 | 同一次安装内，`(pluginId, componentKey)` 对应稳定的 `serverId`。GitHub 插件定义局部键 `review`。展示名称可以改变。 |
| 注册 | 一个激活代次持有该键对应的工厂。工厂和连接只存在于内存中。 |
| 挂载 | 用户在某个智能体的 MCP 设置中选择 `serverId`。服务暂时不可用时，保留服务和工具偏好。 |
| 调用 | 在这次挂载上，用工具原名和输入发起请求，绑定当前代次、智能体、会话、工作区和账号范围。 |

## 所有权与边界

插件负责工具定义与业务操作。[插件注册表](../../../../src/main/services/plugins/PluginRegistryService.ts)负责暂存、公开和释放注册项。[安装管理器](../../../../src/main/features/plugins/PluginManagerService.ts)沿用[插件所有权规则](./2026-12-16-plugin-ownership-and-lifecycle.md)，与 [MCP 数据服务](../../../../src/main/data/services/McpServerService.ts)一起核对组件身份。

[MCP 运行时](../../../../src/main/ai/mcp/McpRuntimeService.ts)管理连接。[MCP 目录](../../../../src/main/ai/mcp/McpCatalogService.ts)通过当前连接的 `tools/list` 发现工具并应用[工具偏好](../../../../src/main/data/services/McpToolService.ts)。[AgentService](../../../../src/main/data/services/AgentService.ts) 保存用户为每个智能体选择的服务。主进程在分发调用时执行现有[工具审批策略](../../../../docs/dev/references/ai/tool-approval.md#mcp-approval-contract)。

## 不变量

1. 注册后可以在设置中找到服务。用户为智能体挂载服务后，Pi 和 Claude Code 的子智能体默认按普通 MCP 规则继承该挂载。继承上下文和独立上下文的子任务都受同一挂载范围约束。其他智能体即使共享工作区也不能使用该挂载。
2. 按 ID 查找已验证的安装实例及当前激活代次。查找失败时禁止回退到同名内置服务、命令或 URL。插件不能指定其他插件的身份或自行选择调用会话。
3. 等待审批结束后和实际执行前，检查挂载、服务和工具开关、当前策略与调用范围。旧审批不能转给新注册的实例。调用已有宿主能力仍需相应授权。

## 生命周期、失败与恢复

```mermaid
sequenceDiagram
    participant P as Plugin Server
    participant H as Plugin host
    participant M as Main and MCP bridge
    participant A as Agent A
    participant U as User
    P->>H: ctx.registerMcpServer('review', factory)
    H->>H: Commit verified activation and publish server ID
    U->>M: Mount review for Agent A
    M->>H: Resolve the live factory for this server ID
    H->>P: Open an in-process connection on demand
    M->>P: Discover tools on the current connection (tools/list)
    P-->>M: Return tool definitions
    M-->>A: Expose enabled tools for this mount
    Note over M,A: Subagents inherit the mount. Each call needs its own policy check.
    A->>M: Request PR 42 through the bridge
    opt Policy requires approval
        M->>U: Request approval for this call
        U-->>M: Answer after a possible change of mount
    end
    alt Allowed and mount, generation and scope still valid
        M->>H: Resolve current endpoint
        H->>P: Read PR 42 in the bound workspace
        P-->>M: Return scoped result
        M-->>A: Deliver if still current
    else Denied or stale
        M-->>A: Reject without dispatch
    end
```

`setup(ctx)` 期间的注册对外不可见。键重复时准备失败。复用 `plugin_component` 中的[组件映射](../../../../src/main/features/plugins/projection/mcpProjector.ts)，与安装记录一起提交后再公开注册。插件代码和连接 I/O 都在事务外执行。候选版本失败时不公开任何贡献。崩溃后恢复已提交版本，重新绑定工厂后才接受调用。仅有持久化记录不能建立连接。

取消挂载时，使该智能体尚未完成的调用失效，其他挂载继续工作。停用插件、撤销版本或释放注册时，先拒绝新调用，再取消在途操作、关闭连接并丢弃过期结果。清理失败时保持停止分发并重试清理。重新启用后保留用户选择。提交删除某个键的更新或卸载插件时，清除对应挂载。重装同 ID 的插件后需要重新选择。

遵循[在线更新规则](./2026-12-29-official-plugin-online-updates.md)。将 MCP 调用计入当前激活代次的在途操作。切换前暂停新调用并复查是否仍有操作在执行。若仍忙碌，推迟切换，让仍符合条件的版本恢复接收调用。空闲时先关闭连接再替换版本。保留同一个键时，沿用服务 ID 和偏好，使旧工具列表失效并刷新 [MCP 桥](../../../../src/main/ai/mcp/createMcpBridgeServer.ts)。客户端无法刷新时，在下一轮开始前重建过期的工具绑定。禁止跨版本重放调用。

## 可证伪假设与重新评估条件

如果释放后仍可通过旧端点执行调用，该版本的更新必须重启生效，直到宿主能追踪端点的完整生命周期。若某个适配器无法识别调用方智能体或隔离两个并发工作区，在修复前不向它开放托管工具。

## 考虑过的替代方案

[早期分发设计](./2026-12-18-official-plugin-distribution-and-server.md#mcp-contributions)设想从清单生成提供方引用。这会重复运行时注册信息，直接持有提供方还可能阻止热更新。单独增加 `mcp.provide` 会让用户在安装时就做决定，此时还没有选择智能体。按智能体挂载和工具审批已经覆盖了这些选择。

[内置工具目录](./2026-12-24-agent-builtin-plugin-tool-catalog.md)让智能体设置可以同步展示随客户端发布的工具。如果在该目录中重复登记托管工具，每次增删工具都需要发布新版客户端。用户选择挂载时只需看到已注册的服务，工具列表可以按需获取。

## 决策

`ctx.registerMcpServer(key, factory)` 是托管 MCP 唯一的服务端注册入口。[GitHub 入口](../../../../plugins/github/src/server/official.ts)在 `setup(ctx)` 期间注册一次 `review`，与评审页面共用同一个适配器。

```ts
ctx.registerMcpServer('review', () => createReviewServer(adapter))
```

宿主从已验证的激活实例取得 `pluginId`。服务键保持稳定，工具集可以变化。注册方法返回由本次激活管理的释放句柄。主进程查找当前有效的工厂，复用[进程内传输](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts)，按需为每条连接创建一个实例。只有宿主能提供调用范围与取消信号。共享适配器中禁止保存可变的当前会话。无需另起进程、监听端口或运行 UI Worker。

每个工具只在服务端定义一次。官方清单和内置工具目录都不登记托管服务键或工具列表。`tools/list` 失败时保留挂载，重试时向当前注册的服务查询。禁止沿用上一次激活时缓存的工具列表。

GitHub 的[只读工具](../../../../plugins/github/src/server/reviewMcp.ts) `get_pull_request` 只接受 PR 编号。根据会话工作区确定仓库和 Git 主机，通过 [GitHub 适配器](../../../../plugins/github/src/server/githubAdapter.ts)核验账号，返回 PR 编号、标题和状态。仓库不明确或账号变化时拒绝调用。页面 RPC 独立工作。官方包暂缓支持 Resources、Prompts、Apps、Tasks 和 Events。

[标准 Server 提案](../../proposed/architecture/2026-12-30-official-plugin-mcp-server.md)计划替换只支持工具的适配层，通过共享协议契约引入 Events、Skills、Tasks、Resources 和 Prompts。本决策继续负责注册、智能体选择、继承、审批和撤销。

## 兼容性与迁移

保留 [v1 安装契约](../simplification/2026-12-28-official-plugin-contract-v1.md)。不新增清单字段、`hostAccess` 权限值或权限存储。继续拒绝官方包声明 `contributes.mcpServers` 及请求未知权限。内置服务、通过 `mcp.json` 导入的服务和社区包预览沿用原有行为。

[首版注册契约](../simplification/2026-12-29-plugin-contribution-declarations.md)要求服务端上下文提供 `ctx.registerMcpServer`。插件自行决定是否使用，GitHub 直接调用。注册失败时，整个候选版本准备失败。此能力尚未发布，无需探测旧宿主、保留其他入口或为此升版。在该契约内增加工具只需发布插件。安装插件不会自动挂载服务。

## 后果

子任务继承所属智能体的挂载和工具限制，不能复用其他调用的审批结果。每次调用都按当前策略检查，等待审批时取消挂载会使旧请求失效。单独配置子智能体权限的能力留到支持自定义子智能体时再评估。

官方服务端作为受信任代码在进程内运行。挂载和审批检查只约束宿主介导的调用，无法隔离原生代码。已挂载服务新增的工具可能按现有策略变得可见。评审插件包时需核对工具范围，禁止仅凭插件注解认定工具具有可信的只读属性。

## 验证

- AC1 — SDK 类型检查、`officialManifest.test.ts`、GitHub 的 `build.test.ts` 和 `PluginManagerService.test.ts` 验证了无需打开页面即可注册一个服务，清单不能声明服务，准备失败不公开贡献。`resolveAssistantMcpTools.test.ts` 验证了普通聊天的隔离。
- AC2 — `trial.sh --updates` 在评审页面关闭时用 Pi 智能体查询 PR 42。`durableDesktop.test.ts` 验证两种 Pi 子任务继承 MCP 扩展。`PluginManagerService.test.ts` 验证未挂载的智能体无法调用、Pi 和 Claude 子任务各自通过审批，以及取消挂载后旧授权失效。Claude 使用 SDK 格式的 Hook 和权限回调输入，未调用线上模型。
- AC3 — `PluginManagerService.test.ts` 在拒绝审批、停用工具、审批时先取消再重新挂载，以及新请求获准后检查了实际执行次数。
- AC4 — GitHub 正式包的 `build.test.ts` 和 `PluginManagerService.test.ts` 中的桥接测试覆盖并发工作区、凭据或仓库变化和单次请求取消。
- AC5 — `PluginRegistryService.test.ts`、`PluginManagerService.test.ts` 和 `mcpTransportKind.test.ts` 覆盖重复键、准备中断、重启、关闭失败、旧句柄失效、同名回退拦截、重新启用和卸载。
- AC6 — `trial.sh --updates` 验证了签名版本切换等待在途读取结束。同一智能体随后改用 `read_pull_request`。`get_pull_request` 再次出现时仍处于停用状态，重启后保持不变。夹具只记录到两次主动请求的读取。
- AC7 — `PluginManagerService.test.ts` 在替换后注入首次工具发现失败，在同一挂载上重试只返回新版本的工具。

# Agent Note: 按智能体挂载官方插件的 MCP 工具

Status: proposed

[English](2026-12-29-official-plugin-hosted-mcp.md) | 中文

## 问题

用户安装 GitHub 插件后，给智能体 A 挂载评审服务，让它查询当前工作区的 PR 42。智能体 B 也使用这个工作区，但只有 A 应该看到查询工具。如果用户在等待审批时取消挂载，之后即使同意旧请求，也不能再调用 GitHub。整个过程中，GitHub 页面都应正常使用。

## 当前行为与证据

在 `9ed8408bdebe` 上，[官方清单测试](../../../../src/main/features/plugins/__tests__/officialManifest.test.ts)明确拒绝 `contributes.mcpServers`。[社区包预览](../../../../src/main/features/plugins/package/community.ts)只读取其中的服务键，不执行插件代码。两条路径都不会注册服务。[官方包元数据](../../../../src/main/features/plugins/PluginManagerService.ts)中的服务列表初始为空。

[服务端 SDK](../../../../packages/plugin-sdk/src/server/index.ts)在 `ctx` 上直接注册 RPC 路由、提供方和界面贡献。调用方可以保留提供方的原始引用，[注册表](../../../../src/main/services/plugins/PluginRegistryService.ts)无法追踪全部使用方时，更新需要重启。[UI SDK](../../../../packages/plugin-sdk/src/ui/index.ts) 的 `ctx.contribute()` 只在窗口内生效。评审工具在页面关闭后仍须可用。

[智能体装配 MCP 桥](../../../../src/main/ai/runtime/agentMcpServers.ts)时已经读取 `agent.mcps`。[传输方式解析器](../../../../src/main/ai/mcp/mcpTransportKind.ts)目前只识别已知内置服务的进程内实现。宿主还需要能从选中的服务找到当前插件实例的工厂，并能随时撤销该绑定。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 |
| --- | --- |
| 托管服务 | 同一次安装内，`(pluginId, componentKey)` 对应稳定的 `serverId`。GitHub 插件定义局部键 `review`。展示名称可以改变。 |
| 注册 | 一个激活代次持有该键对应的工厂。工厂和连接只存在于内存中。 |
| 挂载 | 用户在某个智能体的 MCP 设置中选择 `serverId`。服务暂时不可用时，保留服务和工具偏好。 |
| 调用 | 在这次挂载上，用工具原名和输入发起请求，绑定当前代次、智能体、会话、工作区和账号范围。 |

## 所有权与边界

插件负责工具定义与业务操作。[插件注册表](../../../../src/main/services/plugins/PluginRegistryService.ts)负责暂存、公开和释放注册项。[安装管理器](../../../../src/main/features/plugins/PluginManagerService.ts)沿用[插件所有权规则](../../implemented/architecture/2026-12-16-plugin-ownership-and-lifecycle.md)，与 [MCP 数据服务](../../../../src/main/data/services/McpServerService.ts)一起核对组件身份。

[MCP 运行时](../../../../src/main/ai/mcp/McpRuntimeService.ts)管理连接。[MCP 目录](../../../../src/main/ai/mcp/McpCatalogService.ts)通过当前连接的 `tools/list` 发现工具并应用[工具偏好](../../../../src/main/data/services/McpToolService.ts)。[AgentService](../../../../src/main/data/services/AgentService.ts) 保存用户为每个智能体选择的服务。主进程在分发调用时执行现有[工具审批策略](../../../../docs/dev/references/ai/tool-approval.md#mcp-approval-contract)。

## 不变量

1. 注册后可以在设置中找到服务。用户明确挂载后，对应智能体的主会话才可调用工具。即便运行时传递了工具名，子智能体也不继承调用权限。共享工作区、已打开的页面或缓存的工具列表都不会授予访问权。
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
    Note over M,A: Deny subagent calls even if Claude exposes the tool name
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

遵循[在线更新规则](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)。将 MCP 调用计入当前激活代次的在途操作。切换前暂停新调用并复查是否仍有操作在执行。若仍忙碌，推迟切换，让仍符合条件的版本恢复接收调用。空闲时先关闭连接再替换版本。保留同一个键时，沿用服务 ID 和偏好，使旧工具列表失效并刷新 [MCP 桥](../../../../src/main/ai/mcp/createMcpBridgeServer.ts)。客户端无法刷新时，在下一轮开始前重建过期的工具绑定。禁止跨版本重放调用。

## 可证伪假设与重新评估条件

如果释放后仍可通过旧端点执行调用，该版本的更新必须重启生效，直到宿主能追踪端点的完整生命周期。若某个适配器无法识别调用方智能体或隔离两个并发工作区，在修复前不向它开放托管工具。

## 考虑过的替代方案

[早期分发设计](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md#mcp-contributions)设想从清单生成提供方引用。这会重复运行时注册信息，直接持有提供方还可能阻止热更新。单独增加 `mcp.provide` 会让用户在安装时就做决定，此时还没有选择智能体。按智能体挂载和工具审批已经覆盖了这些选择。

[内置工具目录](../../implemented/architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md)让智能体设置可以同步展示随客户端发布的工具。如果在该目录中重复登记托管工具，每次增删工具都需要发布新版客户端。用户选择挂载时只需看到已注册的服务，工具列表可以按需获取。

## 提案

在 `registerRpcRouter`、`registerProvider` 和 `registerSurfaces` 旁增加 `ctx.registerMcpServer(key, factory)`。注册只走这一个服务端入口，不增加 UI 别名或独立的 MCP 命名空间。[GitHub 入口](../../../../plugins/github/src/server/official.ts)在 `setup(ctx)` 期间注册一次 `review`，与评审页面共用同一个适配器。

```ts
ctx.registerMcpServer('review', () => createReviewServer(adapter))
```

宿主从已验证的激活实例取得 `pluginId`。服务键保持稳定，工具集可以变化。注册方法返回由本次激活管理的释放句柄。主进程查找当前有效的工厂，复用[进程内传输](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts)，按需为每条连接创建一个实例。只有宿主能提供调用范围与取消信号。共享适配器中禁止保存可变的当前会话。无需另起进程、监听端口或运行 UI Worker。

每个工具只在服务端定义一次。官方清单和内置工具目录都不登记托管服务键或工具列表。`tools/list` 失败时保留挂载，重试时向当前注册的服务查询。禁止沿用上一次激活时缓存的工具列表。

首版支持 MCP Tools。GitHub 的只读工具 `get_pull_request` 只接受 PR 编号。根据会话工作区确定仓库和 Git 主机，通过 [GitHub 适配器](../../../../plugins/github/src/server/githubAdapter.ts)核验账号，返回 PR 编号、标题和状态。仓库不明确或账号变化时拒绝调用。页面 RPC 独立工作。官方包暂缓支持 Resources、Prompts、Apps、Tasks 和 Events。

## 兼容性与迁移

保留 [v1 安装契约](../../implemented/simplification/2026-12-28-official-plugin-contract-v1.md)。不新增清单字段、`hostAccess` 权限值或权限存储。继续拒绝官方包声明 `contributes.mcpServers` 及请求未知权限。内置服务、通过 `mcp.json` 导入的服务和社区包预览沿用原有行为。

[首版注册契约](../simplification/2026-12-29-plugin-contribution-declarations.md)要求服务端上下文提供 `ctx.registerMcpServer`。插件自行决定是否使用，GitHub 直接调用。注册失败时，整个候选版本准备失败。此能力尚未发布，无需探测旧宿主、保留其他入口或为此升版。在该契约内增加工具只需发布插件。安装插件不会自动挂载服务。

## 验收标准

- AC1 — SDK 要求宿主提供 `ctx.registerMcpServer`。启用清单中没有 MCP 声明的 GitHub 包后，无需打开页面，设置中就能看到一个评审服务。挂载前，任何智能体都看不到其工具。若 `ctx.registerMcpServer` 调用失败，候选版本的服务和页面都不可见。官方包声明 `contributes.mcpServers` 仍无法通过校验。（验证：SDK 类型、打包和 PluginManagerService 测试）
- AC2 — 为 A 挂载评审服务后，`get_pull_request` 只出现一次。页面关闭时 A 可读取 PR 42。B 和 Pi 子智能体无法发现或调用该工具。Claude Code 原生子智能体可能继承工具名，主进程在分派前拒绝它们的调用，自动审批模式下也一样。（验证：Pi Durable 和 Claude Code 集成测试）
- AC3 — 拒绝手动审批、禁用工具或在审批期间取消再恢复挂载，工具执行次数均为零。新发起并获准的请求只执行一次。（验证：MCP 审批和分发测试）
- AC4 — 两个并发工作区分别查询各自仓库的 PR 42。读取期间切换账号会丢弃旧结果。取消一个请求不影响另一个请求。（验证：GitHub 正式包测试夹具）
- AC5 — 键重复或准备中断时，候选注册不可见。重启只恢复已提交的注册。即使清理失败，停用后旧句柄也不可用，调用不会转给同名服务。重新启用保留用户选择，重装不继承挂载。（验证：插件生命周期故障注入和 MCP 传输测试）
- AC6 — 获批更新会等待正在进行的读取完成。保持客户端版本不变，已挂载的智能体能看到插件新版本增加的工具，无法再调用已移除的工具或旧端点。已禁用工具的设置得以保留，全程没有操作被重放。（验证：用两个签名版本进行隔离 Electron 试跑）
- AC7 — 切换版本后首次 `tools/list` 失败时，智能体看不到过期工具。向新服务重试后恢复当前工具列表，无需再次注册或重新挂载。（验证：MCP 目录和桥接测试）

## 风险

[Claude Code 子智能体](https://code.claude.com/docs/en/sub-agents#available-tools)默认继承主会话的工具。SDK 允许为自定义子智能体单独指定工具列表，目前无法对所有原生子智能体逐项隐藏工具名。保留主会话挂载，在 `PreToolUse` 和 `canUseTool` 拒绝子智能体调用。待 SDK 支持按子智能体控制可见性时，再评估工具名过滤。

官方服务端作为受信任代码在进程内运行。挂载和审批检查只约束宿主介导的调用，无法隔离原生代码。已挂载服务新增的工具可能按现有策略变得可见。评审插件包时需核对工具范围，禁止仅凭插件注解认定工具具有可信的只读属性。

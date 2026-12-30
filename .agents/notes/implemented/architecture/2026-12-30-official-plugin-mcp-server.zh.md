# Agent Note: 官方插件使用标准 MCP Server

Status: implemented

[English](2026-12-30-official-plugin-mcp-server.md) | 中文

## 问题

挂载评审服务的智能体可能需要读取 PR 42、按技能说明工作、获取差异、生成提示词、启动耗时检查或订阅构建事件。即使另一个智能体共用同一工作树，也要由用户单独挂载。旧适配器要求每次调用都提供工作区，只保留返回文本的工具能力。

## 当前行为与证据

[服务端 SDK](../../../../packages/plugin-sdk/src/server/index.ts) 接受上游工厂。[链接器](../../../../src/main/features/plugins/package/official/link.ts)提供与宿主同源的服务端和扩展模块。[进程内连接](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts)把每个新实例交给 SDK 传输层。[托管端点](../../../../src/main/ai/mcp/hostedMcp.ts)跟踪在途请求，复核调度，不再转换工具定义和结果。

[智能体桥接层](../../../../src/main/ai/mcp/createMcpBridgeServer.ts)按实际协商结果提供工具、资源和提示词。冷启动沿用已有的目录预热时限，若发现超时，智能体先使用空工具目录。工具就绪时宿主刷新目录，下次连接时重新协商全部可用能力。[GitHub](../../../../plugins/github/src/server/reviewMcp.ts) 使用工具路径。[安装包测试](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts)用标准服务验证其他能力。

## 限界上下文与领域模型

| 概念 | 标识和权限来源 |
| --- | --- |
| 注册 | 已验证的插件激活实例为一个本地键提供工厂。安装身份和键共同确定稳定的服务 ID。 |
| 连接 | 运行时为每条连接管理一个标准服务实例及该代协商出的能力。 |
| 挂载 | 用户为一个智能体选择服务。移除后重新挂载会开启新的授权周期。 |
| 工具调用 | 对应一次有效挂载、发起会话、获批操作和取消信号。并发调用可以使用不同的工作目录。 |
| 订阅 | 记录归属方、服务、事件、通过校验的参数和获批的投递目标。游标可以跨连接保留。 |
| Skill | 服务 ID 和规范化 Skill URI 标识工作流。附件读取受当前清单约束。 |
| 任务 | 签发任务的服务代次和远端任务 ID 标识这项工作。本地作业、进度和结果归发起会话所有。 |
| 资源或提示词 | 资源 URI 或提示词名称和参数标识挂载服务内的一次请求。内容本身不授予权限。 |

## 所有权与边界

沿用[托管 MCP 决策](./2026-12-29-official-plugin-hosted-mcp.md)中的注册、选择、继承、审批和撤销规则。标准 Server 取代了只支持工具的适配层。插件使用上游 SDK 定义 MCP 行为。Cherry 负责身份、调度策略、传输和关闭。[Events 服务](../../../../src/main/ai/mcp/events/McpEventSubscriptionService.ts)负责投递，[Skills 工具](../../../../src/main/ai/mcp/servers/skills.ts)负责发现和校验读取。[任务服务](../../../../src/main/ai/mcp/tasks/McpTaskService.ts)负责任务和后续操作。智能体桥接服务使用资源与提示词目录。页面 RPC、GenUI 和插件生命周期事件各自独立。

## 不变量

1. 注册本身不给智能体授权。调度前、返回结果或投递事件前，都要检查当前激活实例、挂载和操作策略。Pi 和 Claude 的子任务沿用父智能体普通 MCP 的继承和审批规则。
2. 宿主为每个请求提供作用域。工具参数、事件载荷、请求元数据和插件注解均不能指定智能体或工作区、免除审批，或将外部事件变为可信内部信号。
3. 发现能力不会创建订阅、执行 Skill、安装文件或授予通用资源访问权。服务可以只提供 Events 或只提供 Skills，工具列表允许为空。
4. 普通聊天、网关和没有挂载作用域的 IPC 请求即使知道 ID 也不能使用托管服务。设置页可以展示服务和工具选项。
5. 一条连接可服务多个会话。禁止在实例字段或全局变量里保存可变的当前会话。撤销一个挂载后，其他已获授权的挂载仍然可用。

## 生命周期、失败与恢复

```mermaid
sequenceDiagram
    participant P as Plugin activation
    participant H as Plugin registry
    participant M as MCP runtime
    participant A as Agent A
    participant U as User
    P->>H: Register factory privately
    H->>M: Publish server ID after commit
    U->>M: Mount server for A
    M->>P: Create one standard server per connection
    P-->>M: Negotiate Tools, Events, Skills, Tasks, Resources and Prompts
    A->>M: Request operation
    alt Tool
        M->>U: Apply normal tool approval policy
        M->>P: Recheck live call and dispatch
        opt Handler needs a checkout
            P->>M: Request roots for this call
            M-->>P: Return the current session root if still authorized
        end
        opt Task handle
            M->>M: Bind to the initiating session and generation
            M->>M: Check session ownership on reads, input and cancellation
            M->>P: Observe, answer authorized input or cancel
            M-->>A: Deliver validated result only to the owner
        end
    else Event
        M->>U: Confirm external watch
        M->>P: Subscribe with approved arguments
        P-->>M: Occurrence and cursor
        M-->>A: Recheck owner and deliver untrusted payload
    else Skill
        M->>P: Discover or fetch current manifest
        M->>P: Read requested file within manifest
        M-->>A: Return validated content and origin
    else Resource or prompt
        M->>P: List entries and templates on the mounted connection
        M->>P: Read an admitted URI or get the named prompt
        M-->>A: Return content while the mount remains live
    end
    U->>M: Unmount A
    M->>M: Cancel A's requests, tasks and watches and drop late results
    H->>M: Retire activation
    M->>P: Close all remaining streams and connections
```

断线时按普通的退避和缺口提示规则，从保存的游标恢复仍有权限的订阅。解除挂载会停止投递并使授权失效，重新挂载不能复活旧授权。升级时按[在线更新规则](./2026-12-29-official-plugin-online-updates.md)等待有限请求结束。切换前停止长连接上的事件流。重新协商能力并复验描述符、参数、归属和审批，仅恢复未改变且授权仍有效的订阅。不兼容时暂停。关闭失败时保持禁止调度，允许重试清理。撤销时取消绑定这一代的任务并丢弃迟到的结果。旧任务不能凭相同的远端 ID 接入新实例。

## 可证伪假设与重新评估条件

用同一条连接并发服务两个会话，必须分别解析出各自的工作目录。若请求作用域在 SDK 边界丢失，应在传输层修复后再发布。若事件流阻碍空闲更新，或没有工具的事件服务无法被发现，说明连接生命周期仍然依赖工具执行。

## 考虑过的替代方案

在本地接口上增加 `listEvents`、`listSkills` 和资源回调会在协议每次演进时重复产生偏移。独立 stdio 服务会重复维护激活和凭据。把能力列进安装清单会在服务更新时过期。

## 决策

保留 `ctx.registerMcpServer(key, factory)`。主进程和插件服务端 SDK 直接使用 `@modelcontextprotocol/server` 的 `McpServerFactory`。[协议包](../../../../packages/protocol/README.md)只包含根据 MCP 核心协议结构定义的公开数据类型。六项能力的通信结构由上游 SDK 定义。工厂为每条连接返回一个新的标准 `McpServer` 或 `Server`。官方链接器提供 `@modelcontextprotocol/server` 及其 `ext/events`、`ext/skills`、`ext/tasks` 入口。宿主负责注册、激活操作计数、校验和请求检查。标准结果类型和结构化内容沿用宿主的常规限制。

Cherry 在 [`@cherrystudio/protocol/domain/mcp`](../../../../packages/protocol/src/domain/mcp.ts) 中定义业务类型。主进程、渲染进程和插件 SDK 共用服务的公开身份、会话归属、来源、说明、日志条目、进度事件、工具、提示词、资源与模板、Skill 条目、事件目录与订阅摘要、任务摘要与详情。这些类型组合上游描述和 Cherry 字段，包括稳定的服务 ID、智能体与会话归属、投递状态和本地任务 ID。主进程和渲染进程直接从协议包导入，插件通过 SDK 使用同一套类型。IPC、DataApi 和存储层分别校验自己的输入。配置密钥、本地文件引用、授权凭据和活动连接留在宿主内部。持有类型不会授予服务或任务的访问权。

- **工具。** 宿主在调用处理函数前复验具体工具、参数、开关和审批。GitHub 只在评审处理函数内请求 MCP 根目录。宿主根据绑定会话及其环境确定实际工作树。根目录缺失、不唯一或已失效时拒绝。定义服务和工具无需提供工作区字段。
- **Events。** 注册标准 `EventsExtension`，复用[普通 MCP Events](../feature/2026-12-16-mcp-events-agent-native.md) 的发现、外部订阅显式审批、流式或轮询投递、去重、取消和唤醒。按挂载归属限制发现和订阅。收到唤醒不会给后续工具调用授权。
- **Skills。** 一起注册标准 `SkillsExtension` 和 Resources。沿用 [MCP Skills](../feature/2026-10-21-mcp-skills-client.md) 的分页、直接查找、来源标注、清单校验、文件上限和附件范围检查。文件按需读取。没有 Resources 能力时不展示 Skills。撤销后即使知道 URI 也不能读取。
- **Tasks。** 使用 `TasksExtension` 和[普通 MCP Tasks](../feature/2026-12-16-mcp-tasks-agent-native.md) 处理短时等待、转入后台、进度、输入、校验、取消和唤醒。任务卡片和智能体工具提供所属会话。主进程在返回详情、接受输入或取消前核对作业归属。任务通过原挂载请求根目录。禁止重放已获批的调用来恢复任务句柄。
- **Resources。** 通过现有桥接服务提供列表、模板、读取和服务支持的变更通知。允许已发布的 URI 和模板匹配项。校验过的 Skill 文件可以不在公开列表中。直接读取不能绕过文件访问策略或调用 MCP App。
- **Prompts。** 在同一挂载内列出并按参数获取已发布的提示词及消息。提示词内容不可信。生成提示词和刷新目录都不会执行工具。

## 兼容性与迁移

首次发布前，SDK、宿主链接器、运行时和 GitHub 评审服务共用同一契约。保留组件键、服务 ID、智能体选择和工具偏好。继续遵循[单一注册入口](../simplification/2026-12-29-plugin-contribution-declarations.md)，无需新增清单字段或权限存储。

## 后果

官方服务可以单独提供一种能力，无需注册占位工具。Cherry 管理连接，可以独立撤销某个挂载。在线更新等待有限时长的请求结束，旧连接关闭时终止事件流。新版本能从游标恢复兼容的订阅，不能接管已退役内存实例的任务。

公共类型不授予执行权限。官方代码在宿主进程内运行，链接器限制导入，宿主逐次检查操作。本次接入不包括 MCP Apps 和任意资源读取。

## 验证

[安装与智能体测试](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts)使用签名包、运行正式迁移的 SQLite 和通过成对传输通信的 MCP 客户端。桌面试验使用本地模型和模拟的 `gh`。

- AC1 — 安装包注册一个支持六项能力的 `McpServer`。[链接器测试](../../../../src/main/features/plugins/__tests__/officialLink.test.ts)检查四个模块的同源性和禁止导入项。[协议边界测试](../../../../packages/protocol/tests/boundary/dependencies.test.ts)检查运行时类型擦除。
- AC2 — [GitHub 插件包](../../../../plugins/github/tests/build.test.ts)并发读取两个仓库的 PR 42，拒绝根目录缺失、不唯一和账号变化。安装后的服务无需检出代码就能执行 `now`。过期审批无法触发处理器。
- AC3 — 纯事件服务拒绝无效过滤条件和过期的订阅请求。获批后，重复事件只投递一次。兼容更新从检查点恢复并提示缺口，描述变化后暂停订阅。
- AC4 — 技能服务支持分页、加载清单和校验附件。Agent 选择器会插入服务 ID 和 Skill URI。切换会话或重新打开选择器时会丢弃旧目录。普通资源读取拒绝其自定义 URI。[协议](../../../../src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts)、[工具](../../../../src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts)和[内容校验](../../../../src/main/ai/skills/__tests__/mcpSkillContent.test.ts)测试覆盖能力缺失、路径越界、清单无效与大小限制。
- AC5 — 在打包的 Electron 试验中，Pi 和 Claude 的父调用与委派调用遇到拒绝、审批期间停用工具或重新挂载时，均未读取 PR。每次批准只读取一次。共用工作树的未挂载智能体无法通过复制配置访问服务。撤销一个挂载后，另一个已获授权的智能体仍可连接。
- AC6 — [更新试验](../../../../scripts/official-plugins/trial.sh)验证工具改名、挂载保留，以及重启后工具仍保持禁用。安装测试覆盖正在创建的实例、流切换、卸载、关闭失败与清理重试。
- AC7 — 即使调用元数据伪造了身份，每个挂载客户端也只收到自己工作树的结构化结果。只读提示不能跳过审批。
- AC8 — 任务服务可立即返回结果或转入后台。发起会话收到进度、已核验的根目录、输入请求和结果。其他会话和缺少会话的任务卡片均无法读取、回答或取消。已撤销的任务不能唤醒会话。
- AC9 — 新旧协议客户端能列出、读取、订阅资源并生成提示词。[Agent 输入框](../../../../src/renderer/components/composer/tools/definitions/useComposerMcpCatalog.ts)只显示当前会话可用的条目。即使两个 Agent 选中同一服务，主进程也会拒绝会话归属不匹配的请求。慢启动时智能体先使用空工具目录，重连时再按实际能力协商。测试拒绝未发布的 URI、不匹配的内容和过期连接。[网关测试](../../../../src/main/features/apiGateway/routes/__tests__/mcp.test.ts)确认托管服务不进入网关。
- AC10 — [SDK 消费方](../../../../packages/plugin-sdk/tests/boundary/api.consumer.ts)无需导入 Node 或桌面端内部模块即可使用公共业务类型。[宿主契约测试](../../../../src/shared/ipc/schemas/__tests__/mcp.test.ts)检查实际 IPC 和 DataApi 路由的双向兼容性。资源目录返回值会移除本地文件引用。给公共服务添加环境变量字段或把提示词 ID 改为可选，均会触发相应的类型错误。

# Agent Note: 官方插件使用标准 MCP Server

Status: proposed

[English](2026-12-30-official-plugin-mcp-server.md) | 中文

## 问题

智能体 A 挂载了 GitHub 评审服务。它要读取 PR 42、按照评审 Skill 工作、获取差异、生成评审提示词、启动耗时检查，并在构建结束时接收事件。智能体 B 共用同一份代码，但没有挂载这个服务。今天插件只能实现第一步。MCP 已定义其余操作的契约。每套插件专用的桥接接口都得跟踪这些契约和失败行为。

## 现状与证据

[Server SDK](../../../../packages/plugin-sdk/src/server/index.ts) 要求插件实现 `PluginMcpTool`、`PluginMcpCall` 和 `PluginMcpServer`。[适配器](../../../../src/main/ai/mcp/hostedMcp.ts) 又创建了一个只声明工具能力的服务，只透传三个工具字段和文本结果。即便插件实现了 Events 或 Skills，这些能力也会在这里丢失。工作区路径是 [GitHub](../../../../plugins/github/src/server/reviewMcp.ts) 工具的需要，目录读取和后台订阅不依赖工作区。

[进程内连接](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts) 已经接受 SDK 的 `McpServer` 或 `Server`。[客户端](../../../../src/main/ai/mcp/connections/ClientMcpConnection.ts) 已支持这六项能力。[智能体桥接服务](../../../../src/main/ai/mcp/createMcpBridgeServer.ts)对托管挂载跳过了任务协调、资源和提示词。仅打通传输层还会让后台投递和按服务 ID 访问缺少作用域检查。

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

沿用[托管 MCP 决策](../../implemented/architecture/2026-12-29-official-plugin-hosted-mcp.md)中的注册、选择、继承、审批和撤销规则。本提案替换只支持工具的适配层，解除对 Events、Skills、Tasks、Resources 和 Prompts 的暂缓限制。插件使用上游 SDK 定义 MCP 行为。Cherry 负责身份、调度策略、传输和关闭。[Events 服务](../../../../src/main/ai/mcp/events/McpEventSubscriptionService.ts)负责投递，[Skills 工具](../../../../src/main/ai/mcp/servers/skills.ts)负责发现和校验读取。[任务服务](../../../../src/main/ai/mcp/tasks/McpTaskService.ts)负责任务和后续操作。智能体桥接服务使用资源与提示词目录。页面 RPC、GenUI 和插件生命周期事件各自独立。

## 不变量

1. 注册本身不给智能体授权。调度前、返回结果或投递事件前，都要检查当前激活实例、挂载和操作策略。Pi 和 Claude 的子任务沿用父智能体普通 MCP 的继承和审批规则。
2. 宿主为每个请求提供作用域。工具参数、事件载荷、请求元数据和插件注解均不能指定智能体或工作区、免除审批，或将外部事件变为可信内部信号。
3. 发现能力不会创建订阅、执行 Skill、安装文件或授予通用资源访问权。服务可以只提供 Events 或只提供 Skills，工具列表允许为空。
4. 普通聊天、网关和没有挂载作用域的 IPC 请求即使知道 ID 也不能使用托管服务。设置页可以展示服务和工具选项。
5. 一条连接可服务多个会话。禁止在实例字段或全局变量里保存可变的当前会话。撤销一个挂载后，其他已获授权的挂载仍然可用。

## 生命周期、故障与恢复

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

断线时按普通的退避和缺口提示规则，从保存的游标恢复仍有权限的订阅。解除挂载会停止投递并使授权失效，重新挂载不能复活旧授权。升级时按[在线更新规则](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)等待有限请求结束。切换前停止长连接上的事件流。重新协商能力并复验描述符、参数、归属和审批，仅恢复未改变且授权仍有效的订阅。不兼容时暂停。关闭失败时保持禁止调度，允许重试清理。撤销时取消绑定这一代的任务并丢弃迟到的结果。旧任务不能凭相同的远端 ID 接入新实例。

## 可证伪假设与重审条件

用同一条连接并发服务两个会话，必须分别解析出各自的工作目录。若请求作用域在 SDK 边界丢失，应在传输层修复后再发布。若事件流阻碍空闲更新，或没有工具的事件服务无法被发现，说明连接生命周期仍然依赖工具执行。

## 考虑过的替代方案

在本地接口上增加 `listEvents`、`listSkills` 和资源回调会在协议每次演进时重复产生偏移。独立 stdio 服务会重复维护激活和凭据。把能力列进安装清单会在服务更新时过期。

## 提案

保留 `ctx.registerMcpServer(key, factory)`。主进程和插件服务端 SDK 直接使用 `@modelcontextprotocol/server` 的 `McpServerFactory`。SDK 导入清单和宿主链接器负责可执行模块。[协议包](../../../../packages/protocol/README.md)只定义公开数据，通过 `@modelcontextprotocol/core` 及其扩展的纯类型导入复用通信字段。六项能力的通信结构均由上游 SDK 定义。工厂每次返回一个新的标准 `McpServer` 或 `Server`，由进程内传输直接接入。服务及官方 `ext/events`、`ext/skills`、`ext/tasks` 入口与宿主使用同一份上游 SDK，在正式包链接时验证这些导入。删除三份平行的 SDK 接口和代理服务。注册、激活操作计数和请求检查归宿主传输侧负责。按宿主的通用校验和大小限制保留标准结果类型及结构化内容。

Cherry 在 `@cherrystudio/protocol/domain/mcp` 中定义业务类型。主进程、渲染进程和插件 SDK 共用服务的公开身份、会话归属、来源、说明、日志条目、进度事件、工具、提示词、资源与模板、Skill 条目、事件目录与订阅摘要、任务摘要与详情。这些类型组合上游描述和 Cherry 字段，包括稳定的服务 ID、智能体与会话归属、投递状态和本地任务 ID。SDK 向插件导出这些类型，宿主在运行时校验同一套数据。配置密钥、本地文件引用、授权凭据和活动连接留在宿主内部。持有类型不会授予服务或任务的访问权。

- **工具。** 宿主在调用处理函数前复验具体工具、参数、开关和审批。GitHub 只在评审处理函数内请求 MCP 根目录。宿主根据绑定会话及其环境确定实际工作树。根目录缺失、不唯一或已失效时拒绝。定义服务和工具无需提供工作区字段。
- **Events。** 注册标准 `EventsExtension`，复用[普通 MCP Events](../../implemented/feature/2026-12-16-mcp-events-agent-native.md) 的发现、外部订阅显式审批、流式或轮询投递、去重、取消和唤醒。按挂载归属限制发现和订阅。收到唤醒不会给后续工具调用授权。
- **Skills。** 一起注册标准 `SkillsExtension` 和 Resources。沿用 [MCP Skills](../../implemented/feature/2026-10-21-mcp-skills-client.md) 的分页、直接查找、来源标注、清单校验、文件上限和附件范围检查。文件按需读取。没有 Resources 能力时不展示 Skills。撤销后即使知道 URI 也不能读取。
- **Tasks。** 使用 `TasksExtension` 和[普通 MCP Tasks](../../implemented/feature/2026-12-16-mcp-tasks-agent-native.md) 处理短时等待、转入后台、进度、输入、校验、取消和唤醒。恢复任务句柄时禁止重放已获批的工具调用。
- **Resources。** 通过现有桥接服务提供列表、模板、读取和服务支持的变更通知。允许已发布的 URI 和模板匹配项。校验过的 Skill 文件可以不在公开列表中。直接读取不能绕过文件访问策略或调用 MCP App。
- **Prompts。** 在同一挂载内列出并按参数获取已发布的提示词及消息。提示词内容不可信。生成提示词和刷新目录都不会执行工具。

## 兼容性与迁移

首次发布前同步替换 SDK、宿主链接器、运行时、GitHub 评审服务和测试夹具。保留组件键、稳定 ID、智能体选择和工具偏好。继续遵循[单一注册入口](../../implemented/simplification/2026-12-29-plugin-contribution-declarations.md)，不增加第二套工厂、清单声明、权限存储或兼容分支。MCP Apps 和任意资源访问仍在提案范围之外。

## 验收标准

- AC1 — 正式插件包通过一次注册接入上游服务和三种扩展。共享协议入口在运行时完全擦除。无需修改清单、另起进程或监听端口就能发现当前能力。 (verification: packaged artifact)
- AC2 — 两个并发会话中的 GitHub 分别从正确工作树读取 PR 42。没有代码目录时仍能发现服务并调用不依赖工作区的工具。过期审批无法触发任何处理函数。 (verification: unit)
- AC3 — 已挂载的智能体可发现仅提供事件的服务、确认订阅、对重复事件只收到一次唤醒，并在有缺口时收到截断提示后恢复。未经批准的订阅不投递。 (verification: unit)
- AC4 — 仅提供 Skills 及配套 Resources 的服务支持分页发现、直接查找和读取清单内附件。缺少能力、URI 越界、清单无效或内容超限时不返回文件。 (verification: unit)
- AC5 — Pi 和 Claude 子任务沿用普通挂载策略。共用目录但未挂载的智能体无法发现或调用该服务。移除一个挂载会阻止其待执行调用、读取和投递，不影响其他智能体。 (verification: Electron)
- AC6 — 停用、替换和卸载插件会关闭旧连接和事件流。新激活实例只暴露自己的能力，保留用户选择并暂停不兼容的订阅。清理失败可以重试。 (verification: packaged artifact)
- AC7 — 有效的结构化工具结果能完整返回。伪造调用方元数据或只读注解无法跳过宿主的常规策略。 (verification: unit)
- AC8 — 支持任务的工具可以立即完成或转入后台。只有所属会话可以跟踪进度、响应输入、取得校验后的输出或取消任务。挂载撤销或替换后不再投递迟到的结果。 (verification: unit)
- AC9 — 已挂载客户端能列出资源、模板和提示词，读取静态与模板资源，接收支持的变更通知并按参数生成提示词。未知目标、已撤销的挂载和没有作用域的调用方无法取得内容。 (verification: unit)
- AC10 — SDK 与宿主共用 Cherry 的 MCP 业务类型。宿主校验结构与公开类型双向一致。插件无需导入桌面端内部代码或取得连接密钥即可使用这些类型。共享包不含服务工厂、可执行模块映射或运行时导入。 (verification: unit)

## 风险

打包两份上游服务 SDK 可能导致传输层的实例检查失败，需要用签名产物验证。后台订阅可能延长旧激活实例的存活时间，需要在事件流仍活跃、工具等待审批、任务已转入后台、Skill 文件仍在读取时验证升级。共享资源缓存不能返回其他会话的内容。

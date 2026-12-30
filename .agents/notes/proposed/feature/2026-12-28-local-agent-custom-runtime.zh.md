# Agent Note：自定义本地运行时智能体档案与能力叠加

Status: proposed

[English](2026-12-28-local-agent-custom-runtime.md) | 中文

## Problem

本地 CLI 智能体（Claude Code、Codex、OpenCode / Antigravity / Devin 等 ACP harness 以及 Cursor）此前只能以每个预设一个自动创建的单例形式存在。在 Cherry Studio 中创建自定义智能体时，用户只能选择内置运行时（`pi-durable`、`claude-code`），无法把系统提示词、记忆文件、回复语言、环境变量、知识库、技能、MCP 服务、频道和定时任务叠加到本地 CLI 运行时之上。

编辑自定义或自动创建的本地智能体也与标准 Cherry 智能体不一致：弹窗缺少完整能力对齐且保留了运行时设置跳转而非只读运行时标识，自定义本地智能体无法使用区别于预设单例的独立头像，且会话顶部栏在侧边栏展开时隐藏了当前智能体底层的具体本地运行时预设。

## Proposal

复用现有的 N:1 `agent_provider` / `agent_provider_binding` 数据模型，在不引入任何数据库迁移的前提下解耦自定义智能体创建与能力档案配置。底层 provider/binding 架构参见 [Desktop agent runtime capabilities](../../implemented/architecture/2026-11-26-desktop-agent-runtime-capabilities.md)，无人值守只读执行约束参见 [Scheduled tasks for local agents](../../implemented/feature/2026-11-24-local-agent-scheduled-tasks.md)。

1. **数据模型、N:1 Provider 生命周期与共享能力（`configuration.local_profile: true`）。** 自动创建的本地单例保留其确定性 UUIDv5 预设 ID、`LocalAgentIcon` 标识以及原有默认技能逻辑，并在创建及桥接访问时确保 `Data/Agents/<agentId>/memory` 目录就绪。用户创建的自定义本地运行时智能体获得独立的 UUIDv4 身份、数据目录和双向不可变的 `configuration.local_profile: true`（不写入合成的 Cherry `permission_mode` 默认值，由原生目录自行决定缺省模式），通过 N:1 `agent_provider_binding` 行共享所选基础智能体的 `agent_provider`。创建新绑定时确定性地从活跃的基础运行时智能体继承 `model` 和 `browserControl`，并拒绝在自定义档案写接口中修改底层 provider 启动参数或凭证。在智能体服务设置中修改基础运行时启动配置导致 `agent_provider` 旋转、更新凭证或禁用基础运行时时，在同一写事务内原子级联到所有兄弟自定义绑定。本地智能体开放可写的 Cherry 能力字段（`instructions`、`mcps`、`knowledgeBaseIds`、`skillIds`、`disabledTools`、`configuration.env_vars`、`configuration.language`），同时禁止写入 `model`、`planModel`、`smallModel` 和 `scheduler_enabled`。永久删除与孤儿清理在移除 `Data/Agents/<agentId>` 前安全解链嵌套符号链接与目录联接。
2. **统一 MCP 策略桥接与 `LocalAgentOverlayService` 原生技能挂载。** `LocalAgentMcpBridgeService` 通过 `issueServerLease` 泛化按会话鉴权的回环 HTTP 租约。`localAgentCapabilityBridge` 复用 Cherry 的 MCP 策略与审批管线（通过 `authorizeTool` / `waitForMcpApproval` 执行手动审批与 Plan 模式只读阻断、在无人值守定时任务中统一放行只读工具与 `notify`/`read_skill` 并阻断写操作与手动审批工具、执行有界 `McpCatalogService` 冷缓存预热、强制 `audience: 'model'`、过滤外部 `disabledTools` 并注入含 `topicId` 与工作区 `roots` 的完整 `interactionContext`），以规范下划线 ID（`workspace`、`knowledge`、`schedules`、`extensions`、`files`、`web_search`、`image_generation`、`gen_ui`，无头模式排除 `gen_ui`）挂载内置领域 MCP 服务，同时桥接用户附加的 `agent.mcps` 以及经 `realpath` 边界与 UTF-8 校验的 `cherry_skills` 服务（`list_skills`、`read_skill`、`read_skill_file`，单文件上限 256 KB）。原生技能挂载为 Claude 生成会话隔离的本地 SDK 插件（交互模式下跳过原生已可发现的同名技能），为 OpenCode 与 Kilo 将 `mounted-skills` 路径合并进 `OPENCODE_CONFIG_CONTENT` / `KILO_CONFIG_CONTENT`，并通过 `LocalAgentOverlayService`（`launchOverlay.ts`）为 Codex 及 10 个已验证 ACP 预设（`copilot`、`kimi`、`qwen`、`pi-acp`、`omp`、`hermes`、`codebuddy-code`、`mistral-vibe`、`zcode`、`grok-build`）组合按次启动的 `$CLI_HOME` 技能目录链接，既不修改用户真实 CLI 主目录也不与 Cherry 网关模型 overlay 冲突；其余支持 MCP 的预设回退至 `cherry_skills`，`SkillService.list` 在上游统一过滤不可用的自动化技能，且 `/skill:*` 与技能芯片在 `send` 与回合中 `steer` 均统一展开。
3. **不可变启动快照、四协议接入与已确认降级指令状态。** `LocalRuntimeDriver` 构造不可变启动快照（解析单轮 `knowledgeBaseIds`、系统指令、`<agent_identity>` 记忆上下文、回复语言、大小写不敏感合并的 `env_vars`、预热后的 MCP 定义与挂载技能），直接由同一快照派生连接对账签名（消除异步准备竞态，且避免不支持恢复的 ACP 会话因 `memory` 写入触发破坏性重建），并在档案变更时刷新会话斜杠命令缓存。Claude Code、Codex（归一化能力租约 `mcp__<server>__<tool>` 事件、在 `thread/fork` 传递复数 `threadMcps` 并在无头模式投递只读桥接 MCP）、ACP 与 Cursor 在交互式与定时任务回合统一叠加能力。缺少 HTTP MCP 的 ACP 对端回退至 stdio HTTP MCP shim；缺少原生 `systemPrompt` 的 ACP 对端（显式开启 `allowSystemPromptFallback` 时）与 Cursor 按原生线程跟踪 `<agent_instructions>` 摘要，仅在提示词发送成功后提交 `injectedPromptHash`，在指令编辑后投递 `<agent_instructions update="supersedes-prior">`，并在清空指令时显式发送撤回块。
4. **创建向导与统一编辑弹窗真实性对齐。** 智能体创建向导提供显式“运行时引擎”选择器以列出“默认”选项与已启用的基础本地运行时，在存在可用 Cherry 默认模型时开放一键自动创建并收敛本地自动创建目录范围，切换到本地运行时时自动清理不兼容的 `modelId`、`disabledTools` 与频道权限覆盖，且不在结果页渲染空模型徽章。自定义与基础本地智能体均打开带只读本地运行时徽章的 `AgentEditDialog`，真实呈现能力配置（联动有效 `browserControl`、预设 `sessionMcp` 可用性、Cursor 进程内 `env_vars` 范围、无冗余权限标签的频道摘要，以及全部 18 个语种的完整本地化文案）。
5. **身份头像区分与顶部栏常驻运行时徽章。** 自动创建的基础本地单例在应用内与远程访问中保留 `LocalAgentIcon`，自定义本地运行时智能体通过无类型强转的部分投影安全谓词与按 provider 定位的设置跳转渲染其配置的 Cherry IP、emoji 或上传头像。会话顶部栏即使在智能体侧边栏展开时也持续展示当前智能体选择器及其具体的本地运行时徽章。

## Alternatives considered

- 为自定义本地档案新增数据库表或迁移。否决：`agent_provider_binding` 已经支持多个智能体 N:1 绑定到同一 `agent_provider`，通过双向不可变的 `configuration.local_profile: true` 与 provider 级联生命周期规则即可清晰区分自定义档案且无迁移风险。
- 在 `LocalAgentOverlayService` 之外维护独立的持久化按智能体 `home-overlay` 软链目录或直接修改用户原生 `~/.codex` / `~/.claude` 目录。否决：直接修改原生目录会污染用户 CLI 状态，而持久化软链镜像会与 `LocalAgentOverlayService` 网关模型 overlay 产生双层嵌套冲突、在普通 Windows 下触发文件软链 `EPERM` 并删掉原子重命名刷新的 OAuth 凭证；将技能链接统一合入 `LocalAgentOverlayService`（`launchOverlay.ts`）可复用单一的按次启动清单对账引擎。
- 允许在 `AgentEditDialog` 内动态切换运行时。否决：在会话中途切换不兼容的 harness 会破坏恢复语义，且按智能体/项目分组已能清晰隔离会话。
- 在 `sessionCapabilities.systemPrompt` 缺失时无条件将 ACP `systemPrompt` 吞并到首轮用户消息。否决：直接调用 `connectAcp` 的调用方仍需保留协议能力拒绝契约，除非显式开启回退开关。

## Acceptance criteria

- AC1 — 自定义本地运行时智能体以双向不可变的 `configuration.local_profile: true`、独立 UUIDv4 身份和含 `memory` 的数据目录持久化（基础本地智能体同样补齐 `memory` 目录），省略合成的 Cherry `permission_mode` 默认值，确定性地从所选基础运行时的 `agent_provider_binding` 继承模型与浏览器策略并拒绝自定义档案写接口修改底层 provider 启动/凭证字段，在基础 `agent_provider` 旋转/更新/启停时级联兄弟绑定，且在删除与孤儿清理时安全解链嵌套软链。 (verification: unit)
- AC2 — `LocalAgentMcpBridgeService` 签发按会话鉴权的回环 HTTP 租约，`localAgentCapabilityBridge` 对规范命名的内置领域 MCP 服务（含 `extensions`，无头模式排除 `gen_ui`）、用户 `agent.mcps` 与经路径边界校验的 `cherry_skills` 统一执行 Cherry 的 MCP 审批、Plan 只读、无头定时任务只读、冷缓存预热、`audience: 'model'` 与 `disabledTools` 契约，为 Claude 生成会话安全的本地技能插件、为 OpenCode / Kilo 注入 `*_CONFIG_CONTENT` 技能路径、通过 `LocalAgentOverlayService` 为 Codex 及 10 个 ACP 预设组合按次启动技能目录链接，在上游统一过滤不可用自动化技能，并在 `send` 与 `steer` 中展开 `/skill:*` 与技能芯片。 (verification: unit)
- AC3 — `LocalRuntimeDriver` 与 Claude Code、Codex、ACP 和 Cursor 适配器在交互式与定时任务回合构造不可变启动快照（遵循单轮 `knowledgeBaseIds`、`<agent_identity>` 记忆上下文、回复语言、大小写不敏感合并的 `env_vars`、桥接 MCP 租约与挂载技能），归一化 Codex 能力 `mcpToolCall` 事件与 `thread/fork` `threadMcps`，在档案变更时刷新会话斜杠命令缓存，并在 ACP 降级与 Cursor 上按发送确认跟踪每线程 `<agent_instructions>` 摘要（支持编辑重注入与清空撤回）。 (verification: unit)
- AC4 — 智能体创建向导提供显式“运行时引擎”选择器以列出“默认”选项与已启用的基础本地运行时，按 Cherry 默认模型可用性控制自动创建入口并收敛本地自动创建目录范围，切换到本地运行时时清理不兼容的模型/工具/频道权限状态，补齐全部 18 个语种翻译，且不在创建结果视图渲染空模型徽章。 (verification: renderer and Electron)
- AC5 — 编辑自定义本地运行时智能体或自动创建的基础本地智能体均打开带只读本地运行时徽章的 `AgentEditDialog`，准确展示内置工具计数与可用状态（联动有效 `browserControl`、预设 `sessionMcp` 并排除计算机控制）、无冗余权限标签的频道摘要，以及完整的能力配置对齐。 (verification: renderer and Electron)
- AC6 — 自动创建的基础本地智能体在应用和远程访问中保留 `LocalAgentIcon`，自定义本地运行时智能体渲染其配置的 Cherry IP、emoji 或上传头像（含部分投影兼容与自定义 ACP 可执行文件的按 provider 设置跳转），且即使智能体侧边栏展开，会话顶部栏仍持续展示当前智能体选择器及其具体的本地运行时徽章。 (verification: unit, renderer, and Electron)

## Risks

- 桥接的领域 MCP 工具依赖 CLI 支持按会话 HTTP MCP 或 stdio HTTP shim；显式声明 `sessionMcp: 'unsupported'` 的 harness 省略不可用的 MCP 能力声明与 `<attached_skills>` 桥接提示词，避免向模型暴露失效工具。
- `$CLI_HOME` 技能挂载统一并入 `LocalAgentOverlayService` 的按次启动 overlay 与清单对账机制，确保 CLI 新建状态与原子刷新的凭证写回真实 `realHome`，同时在退出时丢弃 Cherry 注入的技能链接。
- 缺少原生 `systemPrompt` 的 ACP 对端与 Cursor 仅在提示词回合成功受理后记录 `injectedPromptHash`，在恢复线程上当解析后的指令变更或清空时按需投递 `update="supersedes-prior"` 或撤回块。

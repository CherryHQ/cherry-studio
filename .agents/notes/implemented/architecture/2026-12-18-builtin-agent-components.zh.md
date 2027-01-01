# Agent Note: 内置插件的智能体组件

Status: implemented

[English](2026-12-18-builtin-agent-components.md) | 中文

## Problem

Office 通过全局技能同步分发。每个 Cherry 工具服务器都会注册定时任务，无论插件是否激活。两项功能都缺少用户可停用的所属插件。

## Decision

沿用[插件边界](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)，允许可信内置插件声明随应用分发的技能和会话级 MCP 能力。内置插件按业务域收敛在 `src/main/services/plugins/builtin/` 下（12 个智能体插件：`workspace`、`knowledge`、`schedules`、`extensions`、`files`、`app`、`web-search`、`image-generation`、`gen-ui`、`browser`、`computer-use`、`code-mate`，以及 2 个服务端插件：`github`、`vcs`，共 14 个内置插件）。除 `browser` 与 `computer-use` 继续共享 `automation` 外，每个业务域拥有独立的会话级 MCP 服务器（`workspace`、`knowledge`、`schedules`、`extensions`、`files`、`app`、`web-search`、`image-generation`、`gen-ui`）。旧服务器别名（`cherry-tools`、`agent-memory`、`skills`、`mcp-manager`、`assistant`、`assistant-files`、`doctor`）在已持久化的 `agent.disabled_tools`、历史消息卡片、引用和 Gen UI 解析中保持兼容，无需新增数据库迁移。含混合技能的插件通过 `runtimeOnlySkills`（如 `builtin.extensions` 下的 `cherry-cli-manager`）和 `standaloneSkills`（如 `builtin.extensions` 下的 `skill-creator`、`builtin.files` 下的 `office-transform`）声明边界。宿主负责组件身份、访问检查、激活与会话生命周期。只有可信代码可以绑定会话工厂。短说明通过 MCP 提供，详细流程放在技能中。

升级时复用已有技能记录和各智能体的选择。根据所属插件与组件偏好确定实际可用性。下一回合刷新会话定义，停用后拒绝旧连接发起的定时任务调用。停用访问权限时保留已保存的任务。

浏览器控制、电脑控制和 Gen UI 各自沿用原设置中的开关。插件页和设置页读写同一条偏好，已有用户选择继续生效。浏览器和电脑控制共享 automation 服务器，分别声明各自的技能和工具组。Gen UI 仍由会话和渠道条件决定是否提供。

内置插件的启停规则取代[插件生命周期提案](../../implemented/architecture/2026-12-16-plugin-ownership-and-lifecycle.md)中的相应约定。SQLite 通过 `plugin` 保存插件状态，通过 `plugin_component` 保存组件选择。浏览器、电脑控制和 Gen UI 沿用上文的功能开关。仅外部安装包有 `plugin_installation` 记录。移除未发布的两个插件偏好键。

每个 MCP 组件拥有独立的逻辑服务器 ID。`mcp_tool` 按服务器 ID 和工具名保存设置。浏览器和电脑控制可分别启停 `automation.js` 和 `automation.reset`。每个共享工具只有一份审批设置，由浏览器组件持有，在任一组件修改都对双方生效。停用其中一个组件会保留另一个组件的访问权限和共享审批选择。主进程合并默认值与用户设置，通过 DataApi 提供结果。会话工具不会作为外部连接再次挂载。标题、描述和参数结构来自工具发现。

Main 按原始服务器身份解析工具。对于相同的权限条件，Claude Code、Pi Durable 和 Chat 使用[同一个 MCP 审批入口](../../../../docs/dev/references/ai/tool-approval.md#module-boundaries)。SDK 的工具列表只描述可用性。Main 在交接调用前再次核对实时权限。Chat 的审批答复只能使用一次，请求、工具、调用 ID 和参数必须一致。本地浏览器租约仍会检查访问范围和只读限制。

每个插件通过有序列表声明 MCP 组件，用稳定的键标识各组件。每个工具保留贡献该工具的各插件组件键。Claude 和 Pi 共用智能体的工具别名及服务器通配符禁用规则。会话挂载、提示词、Claude SDK 允许名单和连接复用共用同一份工具解析结果。只有无法直接看到工具结构的脚本调用方需要配置参数提示。技能说明工作流程，工具描述解释参数，MCP 指令只说明可用工具的行为要求，不再生成工具名单。仅修改审批偏好或未挂载的组件时，Claude 和 Pi 复用连接。每次调用时重新检查审批，暴露的工具或指令变化时重建连接。Claude、Pi 和聊天共用一套与来源无关的 MCP 审批决策。计划模式仅允许可信声明的只读操作。禁用工具或修改参数后，待处理的授权失效。Lint 限制直接读取原始配置，共用测试用例验证各适配器。

## Alternatives considered

独立的定时任务端点需要迁移工具身份。将随应用分发的代码作为外部压缩包安装会重复存储应用资源并丢失会话上下文。

## Consequences

插件目录和运行时共用组件声明。宿主单独加载可信工厂，对共享工具去重。停用插件会撤下其工具和说明，保留已有任务、技能选择和用户文件。模型原生搜索仍可使用日期上下文。

## Verification

- AC1 — `PluginManagerService` — 目录标明 Office 技能和 Schedules 的 MCP 能力归属，停用时仍可查看
- AC2 — `SkillService` — Office 升级、停用和重新启用后保留技能身份与智能体偏好
- AC3 — `cherryBuiltinTools` — 启用时会话使用原有身份提供 cron 和定时任务说明。停用后两者均消失且旧连接调用失败
- AC4 — `agentSessionWarmup, piConnectionSignature` — 激活状态改变后复用的会话会刷新，其他 Cherry 工具和独立安装的插件保持原有行为
- AC5 — `automationRepl, automationSkills` — 从插件页或设置页切换浏览器或电脑控制后，只有对应能力和技能发生变化，已禁用的工具组仍不可用
- AC6 — `GenUiTool, settingsBuilder` — Gen UI 的插件状态跟随现有开关，渠道会话依旧不提供 render_ui
- AC7 — `cherryBuiltinTools, buildAgentParams` — 图像生成、联网搜索、知识库和 CLI 管理分别在各自插件下列出同一服务的工具。关闭插件会撤下对应工具和指导，拒绝旧 MCP 连接上的调用，并保留知识库授权范围、审批和模型原生能力。
- AC8 — `cherryAutonomyTools, builtinSkills` — 通知、Agent 协作和 Agent 管理可独立关闭。保留收件人、交互状态和角色限制。升级时清理旧的内置工具指南，保留用户自己的技能。MCP 任务跟踪、事件和定时任务结果投递保持独立。
- AC9 — `agentMemory, skills, mcpManager` — Office 承载文档转换。记忆、技能管理、技能创建和 MCP 管理可独立启停。关闭记忆后撤下事实快照和记忆操作，保留角色、用户资料及磁盘文件。关闭技能市场入口不影响 MCP 技能发现或已安装的技能。
- AC10 — `assistant, AssistantFileToolsServer, cherryMcpEventTools, DoctorAgentService` — Cherry Assistant、Cherry Doctor、Assistant Files 和 MCP Events 可分别启停。角色、渠道、工作区和报告限制继续生效。禁用后拒绝旧连接调用。关闭 Doctor 后不能发起新的 AI 诊断，系统自检和撤销不受影响。关闭事件管理保留已有订阅和后台任务。
- AC11 — `CodeCliService, cherryBuiltinTools` — Code Mate 仅管理已就绪且命名空间匹配的 CLI 预设技能。启停时保留 CLI 安装和智能体选择。Artifacts 管理 report_artifacts，停用后拒绝旧连接调用。
- AC12 — `buildAgentPrompt, buildSystemPrompt` — 智能体管理、定时任务、联网搜索、Gen UI 和 Artifacts 通过 MCP InitializeResult.instructions 提供指导。宿主组装提示词时复用同一份指导，只注入一次，并尊重工具可见性、渠道限制和用户改写。无需新增清单字段。
- AC13 — `assistant, doctorTools, BuiltinAgentProvisioner` — Feedback 独立管理反馈草稿和反馈流程。角色和技能不要求调用已停用插件的工具。Doctor 通过 MCP 和 Pi 提供专属诊断流程，保留原有文件访问限制。
- AC14 — `cherryAutonomyTools, buildAgentPrompt` — Onboarding 管理 config 中完成和重置引导的操作，其余操作归智能体管理。两个开关分别控制操作参数、说明和旧连接调用。保留引导完成状态、已有名称和交互限制。
- AC15 — `identity.sdkContract, automationRepl` — Memory 统一提供记忆操作说明，保留用户改写和宿主身份快照。浏览器和电脑控制均声明共享服务的 js 和 reset。
- AC16 — `assembleSystemPrompt, citationInstructions, buildAgentParams` — 联网和知识库根据本轮可引用的工具共同提供一份引用说明。保留工具别名、用户改写和模型原生搜索的日期，排除同名客户端工具。综合回灌提案接管并扩展本条的引用节贡献：[knowledge synthesis file-back](../../proposed/feature/2026-12-31-knowledge-synthesis-file-back.md)。
- AC17 — `registerBuiltinTools, cherryAutonomyTools` — 每个内置插件声明自己的技能、工具和适配器。宿主按声明注册，共享的 config 和自动化工具只注册一次。保留工具身份、请求权限和既有资源路径。
- AC18 — `PluginsSettings, Electron` — 插件详情支持分别停用内置技能、MCP 组件和工具。保留子项偏好，外部插件仍使用已安装服务器的设置。
- AC19 — `cherryBuiltinTools, cherryAutonomyTools, automationRepl` — 关闭工具后，后续回合不展示相关工具和指导，旧连接也无法调用。共享 config 和自动化服务保留其他插件的授权范围。
- AC20 — `McpAccessService, registerBuiltinTools` — 工具可双向切换自动审批，保留数据访问范围和无人值守授权限制。
- AC21 — `BuiltinPluginService` — 内置插件和组件使用 SQLite 保存用户修改。预设更新保留覆盖，恢复默认后继承新值。
- AC22 — `McpServerService, PluginsSettings` — 内置和外部 MCP 使用统一的工具访问接口。保留已发布版本的外部工具配置，内置工具不重复挂载。

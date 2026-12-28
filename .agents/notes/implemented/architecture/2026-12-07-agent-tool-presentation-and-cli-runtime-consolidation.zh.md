# Agent Note: 规范化工具展示、统一 CLI 运行时描述与领域命名边界

Status: implemented

[English](2026-12-07-agent-tool-presentation-and-cli-runtime-consolidation.md) | 中文

## Problem

PR `#26669`（[本地运行时 ACP 边界封装](../../implemented/architecture/2026-12-07-local-runtime-acp-encapsulation.md)）在 [acpBoundary.test.ts](../../../../src/shared/ai/__tests__/acpBoundary.test.ts) 中强制执行了五条基于文本匹配的规则，却把受协议耦合的工具展示、碎片化的 CLI 描述以及不一致的领域目录结构原封不动地留了下来：

1. **表面化的 ACP 解耦与平行的两套工具渲染链路**：
   - 将 `localAcpTool` 改名为 `externalTool`、`data-acp-content` 改名为 `data-external-content`、`data-acp-session-message` 改名为 `data-agent-session-message`，在 [uiParts.ts](../../../../src/shared/data/types/uiParts.ts)、`src/shared/ai/externalTool.ts`、`src/shared/ai/externalPart.ts`、[messageProjection.ts](../../../../src/shared/ai/messageProjection.ts) 和 `ExternalTool.tsx` 中依然完整保留了 ACP 的线协议 schema（包含 ACP 的 `kind`、`locations`、`content`/`diff`/`terminal`/`session`、`terminals`/`terminalDetails`、`turnEnded`）。
   - `codexToolPresentation.ts` 也采用了 `ExternalToolPresentation`，导致 ACP 的线协议形态在标准 `AgentToolsType` 卡片之外演化成了一套平行的第二工具渲染体系。
   - 其他运行时的工具适配同样错放在 Renderer 层：[agentToolTypes.ts](../../../../src/renderer/components/chat/messages/tools/shared/agentToolTypes.ts) 直接从 `@anthropic-ai/claude-agent-sdk/sdk-tools` 导入工具输入/输出类型；[toolResponse.ts](../../../../src/renderer/components/chat/messages/tools/toolResponse.ts) 硬编码了 `PI_AGENT_TRANSPORT`、`CHERRY_RUNTIME_TOOL_RENDER_NAMES`、Pi 输入键名翻译（`path`/`oldText`/`newText` 转为 `file_path`/`old_string`/`new_string`）以及 Pi MCP 结果解包；`chooseTool.tsx` 和 [AgentToolCallCard.tsx](../../../../src/renderer/components/chat/messages/tools/agent/AgentToolCallCard.tsx) 到处散落着内置工具特判（`builtin_*`、`CHERRY_AGENT_TOOL_NAMES`、`isCherrySessionTool`、`TO_MARKDOWN_RUNTIME_TOOL_NAME`）以及 `if (externalTool)` 分支，且这些判断在 [ReportArtifacts.tsx](../../../../src/renderer/components/chat/messages/tools/agent/ReportArtifacts.tsx) 中再次重复。
2. **碎片化的 CLI 与本机运行时描述，以及冗余的能力表**：
   - 外部 CLI 工具存在三套彼此重叠的身份目录：[codeCli.ts](../../../../src/shared/types/codeCli.ts) 中含 13 个枚举项的 `CodeCli`、[localAgents.ts](../../../../src/shared/data/presets/localAgents.ts) 中含 30+ 个预设的 `LOCAL_AGENT_PRESETS`，以及 [targets.ts](../../../../src/shared/cliConfig/targets.ts) 中的 `MODEL_CONFIGURED_CLI_TOOL_IDS` / `FILE_CONFIGURED_CLI_TOOL_IDS`，迫使 `codeCliForLocalAgent.ts` 靠匹配可执行文件名来反查 ID。
   - [modelSupport.ts](../../../../src/renderer/services/cliConfig/modelSupport.ts) 混用了三种查找方式：为满足静态导入检查而专门给 4 个 ACP 包添加的 [localAgentModel.ts](../../../../src/shared/ai/localAgentModel.ts) 中转常量 `LOCAL_CLI_MODEL_ENDPOINTS`、`CodeCli` 枚举键以及裸字符串字面量，同时在 `CLI_TOOL_PROVIDER_MAP` 和 `modelSupportsCliTool` 之间把端点规则手写了两遍。
   - [localAgents.ts](../../../../src/shared/data/presets/localAgents.ts) 中的 `PROTOCOL_CAPABILITIES` 把 `protocol === 'acp'` 拆成了五个等价布尔值（`requiresActiveSessionLease`、`defersModelCatalogToSession`、`supportsProtocolAuth`、`supportsLogout`、`requiresPresetLaunchForSubscriptionUsage`），而 `runtimeCapabilities` 覆写仅承载两个单预设特例（`minimax` 订阅用量条件与 `qwen` 模型选择器标记），且与预设顶层能力字段（`compactionSummary`、`skillCommands`、`promptSuggestion`、`slashCommandUi`）及内置 [agentRuntimeCapabilities.ts](../../../../src/shared/ai/agentRuntimeCapabilities.ts) 彼此割裂。
3. **`codeCli`、`localAgent` 与 `agent` 之间的模块命名与目录归属混乱**：
   - 外部 CLI 宿主代码分散在 `src/renderer/pages/code/`（`CodeCliPage.tsx` 与 `LocalAgent*.tsx` 混放）、`src/renderer/routes/settings/local-agents.tsx`、`src/main/services/codeCli/localAgentCli.ts`、顶层 `src/main/services/LocalAgentAuthService.ts`、`src/main/ai/runtime/cli/LocalAgentOverlayService.ts` 以及多个 `src/shared/` 预设和类型文件中。

本 Spec 实施完成后，将部分替代[本地运行时 ACP 边界封装](../../implemented/architecture/2026-12-07-local-runtime-acp-encapsulation.md)：保留 `acpPermissionPolicy.ts` 归属、`LocalRuntimeDriver` 上由驱动持有的认证与空闲会话钩子以及 `LocalAgentTerminalLoginSchema`，同时替代 `ExternalToolPresentation` / `externalTool` / `data-external-*` 的渲染路由、`PROTOCOL_CAPABILITIES` / `runtimeCapabilities` 拆分、`LOCAL_CLI_MODEL_ENDPOINTS` 以及内嵌在预设中的 `slashCommandUi`。它与[桌面 Agent 的运行能力](../../implemented/architecture/2026-11-26-desktop-agent-runtime-capabilities.md)和[本地 Agent 的启动级模型绑定](2026-11-27-local-agent-launch-model-binding.md)互补。

## Decision

通过一条堆叠 PR 序列分三个独立轨道推进，把工具适配、CLI 元数据与领域边界彻底下沉并收口：

```mermaid
flowchart TB
  Packages["Runtime & Built-in Packages (claude-code / pi-durable / codex / cursor / acp / builtin-tools)"]
  Contract["Canonical Tool Contract (@cherrystudio/agent-runtime/tools) & Unified CLI Descriptor"]
  ReadBoundary["Single Persistence Read-Boundary Normalizer"]
  RemoteBoundary["Remote Access Wire Adapter (src/main/services/remoteAccess/)"]
  Renderer["Pure Canonical Renderer (chooseTool / AgentToolCallCard / ReportArtifacts / modelSupport)"]

  Packages --> Contract
  Contract --> Renderer
  ReadBoundary --> Contract
  Contract --> RemoteBoundary
```

### Track 1 (P0): 规范化工具契约与包内适配下沉

在 [agent-runtime](../../../../packages/agent-runtime/README.md) 中定义运行时无关、基于 Zod 校验的规范化工具契约（浏览器安全子路径 `@cherrystudio/agent-runtime/tools`），移除 Renderer 中对 `@anthropic-ai/claude-agent-sdk` 的全部导入，同时保持 `@cherrystudio/agent-runtime` 不依赖任何 Cherry Studio 应用层模块。

- **三层工具扩展模型（`core` / `generic` / `custom`）**：在不让 `@cherrystudio/agent-runtime/tools` 无限膨胀、也不让独有工具退化成纯 JSON 表格的前提下，将跨运行时共有的标准工具、各 harness 独有工具与应用内置工具清晰分层：
- **线协议身份不变量**：凡属审批策略、`disabledTools` 回写（例如 [piBuiltinTools.ts](../../../../src/shared/ai/piBuiltinTools.ts) 中的 Pi Durable 小写工具 ID）或原生历史重放所需之处，均保留各运行时的原生 `toolName` 与原始 `input`；将规范化工具映射与策略身份彻底分离。

| 层级 | 覆盖范围 | 契约归属 | Renderer 渲染方式 |
|---|---|---|---|
| **Tier 1：公共核心工具** | 跨运行时稳定共有的标准工具（`read`、`write`、`edit`、`multi_edit`、`grep`、`glob`、`shell`、`shell_output`、`web_search`、`web_fetch`、`ask_user_question`、`todo_write`、`exit_plan_mode`、`subagent`、`skill`） | `@cherrystudio/agent-runtime/tools` 核心可辨识联合类型 | 一等强类型卡片，在 Claude Code、Pi Durable、Codex、Cursor 与 ACP 间完全对齐 |
| **Tier 2：结构化 `generic` 工具** | 大多数 harness 独有工具与第三方 MCP 工具（如 `EnterWorktree`、`TeamCreate`、CLI 私有命令） | `@cherrystudio/agent-runtime/tools`（`kind: 'generic'`），承载 `title`、`category`（`file`、`shell`、`search`、`web`、`subagent`、`plan`、`other`）、`locations`、标准化 `blocks`（`markdown`、`code`、`diff`、`terminal`、`media`、`subagent_link`）及兜底 `args`/`output`，位于独立投影通道（绝不包装进 `input.externalTool`） | 单一结构化积木渲染器，Renderer 零改动 |
| **Tier 3：命名空间 `custom` 扩展** | Cherry 应用内置工具（`cherry:kb_search`、`cherry:generate_image`、`cherry:to_markdown`、`cherry:report_artifacts`、`cherry:session_create`、`cherry:session_send`、`cherry:automation_repl`、`cherry:memory`、`cherry:meta`）以及极少数需专属交互的 harness 独有工具（`claude:workflow`、`claude:notebook_edit`、`pi:codemode`） | 各自包或应用内置模块（[builtinTools.ts](../../../../src/shared/ai/builtinTools.ts)）产出 `kind: 'custom'`，并强制附带 Tier 2 `fallback` | 可扩展注册表按 `customType` 分发；未注册端、移动端远程访问与导出自动无损降级到 `fallback` |

```ts
export interface CustomToolCall {
  kind: 'custom'
  customType: `${string}:${string}`
  payload: unknown
  fallback: GenericToolCall
}
```

| 归属包或模块 | 下沉到包内的适配职责 | 从 Renderer / Main 移除的临时胶水 |
|---|---|---|
| 内置工具（`src/shared/ai/builtinTools.ts` 及内置工具定义） | 由应用侧持有 `kb_*`、`web_search`、`web_fetch`、`generate_image`、`to_markdown`、`report_artifacts`、`session_create`、`session_send`、`automation_repl`、`memory`、`meta` 的 Tier 1 / Tier 3（`custom`）适配器及强制 Tier 2 `fallback`，接入可扩展注册表 | `chooseTool.tsx` 与 `AgentToolCallCard.tsx` 中硬编码的集合与分支（`CHERRY_AGENT_TOOL_NAMES`、`builtin_*`、`TO_MARKDOWN_RUNTIME_TOOL_NAME`、`isCherrySessionTool`） |
| [agent-runtime-claude-code](../../../../packages/agent-runtime-claude-code/README.md) | 在包内将 Claude 智能体 SDK 工具调用映射为 `@cherrystudio/agent-runtime/tools` 的 Tier 1、Tier 2 `generic` 积木及 Tier 3 `custom`（`claude:workflow`、`claude:notebook_edit` 等，附带 `fallback`） | `agentToolTypes.ts` 中对 `@anthropic-ai/claude-agent-sdk/sdk-tools` 的直接类型导入 |
| [agent-runtime-pi-durable](../../../../packages/agent-runtime-pi-durable/README.md) | 映射 `read`、`write`、`edit`（单次与多次）、`bash`、`pwsh`、`subagent`、`todo_write`、`exit_plan_mode`、`codemode`（`pi:codemode` Tier 3，附带 `fallback`），并完成 Pi MCP 结果解包（`structuredContent` / content 数组）到 `@cherrystudio/agent-runtime/tools` | `toolResponse.ts` 中的 `PI_AGENT_TRANSPORT`、`CHERRY_RUNTIME_TOOL_RENDER_NAMES`、`normalizeToolInput` 与 `resultProviderMetadata?.pi?.result` 解析 |
| `packages/agent-runtime-codex` | 将 `commandExecution`（`read`/`listFiles`/`search`/`execute`）、`fileChange`、`webSearch`、`mcpToolCall`、`dynamicToolCall` 与 `subAgentActivity` 直接投影为 Tier 1 / Tier 2 `@cherrystudio/agent-runtime/tools` | `src/main/ai/runtime/codex/codexToolPresentation.ts` 对 `ExternalToolPresentation` 的依赖及 `{ externalTool }` 包装 |
| `packages/agent-runtime-cursor` | 在适配器内显式将 Cursor SDK 工具载荷映射为 Tier 1 / Tier 2 `@cherrystudio/agent-runtime/tools` | 依靠 `tool.type` 首字母大写拼接工具名的脆弱映射 |
| [agent-runtime-acp](../../../../packages/agent-runtime-acp/README.md) 及各 harness 专属 `*-acp` 包 | `@cherrystudio/agent-runtime-acp` 仅承担协议宿主与 ACP v1 规范兜底（只依据 `kind`、`title`、`locations` 与 `content` 中的 `diff`/`terminal`/`session`，不猜测各家私有 `rawInput` 键名），各具体 CLI harness 包（`antigravity`、`kimi`、`grok`、`qwen`、`opencode`、`deepseek-harness`、`pi`、`hermes`、`omp`、`codebuddy`、`kiro`、`cline`、`copilot`、`amp`、`factory`）通过 `AcpHarnessAdapter` 各自持有专属 `tools.ts`、`permissions.ts` 与 `subagent.ts` | `{ externalTool }` 包装、直接改写 `input.externalTool.terminals` 的 `part-tool-terminal`、通用 ACP 对 `rawInput` 的启发式猜测，以及 UI 侧 `AskUserQuestion` 猜测 |

#### 工具权限边界（Track 1 范围与明确排除项）

- **纳入范围 —— 审批载体解耦与预览统一**：将 [PermissionRequestComposer.tsx](../../../../src/renderer/components/composer/variants/PermissionRequestComposer.tsx) 的工具审批预览统一切换至 `@cherrystudio/agent-runtime/tools` 与可扩展注册表（移除 `readExternalTool` 与 `getExternalToolDisclosure`）。在 `@cherrystudio/agent-runtime` 定义统一的 `ToolApprovalOption` / `ToolApprovalPrompt` 契约，收并 [approvals.ts](../../../../packages/agent-runtime-codex/src/approvals.ts) 与 [localAgent.ts](../../../../src/shared/ai/localAgent.ts) 的 `LocalPermissionOption`，通过审批元数据通道（`providerMetadata.cherry.approval`，与 `commandPolicy` 并列）承载，而不再往 `part.input` 注入 `localPermissionOptions`、`availableDecisions`、`risk` 或 `commandPolicy`。清除 `stripLocalPermissionEnvelope`、[interactionProjection.ts](../../../../src/main/services/remoteAccess/interactionProjection.ts) 中的 `internalArgs` 黑名单、`toolResponse.ts` 中的 `localPermissionOptions` 防误判分支，以及 [acpPermissionPolicy.ts](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts) 对 `shared/ai/externalTool.ts` 的导入（改读 ACP / `/tools` 归一化后的命令与路径事实）；历史上已落盘的 `input.localPermissionOptions` 仅在单一持久化读边界归一化器内剥离。
- **明确排除 —— 权限裁决引擎与安全策略**：保持 `src/main/ai/toolApproval/*`（`commandPolicy`、`userDataSqliteGuard`、`dependencyGuard`、`browserToolPolicy`、`ToolApprovalRegistry`）、[piToolGate.ts](../../../../src/main/ai/toolApproval/piToolGate.ts) 与 `@cherrystudio/agent-behavior`、Claude Code 权限钩子、[acpPermissionPolicy.ts](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts) 中的宿主授权/无人值守拒绝/启动跳过/Plan 语义，以及 `AgentPermissionMode` 产品策略全部不变。

- **Renderer 简化**：`chooseTool.tsx`、`toolResponse.ts`、`AgentToolCallCard.tsx`、`PermissionRequestComposer.tsx`、`ReportArtifacts.tsx` 与 `ToolBlockGroup.tsx` 通过单一穷尽的可扩展渲染器注册表消费 Tier 1/Tier 2 `@cherrystudio/agent-runtime/tools` 与 Tier 3 `custom` 扩展；删除 `ExternalTool.tsx` 并清除 Renderer 中所有 `externalTool` 分支。
- **单一持久化读边界兼容与移动端线协议边界**：将所有历史读取归一化逻辑（`input.localAcpTool`、`input.externalTool`、`input.localPermissionOptions`、`ACP: ` 前缀、`builtin_*`、`data-acp-content`、`data-external-content`、`data-acp-session-message`、`data-agent-session-message`）收敛到持久化消息反序列化时的单一读边界归一化器（保持零 SQLite 迁移）。将文本、图片、音频、资源载荷归一化到标准 AI SDK part（`text`/`reasoning`/`file`）或单一协议中立的资源 part，并在入口将父子智能体消息投影为标准消息。移动端远程访问线协议格式继续隔离在 `src/main/services/remoteAccess/`，由规范化 Tier 1 / Tier 2（`generic`）记录（Tier 3 自动取其 `fallback`）与历史读边界归一化器共同投影生成。

### Track 2 (P1): 统一 CLI 运行时描述符与能力清理

为每个外部 CLI 或本机运行时在其 `@cherrystudio/agent-runtime-*/cli` 入口（无独立包的预设则在共享目录条目中）建立唯一的规范化描述符，统一收口以下信息：

- 规范化 `id` 以及用于兼容已持久化 `feature.code_cli.configs` 与 `agent_provider` 的显式 `legacyCliId` 别名列表（如 `codex` 与 `openai-codex`、`claude` 与 `claude-code`、`antigravity-acp` 与 `antigravity-cli`），彻底移除 `codeCliForLocalAgent.ts`。
- 可执行文件与安装元数据，吸收合并 [codeCliTools.ts](../../../../src/shared/data/presets/codeCliTools.ts)。
- 配置写入目标与启动绑定方式，吸收合并 [localAgentModel.ts](../../../../src/shared/ai/localAgentModel.ts) 中的 `LOCAL_AGENT_MODEL_CONFIG` 与 `LOCAL_AGENT_LAUNCH_BINDINGS`。
- 声明式 `modelSupport`（`endpoints: readonly EndpointType[]`、提供商过滤策略、`loginCapable`、`gatewayCapable`），删除 `LOCAL_CLI_MODEL_ENDPOINTS`、收起 `CodeCli | ModelConfiguredCli` 双键分裂，使 [modelSupport.ts](../../../../src/renderer/services/cliConfig/modelSupport.ts) 成为同时驱动提供商过滤与模型过滤的纯数据驱动逻辑。
- 精简静态运行时能力：删除 `PROTOCOL_CAPABILITIES` 中五个与 `protocol === 'acp'` 等价的布尔开关，将协议差异机制交给 `LocalRuntimeDriver` 与实时 `LocalAgentSessionInfo`，将拆分的 `runtimeCapabilities` 覆写收并到各描述符自身（`supportsSessionRestoreCheck`、`supportsAudioInput`、`subscriptionUsagePolicy`、`modelPickerPolicy`、`compactionSummary`、`skillCommands`、`promptSuggestion`），并把 [localAgents.ts](../../../../src/shared/data/presets/localAgents.ts) 中特定于 Antigravity 的 `slashCommandUi` 文案键与图标移出到 Renderer 自持的命令展示注册表（或包 UI 适配器）。
- 用真正的结构化边界断言替换 [acpBoundary.test.ts](../../../../src/shared/ai/__tests__/acpBoundary.test.ts) 中的关键字正则禁令，校验 Renderer 禁止导入清单、描述符完整性以及 Renderer 无运行时专属工具翻译。

### Track 3 (P2): 统一领域命名与目录边界

待 Track 1 与 Track 2 契约稳定后，通过纯文件迁移 PR 按以下三域重新收拢目录与命名：

| 领域 | 职责与归属 | 目标位置 |
|---|---|---|
| `agent` | Cherry Studio 智能体会话域（会话、时间线、消息、权限，统一纳管内置与外部运行时） | `src/main/ai/agentSession/`、`src/main/ai/agents/`、`src/renderer/pages/agents/` |
| `localRuntime` | 本机运行时执行、协议驱动（`acp`、`codex`、`claude`、`cursor`）、账号认证探测、启动覆盖 | `src/main/ai/runtime/`、`src/main/services/localRuntime/`（统一 `LocalAgentAuthService.ts`、`LocalAgentOverlayService.ts`、`localAgentCli.ts`） |
| `cliConfig` / `cliHost` | 磁盘 CLI 配置生成与写入、二进制发现与安装、终端拉起、本机运行时设置页 | `src/shared/cliConfig/`、`src/main/services/cliHost/`、`src/renderer/pages/localAgents/`（统一 `pages/code/CodeCliPage.tsx` 与 `LocalAgent*.tsx`） |

### 堆叠交付顺序

| 层级 | 范围 | 状态门槛 |
|---|---|---|
| Layer 1 | 提议态 Spec PR（本 Note 三件套） | Spec PR 基线 |
| Layer 2 | Track 1a：规范化 `@cherrystudio/agent-runtime/tools` 三层契约、统一 `ToolApprovalOption` / `ToolApprovalPrompt` 契约、各包与应用内置适配器（`builtin-tools`、`claude-code`、`pi-durable`、`codex`、`cursor`、`acp`）、单一持久化读边界归一化器 | 各包、审批载体与归一化器单元测试 |
| Layer 3 | Track 1b：Renderer 迁移至规范化注册表（含 `PermissionRequestComposer.tsx`）、删除 `ExternalTool.tsx` 与 `toolResponse.ts` / `chooseTool.tsx` 运行时翻译、验证远程访问兼容 | Renderer、远程访问与 Electron 测试 |
| Layer 4 | Track 2：统一 CLI 描述符、数据驱动 `modelSupport.ts`、删除 `LOCAL_CLI_MODEL_ENDPOINTS` / `codeCliForLocalAgent.ts` / `PROTOCOL_CAPABILITIES` 冗余项与预设 `slashCommandUi`、升级结构化边界测试 | Main、Shared 与 Renderer 测试 |
| Layer 5 | Track 3：`agent`、`localRuntime` 与 `cliConfig`/`cliHost` 纯迁移目录与命名整合，并将本 Spec 迁入 `implemented/` | 全量受影响检查与 `agent-notes:check-transition` |

## Alternatives considered

- **把所有运行时统一改接到 `ExternalToolPresentation`**：不采用，因为把 Claude Code、Pi Durable 和 Codex 强行塞进 `ExternalTool.tsx` 会把 `Edit`、`MultiEdit`、`Read`、`Bash`、`TodoWrite`、`AskUserQuestion`、`Subagent` 的强类型体验降级为通用 ACP 卡片，并将 ACP 协议结构固化到每个渲染组件中。
- **执行破坏性 SQLite 迁移重写历史 `localAcpTool`、`externalTool` 与 `data-acp-*` 行**：不采用，改写既有用户库历史 JSON 会带来不必要的升级与降级风险，而单一的持久化读边界归一化器即可无损兼容全部历史格式。
- **在模型边界把 Pi Durable 的线协议工具名（如 `read` 改为 `Read`）直接重命名**：不采用，因为 Pi 的小写工具名同时充当 `disabledTools` 回写 ID 与审批策略键（`D8`）；展示形态映射属于投影层职责，不应污染线协议工具身份。
- **把三条轨道合并进同一个大 PR 交付**：不采用，将 schema/包拆分、Renderer 改写与大规模目录重命名混在一个 diff 中会掩盖语义变更、破坏 git rename 跟踪并增加回滚难度。

## Verification

- AC1 — `packages/agent-runtime/src/tools.ts` 定义不依赖 Claude SDK 或 Cherry 应用层的规范化 `core` / `generic` / `custom` 工具 schema；由 `packages/agent-runtime/tests/tools.test.ts` 与 `src/shared/ai/__tests__/acpBoundary.test.ts` 验证。
- AC2 — `src/shared/ai/builtinTools.ts`、`packages/agent-runtime-claude-code/src/tools.ts`、`packages/agent-runtime-pi-durable/src/tools.ts`、`packages/agent-runtime-codex/src/tools.ts`、`packages/agent-runtime-cursor/src/tools.ts` 与 `packages/agent-runtime-acp/src/tools.ts` 在各自包边界内完成规范化投影并保留原生线协议工具名；由 `src/shared/ai/__tests__/builtinTools.test.ts`、`packages/agent-runtime-claude-code/tests/tools.test.ts`、`packages/agent-runtime-pi-durable/tests/tools.test.ts`、`packages/agent-runtime-codex/tests/tools.test.ts`、`packages/agent-runtime-cursor/tests/tools.test.ts` 与 `src/main/ai/runtime/acp/__tests__/harnessTools.test.ts` 覆盖。
- AC3 — `src/renderer/components/chat/messages/tools/toolResponse.ts`、`src/renderer/components/chat/messages/tools/agent/AgentToolCallCard.tsx`、`src/renderer/components/chat/messages/tools/agent/ReportArtifacts.tsx` 与 `src/renderer/components/composer/variants/PermissionRequestComposer.tsx` 统一经规范化工具注册表路由，已移除 `ExternalTool.tsx` 与旧运行时翻译；由 `src/renderer/components/chat/messages/tools/__tests__/toolResponse.test.ts` 与 `src/renderer/components/chat/messages/tools/__tests__/AgentToolRenderer.test.tsx` 覆盖。
- AC4 — ACP 与 Codex 的规范化 Tier 1/Tier 2/Tier 3 投影及渲染分发由 `packages/agent-runtime-acp/tests/tools.test.ts`、`packages/agent-runtime-codex/tests/tools.test.ts`、`src/main/ai/runtime/acp/__tests__/harnessTools.test.ts` 与 `src/renderer/components/chat/messages/tools/__tests__/AgentToolRenderer.test.tsx` 覆盖。
- AC5 — 统一的 `ToolApprovalOption` / `ToolApprovalPrompt` 契约位于 `packages/agent-runtime/src/tools.ts`，`src/main/ai/runtime/acp/acpPermissionPolicy.ts` 已移除对 `externalTool` 的导入，`PermissionRequestComposer` 渲染规范化预览；由 `src/renderer/components/composer/variants/__tests__/PermissionRequestComposer.test.tsx` 与 `src/shared/ai/__tests__/localAgentPermission.test.ts` 覆盖。
- AC6 — `src/main/utils/legacyPartNormalizer.ts` 在单一持久化读边界归一化历史 `localAcpTool`、`externalTool`、`localPermissionOptions`、`ACP: `、`builtin_*` 与 `data-*` 载荷，无需破坏性迁移；由 `src/main/utils/__tests__/legacyPartNormalizer.test.ts` 覆盖。
- AC7 — `src/main/services/remoteAccess/interactionProjection.ts` 将规范化 Tier 1/Tier 2（及 Tier 3 `fallback`）与历史持久化记录投影为兼容的移动端线协议载荷；由 `src/main/services/remoteAccess/__tests__/interactionProjection.test.ts` 与 `src/main/services/remoteAccess/__tests__/agent.test.ts` 覆盖。
- AC8 — `src/shared/data/presets/localAgents.ts` 与 `src/shared/ai/localAgentModel.ts` 中的统一 CLI 描述符替代了 `LOCAL_CLI_MODEL_ENDPOINTS` 并移除 `codeCliForLocalAgent.ts`；由 `src/shared/ai/__tests__/acpBoundary.test.ts` 验证。
- AC9 — `src/renderer/services/cliConfig/modelSupport.ts` 完全由统一描述符数据驱动提供商与模型过滤，消除了 `CLI_TOOL_PROVIDER_MAP` 重复规则；由 `src/renderer/services/cliConfig/__tests__/providerMatching.test.ts` 与 `src/renderer/services/cliConfig/__tests__/draft.test.ts` 覆盖。
- AC10 — `src/shared/data/presets/localAgents.ts` 已移除冗余 `PROTOCOL_CAPABILITIES` 布尔值、拆分字段 `runtimeCapabilities` 与预设内嵌的 `slashCommandUi`；由 `src/shared/ai/__tests__/agentRuntimeCapabilities.test.ts` 覆盖。
- AC11 — `src/shared/ai/__tests__/acpBoundary.test.ts` 与 `src/renderer/components/chat/messages/tools/__tests__/toolRenderBoundary.test.ts` 强制校验结构化导入与规范化工具契约边界。
- AC12 — 外部 CLI 宿主与本机运行时模块已收拢至 `src/main/services/localRuntime/`、`src/main/services/cliHost/` 与 `src/renderer/pages/localAgents/`，并移除旧目录/文件 `src/renderer/pages/code/`、`src/main/services/codeCli/`、`src/main/services/LocalAgentAuthService.ts` 与 `src/main/ai/runtime/cli/LocalAgentOverlayService.ts`。
- AC13 — 双语 Agent Note 三件套及生命周期迁移通过 `scripts/docsGovernance/verify-agent-note-format.ts`、`scripts/docsGovernance/verify-agent-note-transitions.ts` 与 `pnpm docs:check-pairing` 校验。

## Consequences

- **流式终端输出复杂度退化**：用规范化 `shell` 增量输出替代直接原地改写 `input.externalTool.terminals` 的 `part-tool-terminal` 时，必须保持 O(1) 局部 part 追加复杂度，确保大上下文时间线满足[桌面 Agent 的运行能力](../../implemented/architecture/2026-11-26-desktop-agent-runtime-capabilities.md)的 `AC7`。
- **历史持久化数据样本遗漏**：在删除 `ExternalTool.tsx` 之前，若主时间线或子智能体右侧面板投影漏掉任一历史载荷变体（`ACP: Terminal`、`ACP: Write`、`localAcpTool`、`externalTool`、`builtin_*`、`data-acp-*`），历史消息将无法渲染，必须先以读边界回归夹具全覆盖。
- **配置偏好与深度链接 ID 兼容风险**：收拢 `CodeCli` 与本机运行时标识（如 `openai-codex` 与 `codex`、`claude-code` 与 `claude`、`antigravity-cli` 与 `antigravity-acp`）时，必须通过显式别名归一化保护既有的 `feature.code_cli.configs`、`agent_provider` 记录以及外部深度链接。
- **移动端线协议耦合**：在 `src/main/services/remoteAccess/` 投影辅助函数完成迁移前若先删除 `ExternalToolPresentation`，将静默破坏已配对移动端客户端收到的载荷结构。
- **混合变更污染审阅**：若在功能改动层中混入 Track 3 目录迁移，会破坏 git rename 识别并掩盖行为差异；Track 3 必须严格保持为纯文件迁移 PR。

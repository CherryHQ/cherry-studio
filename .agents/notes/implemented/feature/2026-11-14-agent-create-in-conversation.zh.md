# Agent Note: 在对话中创建和编辑智能体

Status: implemented

[English](2026-11-14-agent-create-in-conversation.md) | 中文

## 问题

内置的 Cherry Assistant 有一个 `create_agent` 工具（`src/main/ai/mcp/servers/assistant.ts`）。只有带宿主工具的内置智能体才会挂载它，见 `src/main/ai/agents/builtin/builtinAgentCapabilities.ts`。这个工具有五处不足：

- 它只能设置名称、描述、指令和模型。
- 它创建的是 `claude-code` 智能体，而不是现在所有创建路径都使用的 Pi Durable 运行时。
- 在对话中完全无法修改智能体的配置。唯一的例外是智能体自己的 `mcp__cherry-tools__config` 操作：状态、改名、频道和 `complete_bootstrap`。
- 它不能创建助手。
- 创建后，对话里只显示一行结果（`CreateAgentToolInline`）：一个通用的机器人图标、名称和一个跳转到对话的按钮。它不显示智能体的头像和描述，也不显示设置了什么。

[以用途为起点的创建流程](2026-11-12-resource-auto-create.md)让创建向导和自动创建覆盖了智能体的全部字段，Cherry Assistant 的工具没有跟上。

## 决策

### 各调用方的工具

| 调用方 | 创建智能体 | 创建助手 | 修改智能体设置 |
|---|---|---|---|
| Cherry Assistant | `create_agent` | `create_assistant` | `update_agent`（其他非内置智能体） |
| 用户创建的智能体 | `agent_create` | `assistant_create` | `config_update`（自身） |
| Cherry Support 和 Doctor | 无 | 无 | 无 |

Cherry Support 和 Doctor 不获得这些工具：支持类能力有意不允许创建智能体，Doctor 在后台无界面运行。助手本身仍然什么都不加。

### 扩展 `create_agent`

`create_agent` 和 `agent_create` 创建 Pi Durable 智能体，字段和安全规则与创建向导、自动创建相同：

- 字段：emoji 头像、名称、描述、指令、模型、权限模式、技能、知识库、MCP 服务、禁用的内置工具、回复语言和心跳。
- 模型遵循下文的默认模型规则。
- 权限模式永远不会是 `bypassPermissions`。
- 不在已安装目录中的技能、知识库和 MCP 服务 ID 会被拒绝。

两者都复用主进程的创建路径（`src/main/ai/agents/createAgent.ts` 中的 `createAgent`）和创建命令构造函数 `buildCreateAgentCommand`。构造函数从 `src/renderer/utils/resourceCatalog/resourceCreate.ts` 移到 `src/shared/`，让向导、自动创建和这些工具构造出同样的命令。

频道不在范围内：二维码登录需要界面。

### 新增 `update_agent`

`update_agent` 接收一个智能体 ID 和上述字段中的一部分。每次调用都请求审批，并预览每个要改的字段（见“审批”）。

有两类改动完全不能通过这个工具完成：把权限模式提升到 `bypassPermissions`，以及修改环境变量。这些由用户在编辑弹框里修改。

`update_agent` 拒绝修改内置智能体。

### 新增 `config_update`

`config_update` 让用户创建的智能体修改自己的设置。它是一个独立的工具，而不是 `config` 的一个操作，因为审批按工具名决定：

- `config` 保留原有操作（状态、改名、频道和 `complete_bootstrap`），仍然不需要审批。
- `config_update` 每次调用都请求审批，并预览每个要改的字段（见“审批”）。

`config_update` 覆盖 emoji 头像、描述、指令、模型、权限模式、技能、知识库、MCP 服务、禁用的内置工具、回复语言和心跳。它没有名称字段，改名仍然通过 `config`。它永远不会设置 `bypassPermissions` 或环境变量。内置智能体会被拒绝。

### 扩展 `agent_list`

不新增列表工具。已有的只读工具 `agent_list` 额外返回每个智能体的 emoji 和模型，并把内置智能体标为只读，让调用方能把“那个智能体”解析成 ID，并知道哪些智能体不能修改。

### 在对话中创建助手

`create_assistant` 和 `assistant_create` 创建助手。它们接收 emoji、名称、描述、提示词、模型、知识库、MCP 服务、网络搜索和回复语言。

- 每次调用都请求审批。
- 不在已安装目录中的知识库和 MCP 服务 ID 会被拒绝。
- 模型遵循下文的默认模型规则。
- 新助手无需重新加载就出现在助手列表中。

### 审批

所有创建和修改工具都请求审批，即使在完全访问模式下也是如此。

主进程在展示审批时生成待执行的创建或更新计划。创建计划固定解析出的模型，更新计划固定写入内容和智能体版本。桌面和远程决定共用同一个结算入口；如果计划缺失或已过期，本次不会写入，模型可以重新发起审批。更新事务在写入前再次校验版本。

### 默认模型

调用没有给出 `model` 时，工具依次使用：

1. 应用的默认模型，前提是它能运行新的智能体或助手；
2. 否则使用发起调用的智能体的模型；
3. 否则返回错误，要求提供 `model`。

### 运行时提示词说明

系统提示词只介绍当前会话可调用的配置工具。共享的智能体提示词说明何时创建或修改资源，各运行时提供可调用的工具引用，参数说明来自面向模型的 schema。创建或修改资源需要用户审批。

### 身份卡片

创建、修改或自我修改成功后，工具结果在对话中显示为一张卡片。它在现有的内联结果注册表中替换 `CreateAgentToolInline`。

- 卡片显示头像、名称和描述，以及设置或修改了什么的简短摘要。
- 对智能体，点击卡片或其中的 **开始对话** 按钮，会打开该智能体的对话。**调整设置** 会在设置页打开[分页式编辑弹框](2026-11-12-resource-edit-pages.md)。
- 对助手，**开始对话** 会打开它最近的话题，没有话题时新建一个，**调整设置** 会打开助手编辑弹框。
- 自我修改的卡片隐藏 **开始对话**，因为用户已经在这个对话里。它保留 **调整设置**。

### 列表刷新

新智能体通过现有的 DataApi 变更通知立即出现在智能体列表中，不需要重新加载。

## 备选方案

- **只让 Cherry Assistant 创建智能体。** 没有采用：每次调用都要审批，且经过同样的校验，所以让每个用户创建的智能体都有 `agent_create`，也不会出现用户事先没看到的改动。
- **把自我修改做成 `config` 的一个操作。** 没有采用：审批按工具名决定，这样要么让状态、改名和频道修改也要审批，要么让自我修改跳过审批。
- **新增 `list_agents` 工具。** 没有采用：`agent_list` 已经能列出智能体，只需补上 emoji、模型和只读标记。
- **自我修改不经审批直接生效。** 没有采用：智能体可能改写自己的提示词和权限模式，用户必须先看到每一处改动。
- **`update_agent` 不经审批直接生效。** 没有采用：这个工具可以改写另一个智能体的提示词和能力，用户必须先看到每一处改动。
- **从对话中打开渲染进程的创建向导。** 没有采用：完整的弹框会打断对话，而卡片加上调整设置已经覆盖了编辑。

## 验证

- AC1 — `src/main/ai/agents/agentConfigTool.ts`、`src/main/services/plugins/builtin/workspace/agentConfigToolSchemas.ts`、`src/main/ai/mcp/servers/assistant.ts`、`src/main/ai/mcp/servers/cherryAutonomyTools.ts` 和 `src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts` 实现并测试 `create_agent` 和 `agent_create` 的目录校验、`bypassPermissions` 拒绝及默认模型回退。
- AC2 — `src/main/ai/agents/agentConfigTool.ts`、`src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts` 和 `src/renderer/components/composer/variants/AgentConfigChangePreview.tsx` 为 `update_agent` 强制审批、改动字段预览、内置智能体拒绝以及 `bypassPermissions`/环境变量拦截。
- AC3 — `src/main/ai/mcp/servers/cherryAutonomyTools.ts` 和 `src/main/ai/mcp/servers/__tests__/cherryAutonomyTools.test.ts` 验证 `agent_list` 返回 emoji、模型和内置只读标记。
- AC4 — `src/renderer/components/chat/messages/tools/model/resourceIdentityResult.ts` 和 `src/renderer/components/chat/messages/tools/agent/agentInlineResultPresentationRegistry.tsx` 渲染带开始对话与调整设置操作的身份卡片。
- AC5 — `src/main/ai/agents/createAgent.ts` 和 `src/main/data/services/AgentService.ts` 发送 DataApi 变更通知，使新建智能体无需重载即显示。
- AC6 — `src/renderer/i18n/locales/` 下的已发布渲染进程语言包包含全部卡片与审批预览文案并通过仓库 i18n 检查。
- AC7 — 已在 PR #24567 中端到端交付 Cherry Assistant 的 `create_agent`、审批预览和内联身份卡片。
- AC8 — `src/main/ai/mcp/servers/cherryAutonomyTools.ts`、`src/main/ai/agents/builtin/builtinAgentCapabilities.ts`、`src/main/ai/agents/builtin/__tests__/builtinAgentCapabilities.test.ts` 和 `src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts` 验证 `config_update` 审批、字段预览、内置排除与免审批的 `config`。
- AC9 — `src/main/ai/mcp/servers/assistant.ts`、`src/main/ai/mcp/servers/cherryAutonomyTools.ts` 和 `src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts` 验证 `create_assistant` 和 `assistant_create` 的校验、审批和身份卡片结果。

## 后果

- 模型可能选出不理想的配置。所有设置之后都能修改，而且只能选择已安装的资源。
- `update_agent` 可以修改另一个智能体的提示词。每次调用都需要审批。
- 智能体可以修改自己的提示词或权限模式。每次调用都需要审批，而且权限模式永远不会是 `bypassPermissions`。
- 任何智能体都能创建，可能导致智能体和助手越来越多。每次创建都需要审批，用户也可以删除它们。
- 每次修改都要审批，可能导致审批疲劳，用户不看内容就点通过。

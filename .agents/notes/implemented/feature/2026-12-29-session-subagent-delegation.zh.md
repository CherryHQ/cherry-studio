# Agent Note: 会话级跨运行时子智能体委派

Status: implemented

[English](2026-12-29-session-subagent-delegation.md) | 中文

## 问题

[本地 CLI 委派统一方案](2026-11-09-local-agent-delegation.md)有意将 `agent_delegate` 的调用方限制为内置 Cherry 运行时、将目标限制为使用全局默认配置的已启用本地 CLI，并将所有子任务工具权限直接抛给人类用户。使用本地 CLI 智能体（Codex、Claude Code、Cursor 或 ACP 预设）的用户无法在不改动磁盘 CLI 配置文件的前提下跨运行时委派子任务；同一智能体的不同会话无法配置独立的子智能体名册或按成员覆盖模型与推理强度；多步委派任务在常规可检查权限上频繁阻塞等待人工点击，且内部投递信封在会话分支复制后缺乏持久隐藏标记。

## 现状与证据

- 在此特性之前，`src/main/ai/mcp/servers/agentCollaboration.ts` 仅在内置 Cherry 运行时内暴露 `agent_delegate`，本地 CLI 运行时（`AcpConnection`、`LocalClaudeConnection`、`CodexSessionHost`、`CursorConnection`）未挂载任何委派 MCP 工具。
- `agent_sessions` 先前缺少会话级子智能体名册与持久化子会话布尔标记，`AgentSessionMessageService` 仅以 `message.delivery` 掩盖普通 `text` 部件（`AgentSessionForkService` 在分支复制时会清空 `delivery`，SQLite FTS 也会无条件索引这些 `text` 部件）。
- `ToolApprovalRegistry` 先前仅将拒绝原因区分为 `'user'` 或系统取消，导致父智能体拒绝误触发 `AgentSessionRuntimeService` 中针对本地大模型的 `localToolRefusal` 连续拒绝熔断。

## 限界上下文与领域模型

- **来源会话与子智能体名册（`AgentSubagentDelegation`）**：顶层交互式 `agent_sessions` 记录可选持有的有序成员列表（`agentId`、可选内置 `model` / `reasoningEffort` 或 `localModel` 覆盖）及可选 `defaultAgentId`。
- **委派子会话（`is_delegated_subagent = 1`）**：通过可空外键 `delegated_by_session_id`（`ON DELETE SET NULL`）关联的隐藏单跳子会话，继承来源会话的工作目录或 Git worktree（`environment_id`）。
- **会话作用域子智能体 MCP 租约（`cherry-subagents`）**：绑定至单个存活来源会话与连接生命周期的临时本地回环 HTTP MCP 端点，暴露 `agent_list`、`agent_delegate`、`delegation_cancel` 与 `delegation_respond_approval`。
- **隐藏子智能体投递部件（`data-subagent-delivery`）**：持久化在来源会话时间线上、不参与 UI 渲染与 FTS 索引的 `DataUIPart`（`kind: 'reply' | 'approval-review'`），让父模型读取子会话输出与审批审查请求的同时，不在聊天界面或 Fork 分支会话中泄露内部信封。
- **父模型审批仲裁**：仅在来源会话显式配置了 `subagentDelegation` 名册时启用的有界审查机制（`45s` 超时、每次人类轮次最多连续 `5` 轮委派波次、序列化载荷 `<= 8,000` 字符且具备可检查差异正文）。

## 所有权与边界

- `@shared/ai/agentSubagentDelegation` 负责名册规范化、自委派过滤与覆盖配置等价性比较。
- `AgentSessionService`、`AgentSessionMessageService` 与 `AgentWorkspaceEnvironmentService`（`src/main/data/services/`）负责 SQLite 持久化、已删除智能体/模型成员清理、隐藏 `data-subagent-delivery` 存储、FTS 排除以及孤儿子会话 worktree 释放。
- `AgentDelegationService`（`src/main/ai/agentSession/`）负责子任务派发、生命周期取消与排空以及父模型审批仲裁，并通过单向观察者监听 `AgentSessionDeliveryService`，使投递调度层不反向依赖委派业务状态。
- `LocalAgentMcpBridgeService` 与 `localAgentSubagentBridge.ts`（`src/main/ai/mcp/`）负责本地回环 MCP 租约签发、实时会话归属校验，以及跨 ACP、Claude Code、Codex 与 Cursor 驱动的单快照提示词组合。
- `acpPermissionPolicy.ts` 与 `ToolApprovalRegistry` 负责默认拒绝的 ACP 子智能体工具自动放行、收敛至内部目标的包装器授权键以及 `'delegation-parent'` 拒绝溯源。
- `AgentRightPane`、`SubagentDelegationSection`、`AgentDelegationCard` 与 `DelegatedSubagentChatPane`（`src/renderer/`）负责名册配置界面、内联委派状态卡与上下文隔离的子对话查看面板。

## 不变量

- **单跳非递归**：任何 `is_delegated_subagent = 1` 的会话永久排除在用户会话列表、智能体会话计数、FTS 搜索、子智能体 MCP 租约挂载以及 `agent_delegate`、`session_create`、`session_send` 调用之外，即使其来源会话已被删除也不例外。
- **CLI 单快照启动**：本地 CLI 连接每次启动仅解析一次 `subagentRoster`（`resolveLocalLaunch`），当且仅当 `cherry-subagents` 租约挂载成功时才注入子智能体提示词，且挂载租约时自动隔离 `without-mcp` 共享 ACP 进程池。
- **默认拒绝的权限身份一致性**：ACP 自动放行仅适用于 `agent_list`、`delegation_cancel` 与 `delegation_respond_approval`，且要求 wire `name`、`title`、预设 `automationName` 与通用包装器 `rawInput` 完全一致；`agent_delegate` 在 ACP 权限门禁上绝不自动放行。
- **显式启用且可检查的父模型仲裁**：父模型审批仲裁仅对配置了名册的来源会话生效，仅处理非 `application` 级、非智能体配置、非提问类且携带 `8,000` 序列化字符以内完整差异正文的工具请求；拒绝结果标记为 `'delegation-parent'`，不触发人类 `localToolRefusal` 熔断，也不允许自动投递轮次期间的人类输入插队。

## 生命周期、故障与恢复

- 本地运行时连接销毁或重建时立即关闭其 `cherry-subagents` 回环租约；针对已移入回收站、已删除或归属不匹配的来源会话发起的工具调用均通过实时归属校验直接拒绝。
- 若父模型审批审查投递失败、在并发认领中落败、超过 `45s`、达到连续 `5` 轮上限、返回 `"ask_user"`，或用户在 `DelegatedSubagentChatPane` 中直接点击了审批，`AgentDelegationService` 会撤回待处理的父审查并对子会话工具请求执行单次原子结算或升级。
- 应用暂停或退出（`AgentLifecycleService`）时同步暂停并排空 `AgentDelegationService` 与投递轮次；移入回收站、恢复或永久删除智能体及来源会话时，跨智能体归档/恢复子会话 `system` 工作目录并清理孤儿子会话的 `environment_id` 绑定。

## 可证伪假设与重审条件

- 假设单跳委派（`父 -> 子`）已能覆盖跨运行时专家协作场景而无需多跳树；仅当真实工作流证明存在有界多跳需求且具备防环成本控制与清晰 UI 表达时重审。
- 假设 `45s` 审查窗口与 `8,000` 序列化字符上限足以覆盖常规文件修改与命令审批；若大型多文件补丁频繁因超限回退人工确认，可重审结构化差异分块机制。
- 假设 OpenClaw 与 Pi ACP 预设暂不支持按会话注入 HTTP MCP（`sessionMcp: 'unsupported'`）；待上游 CLI 提供会话级 MCP 传输参数后重审。

## 考虑过的替代方案

- 将子智能体名册保存在全局 `agents` 表而非 `agent_sessions`：导致同一智能体的不同会话无法按任务配置不同专家组合或模型覆盖，并把临时项目委派耦合到全局设置。
- 将 `cherry-subagents` 写入用户磁盘 CLI 配置文件（`~/.codex/config.toml`、`~/.claude.json`、ACP YAML）：篡改用户磁盘配置、崩溃后残留失效回环地址，并在并发会话间产生竞争。
- 继续使用普通 `text` 部件存储反向子智能体信封并仅靠 `message.delivery` 隐藏：会导致原始审查提示词泄漏到 FTS 全文搜索以及清空了 `delivery` 元数据的 Fork 分支会话中。
- 对所有会话无条件开启父模型审批仲裁或不校验完整文件差异：超出未配置名册的一次性 `agent_delegate` 用户预期，且存在父模型在缺少差异正文时盲目批准文件修改的风险。

## 决策

1. **会话级名册、持久化子会话溯源与隐藏投递部件**：在迁移 `0069_agent_session_subagent_delegation.sql` 中持久化 `subagent_delegation`、`is_delegated_subagent`（配部分索引 `WHERE is_delegated_subagent = 1`）与 `delegated_by_session_id`（`ON DELETE SET NULL`）；以 `data-subagent-delivery` 部件存储反向子智能体回复与审批审查；自动清理已删除名册成员并释放孤儿子会话的 `environment_id` 引用。
2. **会话作用域本地 CLI MCP 桥接与单快照启动**：由 `LocalAgentMcpBridgeService` 基于单一 `resolveLocalLaunch` 快照在 ACP、Claude Code、Codex 与 Cursor 上签发回环 HTTP `cherry-subagents` 租约（排除 `sessionMcp: 'unsupported'`），仅在挂载成功时组合提示词，并实施跨字段一致的 ACP 自动放行与内部目标级包装器授权键。
3. **显式启用的父模型审批仲裁与工作台交互**：通过投递观察者解耦 `AgentSessionDeliveryService`，将父模型仲裁门控在显式名册与 `<= 8,000` 字符可检查载荷之内，配套 `'delegation-parent'` 溯源与自动投递轮次插队阻断，并开放右侧名册配置、内联 `AgentDelegationCard` 状态条及上下文隔离的 `DelegatedSubagentChatPane`。

## 兼容性与迁移

- 迁移 `0069_agent_session_subagent_delegation.sql` 为纯增量列与索引（`subagent_delegation TEXT`、`is_delegated_subagent INTEGER NOT NULL DEFAULT 0`、`delegated_by_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL` 及部分索引 `agent_sessions_delegated_by_idx`）。存量会话默认 `subagent_delegation = NULL` 且 `is_delegated_subagent = 0`，既有行为保持不变。
- 未配置 `subagent_delegation` 名册的内置会话继续保留原有的已启用本地 CLI 发现回退与直接面向用户的子会话工具审批行为。

## 后果

每个配置了子智能体的活跃本地会话在其运行时连接生命周期内持有一个本地回环 HTTP MCP 租约；采用 `without-mcp` 进程共享策略的 ACP 预设（如 OpenCode）在挂载子智能体租约时自动切换为独立进程。子智能体请求可检查的工具权限时可能额外消耗一次父会话仲裁轮次，其开销受 45 秒升级超时、用户直接响应即时撤回以及连续 5 轮委派上限共同约束。

## 验证

- AC1 — `pnpm test:shared src/shared/ai/__tests__/agentSubagentDelegation.test.ts` 与 `pnpm test:main src/main/data/services/__tests__/AgentSessionService.test.ts`：验证 `subagent_delegation` 规范化、`0069_agent_session_subagent_delegation.sql` 部分索引行为、`data-subagent-delivery` 在 Fork/FTS/轮次计数中的隔离、已删除成员清理，以及孤儿子会话 worktree `environmentId` 释放。
- AC2 — `pnpm test:main src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts src/main/ai/mcp/servers/__tests__/cherryAgentDelegate.integration.test.ts`：验证已配置名册解析（本地与内置智能体）、模型/推理强度覆盖校验、工作目录与 worktree 继承，以及 `is_delegated_subagent` 在 `agent_delegate`、`session_create`、`session_send` 上的单跳防递归拦截。
- AC3 — `pnpm test:main src/main/ai/mcp/__tests__/localAgentSubagentBridge.test.ts src/main/ai/runtime/cursor/__tests__/CursorConnection.test.ts src/main/ai/runtime/claudeCode/__tests__/ClaudeConnection.test.ts` 与 `pnpm --filter @cherrystudio/agent-runtime-codex test`：验证会话作用域 `cherry-subagents` 回环 MCP 租约挂载、实时会话归属校验、`composeOptionalSystemPrompt` 以及 `sessionMcp: 'unsupported'` 在 ACP、Claude Code、Codex 与 Cursor 上的排除行为。
- AC4 — `pnpm test:main src/main/ai/runtime/acp/__tests__/acpPermissionPolicy.test.ts`：验证跨 `name`/`title`/`rawInput` 包装器（`call_mcp_tool`、`DeferExecuteTool`、Maki 标题）的默认拒绝 ACP 自动放行校验，以及收敛至内部目标的会话级授权键。
- AC5 — `pnpm test:main src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：验证名册门控的父模型审批仲裁、可检查差异强制要求、基于投递观察者的 45 秒超时与用户直批撤回、`'delegation-parent'` 拒绝溯源，以及自动投递轮次期间的人类插队阻断。
- AC6 — `pnpm test:renderer src/renderer/hooks/agent/__tests__/useLocalAgentModelSelection.test.ts src/renderer/pages/agents/__tests__/DelegatedSubagentChatPane.test.tsx src/renderer/pages/agents/components/AgentRightPane/__tests__/SubagentDelegationSection.test.tsx src/renderer/components/chat/messages/tools/agent/__tests__/AgentDelegationCard.test.tsx`：验证子智能体名册配置界面（含已禁用成员移除与 Cursor 会话级 `Auto` 覆盖）、内联委派状态卡片，以及右侧 `DelegatedSubagentChatPane` 上下文隔离。

# Agent Note: 会话级跨运行时子智能体委派

Status: proposed

[English](2026-12-29-session-subagent-delegation.md) | 中文

## 问题

[本地 CLI 委派统一方案](../../implemented/feature/2026-11-09-local-agent-delegation.md)有意将 `agent_delegate` 的调用方限制为内置 Cherry 运行时、将目标限制为使用全局默认配置的已启用本地 CLI，并将所有子任务工具权限直接抛给人类用户。使用本地 CLI 智能体（Codex、Claude Code、Cursor 或 ACP 预设）的用户无法在不改动磁盘 CLI 配置文件的前提下跨运行时委派子任务；同一智能体的不同会话无法配置独立的子智能体名册或按成员覆盖模型与推理强度；多步委派任务在常规可检查权限上频繁阻塞等待人工点击，且内部投递信封在会话分支复制后缺乏持久隐藏标记。

## 现状与证据

- 内置会话仅在 `src/main/ai/mcp/servers/agentCollaboration.ts` 中按全局发现已启用的本地 CLI；本地 CLI 运行时（`AcpConnection`、`LocalClaudeConnection`、`CodexSessionHost`、`CursorConnection`）未挂载任何委派 MCP 工具。
- `agent_sessions` 未存储会话级子智能体名册或持久化子会话布尔标记；若仅依赖可空父会话外键推断可见性，在父会话被永久删除后子会话会暴露回普通列表。
- `AgentSessionMessageService` 中的内部会话投递仅以 `message.delivery` 掩盖普通 `text` 部件，而 `AgentSessionForkService` 在分支复制时会清空 `delivery`，SQLite FTS 也会无条件索引这些 `text` 部件。
- `ToolApprovalRegistry` 仅将拒绝原因区分为 `'user'` 或系统取消，若父智能体审批拒绝复用了用户拒绝通道，会误触发 `AgentSessionRuntimeService` 中针对本地大模型的 `localToolRefusal` 连续拒绝熔断。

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

## 提案

1. **会话级名册、持久化子会话溯源与隐藏投递部件**：在迁移 `0069_agent_session_subagent_delegation.sql` 中新增 `subagent_delegation`、`is_delegated_subagent`（配部分索引 `WHERE is_delegated_subagent = 1`）与 `delegated_by_session_id`（`ON DELETE SET NULL`）；使用 `data-subagent-delivery` 部件持久化反向子智能体回复与审批审查；自动清理已删除名册成员并释放孤儿子会话的 `environment_id` 引用。
2. **会话作用域本地 CLI MCP 桥接与单快照启动**：由 `LocalAgentMcpBridgeService` 基于单一 `resolveLocalLaunch` 快照在 ACP、Claude Code、Codex 与 Cursor 上签发回环 HTTP `cherry-subagents` 租约（排除 `sessionMcp: 'unsupported'`），仅在挂载成功时组合提示词，并实施跨字段一致的 ACP 自动放行与内部目标级包装器授权键。
3. **显式启用的父模型审批仲裁与工作台交互**：通过投递观察者解耦 `AgentSessionDeliveryService`，将父模型仲裁门控在显式名册与 `<= 8,000` 字符可检查载荷之内，配套 `'delegation-parent'` 溯源与自动投递轮次插队阻断，并提供右侧名册配置、内联 `AgentDelegationCard` 状态条及上下文隔离的 `DelegatedSubagentChatPane`。

## 兼容性与迁移

- 迁移 `0069_agent_session_subagent_delegation.sql` 为纯增量列与索引（`subagent_delegation TEXT`、`is_delegated_subagent INTEGER NOT NULL DEFAULT 0`、`delegated_by_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL` 及部分索引 `agent_sessions_delegated_by_idx`）。存量会话默认 `subagent_delegation = NULL` 且 `is_delegated_subagent = 0`，既有行为保持不变。
- 未配置 `subagent_delegation` 名册的内置会话继续保留原有的已启用本地 CLI 发现回退与直接面向用户的子会话工具审批行为。

## 验收标准

- AC1 — `agent_sessions` 持久化规范化的 `subagent_delegation` 名册，通过 `data-subagent-delivery` 在列表、计数、Fork 与 FTS 中保持 `is_delegated_subagent` 持久隔离，自动清理已删除名册成员，并在父会话删除时释放孤儿子会话的 `environment_id` 引用。（验证：单元测试）
- AC2 — 已配置名册的会话可跨内置与本地 CLI 智能体委派任务、校验模型/推理强度覆盖并继承工作目录与 worktree，同时 `is_delegated_subagent` 子会话禁止调用 `agent_delegate`、`session_create` 与 `session_send`。（验证：单元测试）
- AC3 — ACP、Claude Code、Codex 与 Cursor 上的交互式非子会话在支持会话 MCP 时基于单一启动快照挂载带实时归属校验的 `cherry-subagents` 回环 MCP 租约，未挂载或声明 `sessionMcp: 'unsupported'` 时不注入子智能体提示词。（验证：单元测试）
- AC4 — ACP 权限策略仅在包装器、标题与输入身份一致时自动放行 `agent_list`、`delegation_cancel` 与 `delegation_respond_approval`，并将通用 MCP 包装器的会话级授权键收敛至内部工具目标。（验证：单元测试）
- AC5 — 配置了名册的会话可在 45 秒超时与连续 5 轮上限内由父模型仲裁可检查的子工具权限，不误触发 `localToolRefusal` 熔断或自动投递期间的人类插队冲突，并将盲改、超长及未配置名册的审批升级给用户。（验证：单元测试）
- AC6 — 智能体右侧面板与对话流支持会话级子智能体名册配置（含移除已禁用成员与 Cursor 会话级 `Auto` 覆盖）、内联委派状态卡片以及上下文隔离的 `DelegatedSubagentChatPane` 查看面板。（验证：渲染进程测试）

## 风险

- **回环 MCP 租约生命周期与共享 ACP 进程池：** 每个配置了子智能体的活跃本地会话持有一个本地回环 HTTP MCP 租约，采用 `without-mcp` 共享策略的 ACP 预设（如 OpenCode）在挂载租约时不能共享进程。通过在入池前先评估子智能体快照并在连接销毁时确定性释放租约缓解。
- **父模型无界或盲目审批：** 父模型仲裁可能在未看到完整文件变更时误批修改，或与子会话形成无限往返循环。通过显式名册门控、8,000 字符内完整差异正文校验、连续 5 轮委派波次上限以及 45 秒超时或用户直接介入撤回缓解。
- **通过包装器或标题伪造 ACP 权限：** 非委派工具或通用 MCP 包装器可能伪造子智能体工具标题，或缓存过宽的包装器级会话授权。通过跨 `name`、`title` 与 `rawInput` 的默认拒绝一致性校验及内部目标级授权键缓解。

# Agent Note: Personal Assistant L3 IM 双向桥接、项目规则提议与 MCP 事件唤醒

Status: proposed

[English](2026-12-28-pa-sota-l3-channels-playbook-events.md) | 中文

## Problem

在 L1（`#29973`）与 L2（`#30608`）稳固桌面端 Personal Assistant（PA）编排之后，仍有三块高价值闭环尚未打通：

1. **远程 IM 接入与审批**：Cherry Studio 已有 8 套 IM 适配器（`ChannelManager` / `ChannelMessageHandler`），但普通渠道逻辑会按外部会话新开独立 `ordinary` Session、忙时直接因 `requireIdle` 拒收、流式推送原始 `assistant` 正文（在 PA 中属内部文本），且无法把后台 Worker 的工具审批和提问送达手机端处理。
2. **项目经验结构化沉淀**：用户通过 `steer_work` 纠偏或带理由拒绝工具审批产生的高信噪比反馈，回合结束后即流失，缺少可控、可审阅地沉淀到 `assistant_project.instructions` 的机制。
3. **外部事件驱动唤醒**：`McpEventSubscriptionService` 已具备防抖、去重与 15 次连续熔断能力，但绑定到 PA 协调器时会另建孤立普通会话或被 `createTrustedTurn` 的 `wakeupKind` 守卫拦截，无法遵守 PA 的 P2 调度优先级和公开 `notice` 简报通道。

## Proposal

基于 `feat/pa-sota-l2` 叠加三层增量能力，不改变普通渠道与普通 MCP 事件订阅的既有行为：

1. **`PaChannelBridge` 双向 IM 桥接**：
   - 在 `SharedAssistantSettings` 中新增「渠道」标签页，直接复用 `<AgentChannels>` 绑定全局 PA 的 `agentId`。
   - 在 `ChannelMessageHandler` 拦截发往全局 PA `agentId` 的消息与命令，经主进程可信渠道上传通道与 `CoordinatorService.submit` 落入全局 PA 的固定 `mainSessionId`，并将 `/new` 映射为 `/clear`（轮换上下文但不破坏固定 `mainSessionId`）。
   - 强制显式主人会话白名单（必须配置 `allowed_chat_ids` / `allowed_channel_ids`，并支持可选 `allowed_user_ids`），未在白名单中的会话一律拒收并提示通过 `/whoami` 获取 ID 完成配置，防止未授权私聊或群聊触发提示词注入。
   - 基于主进程 `onPaOutput` / `onTurnTerminal` / `onCoordinatorApprovalsChanged` 事件维护幂等出站游标（零桌面窗口打开时同样可用），向已连接的全局 PA IM 会话推送新增 `answer` / `progress` / `notice`、成果文件及带编号的 `[Approval #n]` / `[Question #n]` 提示，并通过 `/approvals`、`/ok`、`/deny`、`/answer` 在手机端直接结算 `ToolApprovalRegistry`。
2. **项目级规则提议（提议而非自动改写）**：
   - 为 `assistant_project` 新增可空 JSON 列 `rule_proposals`（`0069_pa_project_rule_proposals.sql`），仅从项目 Worker 的 `steer_work` 纠偏与带用户理由（≥ 4 字）的审批拒绝中去重采集候选规则（每项目上限 10 条）。
   - 新增 `POST /pa/projects/:workspaceId/proposals/:proposalId`（`accept` / `dismiss`）并在 `WorkspaceProjectSettings` 渲染可编辑的采纳/忽略条目；仅在用户显式采纳后才追加到 `instructions` 并推进 `revision`。
3. **外部 MCP 事件 → PA 调度器唤醒**：
   - 在 `McpEventSubscriptionService.runFlushBatch` 中将绑定到 PA 协调器的订阅路由至 `admitPaMcpEventBatch`（`paEventWake.ts`）；当存在 P0 用户输入或 P1 任务竞争时返回 `'busy'` 保留并继续聚合批次，复用 15 次连续触发熔断器。
   - 在 `paAccess.createTrustedTurn` 与 `AssistantPublicationService` 中放行经核验的 `wakeupKind: 'mcp-events'` 协调器回合，允许无事静默或通过 `send_to_user({ kind: 'notice' })` 发布简报；并在 `createCoordinatorTools` 注册 `mcp_events` 工具（`catalog`、`list`、`subscribe`、`unsubscribe`）。

## Alternatives considered

- **直接复用 `ChannelAdapterListener` 挂在 PA 回合上**：PA 普通正文是内部态，且异步 Worker 回执与定时简报发生在后续无头回合，没有活跃 IM 流可挂，必须采用基于公开声明投影的出站游标。
- **自动把每次纠偏直接写入 `assistant_project.instructions`**：未经确认的自动改写会导致提示词膨胀和语义漂移；改为用户确认采纳后写入更可控、可审计。
- **通过 `dataApiDataChange` 驱动 IM 出站**：`dataApiDataChange` 仅用于渲染器窗口状态收敛，在零窗口打开时不会派发，因此改由 `src/main/ai/` 内部事件直接驱动。

## Acceptance criteria

- AC1 — 发往全局 PA 的 IM 消息与附件经 `CoordinatorService.submit` 进入固定 `mainSessionId`，执行 1:1 主人会话白名单守卫，并将 `/new` 映射为 `/clear` 而不创建普通会话（验证：unit）
- AC2 — `PaChannelBridge` 在无桌面窗口依赖且不重放启动前历史的前提下，幂等推送新增的 PA `answer`、`progress`、`notice` 及成果文件到已连接的全局 PA IM 会话（验证：unit）
- AC3 — 待处理的 PA 工具审批与 Worker 提问会向已连接的全局 PA IM 会话推送带编号提示，并可通过 `/approvals`、`/ok`、`/deny`、`/answer` 结算 `ToolApprovalRegistry`（验证：unit）
- AC4 — `SharedAssistantSettings` 渲染绑定全局 PA `agentId` 的「渠道」标签页与 `<AgentChannels>` 组件（验证：renderer）
- AC5 — 项目下的 `steer_work` 纠偏与带理由的审批拒绝会在 `assistant_project` 上去重记录 `ruleProposals`，并可通过 DataApi 与 `WorkspaceProjectSettings` 采纳（追加写入 `instructions` 并推进 `revision`）或忽略（验证：unit、renderer）
- AC6 — `McpEventSubscriptionService` 将绑定 PA 协调器的事件批次经 `admitPaMcpEventBatch` 以 P2 优先级接入（遇 P0/P1 返回忙并继续聚合），经核验的 `mcp-events` 回合可发布 `kind: 'notice'` 简报，且 PA 可通过 `mcp_events` 管理自身事件订阅（验证：unit）

## Risks

- 文本指令 `/ok` / `/deny` / `/answer` 依赖编号列表；通过按会话快照绑定编号到具体 `approvalId`，避免桌面端先处理完 `#1` 后手机端的迟到指令误批新到达的工具调用。
- 开放 IM 接入全局 PA 会扩大外部输入面；要求在接收任何消息前显式配置 `allowed_chat_ids` / `allowed_channel_ids` 白名单，防止拉群或陌生私聊造成提示词注入。
- 事件驱动唤醒共享 PA 协调器会话；通过 P2 让位策略与 `McpEventSubscriptionService` 的 15 次连续触发熔断，防止事件风暴饿死交互式用户请求。

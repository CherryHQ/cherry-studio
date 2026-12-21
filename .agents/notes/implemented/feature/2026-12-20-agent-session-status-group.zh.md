# Agent Note: Agent 会话状态分组（待处理 / 进行中 / 已完成）

状态：implemented

[English](2026-12-20-agent-session-status-group.md) | 中文

## 问题

Agent 会话侧边栏此前仅支持按时间、项目和智能体分组，并行运行多个会话时，用户无法把需要自己处理的会话、进行中的会话和已主动结案的会话分开。`Ready / Unread` 已通过行尾绿色未读点表达，而 `Done` 需要用户显式操作并跨重启持久化。

## 决策

在「分组方式」中新增第四种模式 `status`，将未置顶且未归入自定义分组的会话划分为 **待处理（Needs you）**、**进行中（Active）** 和 **已完成（Done）**，默认折叠 **已完成**，并由 `agent_session` 表新增的可空列 `completed_at` 持久化。

1. **持久化完成态（`completed_at`）**：
   - 通过追加迁移 `0064_agent_session_completed_at.sql` 在 `agent_session` 表新增可空整型列 `completed_at`（epoch ms）。历史会话默认为 `NULL`（归入 `Active`）。
   - `AgentSessionEntity` 暴露 `completedAt`，`PATCH /agent-sessions/:sessionId`（`UpdateAgentSessionSchema`）接收布尔意图 `completed`，由主进程统一写入 `Date.now()` 或 `null`，且不修改 `lastActivityAt`。
   - 在 `AgentSessionService.advanceLastActivityAtTx` 中原子性清空 `completedAt`，但仅当新活动时间戳严格大于 `lastActivityAt` 且大于 `completedAt` 时才重开，避免延迟或重复的 ACP `session_info_update` 悄悄将已完成会话退回 `Active`。
   - `reuseOrCreatePlaceholderWithImpact` 排除 `completedAt IS NOT NULL` 的空会话，避免新建任务时悄悄重开用户已标记完成的会话。
2. **三态归类优先级**：
   - `resolveAgentSessionStatusBucket(session, streamState)` 按固定优先级判断：
     1. 等待工具审批（`awaitingApprovalAnchors.length > 0` 或 `status === 'awaiting-approval'`）→ **待处理（Needs you）**。
     2. 实时流输出中（`pending` / `streaming`）→ **进行中（Active）**（避免运行中的会话隐藏在已完成组）。
     3. 显式标记完成（`completedAt != null`）→ **已完成（Done）**（优先级高于历史 `error`，允许用户结案报错会话）。
     4. 流终态 `error` → **待处理（Needs you）**。
     5. 其余情况（含未读完成绿点、手动中止与历史会话）→ **进行中（Active）**。
   - 扩展 `useAgentSessionStreamStatuses`，新增 `isStreaming` 与 `isAwaitingApproval`（保留既有 `isPending = isTurnActive` 语义以兼容现有调用方）；`Sessions.tsx` 仅在 `displayMode === 'status'` 时订阅可见会话。
3. **扁平顺序、默认折叠与拖拽边界**：
   - 分组顺序：`置顶`（若有）→ 自定义分组（若有）→ `待处理` → `进行中` → `已完成`，空状态组自动隐藏。
   - 折叠状态独立持久化于 `ui.agent.session.expansion.status` / `ui.window.agent.session.expansion.status`，初始默认值 `[SESSION_STATUS_DONE_GROUP_ID]`，即仅默认折叠 **已完成**。
   - 禁止跨状态组拖拽改写状态，保留自定义分组拖拽及手动排序模式下的组内重排。
4. **仅上下文菜单切换与简洁的已完成行**：
   - 仅在会话右键上下文菜单新增 `session.toggle-done`（`标记为已完成` / `移回进行中`，`isBusy` 或 `isDeleting` 时禁用）；不添加行内 hover 快捷按钮或顶栏按钮。
   - 已完成会话不渲染额外行内勾选图标（`completedAt != null` 且无更高优先级实时态时 `conversationRowStatus` 返回 `null`），仅抑制过期的历史 `error` 与未读完成绿点，且仍让位于实时审批/流式运行状态。

## 备选方案

- **新增第四组 `Ready / Unread`**：未读完成态已有行尾绿点表达，且拆组会导致点击打开时行瞬间跳动，故未采纳。
- **仅基于内存 `topic.stream.statuses` 自动推导 `Done`**：流状态重启即清空，无法承载用户主动结案语义，故未采纳。
- **添加 hover 快捷按钮或顶栏按钮**：为保持行内紧凑与视觉简洁，仅保留右键上下文菜单入口。
- **允许跨状态组拖拽**：完成/重开属于显式工作流操作，不通过跨组拖拽触发。

## 影响

- 升级后历史会话均保持 `Active`（`completed_at IS NULL`）。
- 切换 `time`、`workdir`、`agent`、`status` 时各模式折叠状态相互独立。
- 非 `status` 模式下 `Sessions.tsx` 不产生额外的流状态订阅。
- 已完成会话会抑制过期的历史 `error` 与未读完成绿点，不增加多余的勾选图标。

## 验证

- AC1 — `AgentSessionService.test.ts` 验证 `completed: true / false` 持久化、不修改 `lastActivityAt`、`advanceLastActivityAtTx` 自动重开以及 `reuseOrCreatePlaceholderWithImpact` 跳过已完成空会话。
- AC2 — `sessionListHelpers.test.ts` 验证 `resolveAgentSessionStatusBucket` 全部 5 条优先级规则、分组顺序（`Pinned` → 自定义 → `Needs you` → `Active` → `Done`）及跨状态组拖拽限制。
- AC3 — `useAgentSessionStreamStatuses.test.ts` 验证终态 `'awaiting-approval'` 与流中 `awaitingApprovalAnchors` 下的 `isStreaming` / `isAwaitingApproval`。
- AC4 — `sessionItemActions.test.tsx`、`SessionItem.test.tsx`、`Sessions.test.tsx` 验证右键菜单切换、忙碌禁用、已完成会话抑制过期错误图标、`Status` 分组渲染、默认折叠 `Done`、次要颜色分组标题及折叠态持久化。
- AC5 — 已在隔离 Electron 开发实例上实机验证 `Status` 分组切换、仅上下文菜单 `Mark as done` / `Mark as active`、默认折叠 `Done`、已完成行无多余勾选图标及重启持久化（真实 LLM 发送自动重开由 `AgentSessionService.test.ts` 覆盖）。

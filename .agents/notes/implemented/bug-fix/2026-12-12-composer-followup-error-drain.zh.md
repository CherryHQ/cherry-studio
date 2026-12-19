# Agent Note: 出错时排空 Composer 跟进队列

Status: implemented

[English](2026-12-12-composer-followup-error-drain.md) | 中文

## 问题

`ComposerFollowupQueueService.maybeDrain`（主进程 Composer 跟进队列，不含 Pi Durable 原生队列）仅在观察到的 `topic.stream.statuses` 为 `done` 且带有 `lastCompletedAt` 时才自动发送队首。被提供方错误（如 HTTP 429）中断的 Agent 会话轮次会以 `error` 终态结算，而 `error` 不会产生新的完成时间戳（仅经由 `ChatStreamLifecycle` 的 `prev.lastCompletedAt` 透传保留旧值）。排队的跟进请求因此饿死：一直留在主进程内存中不被发送，下一次手动发送又与陈旧队列竞态（队列闪烁、多出意外轮次、会话看似卡死）。已连接的 Pi Durable 跟进会绕过 `enqueueFollowup`，不在本次修复范围内；其原生队列在提供方失败后保持排队是预期行为。Issue #26769 报告了类似症状（默认 Agent 在提供方失败后队列消失、持续卡死），但该归因对本队列并**未**得到证实：报告的 v2.2.6 版本使用渲染进程持有的 Composer 队列且默认选中 Pi Durable，也没有复现能证明报告的默认 Agent 卡死经过 `ComposerFollowupQueueService`。因此 #26769 仅视为相关问题，不由本次变更修复；本决策仅涵盖 Composer 持有的跟进。

## 决策

`maybeDrain` 把已终态的结算视为可排空，但带有守卫：`done` 仍要求 `lastCompletedAt`；`error` 仅对无待审批锚点（`awaitingApprovalAnchors` 为空）的 Agent 会话流（`agent-session:*` 作用域或状态主题）排空。多模型聊天的 `error` 永不自动排空——即使用户已对仍在流式的兄弟模型按下停止，聚合状态仍为 `error`（`computeTopicStatus`），排空会违背显式取消。显式取消亦作为独立信号保留：`abort()` / `pauseRuntimeTurn()` 在流上设置 `abortRequested` 并广播到主题状态快照，无论聚合状态重算为何值（混合错误/中止的 `error`，或混合完成/中止的 `done`），携带该信号的快照永不自动排空——若 Agent 会话轮次出现混合终态同样受此保护。带待审批的 `error` 也不排空，否则新流会替换审批快照并导致审批响应被拒绝。`aborted`（用户停止）永不自动排空，其已持久化的用户行保持可重发，由用户决定。分发失败仍走既有的 `send()` 暂停路径，不会循环重试。

Agent 运行时 FIFO 在 `turn-terminal: error` 时与成功一样调度排队轮次，因此状态机无需改动；本记录用回归测试锁定该行为。

## 备选方案

- 出错时丢弃队列：不采用，排队的用户行会在未作答的情况下消失，与上述饿死症状一致。
- 出错时继续饿死并要求手动重发：不采用，队列处于不可见的阻塞状态，下一次发送会与其竞态。
- 在队列内对错误做退避自动重试：不采用，提供方重试策略属于流/传输层，不属于 FIFO；立即排空一次即可让新轮次正常呈现提供方错误。

## 影响

出错的 Agent 会话轮次现在会按 FIFO 发送队首一次。聊天主题保持仅 `done` 排空，显式停止永不被违背。持续失败的提供方每个排队项呈现一次错误，不再卡住会话。用户停止行为不变。

## 验证

- Regression — `pnpm vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts`：Agent 会话 `error` 时排空队首，聊天 `error`、`aborted`、带审批锚点的 `error` 或任何携带 `abortRequested` 的快照（兄弟失败后停止、混合完成/中止）时不自动排空。
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t "live turn errors"`：错误终态仍调度排队轮次排空，以 `taskIds: ['user-2']` 恰好打开一次新流，并在排空期间保持忙碌。
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`：195 项通过，包括经由真实状态计算的兄弟失败后停止序列（`abortRequested` 在 `error` 折叠后仍保留；纯错误不携带该信号）。
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：290 项通过。
- 故障证据 — 取消守卫（契约：显式停止绝不自动发送；来源：用户停止语义与混合折叠回归）：临时移除 `maybeDrain` 中的 `if (status?.abortRequested) return` 后，`does not auto-drain an agent turn the user stopped after a sibling failed (error + abortRequested)` 与 `does not auto-drain a done turn the user stopped (mixed done/aborted folds into done)` 在 `expect(dispatch).not.toHaveBeenCalled()` 处失败（dispatch 被调用一次；2 失败、22 通过）；恢复后 24/24 通过。
- 故障证据 — 排队轮次启动（契约：`error` 终态必须为排队用户消息打开下一流；来源：运行时 FIFO 排空要求）：临时跳过 `prepareReply` 中 `turn-stream-attaching` 之后的 `startRuntimeTurn` 调用后，`schedules the queued follow-up drain when the live turn errors (e.g. 429)` 在 `expect(user2Launches).toHaveLength(1)` 处失败（0 次启动），而忙碌与启动空闲断言仍通过；恢复后通过，且断言 `taskIds: ['user-2']` 恰好一次。

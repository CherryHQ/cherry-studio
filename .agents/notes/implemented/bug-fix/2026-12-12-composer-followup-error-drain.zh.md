# Agent Note: 出错时排空 Composer 跟进队列

Status: implemented

[English](2026-12-12-composer-followup-error-drain.md) | 中文

## 问题

`ComposerFollowupQueueService.maybeDrain` 仅在观察到的 `topic.stream.statuses` 为 `done` 且带有 `lastCompletedAt` 时才自动发送队首。被提供方错误（如 HTTP 429）中断的 Agent 当前轮次会以 `error` 终态结算，而 `error` 不带 `lastCompletedAt`。排队的跟进请求因此饿死：一直留在主进程内存中不被发送，下一次手动发送又与陈旧队列竞态（队列闪烁、多出意外轮次、会话看似卡死，issue #26769）。

## 决策

`maybeDrain` 把已终态的结算视为可排空：`done` 仍要求 `lastCompletedAt`，而 `error` 不要求。`aborted`（用户停止）永不自动排空，其已持久化的用户行保持可重发，由用户决定。分发失败仍走既有的 `send()` 暂停路径，不会循环重试。

Agent 运行时 FIFO 在 `turn-terminal: error` 时与成功一样调度排队轮次，因此状态机无需改动；本记录用回归测试锁定该行为。

## 备选方案

- 出错时丢弃队列：不采用，排队的用户行会在未作答的情况下消失，与报告的症状一致。
- 出错时继续饿死并要求手动重发：不采用，队列处于不可见的阻塞状态，下一次发送会与其竞态。
- 在队列内对错误做退避自动重试：不采用，提供方重试策略属于流/传输层，不属于 FIFO；立即排空一次即可让新轮次正常呈现提供方错误。

## 影响

出错的当前轮次现在会按 FIFO 发送队首一次。持续失败的提供方每个排队项呈现一次错误，不再卡住会话。用户停止行为不变。

## 验证

- Regression — `pnpm vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts`：`error` 时排空队首，`aborted` 时不自动排空。
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t "live turn errors"`：错误终态仍调度排队轮次排空，并在排空期间保持忙碌。
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`：192 项通过。
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：251 项通过。

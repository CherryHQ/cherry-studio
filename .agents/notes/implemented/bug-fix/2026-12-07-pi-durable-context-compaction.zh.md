# Agent Note: Pi Durable 上下文压缩设置

Status: implemented

[English](2026-12-07-pi-durable-context-compaction.md) | 中文

## 问题

Pi Durable 根据固定的预留量决定何时压缩。桌面端宿主没有传入全局上下文管理的开关和阈值。

## 决策

每次原生生成准备和被动读取用量时都读取全局策略。触发百分比为每个会话的模型窗口设定阻塞阈值上限。摘要的输出预算仍由固定预留量决定。仅在按百分比触发的阈值压缩中限制后台压缩的提前量和保留的历史长度，使较小的窗口也能找到可压缩的前缀。

保留复用定时任务会话时发送前的检查。它会等压缩结束后再提交任务输入，并通过定时运行报告失败。

## 考虑过的替代方案

- 将触发百分比换算为更大的预留量。这样也会提高摘要的最大输出长度。

## 后果

关闭任一全局开关都会关闭原生阈值压缩和超限压缩。显式压缩和定时任务复用仍可生成摘要。压缩摘要保留在原生上下文中，并从消息投影中省略。当服务商返回的用量覆盖整个读数时，已提交上下文的用量总数标记为服务商报告值。

## 验证

- Regression — Issue #25399：原生阈值压缩此前忽略全局触发百分比（始终使用固定预留量），且允许晚到的同切点后台摘要覆盖已提交的阻塞摘要（`packages/agent-runtime-pi-durable/tests/nativeThresholdCompaction.test.ts`）。
- Regression — 服务商返回的上下文用量被标记为估算值，原生摘要条目被投影为用户消息（`packages/agent-runtime-pi-durable/tests/{contextUsage,projection}.test.ts`、`src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts`）。
- Regression — 桌面端宿主此前未向 pi-durable 传入全局压缩设置，导致新连接与热连接均忽略上下文管理开关与阈值；改为实时读取偏好后，开关切换与阈值变更无需重建连接即可在热连接上生效（`src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`）。

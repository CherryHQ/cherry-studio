# Agent Note: Claude 手动压缩有完成时限

Status: implemented

[English](2026-12-04-claude-manual-compaction-timeout.md) | 中文

## 问题

[Claude Code 运行时所有者](../../../../packages/agent-runtime-claude-code/src/owner.ts) 执行手动 `/compact` 时，如果始终收不到完成回执，就可能无限等待。回执需要单数 `result.user_message_uuid` 匹配的成功结果，以及手动 `compact_boundary`。由于没有超时机制，会话可能一直处于 `compacting` 状态，下一条消息始终无法派发。[AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 在独立压缩恢复期间关闭连接失败，也可能导致压缩占用未释放。

## 决策

运行时所有者为每次手动压缩操作设置一个 300 000 毫秒的时限。到期时如果回执仍未确认，操作以 `unknown` 结束，并返回 `runtimeError('compact','compaction-timeout')`。沿用现有的成功判定规则。回执确认后，可选的归档摘要读取在事件读取流程之外执行。如果到期时仍在读取，操作确认为无摘要的成功结果。读取不会阻塞下一条回复的处理。

300 000 毫秒是暂定的产品时限，尚无生产环境实测上限作为依据。没有偏好设置或环境变量覆盖、自动重试、按进度延长时限或第二个监视器。

独立压缩的结果无法确认时，恢复流程尝试严格关闭连接。关闭失败时，恢复流程释放压缩占用，在共享缓存中将结果记为 `unknown`，并返回重启提示。只有确认上一进程已退出后，才允许接纳新工作。未确认的结果不会在时间线上写入压缩标记。

## 考虑过的替代方案

- 将 `command_lifecycle.completed` 视为另一种终止信号。锁定的 SDK 0.3.311 无法证明独立执行 `/compact` 时会发出这一帧，接受它可能会将错误的成功结果持久化。
- 在复数 `user_message_uuids` 中匹配成员。单数标识已满足完成回执的契约，扩大匹配范围将依赖未经证实的信号。
- 关闭失败后清空队列并强制派发。上一进程尚未确认退出，因此可能仍在运行。

## 影响

手动压缩现在可以显示警告并结束。确认关闭后，用户可以继续会话或重试 `/compact`。已确认的压缩即使没有可读取的归档摘要，也仍会记为成功。关闭失败时，排队消息会保留，会话在重启前停止接纳新工作。

测试未涵盖实际 Electron 或 Windows 环境中的重放，也未使用从原始故障中捕获的帧序列。300 000 毫秒的时限仍未在生产环境中验证。

## 验证

- Regression — `pnpm test:agent-runtime-claude-code packages/agent-runtime-claude-code/tests/owner.test.ts`: 防止回执缺失或不匹配时压缩一直等待，也防止未完成的归档读取阻塞下一条回复或将已确认的成功降级。
- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts`: 验证只有已确认的压缩才写入时间线标记，确认关闭后排队消息只恢复派发一次，以及关闭失败时保留队列、阻止新工作并返回重启提示。
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: 覆盖现有的压缩共享状态、占用、完成及连接错误行为。

# Agent Note: 把参考历史交接收敛为显式的一次性 seed 状态

Status: implemented

[English](2026-12-27-context-seed-handoff-state.md) | 中文

## Problem

Pi Durable 的引导历史由 `projectionState.referenceHistory` 加上 `!hasContextModelInput()` 控制。新分支即使没有 cutoff 也会写入 `referenceHistory: true`，而 Goal Mode 的 slash command 属于本地处理，所以原生 assistant 轮次和自动压缩之后 `hasContextModelInput()` 仍然为 false。后续 slash command 或用户消息就会把可见产品历史重新序列化成新的 `cherry.reference-context` 条目，手动 `/compact` 还可能把该条目钉为 `head`，最终超出模型上下文窗口。

## Decision

`handoffStatus` 与 `handoffCutoffMessageId` 是一次性产品历史交接的唯一状态。生产者只在存在 cutoff 时设为 `pending`；`projectionState.referenceHistory` 从 schema 删除，并由迁移从历史数据中剥离。`readSessionHistory` 与 `resolveTurnHandover` 只在 pending 且存在 cutoff 时放行全量历史。

Pi Durable 用两个操作替换 `initializeContext`：`seedReference(seedId, text)` 返回 `written`、`already-present` 或 `history-exists`，一旦已提交的原生用户输入、assistant 输出、压缩记录或既有参考上下文存在就拒绝写入；`syncDelta(deltaId, text)` 在任何时刻都允许跨 agent 增量文本，并按 `deltaId` 幂等。无论 seed 已写入、已存在还是被拒绝，都确认 `handoffStatus` 为 `delivered`。被拒绝的 seed 返回 `handoffSuppressed`，宿主不再附加 `data-handoff` 分隔符；`contextMode` 显式传 `seed` 或 `delta`，不再从 requestId 字符串或序列化 header 推断。

## Alternatives considered

保留 runtime 扫描为可选 `initial` 模式并继续并行使用旧 flag，会让同一事实存在两个权威，其他路径仍能制造矛盾状态。让产品时间线在每轮都作为权威可以去掉该状态，但会失去原生续写、前缀缓存与原生压缩。读取时惰性清除 flag 则会让历史脏数据长期依赖启发式判断。

## Consequences

新的 Goal Mode 会话和旧数据都不会再向已有原生历史的会话回放产品历史。参考 seed 在交付后仍是 model-only 条目；compaction 把控制条目钉为 `head` 的问题需在上游另行处理。原生轮次与压缩之后的跨 agent delta 同步仍然允许。

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts`：seed 接受、重复 seed 拒绝、原生用户输入或压缩后拒绝 seed，以及允许 delta 同步。
- Regression — `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`：带有本地处理 `/goal` 命令和可见产品行的全新 Pi Durable 分支不会回放参考历史。
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`：被拒绝的 seed 上报 `handoffSuppressed`，且不会把过期历史泄漏进原生请求。
- Regression — `src/main/data/db/__tests__/agentThreadModelUpgrade.test.ts`：迁移移除 `projection_state.referenceHistory` 同时保留 handoff 字段。

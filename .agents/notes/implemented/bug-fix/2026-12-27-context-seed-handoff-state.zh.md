# Agent Note: 把参考历史交接收敛为显式的一次性 seed 状态

Status: implemented

[English](2026-12-27-context-seed-handoff-state.md) | 中文

## Problem

Pi Durable 的引导历史由 `projectionState.referenceHistory` 加上 `!hasContextModelInput()` 控制。新分支即使没有 cutoff 也会写入 `referenceHistory: true`，而 Goal Mode 的 slash command 属于本地处理，所以原生 assistant 轮次和自动压缩之后 `hasContextModelInput()` 仍然为 false。后续 slash command 或用户消息就会把可见产品历史重新序列化成新的 `cherry.reference-context` 条目，手动 `/compact` 还可能把该条目钉为 `head`，最终超出模型上下文窗口。

## Decision

`handoffStatus` 与 `handoffCutoffMessageId` 是一次性产品历史交接的唯一状态。生产者只在存在 cutoff（`hasVisibleHistory`）时设为 `pending`；`projectionState.referenceHistory` 已从 schema 删除并由迁移从历史数据中剥离，`AgentSessionMessageService.hasContextModelInput` 与特例性的 `hasImportedToolHistoryTx` 兜底也已移除。`resolveTurnHandover` 与 `resolvePendingSeedDirective` 统一承担全部交接判定（含 Pi Durable slash command），`readHistoryForDirective` 仅按指令纯序列化，不再二次检查 context 或消息代理谓词。

Pi Durable 用两个经 `entry.admission` 串行化的操作替换 `initializeContext`：`seedReference(seedId, text)` 在单次 `native.commit()` 事务内原子检查 requestId、活跃 run、待处理 inbox 与已提交原生历史后再接纳带 `data: { seedId, headEligible: false }` 的 `cherry.reference-context` 写入，返回 `written`、`already-present` 或 `history-exists`；`syncDelta(deltaId, text)` 在任何时刻都允许带 `data: { deltaId, headEligible: false }` 的跨 agent 增量文本，并按 `deltaId` 幂等。无论 seed 已写入、已存在还是被拒绝，都确认 `handoffStatus` 为 `delivered`。被拒绝的 seed 返回 `handoffSuppressed`，宿主不再附加 `data-handoff` 分隔符；`contextMode` 显式传 `seed` 或 `delta`，不再从 requestId 字符串或序列化 header 推断。固定的 `@earendil-works/pi-durable` 补丁在 compaction `selectCut` 候选中排除了 `cherry.reference-context` 及任何 `data.headEligible === false` 的条目，使压缩能够摘要参考条目而不是把它钉为 `head`。

## Alternatives considered

保留 runtime 扫描为可选 `initial` 模式并继续并行使用旧 flag，会让同一事实存在两个权威，其他路径仍能制造矛盾状态。让产品时间线在每轮都作为权威可以去掉该状态，但会失去原生续写、前缀缓存与原生压缩。读取时惰性清除 flag 则会让历史脏数据长期依赖启发式判断。

## Consequences

新的 Goal Mode 会话和旧数据都不会再向已有原生历史的会话回放产品历史。`seedReference` 不再与并发原生提交竞态，`hasContextModelInput` 不再参与交接判定，且 compaction 会摘要 `cherry.reference-context` 的 seed/delta 条目而不会把它钉为 `head`。原生轮次与压缩之后的跨 agent delta 同步仍然允许。

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts`：seed 接受、重复 seed 拒绝、并发 seed 原子串行化、原生用户输入或压缩后拒绝 seed、允许 delta 同步，以及 compaction 永不将 `cherry.reference-context` 的 seed/delta 条目选为 `head`。
- Regression — `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`：带有本地处理 `/goal` 命令和可见产品行的全新 Pi Durable 分支不会回放参考历史，且 `readHistoryForDirective` 严格按指令纯序列化。
- Regression — `src/main/ai/agentSession/__tests__/sessionTransition.test.ts`：包含工具记录的导入历史会解析 pending handoff cutoff，并在交付后停止回放，无需 `hasContextModelInput`。
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`：被拒绝的 seed 上报 `handoffSuppressed`，且不会把过期历史泄漏进原生请求。
- Regression — `src/main/data/db/__tests__/agentThreadModelUpgrade.test.ts`：迁移移除 `projection_state.referenceHistory` 同时保留 handoff 字段。

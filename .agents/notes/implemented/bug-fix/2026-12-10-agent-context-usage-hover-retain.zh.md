# Agent Note: 悬停刷新时保留已确认的 Agent 上下文用量

Status: implemented

[English](2026-12-10-agent-context-usage-hover-retain.md) | 中文

## 问题

在 Agent 会话的 turn 运行期间，将指针悬停在输入框右侧的上下文用量圆环上，会把已确认的读数替换为未知值。`AgentComposerContextUsage` 在每次 pointer-enter 时都会请求 `ai.agent.session.refresh_context_usage`，而 `AgentSessionRuntimeService.persistContextUsage` 会无条件写入返回结果。`inspectContextUsage` 或 `getContextUsage` 返回的瞬时 `unknown`/`unsupported`/`rejected` 因此覆盖了缓存中的已确认值。渲染层把非确认结果映射为 `null`，导致圆环消失，会话详情中的 Context 也在 turn 中途变为未知。

## 决策

对同一模型实行保留上一个有效值。`AgentSessionRuntimeService` 和 `ChildThreadProjection` 中的 `persistContextUsage` 不再用同一会话和模型的非确认结果覆盖已缓存的确认读数。不存在确认读数时仍会保存非确认结果，显式 `invalidateContextUsage` 或 `stop()` 删除仍会清空缓存。显式原生失效仍会清空缓存：ACP 模型切换、Claude Code 的 `model-changed` / `compacted` / `reset`，以及 Pi Durable 的 `committed`（改变已测量历史的原生提交，包括自动压缩）。被取代的 Pi Durable 被动读取返回 `context-changed` 并保留上一个确认读数。`AgentComposerContextUsage` 在已显示确认百分比时跳过按需刷新，与现有 `AgentDetailsContent` 的保护逻辑一致。

## 考虑过的替代方案

- 仅在渲染层缓存上一个值：未采用，因为共享缓存是圆环和详情面板的共同数据源；在持久化层修复可消除所有读取方的闪烁。
- 完全移除悬停刷新：未采用，因为尚无读数时仍需要该刷新。
- 跨模型切换或压缩边界保留旧值：未采用；模型不一致和显式失效仍会清空缓存。

## 影响

悬停圆环不再使 turn 中途的上下文用量失效。输入框圆环与会话详情面板保持一致，沿用上一个已确认百分比，直到新的确认读数到达。首次加载的未知值和失效后的未知行为保持不变。

## 验证

- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t "context usage"`：12 项通过，包含针对 `unknown`、`unsupported` 和 `rejected` 的新增保留确认值用例。
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts src/renderer/hooks/agent/__tests__/useAgentSessionContextUsage.test.ts`：46 项通过。
- Regression — `pnpm vitest run src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx src/renderer/pages/agents/components/AgentRightPane/__tests__/AgentRightPane.test.tsx`：298 项通过。

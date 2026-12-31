# Agent Note：Agent 历史边界、Fork/Edit 与参考历史的单一模型

Status: implemented

[English](2026-12-27-agent-session-history-boundary-model.md) | 中文

## Problem

任意消息 Fork 与重建式编辑改动涉及多层已有机制，它们各自编码历史资格判断：

- `agentSessionRunHistory` 决定未放置输入、撤回状态和编辑边界；
- `historyActions` 与 `AgentSessionForkOperations` 各自决定哪些行可 fork 或 edit；
- `sessionHistory` 维护自己的 pending/delivery/paused 与 part 元数据过滤；
- renderer 的可用性、权限快照、菜单路由与 user-row actions 又重复检查消息状态或角色。

重复定义带来了具体缺陷：被撤回的 paused 用户输入被判为 ready、Fork 用户标记泄漏进编辑校验、failed/paused 回复的订阅权限不刷新，以及可用性为真但没有任何可达控件。

## Decision

用共享的单职责分类 helper，并让 Main 拥有产品判定：

1. `src/main/data/services/agentSessionRunHistory.ts` 负责仅 Main 使用的行级事实：被撤回用户输入、pending 助手、已落定助手回复、任务运行成功回复和参考历史资格。数据层 run history、参考历史、Fork 操作与 Main 历史模型统一消费这些 predicate，不再扩充跨进程 shared 层。
2. `src/main/ai/agentSession/historyModel.ts` 负责消息边界的 Fork/Edit 可用性判定。`resolveForkAvailability` / `resolveEditAvailability` 是 `historyActions` 的唯一来源；Fork 操作复用 `isForkableMessageRow`。原生 checkpoint 校验仍作为运行时能力判断留在 `historyActions` 内。
3. `src/shared/data/types/uiParts.ts` 只保留跨进程使用的 `stripEditDraftMetadata` helper。仅 Main 使用的元数据策略（`sessionHistory.ts` 的 `stripModelHistoryMetadata`、`editInput.ts` 的 `isEditableMetadataPart`）留在各自 Main 消费方旁边，不再扩大 shared 层。
4. Renderer 只消费 Main 返回的 `historyActions` 判定。`agentSessionForkAvailability` 与 `AgentMessagePermissions` 不再重复助手状态或 pending 规则；只保留展示层时间线切片（`isRunBoundary`）。用户消息 Fork 作为一级 toolbar action 与 user edit 并列注册，保证标准和简化展示下判定都有可达控件。
5. Task-run fork 与交互式 Fork 共用 native-or-rebuild 策略，并通过 `isTaskRunForkReply` 选择最近的已成功助手回复，不再在 `findTaskRunForkPoint` 中重新实现 native-only predicate。

## Alternatives considered

- 保留各层 predicate 并为每个调用点补测试。否决，因为新增消息状态或 part 类型时同一状态矩阵仍会漂移。
- 把所有判定移入 renderer Data API entity。否决，因为原生 checkpoint 校验与 Fork 策略依赖 Main 拥有的运行时事实和文件检查。
- 将编辑校验与参考历史的 part 过滤合并为一个 allowlist。否决，因为 `data-handoff` 等历史展示元数据需要保留在编辑草稿中，而参考历史要排除渲染错误/Fork 元数据。

## Consequences

- 新的历史状态或元数据 part 只需在共享 helper 中分类一次，renderer 操作只消费 Main 的唯一产品判定。
- 展示层仍保留时间线切片（`isRunBoundary`）和隐藏禁用用户消息操作的 UI 选择；这些是界面关注点，不是历史资格。
- 原生 checkpoint 探测与分支过渡规划仍归运行时/上下文模块所有；历史模型不重复 driver 专属的原生历史校验。

## Verification

- Regression — Main 行分类：`pnpm exec vitest run --project main src/main/data/services/__tests__/agentSessionRunHistory.test.ts`。
- Regression — 操作行为：`pnpm exec vitest run --project main src/main/ai/agentSession/fork/__tests__/historyActions.test.ts src/main/ai/agentSession/fork/__tests__/publication.test.ts src/main/ai/agentSession/__tests__/sessionHistory.test.ts src/main/ai/agentSession/__tests__/localEditRebuild.test.ts`。
- Regression — Renderer 消费：`pnpm exec vitest run --project renderer src/renderer/components/chat/messages/frame/__tests__/messageMenuBarActions.test.tsx src/renderer/pages/agents/messages/__tests__/agentMessageEditing.test.tsx src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.test.tsx`。
- Regression — Agent 会话全量回归：`pnpm exec vitest run --project main src/main/ai/agentSession` 以及 `pnpm typecheck:node`、`pnpm typecheck:web`。

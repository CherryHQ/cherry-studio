# Agent Note: 流式回复期间保持智能体输入框的输入稳定

Status: implemented

[English](2026-12-25-agent-composer-streaming-rerender.md) | 中文

## Problem

`useAgentChatRuntimeState` 每个流式 chunk 都把回复合并进 `displayMessages`，产生新的数组，`AgentChat` 也随之在每次投影更新时重渲染。`AgentChatSessionCenter` 把这个数组作为 `messages` 传给带 `memo` 的 `AgentComposerSlot`，新引用击穿了 memo，导致整棵输入框子树（模型选择器、思考等级控件、上下文用量圆环和输入区）每个 token 都重渲染。同一 memo 边界上还有两个 props 每 chunk 都变：`resendEditedMessage` 依赖持久化消息数组，`AgentChat` 传入的是内联 `onModelSelect` 箭头函数。

## Decision

`AgentComposer` 不再接收 `messages`。`useAgentChatRuntimeState` 统一持有输入框所需的消息派生值，改为暴露收窄且稳定的值：

- `suggestSubscriptionModel`：由合并后的会话消息计算出的布尔值。
- `queuedSessionDeliveries`：由持久化或乐观的 user 消息（实时回复只有 assistant）派生出的已接受跨会话投递，并按值稳定化，使流式 chunk 与 assistant 行持久化都保持同一数组引用。
- `promptSuggestionMessages`：仅空闲时给出合并后的消息，回复流式期间为 `undefined`，因为进行中的轮次不会使用提示建议。

`AgentComposerSlot` 和 `AgentComposer` 改为接收这三个属性；编辑态以及原本就不传消息的调用方维持现有屏蔽行为。`resendEditedMessage` 通过已有 ref 读取最新持久化消息，不再把它们放进依赖；`AgentChat` 对模型选择回调做了 `useCallback`。所有输入框 props 在 chunk 之间保持相等后，`AgentComposerSlot` 的 memo 成立。上下文用量、费用和压缩状态仍随各自的缓存订阅在轮次/步骤边界更新。

## Alternatives considered

- 给 `AgentComposer` 及其控件包 `React.memo` 但继续传 `messages`：消息数组和订阅模型提示仍每 chunk 变化，memo 只是站在会抖动的输入之下。
- 在 `AgentComposerSlot` 内部派生收窄值：slot 自身仍每 chunk 重渲染，它的 composer context 和 launch options 仍会把新值继续传给输入框子树。
- 只传最新消息 id：丢失提示建议上下文和投递数据，轮次结束后仍要再次读取消息文本。

## Consequences

流式回复 chunk 不再触发智能体输入框重渲染。输入框更新只跟随轮次起止、输入框本地状态和显式的会话摘要。未来若输入框需要依赖会话消息的能力，必须从 `useAgentChatRuntimeState`（或 `AgentComposerSlot` 之上的其他归属层）暴露稳定、收窄的值，而不是透传 `messages`。上下文用量圆环和费用摘要仍会在各自的缓存事件中刷新。

## Verification

- Regression — 在 jsdom 中挂载 `useAgentChatRuntimeState` 与真实 `AgentComposerSlot`、用计数桩替换 `AgentComposer` 的渲染次数探针：一个初始渲染加 20 个流式回复 chunk（中途包含一次持久化 part 更新），会话带一条已接受的跨会话投递。基线 `origin/main`（`697f757b89ba`）渲染输入框 42 次（初始 2 次，每 chunk 2 次）；候选总计 1 次。两侧各 5 次运行结果一致。
- Regression — `src/renderer/pages/agents/__tests__/useAgentChatRuntimeState.test.tsx`：流式 chunk 保持 `queuedSessionDeliveries` 引用不变，`promptSuggestionMessages` 为 `undefined`、`suggestSubscriptionModel` 为 `false`；结束后暴露提示建议消息；非订阅服务商的鉴权失败会把 `suggestSubscriptionModel` 置为 `true`。故障注入（流式期间传 `displayMessages`、去掉投递稳定化、把 `suggestSubscriptionModel` 固定为 `false`）均在预期断言处失败。
- Regression — `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx`：设置 `suggestSubscriptionModel` 时订阅提示可切换会话模型，`canChangeModel={false}` 时保持隐藏；提示建议能力门控使用 `promptSuggestionMessages`。
- `pnpm typecheck:web`、改动文件的 `oxlint --deny-warnings` 与 `oxfmt --check`、`pnpm docs:check`，以及 renderer 测试（`src/renderer/pages/agents/__tests__`、`AgentComposer.test.tsx`、`SelectionAgentConversation.test.tsx`）均通过。

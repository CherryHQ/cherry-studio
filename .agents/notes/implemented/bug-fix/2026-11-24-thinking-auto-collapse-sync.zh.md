# Agent Note: 将已完成处理分组与思考自动折叠设置同步

Status: implemented

[English](2026-11-24-thinking-auto-collapse-sync.md) | 中文

## 问题

关闭“思考内容自动折叠”（`chat.message.thought.auto_collapse`）后，思考内容仍然保持折叠（#18457）。推理内容渲染在两层嵌套的展开状态之后：外层的已完成 `MessageProcessGroup`（`completed-process`）和内层的 `ThinkingBlock`（`reasoning:${id}`）。PR #18073 只修复了内层块的初始状态。外层分组仅在挂载时把该偏好用作 `defaultExpanded`，没有任何同步 effect，因此缓存的折叠状态在切换偏好后、重新挂载后依然生效。超大历史守卫（超过 80 条或 100KB）还会在用户明确关闭自动折叠时强制折叠外层分组。已完成的推理内容还渲染在固定的 `max-h-[min(32rem,60dvh)]` 内层滚动区中，后续 QQ 反馈称其可读性差。

## 决策

以外层分组是否包含推理内容为条件，将其与偏好同步。`MessageProcessLayout` 计算 `reasoningSyncTarget = hasReasoning ? !thoughtAutoCollapse : undefined`，并作为 `syncExpanded` 传给 `MessageProcessGroup`。该分组沿用 `ThinkingBlock` 的模式：用 `completed-process-preference` 记录上一个目标，effect 在两个方向上把 `completed-process` 强制设为新目标。`undefined`（纯工具历史）跳过 effect，因此切换思考设置不会干扰手动的工具展开状态。默认值变为 `reasoningSyncTarget === true || (!oversized && expandToolSteps)`，即关闭自动折叠时，即使超大，含推理的历史也会展开。`ThinkingBlock` 面板仅在流式传输时保留视口自适应上限（保证跟随区域有界），已完成的推理按自然高度渲染。内层推理块在流式传输期间及结束后均使用缓存的展开状态，但在开启自动折叠时会在流式结束时自动收起：流式期间的手动展开不会泄漏到已完成态。`MessagePartsRendererContent` 另在回合活跃期间于消息 UI 存储中设置待折叠标记，任务完成时若开启自动折叠，会折叠本消息独立的 `reasoning:*` 以及用户手动打开的含可见推理的 `completed-process:*`（连同其内部推理展开），因此推理结束后、任务结束前发生的手动展开仍会在任务结束时收起。该标记在行组件卸载后依然保留，因此后台完成的任务（切换话题、虚拟列表卸载）在下次挂载时仍会收起，而不会随组件 ref 一起丢失。重置仅折叠当前为 `true` 的键，不会为从未挂载的子项写入缺省键，执行后清除标记。外层分组的重置按可见推理（`isPotentiallyVisibleEntry` 与 `isReasoningMessagePart`）选择分组；工具意图不再隐藏推理，因此带意图的混合分组与其他含推理分组一样折叠。作用域路径下存储的展开选择按叶子键解析，与 `useMessageDisclosureState` 一致。没有显式外层选择的分组内，内部推理展开保持不变，保留展开的子步骤使合并分组保持打开的既有行为。任务结束后的手动切换会更新缓存并在重新挂载后保留，从未设置标记的历史已完成挂载同样保留。偏好变化时会在两个方向上重置缓存为新默认值。开启自动折叠时，推理块初始收起。

## 考虑过的替代方案

- 切换偏好时清除 `completed-process` 缓存：不采用，因为过于粗暴，会连带展开与该设置无关的纯工具历史。
- 关闭自动折叠时仍保持超大历史折叠：不采用，因为这保留了本次报告的故障；明确的用户意图优先于性能守卫，纯工具折叠的既有测试仍然通过。
- 跨重启持久化 `message.ui.*` 展开状态：本次修复不采用；关闭偏好后，全新缓存本来就默认展开，而按消息的手动持久化是另一个有键空间和淘汰成本的功能。
- 保留已完成内容的高度上限并增加“完全展开”入口：不采用，因为内层滚动区本身就是可读性投诉的对象；流式传输保留上限以保证跟随行为。

## 后果

切换该设置会立即在两个方向上作用于所有已渲染的含推理历史，包括缓存的旧分组和超大对话。纯工具历史永不同步，保持手动状态。关闭自动折叠时，超大推理会挂载完整 DOM（这是尊重明确意图所接受的代价）；流式对话保持上限并跟随底部。开启自动折叠时，推理正文从开始就收起。标题栏单行显示最新完成的推理片段，读者可随时展开全文。开启自动折叠时，流式期间或回合活跃阶段的手动展开会在推理结束与任务结束时再次收起，包括行组件卸载期间在后台完成的任务；任务结束后的手动切换会被保留。`message.ui.*` 为窗口本地内存，重启后历史按偏好重新推导，因此开启自动折叠时历史推理默认折叠。

## 验证

- Regression — `ThinkingBlock`、`thinkingPreview` 和 `MessagePartsRenderer` 推理用例共通过 44 项。Electron 使用本地流式模型端点验证了首段显示时正文收起、第二段替换预览，以及手动展开后可看到后续内容。

原始修复的验证记录。

- Regression — `pnpm vitest run src/renderer/components/chat/messages/blocks/__tests__/ThinkingBlock.test.tsx src/renderer/components/chat/messages/blocks/__tests__/MessageProcessGroup.test.tsx src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx src/renderer/components/chat/messages/hooks/__tests__/useMessageDisclosureState.test.tsx`：130 项通过，包括新增的流式自动展开/自动收起、流式中手动收起，以及既有的外层分组同步、挂载中切换和超大推理用例。
- Regression — `pnpm vitest run src/renderer/components/chat/messages/__tests__/MessageGroup.test.tsx src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.test.tsx src/renderer/components/chat/settings/__tests__/ChatPreferenceSections.test.tsx`：74 项通过。
- Regression — 对所有改动的源码和测试文件执行 `pnpm exec oxlint`：干净；同一集合执行 `pnpm exec oxfmt --check`：格式化后干净。

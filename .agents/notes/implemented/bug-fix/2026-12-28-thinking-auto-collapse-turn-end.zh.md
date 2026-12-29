# Agent Note: 在流式结束与回合结束时自动收起手动展开的思考

Status: implemented

[English](2026-12-28-thinking-auto-collapse-turn-end.md) | 中文

## 问题

开启"折叠思考内容"（`chat.message.thought.auto_collapse`）时，用户在流式期间手动展开的思考在流式结束后仍保持展开，推理结束后手动打开的推理分组在回合结束后仍保持展开。较早的归属笔记已封存于 [../../archived/bug-fix/2026-11-24-thinking-auto-collapse-sync.md](../../archived/bug-fix/2026-11-24-thinking-auto-collapse-sync.md)；本笔记记录在其之上新增的流式结束与回合结束收起行为。这两处收起的朴素版本曾引入回归：在回合结束时关闭所有含推理的流程分组，会同时关掉用户为查看工具结果而打开的混合工具分组；为只在紧凑实时预览中出现过的思考写入关闭选择，则会留下幽灵覆盖，即使之后关闭自动折叠也依然生效。

## 决策

`ThinkingBlock` 仅在以下条件同时满足时，于流式结束转入已完成态时收起：自动折叠开启、该块未渲染于紧凑实时预览（`CompactLivePreviewContext`，该上下文已跳过偏好追踪），且用户确实手动展开过（`isExpanded`）。未触碰的块不写入任何展开选择，因此不会留下在后续偏好变更后仍生效的幽灵 `false`。

`MessagePartsRendererContent` 在回合活跃期间于消息 UI 存储中设置回合周期标记（`thought-auto-collapse-armed`），完成时消费该标记，因此行组件卸载期间（切换话题、虚拟列表）完成的回合在下次挂载时仍会收起。简化呈现隐藏流程详情时保留该标记；关闭自动折叠时丢弃它。消费时，重置仅收起当前为 `true` 的展开项——独立的 `reasoning:*` 选择、纯推理分组的内层推理，以及具有显式外层选择（用户打开或关闭）的分组内层推理——并按与 `useMessageDisclosureState` 相同的叶子后缀方式解析作用域路径键，每个已展开叶子键的全部作用域副本都被收起。重置同时投影已结算布局（`keepIntermediateAssistantText`）与实时布局（`liveKeepIntermediateAssistantText`）：Agent 会话仅在实时期间保留中间文本于组外，因此实时分组会在已结算布局合并处拆分，在实时外层键下打开的选择也必须被收起。在回合结束前关闭分组会卸载其中的 `ThinkingBlock`，其流式结束收起无法运行；因此回合结束重置也收起显式关闭分组在任一分组键下的内层推理。外层 `completed-process:*` 仅对纯推理分组收起，与 `ProcessHistory`、`AddressedProcessSection` 中既有的 `reasoningOnly` 谓词保持一致（`buildToolRenderItems(entries, messageId, true).length === 0`），包括仅存在于实时布局的纯推理键——其残留的 `true` 否则会经后代规则保持重组后的已结算父分组开启；混合工具分组在回合结束时保留外层及嵌套工具展开，仅收起其内层推理。纯推理内层推理即使没有外层选择也会收起——从紧凑实时预览或在默认展开的分组中打开的思考不记录外层选择——而在任一分组下都没有显式外层选择的混合分组仍保持上游既有的已结算分组生命周期。回合结束后的手动切换从未被标记，重新挂载后依然保留。

## 考虑过的替代方案

- 在回合结束时关闭所有含推理的分组：被否决，因为它会隐藏用户明确打开的工具步骤与嵌套工具分组，与仅纯推理分组与思考偏好同步的既有契约冲突。
- 在流式结束时无条件收起：被否决，因为未触碰的紧凑预览块会获得缓存的关闭选择；由于紧凑预览刻意跳过偏好协调，用户关闭自动折叠后，该选择仍会胜过默认的展开态。
- 用组件 ref 检测活跃到完成的转换：被否决，因为切换话题会卸载行组件，后台完成的回合会被遗漏；存储中的标记在卸载后依然保留。

## 后果

开启自动折叠时，流式期间手动展开的思考会在推理结束时再次收起，完整行中的展开同样如此；紧凑实时预览从不记录选择。推理结束后发生的手动展开会在回合结束时收起其内层推理：纯推理分组连同外层一起收起，混合工具分组则不打扰用户打开的工具步骤。后台完成的回合在下次挂载时收起。回合结束后的手动切换、从未打开的展开项，以及从未被标记的历史挂载均保持既有行为。

## 验证

- 回归测试 — `ThinkingBlock.test.tsx`：开启自动折叠时，手动展开的块在流式结束时自动收起；未触碰的紧凑实时预览不写入 `reasoning:*` 选择，且在关闭自动折叠后展开。
- 回归测试 — `MessagePartsRenderer.test.tsx`：纯推理分组在回合结束时外层与内层一同收起（重新打开父级后内层思考保持收起）；在回合结束前关闭的分组仅收起内层推理（纯推理分组重新打开时保持收起，混合分组重新打开时工具结果可见），包括实时分组拆分已结算分组的情形（`keepLiveIntermediateAssistantText: true`、`keepIntermediateAssistantText: false`）；从紧凑实时预览打开的纯推理思考在回合结束时收起；混合及带意图的工具分组保持打开且工具结果可见，仅内层推理收起；卸载期间与简化呈现期间结束的回合仍会消费标记；从未打开的键不获得显式选择。
- 回归测试 — `pnpm vitest run src/renderer/components/chat/messages/blocks/__tests__/ThinkingBlock.test.tsx src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx`：两套测试均通过，且渲染器测试的思考 mock 使用了真实的展开状态 hook。

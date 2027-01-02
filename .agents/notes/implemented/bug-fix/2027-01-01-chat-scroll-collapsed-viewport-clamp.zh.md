# Agent Note：折叠收缩超出内容范围时限位冻结视口

Status: implemented

[English](2027-01-01-chat-scroll-collapsed-viewport-clamp.md) | 中文

## 问题

阅读模式下，消息列表运行时冻结语义锚点并添加临时底部留白范围（`freezeSpacer`）。展开的思考/工具折叠控件收起时，冻结目标可能超过新的自然内容底部，但 `reassertFreeze` 恢复旧 `scrollTop`，临时留白继续撑住旧滚动范围，导致视口停在空白区域，直到用户真实滚动才清掉留白。智能体任务结束时自动折叠，只要列表已处于阅读模式也会走同一路径，包括冻结元素被卸载的情况。现有运行时单测把这种越界恢复写成了预期。

## 决策

让 resize 与非用户滚动两条路径共用同一个冻结视口校正函数。范围内保持原有行为不变。当冻结目标超出新的自然内容底部（`max(0, naturalHeight - clientHeight)`）超过 2px 容差时，清掉临时留白，把 `scrollTop` 设为该自然底部（内容短于视口时为 0），更新锚点的视口坐标和基线，并保持阅读模式，不恢复跟随。

点击展开中的 disclosure（`[data-expands-down]` 触发器 `aria-expanded="false"`）可在其展开内容回流期间保留精确所需的临时留白。该例外在自然高度恢复到切换前高度、出现更深的无关收缩、发生新的采集/手势/导航/恢复跟随或 400ms 超时后结束；结束后若目标仍越界则限位。

## 考虑过的替代方案

- 保留原有幻影留白等用户滚动：即本次报告的不滚动回退与空白问题。
- 所有收缩都立即限位：会破坏 #30415 的展开瞬态（live preview 先卸载、手风琴随后长高），使被点击标题下移。
- 移除全部范围内临时留白：会改变现有编辑重发与滚动条拖拽的阅读范围契约，扩大回归面，超出本次 bug 修复所需。

## 影响

收起后内容立即可见，无需再滚动解锁；被点击标题仅在下内容仍能填满视口时保持固定，否则让位于限位。仍保持阅读模式；只有用户主动滚回底部、点击回到最新或发送新消息才恢复跟随。范围内收缩保留原有临时范围行为，展开时在内容长回前仍有有界的瞬时留白。

## 验证

- Regression — `src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.test.tsx`：四个越界收缩用例改为限位到新底部且留白为 0；新增短内容限位到顶部、冻结锚点被卸载的自动折叠、有界展开留白及更深收缩终止、超时终止；既有手势、滚动条、导航与范围内阅读用例通过。
- Regression — `src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.integration.test.tsx`：#30415 的实时展开瞬态保留 34px 留白并在长高后清零；其余真实 Virtua 列表用例通过。
- Regression — `src/renderer/components/chat/messages/list/__tests__/resendFollow.test.tsx`、`MessageVirtualList.test.tsx`、`src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.scrollFollow.test.tsx` 与 `src/renderer/components/chat/messages/blocks/__tests__/MessageProcessGroup.test.tsx`：范围内阅读几何、滚动条所有权与跟随交接保持不变。

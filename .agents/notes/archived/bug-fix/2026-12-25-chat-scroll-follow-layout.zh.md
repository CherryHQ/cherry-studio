# Agent Note: 合并聊天滚动跟随的布局读取

Status: implemented

[English](2026-12-25-chat-scroll-follow-layout.md) | 中文

## Problem

回复流式输出期间，聊天虚拟列表在每次内容变更和 ResizeObserver 回调中都会测量滚动容器来跟随底部。每次即时底部跟随都通过 `getRealBottom` 读取 `clientHeight` 与 `scrollHeight`，在 MutationObserver 微任务中强制触发样式重算与布局。流式期间的渲染进程 CPU profile 显示 `getEffectiveScrollSize` 是自耗时最高的函数（约 37%），几秒内有数百次样式/布局。独立的流式面板 `StreamFollow` 也有同样的按变更触发跟随的模式。

## Decision

除非平滑动画或中键自动滚动抑制需要几何信息，即时底部跟随不再读取几何。常见流式路径中，`stickToEffectiveBottom` 现在直接调用 virtua 的 `scrollToIndex(last, { align: 'end' })`，依赖 virtua 缓存的偏移量，而不是滚动前先测量容器。平滑底部导航以及已激活/候选的自动滚动仍保留几何读取，因为结果决定动画状态或自动滚动抑制。

文本字符变更触发的跟随被合并到一个动画帧，而不再在 MutationObserver 微任务中同步执行。结构性 `childList` 元素节点添加仍在绘制前同步刷新，确保新消息和新块保持即时跟随。ResizeObserver 回调会同步刷新并取消待执行的动画帧，因为它已经在布局之后运行，从而保持精确的实时边缘并避免重复跟随。跟随模式下 ResizeObserver 回调跳过“回到底部”按钮的几何检查，因为实时边缘跟随已经隐藏该按钮。`StreamFollow` 使用相同的变更 rAF 合并与 ResizeObserver 同步刷新策略。

## Alternatives considered

- 只合并变更到 rAF：减少调用次数，但常见情况下仍会强制布局，且展开的流式面板仍按每次变更测量。
- 移除 MutationObserver：当 virtua 已测量的外层高度尚未变化时，溢出增长将失去跟随。
- 用直接写 `scrollTop = scrollHeight` 替代 `scrollToIndex`：仍会强制布局，并放弃 virtua 对测量的所有权。
- 按时间节流而不是按动画帧：引入依赖时序的抖动和测试不确定性。

## Consequences

即时跟随在每次流式更新时不再读取滚动容器几何；阅读模式、平滑导航、中键自动滚动和冻结占位路径保留原有的精确测量行为。若没有 ResizeObserver 刷新，待执行的变更跟随可能晚一帧；`StreamFollow` 和聊天列表都会在 ResizeObserver 中于绘制前刷新。不改变持久化契约或存储数据。

## Verification

- Regression — `chatVirtualizerRuntime.test.tsx`：多次流式文本变更只安排一次跟随帧、调用一次 `scrollToIndex`，即时跟随在帧前后都不读取 `scrollHeight`。
- Regression — `chatVirtualizerRuntime.test.tsx`：结构性内容添加在绘制前同步跟随且不读取几何；ResizeObserver 同步刷新待执行跟随、取消动画帧，并且不重复调用 `scrollToIndex`。
- Regression — `StreamText.test.tsx`：`StreamFollow` 中多次流式变更在帧前不滚动也不测量，帧执行后只滚动一次。
- Regression — 既有 `chatVirtualizerRuntime`、`resendFollow`、`StreamText` 和集成测试覆盖冻结保护、平滑底部导航、自动滚动抑制、滚轮接管和流式跟随行为。

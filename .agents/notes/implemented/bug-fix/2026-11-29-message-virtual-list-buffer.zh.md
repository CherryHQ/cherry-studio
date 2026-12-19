# Agent Note: 将消息虚拟列表的缓冲与翻页 overscan 解耦

Status: implemented

[English](2026-11-29-message-virtual-list-buffer.md) | 中文

## 问题

Issue #18356：当单个话题累计约 2 万 token 后，聊天界面的滚动、翻页与消息交互明显卡顿掉帧，且话题越长越严重；同样的场景在 v1 中是流畅的。卡顿随已挂载 DOM 的 weight 增长，在 1.4x 界面缩放下更明显。

`MessageVirtualList` 向 virtua 传入 `bufferSize={Math.max(200, overscan * (estimateSize ?? 200))}`。在共享默认值（`DEFAULT_MESSAGE_LIST_CONFIG` 中 `estimateSize: 400`、`overscan: 6`）下，视口上下各多渲染 2400px——是 virtua 推荐值 200px 的十二倍。多余的窗口使每个长话题在可视区外仍挂载着数个重量级的 `MessageGroup` 子树（markdown、代码高亮、工具块、图片），每一帧滚动都要为用户看不见的内容付出布局与光栅化开销。`overscan` 条目数同时承担了两个不相关的职责：`onReachTop` 翻页预取阈值和像素渲染窗口。

## 决策

向 virtua 传入显式的像素缓冲，默认 `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX = 400`——每侧约一个平均消息组的预留量；是 virtua 默认值的两倍，可以覆盖高大的聊天条目、避免快速滚动时闪白；同时是之前 2400px 的六分之一。`MessageVirtualList` 接受可选的 `bufferSize` 覆盖，供各界面单独调整；`overscan` 从此只控制 `onReachTop` 的顶部触达阈值，`DEFAULT_MESSAGE_LIST_CONFIG` 保持 `estimateSize: 400` 与 `overscan: 6` 不变。

## 备选方案

- 保留 `overscan * estimateSize`：否决；它把翻页阈值与像素窗口混为一谈，正是本次故障的成因——将来为预取而增大 `overscan` 会悄悄重新膨胀已挂载 DOM。
- 降到 virtua 默认的 200px：否决作为固定默认值；聊天条目很高（长助手回复可超过视口），400px 能保留约一个平均组作为快速滚动的预留。
- 让缓冲随界面缩放变化：本次否决；缩放改变的是绘制开销，而非已挂载组的数量，而主导开销的是组数量。
- 在单个高大消息组内部做虚拟化（`content-visibility` 或按消息拆分条目）：延后；若后续 profiling 显示条目内卡顿占主导再做。这是更大的结构改动，而本次实测的故障来自可视区外的组，而非可见组。

## 后果

长话题每侧只挂载约一个组的离屏预留，而不是数个，滚动帧、翻页与消息交互不再随话题变长而退化。快速滚动每侧仍有 400px 预渲染内容；若某界面出现超高组的闪白，提高该界面的 `bufferSize` 属性即可，不要把该值重新耦合到 `overscan`。翻页预取点不变。

## 验证

- Regression — `pnpm vitest run src/renderer/components/chat/messages/list/__tests__/MessageVirtualList.test.tsx`：默认缓冲等于 `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX`，且与 `overscan * estimateSize` 解耦；显式 `bufferSize` 能透传给 virtua。
- Regression — `pnpm vitest run src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.integration.test.tsx src/renderer/components/chat/messages/__tests__/MessageList.test.tsx src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.test.tsx`：runtime 行为、翻页阈值与列表渲染均不变。
- Regression — 对改动的三个文件运行 `npx oxlint`：干净。
- 完整的 `src/renderer/components/chat/messages` 套件：1395/1397 通过；2 个 `ErrorBlock.test.tsx` 失败在干净树上同样复现，与本次改动无关（AI 诊断 UI）。

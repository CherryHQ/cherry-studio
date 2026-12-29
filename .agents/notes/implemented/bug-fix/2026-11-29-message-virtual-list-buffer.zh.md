# Agent Note: 将消息虚拟列表的缓冲与翻页 overscan 解耦

Status: implemented

[English](2026-11-29-message-virtual-list-buffer.md) | 中文

## 问题

Issue #18356：当单个话题累计约 2 万 token 后，聊天界面的滚动、翻页与消息交互明显卡顿掉帧，且话题越长越严重；同样的场景在 v1 中是流畅的。卡顿随已挂载 DOM 的 weight 增长，在 1.4x 界面缩放下更明显。

`MessageVirtualList` 向 virtua 传入 `bufferSize={Math.max(200, overscan * (estimateSize ?? 200))}`。在共享默认值（`DEFAULT_MESSAGE_LIST_CONFIG` 中 `estimateSize: 400`、`overscan: 6`）下，配置了 2400px 的 virtua 缓冲——是 virtua 推荐值 200px 的十二倍。多余的窗口使每个长话题在可视区外仍挂载着数个重量级的 `MessageGroup` 子树（markdown、代码高亮、工具块、图片），每一帧滚动都要为用户看不见的内容付出布局与光栅化开销。`overscan` 条目数同时承担了两个不相关的职责：`onReachTop` 翻页预取阈值和像素渲染窗口。

## 决策

向 virtua 传入显式的像素缓冲，默认 `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX = 400`——是 virtua 默认值 200px 的两倍，也是之前实际值 2400px 的六分之一。在 virtua 0.56.1 中，该缓冲在静止时将渲染范围向视口两侧扩展，滚动时仅向滚动方向的前方扩展，因此 400px 是配置的预留量（滚动时位于视口前方），并不保证每侧始终挂载 400px。目前没有生产调用方传入 `bufferSize`：唯一生产调用方 `MessageList` 使用该默认值，因此该可选属性只是组件层面的覆盖入口，未来某个界面若要使用，须先经其调用方接线。`overscan` 从此只控制 `onReachTop` 的顶部触达阈值，`DEFAULT_MESSAGE_LIST_CONFIG` 保持 `estimateSize: 400` 与 `overscan: 6` 不变。

选区存活是同一决策的一部分：与活动文本选区相交的消息组通过 `keepMounted` 保持挂载，直到选区清除或折叠，因为复制（Copy）与引用（Quote）读取的是实时 DOM 范围。包围性范围（例如全选）会 pin 全部已加载组；只覆盖顶部内边距 spacer 的范围则不 pin 任何组。

## 备选方案

- 保留 `overscan * estimateSize`：否决；它把翻页阈值与像素窗口混为一谈，正是本次故障的成因——将来为预取而增大 `overscan` 会悄悄重新膨胀已挂载 DOM。
- 降到 virtua 默认的 200px：否决作为固定默认值；聊天条目很高（长助手回复可超过视口），400px 在滚动时（沿滚动方向向前方）比 200px 默认值提供更多预留，同时远小于之前的 2400px。
- 让缓冲随界面缩放变化：本次否决；缩放改变的是绘制开销，而非已挂载组的数量，而主导开销的是组数量。
- 在单个高大消息组内部做虚拟化（`content-visibility` 或按消息拆分条目）：延后——本次变更并不处理单个高大组内部的卡顿，延后也不代表排除这种卡顿。离屏组与组内卡顿两种故障模式均未记录帧时间测量（见“后果”）；若后续 profiling 显示条目内卡顿占主导，再重新考虑。

## 后果

长话题的 virtua 配置缓冲由 2400px 降至 400px，因此视口之外的渲染窗口（静止时两侧、滚动时仅前方）远小于之前。本次变更没有记录同一工作负载下的帧时间测量，因此不主张滚动速度的提升；已验证的变更是更小的配置窗口。400px 是 virtua 配置的缓冲值，并不保证每侧挂载 400px：静止时 virtua 向视口两侧扩展渲染范围，滚动时仅向滚动方向前方扩展。目前没有生产调用方覆盖 `bufferSize`（`MessageList` 使用默认值），因此若超高组出现闪白，维护者须先经该调用方接线一个分界面的值——`MessageVirtualList` 属性只在组件层面存在——不要把该值重新耦合到 `overscan`。翻页预取点（距顶部 `overscan` 条）不变。

活动选区期间，运行时会有意保持离屏组挂载（包围性范围时保持全部已加载组），使选区中间组不会从复制与引用所读取的实时 DOM 范围中消失。代价是仅在选区存续期间多挂载这些组；选区清除后恢复正常虚拟化。

## 验证

- Regression — `pnpm exec vitest run src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.test.tsx src/renderer/components/chat/messages/list/__tests__/MessageVirtualList.test.tsx src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.integration.test.tsx`（在 rebase 后的 head 上）：124 个通过。默认缓冲等于 `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX`，且与 `overscan * estimateSize` 解耦；显式 `bufferSize` 能透传给 virtua；翻页阈值不变，选区存活在多组选区（正向与反向）、祖先/包围性范围以及 prepend 后的开放端范围时 pin 每个相交组。
- Deliberate fault（选区存活）——临时改为仅 pin 两个端点组而非完整 min–max 跨度时，正反两个多组用例均失败：`expected [0, 2] to deeply equal [0, 1, 2]`；恢复跨度填充后通过。spacer-only 用例在改为检查已挂载行之前失败：包围性检查针对 scroller 时为 `expected [0, 1, 2] to deeply equal []`；改为检查已挂载行后通过（零 pin），同时包围性范围仍 pin `[0, 1, 2]`。

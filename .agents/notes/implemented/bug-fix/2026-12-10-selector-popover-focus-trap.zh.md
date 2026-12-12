# Agent Note: Selector 在 Tab 关闭列表时把焦点留在宿主对话框内

Status: implemented

[English](2026-12-10-selector-popover-focus-trap.md) | 中文

## Problem

`Selector` 把选项渲染成 `tabIndex={-1}` 的按钮，放在非模态 `Popover` 里；它的 listbox 视口会 portal 进最近的对话框内容节点，好让焦点陷阱与 dismiss layer 把嵌套浮层视为对话框的一部分（见 `usePortalContainer`）。在 #27081 加入方向键导航之后，在 Notes 设置的 `ContentPopup` 里打开 `Selector` 再按 `Tab`，焦点先停在 body 级的 `[data-radix-focus-guard]`，随后跑到遮罩后方的页面控件上，而设置对话框仍处于打开状态。

这是两个独立原因叠加的结果。其一，选项全部是 `tabIndex={-1}` 时浮层里没有可 Tab 的后代，而 `FocusScope` 只在焦点位于容器自身时才拦截 Tab；同时 popover 占用图层期间父对话框的 `FocusScope` 处于暂停状态，于是没有人处理这个按键。其二，初始聚焦跑在视口 callback ref 里，也就是挂载 popover 的那次 commit 期间、popover `FocusScope` 入栈之前；由于 portal 出来的列表位于对话框 DOM 内，对话框 `FocusScope` 把选项按钮记成了 `lastFocusedElementRef`，而该选项随后卸载，父级之后的 `.focus()` 指向的是已脱离文档的节点（`isConnected === false`），静默失败，焦点陷阱整体失效。

## Decision

`Selector` 只负责两件事：

- 初始聚焦从视口 callback ref 移到 `PopoverContent` 的 `onOpenAutoFocus`：取消 Radix 默认行为后聚焦选中的启用项，没有选中的启用项时聚焦第一个启用项，并保留 `requestAnimationFrame(scrollIntoView)` 的可见性揭示。列表为空或全部禁用时不取消默认行为，仍由 Radix 聚焦容器。
- `PopoverContent` 处理不带 alt/ctrl/meta 的 `Tab` 与 `Shift+Tab`：`preventDefault()` 并关闭列表。焦点归还未由本组件接管，交给 Radix——非模态 popover 自带的 `onCloseAutoFocus` 会把焦点还给触发器，父对话框 `FocusScope` 随后正常恢复，下一次 Tab 继续按对话框顺序移动。

父对话框、共享的 popover/dialog 基元、Radix 补丁以及其他任何 `Selector` 调用方均不改动。

## Alternatives considered

- 保留 callback ref 聚焦、只拦截 Tab。这样能截断逃逸链，但对话框 `FocusScope` 仍记着已卸载的选项，Escape、选项选中、点击外部关闭这些路径依旧会丢陷阱。
- 关闭后用 `triggerRef` 手动回焦。非外部交互导致的关闭，popover 卸载时本来就会归还焦点；再 `.focus()` 一次是重复路径，还可能和 dismiss layer 抢顺序。
- 在 `packages/ui` 里加 focus guard、Tab 遍历助手或全局「陷阱」包装。逃逸是 `Selector` 浮层里缺少拦截，关闭后陷阱失效是挂载期聚焦顺序造成的；两者都不是共享基元缺 guard——它们本身行为正确。

## Consequences

在列表任一端按 Tab 都会关闭列表、把焦点还给触发器并让键盘留在对话框内。100 ms 退出动画期间紧跟的第二次 Tab/Shift+Tab 会被正在关闭的内容消费，这一次按键光标不前进；这是接受的取舍——Issue 要求焦点留在对话框内，并未要求关闭动画中的每个按键都推进一个字段。方向键、Home/End、Enter/Space、Escape 与鼠标选择行为不变；多选场景的焦点保持也不受影响，因为 `onOpenAutoFocus` 每次挂载只触发一次。去掉 Tab 处理会重新带回避逸；而把初始聚焦挪回挂载期的 ref，则是把陈旧的 `lastFocusedElementRef` 以及列表关闭后的静默失败带回来。

## Verification

- Regression — `pnpm test:renderer src/renderer/components/__tests__/Selector.focus.test.tsx`：在修复前的文件上失败（正向 Tab 落到 `[data-radix-focus-guard]`、焦点未回到触发器），修复后通过；覆盖正向 Tab、反向 Shift+Tab，以及 Escape 只关闭列表。
- Regression — `pnpm test:renderer src/renderer/components/__tests__/Selector.test.tsx`：既有 7 个用例，覆盖选项渲染、多选切换、禁用态、ArrowDown 与方向键焦点移动、重渲染后的焦点保持。
- Regression — Electron 端到端（用本分支本地构建的 app：`electron-vite build`，再 `electron . --remote-debugging-port=<port> --user-data-dir=<tmp>`，macOS）：Launchpad → Notes → `More` → `More Settings`，聚焦 `Default View` 选择器，按 ArrowDown 再连按三次 Tab，同时读取 `document.activeElement`。修复前的文件上，第一次 Tab 落到对话框外的 `span[data-radix-focus-guard]`，第三次落到遮罩后的页面控件；修复后每次按键都留在对话框内，最终停在 combobox 上。两次用的是同一个构建，只在 `origin/main` 版本与本分支版本之间替换了 `Selector.tsx`。
- Regression — 真实 Chromium 探针（Playwright、100 ms 退出动画、选择器分别位于模态对话框的首位/中间/末位）：基线在 9 次记录按键中有 4 次逃出对话框；修复后的文件 15 次记录按键全部留在对话框内。探针脚手架与原始日志放在仓库之外，因此这些数字无法从仓库重放；同一按键序列已由上面那次 Electron 实测覆盖。

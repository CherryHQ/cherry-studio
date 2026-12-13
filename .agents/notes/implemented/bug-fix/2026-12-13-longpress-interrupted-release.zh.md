# Agent Note: 被中断的长按不再打开会话菜单

Status: implemented

[English](2026-12-13-longpress-interrupted-release.md) | 中文

## Problem

话题列表里的会话行靠 500 ms 触摸长按打开上下文菜单（`useLongPressToContextMenu`）。这个长按只监听
`pointermove`、`pointerup` 和 `pointercancel`，于是任何其它打断方式都会让计时器继续跑。由此出现两个用户可见的问题。

用 Escape 取消已经激活的拖拽后，会话菜单仍会打开：`DragDropRoot.releaseRowLongPress` 合成的释放事件是一个没有
`pointerId`、也没有位移的 `pointermove`，既进不了取消分支也进不了触发分支。长按约 120 ms 时用 `Command+Shift+F`
打开全局搜索也一样：搜索弹层先拿到焦点，500 ms 时计时器照常触发，菜单打开并把焦点抢回去；松手后搜索框消失。

只修菜单还会暴露同一次手势上的第二个问题。触摸从头到尾只有一次 `pointerdown`，所以 Chromium 会在松手位置补发兼容的
`mousedown` → `mouseup` → `click`。若按住期间打开了弹层或对话框，那次陈旧的 `mousedown` 会让弹层输入框失焦，陈旧的
`click` 则命中 Dialog 遮罩（被 `DialogPrimitive.Close asChild` 包裹），把弹层关掉。

## Decision

`useLongPressToContextMenu` 把「挂起中的长按被打断」一律当作「长按已取消」：

- `keydown`（capture，任意键）、按住区域之外的 `focusin`（capture）以及窗口 `blur` 都调用 `interrupt()`：
  清计时器、丢目标、标记本次手势被中断，但继续保留指针跟踪。
- 在同一次指针的 `pointerup` 时挂一个一次性抑制器，吞掉紧随其后的兼容 `mousedown` 与 `click`。它在 click 被消费时、
  下一次 `pointerdown` 时、卸载时，或 400 ms 兜底超时后自拆。
- `pointercancel`、位移超容差以及新的 `pointerdown` 都会重置中断标记；`pointercancel` 从不挂抑制器，
  因为被取消的触摸不会产生兼容 click。
- 原有释放语义不变：未被中断的长按照常触发一次，短于延迟的按压仍然算点击。

抑制器刻意放在手势层而不是共享 dialog primitive：`pointerdown` 早于对话框挂载的 click 本就不该关掉它，而在
`packages/ui` 里强制这一点会改变 renderer 里所有对话框，包括二十多个直接点遮罩的既有测试。键盘激活的 click
（`detail === 0`）由 400 ms 兜底保护，键盘打开的对话框仍可正常关闭。

## Alternatives considered

- 只在触发分支检查 `firedRef`：没用，计时器是合法到期，手势从未被取消。
- 改成在 `keyup` 才取消：按下到松开之间菜单照样会打开，Escape 也来不及取消它本该取消的拖拽。
- 只认 Escape：Issue 的第二个场景用的是 `Command+Shift+F`，按键白名单得把所有能搬走焦点的快捷键枚举一遍。
- 拦对话框遮罩而不动手势：对这个弹层够用，但陈旧的 `mousedown` 仍会让输入框失焦，而且给所有对话框的遮罩点击
  都加了一层双事件配合。错在手势层——被打断的手势不该在任何地方合出 click。

## Consequences

触摸按住期间按键盘会取消长按，即使用户本想继续按住；这种少见的混合操作需要重按一次。抑制窗口只在松手到兼容 click
之间可能吞掉真实点击，实际是同一个 tick：兼容 click 会消费掉抑制器，因此随后用户有意的点按不受影响。

## Verification

- Regression — `src/renderer/hooks/__tests__/useLongPress.test.tsx`：被中断的按住在 500 ms 后不再派发 `contextmenu`（Escape、`Meta+Shift+F`、外部 `focusin`、窗口 `blur`）；焦点留在按住区域内部的按按照常恰好触发一次；释放抑制器吞一次 `mousedown` + `click`，并在该 click 被消费后、下一次 `pointerdown` 后、400 ms 后停止生效，且不会被 `pointercancel` 挂上。
- Regression — Electron smoke 用 CDP 触摸事件在播种出来的会话行上验证：未打断的长按仍打开会话菜单；Escape 取消的拖拽保持关闭；120 ms 时打开全局搜索后输入框在按住期间保持焦点、松手后仍可见且有焦点、可输入文字，随后一次真实点击仍能关闭弹层；同一套 smoke 在基线提交上会在 Escape 断言处失败。

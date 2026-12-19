# Agent Note: 会话行在长按菜单关闭后忽略第一次点击

Status: implemented

[English](2026-12-13-session-row-first-click-after-long-press-menu.md) | 中文

## Problem

智能体会话列表的每一行通过触控长按打开上下文菜单。该菜单关闭之后（例如用 `Escape`），对另一行的下一次独立鼠标点击没有任何效果，要再点一次才能切换会话。

`useLongPressToContextMenu` 在长按计时器触发时把 `firedRef` 置为 true，使同一次手势的释放 click 不会顺带选中该行。这个标记只有在行的包装层收到 `onClickCapture` 时才清除。报告中的手势在菜单打开后把指针水平移动了 26 px，浏览器因此完全没有在该包装层产生释放 click。标记于是一路留存到手势结束，下一次无关的鼠标点击就被 `onClickCapture` 吞掉（`stopPropagation` + `preventDefault`），仅仅用于清掉它。

## Decision

抑制窗口属于打开菜单的那次手势，而不属于随后到达的任意点击。

- `onPointerDown` 在已有的 `enabled` / `isPrimary` 门槛之后，于**新的主指针按下**开始时清除残留的 `firedRef`。它不选中行、不取消事件，也不为鼠标和笔启动长按计时器；计时器仍然只对触控生效。
- `onClickCapture` 放行 `event.detail === 0`。键盘与程序化激活（`element.click()`，`ResourceList.Item` 的 Enter/Space 就走这里）从不属于触控手势，不应被该标记检查。
- 其余行为保持不变：真实长按手势的释放 click 仍被抑制一次，`onPointerUp` 保留标记，`onPointerCancel` 仍清除标记。

## Alternatives considered

- 在 `pointerup` 或菜单关闭时清标记。两者都会重新引入该标记本来要解决的问题：菜单已经关闭之后才落下的释放 click 会选中该行。
- 追踪 `pointerId` 或引入完整的手势状态机。报告的故障完全可以用一个布尔值跨越手势留存来解释；状态机增加的是一份没有观察到任何用例需要的状态。
- 要求双击、移除长按菜单、或禁用拖拽排序。这些改变的是交互方式，而不是修复缺陷。
- 让关闭菜单的那次点击不再落到下面的行上。在 `cherry` 呈现模式下，普通右键菜单的行为完全相同——点击外部会关闭它并选中被点中的行——所以这属于产品级的行为变更，而不是 #27498 的修复。

## Consequences

拒绝窗口现在随着打开菜单的那次手势结束而结束。用户关闭菜单后再点击某一行，用这一次点击就能切换会话。同一个 hook 也支撑话题列表和资源实体栏；两者都是每行一个包装实例，因此行级标记不会跨行泄漏。长按、右键、鼠标、笔、拖拽排序与键盘激活都保持原有行为。

## Verification

- Regression — `src/renderer/hooks/__tests__/useLongPress.test.tsx`：原有的释放 click 抑制用例，加上两个新用例（长按未产生释放 click 后的首次鼠标点击；标记仍在时的键盘激活）。在改动前的 hook 上，新用例以 `expected "vi.fn()" to be called once, but got 0 times` 失败；本次改动后八条用例全部通过。`ResourceList`、`Sessions`、`SessionItem`、`CommandMenus` 套件原样通过（244 条）。
- Electron — 在构建产物上用 Playwright 复现报告的操作序列（触控长按、水平移动 26 px、无合成释放 click、`Escape`、单次鼠标点击）。改动前的 hook 在 `Escape` 之后的第一次点击处失败，`menu.presentation_mode=cherry`；本次改动后通过。`menu.presentation_mode=native` 未覆盖，因为 CDP 驱动的测试框架无法操作系统原生弹出菜单。

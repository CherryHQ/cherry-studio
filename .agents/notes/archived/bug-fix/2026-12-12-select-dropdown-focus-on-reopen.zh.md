# Agent Note: SelectDropdown 快速重开时的焦点归属

Status: implemented

[English](2026-12-12-select-dropdown-focus-on-reopen.md) | 中文

## Problem

关闭 `SelectDropdown` 列表后立刻重开，焦点会留在 trigger 上，导致第一次按方向键只是把焦点移进列表，而没有切换选中项。报告的操作序列是：在历史记录的批量移动对话框里打开目标列表，按 Space、按 Escape、按 Enter，然后再按一次 ArrowUp；选中项要按第二次方向键才移动到上一项。重开前等 500 ms 则不会出现该问题。

组件只在一处接管焦点：listbox 上的回调 ref，在节点挂载时聚焦选中项。一旦列表在 popover 关闭动画期间被关闭并重开，Radix 的两个行为就会打破这个前提。其一，`Presence` 在 100 ms 退出动画期间保持 popover 内容挂载，因此在这个窗口内重开会复用同一个 listbox 节点，只在挂载时触发的回调 ref 不会再执行。其二，`FocusScope` 在内容最终卸载时通过延迟的 `setTimeout(..., 0)` 把焦点还给 trigger，而这个回调可能落在更新的 popover 已经把焦点交给选项之后。

## Decision

`SelectDropdown` 自己同步负责其焦点迁移，popover 不再提供与之竞争的焦点路径。

listbox 的回调 ref 依赖打开状态，因此每次 popover 打开时 React 都会 detach 再 reattach，包括复用正在退出的节点的重开。列表打开期间该 ref 仍然保持稳定，所以普通重渲染不会把焦点移回选中项；它也保留了既有的 mutation observer，用于覆盖虚拟化列表在 popover 之后才挂载的行。Escape 与选择选项都会同步把焦点归还给 trigger：Escape 走 popover 的 escape 处理器，且仅当列表打开时生效；选择选项走一个共享辅助函数，在关闭之前、通知消费方之前先聚焦 trigger。popover 取消它延迟的关闭 autofocus，因此排队中的卸载定时器无法把焦点拿走。点击外部关闭时焦点留在其目的地，父对话框在组件卸载时继续掌握焦点。

## Alternatives considered

- 保留只依赖挂载的回调 ref，再加定时器或 requestAnimationFrame 重试，与报告里「修复不得加入等待」的约束相悖，而且仍然留下两条焦点路径互抢。
- 关掉退出动画能消除动画窗口，但消除不了延迟的关闭 autofocus，因此紧接着按 Enter 仍然打不到 trigger。
- 在通用关闭处理器里判断焦点当前在哪，无法区分 escape 与外部指针关闭，并且会在焦点仍在 popover 内时错误归类为外部关闭。
- 只依赖 popover 的打开时 autofocus 钩子，它只在全新挂载时运行，覆盖不到复用退出节点的重开。

## Consequences

该组件内部的焦点迁移变成同步的，这使得顺序在测试中可观测，也不再依赖动画时序。任何将来想自行移交焦点的消费方都必须在自己的选择回调里做，因为 trigger 在该回调执行之前就已经获得焦点。关闭动画保留。在退出动画期间再次按 Escape 仍会命中最外层的退出中 popover，这是 Radix 既有行为，与应用中其它 popover 一致。

## Verification

- Regression — `packages/ui/src/components/composites/select-dropdown/__tests__/select-dropdown.test.tsx` 覆盖连续三次复用节点的快速关闭再重开、与延迟关闭 autofocus 竞争的重新挂载、重渲染不跳焦的既有保证、列表有内容与空列表两种情况下 Escape 同步回焦 trigger、Enter/Space/点击选择后立即重开、以及点击外部关闭。其中四个用例在修复前的组件上失败。
- Regression — `packages/ui/src/components/primitives/__tests__/popover.test.tsx` 原样通过，确认共享 popover 原语未被改动。
- Regression — 在启用编译后 Tailwind 动画类的 Google Chrome 上，用 Playwright 在历史批量移动对话框里复现报告的操作序列：修复前组件在 Space、Escape、Enter 之后列表仍是关闭的，第一次 ArrowUp 只是把它打开；应用修复后连续三轮都把焦点落在选中项上，一次 ArrowUp 到达上一项，Escape 把焦点交还 trigger。

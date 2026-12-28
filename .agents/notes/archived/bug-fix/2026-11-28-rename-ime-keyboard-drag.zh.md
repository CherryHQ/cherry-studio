# Agent Note: 内联重命名接管输入法按键；重命名期间列表暂停拖拽

Status: implemented

[English](2026-11-28-rename-ime-keyboard-drag.md) | 中文

## Problem

使用中文输入法重命名对话或智能体会话时可能卡死列表：用 `Space` 或 `Enter` 确认输入法候选项会启动 sortable 键盘拖拽，并留下无法消除的 `DragOverlay`，指针交互被阻断，只能重新挂载窗口恢复（CherryHQ/cherry-studio#18700）。`RenameField` 在组合（composing）按键上直接返回且未 `stopPropagation`，导致 keydown 冒泡到 `@dnd-kit/react` 键盘传感器；且正在重命名的行仍保持可拖拽。

## Decision

`ResourceList.RenameField` 与 `EditNameDialog` 对重命名输入框的所有 keydown 都执行 stopPropagation，包括 `isComposing`（或旧版 `keyCode === 229`）期间。组合期间仍不提交：`Enter` 仅确认输入法候选项，`Escape` 仅关闭候选窗口；只有组合结束后的 `Enter` 提交、`Escape` 取消。

`VirtualDraggableItems` 在 `state.renamingId` 非空时，在整个列表范围内禁用条目与分组拖拽；即使有按键逃逸出输入框，也无法在重命名期间启动键盘拖拽。提交或取消重命名后拖拽恢复。

## Alternatives considered

- 仅依赖输入框的 `stopPropagation`：未来任何嵌套输入或遗漏的按键路径只需一次冒泡就会复现同样的卡死浮层。
- 为新的 `@dnd-kit/react` 技术栈重新注册 dnd-kit activator 节点（如 #19344 对 `@dnd-kit/core` 所做的）：改动面更大，而中央拖拽守卫已提供同等保证，故未采用。
- 在拖拽启动后再取消卡死的浮层：只治标，未阻止非法拖拽本身。

## Consequences

任一行处于重命名状态时，该列表不启动键盘与指针拖拽，其他交互不变。组合中的 `Space`/`Enter` 既不会提交拼音原文，也不会到达 listbox 或传感器处理器。

## Verification

- Regression — `src/renderer/components/chat/resourceList/base/__tests__/ResourceList.test.tsx`：`RenameField` 中组合态的 `Space`/`Enter`/`Escape` 既不提交也不冒泡到父级 `onKeyDown`；新增用例在重命名前可正常拖拽，重命名期间重命名行与相邻行均拒绝 `startRowDrag`，`Escape` 后拖拽恢复。
- Regression — `src/renderer/components/VirtualList/__tests__/GroupedSortableVirtualList.keyboard.test.tsx`：嵌套输入框中的组合按键不会启动拖拽。

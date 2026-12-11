# Agent Note: 限制会话输入框的自动高度

Status: implemented

[English](2026-12-02-composer-auto-height-cap.md) | 中文

## 问题

PR #21595 移除了输入框的自动高度上限。长草稿因此可能占满可用会话区域，遮住用户正在参考的回复。2026 年 12 月 2 日针对 Issue #26238 的产品决策 `cd128c8aa0f` 恢复相对高度上限，溢出内容在输入框内滚动。

## 决策

通过 `useComposerContext() !== null` 判断输入框是否位于 `ConversationComposerSlot` 内。槽内编辑框的自动高度上限为 `Math.max(minHeight, Math.floor(stageHeight * 0.5 - chromeHeight))`。短草稿保持紧凑，内容超出上限后在编辑框内滚动。

手动调整和展开使用完整可用高度。收起与还原的动画都以自动上限内的内容高度为目标。手动设定高度后的粘贴行为继续遵循[手动高度决策](../bug-fix/2026-11-09-composer-manual-height.md)。

## 考虑过的替代方案

- 统一调低各模式的 `maxHeight`。这会限制手动调整范围，并减少展开后可用的空间。
- 透传 `embedded` 属性或检查 `[data-composer-stage]`。会话槽的上下文已经表明输入框归属。按舞台判断会纳入绘画页，并漏掉没有舞台的划词智能体会话。
- 添加高度设置。按区域计算默认上限即可解决本问题，无需新增偏好。

## 后果

当周围控件与编辑框最小高度之和超过半个舞台时，优先保证编辑框的最小高度。绘画页和划词智能体的初始输入条位于会话槽外，继续以完整可用高度为上限。

## 验证

- AC1 — `useComposerEditorFrameSizing.test.tsx` 检查包含控件的会话舞台上限。`composerManualHeight.test.ts` 检查长文粘贴后继续输入时框高停在上限、先前回复可见。Electron 运行结果为 **2 passed (3.1m)**（退出码 0）。
- AC2 — `useComposerEditorFrameSizing.test.tsx` 检查缩窗以及最小高度兜底。`composerManualHeight.test.ts` 测量主窗缩小后的上限并检查回复可见性。Electron 运行结果为 **2 passed (3.1m)**（退出码 0）。
- AC3 — `composerManualHeight.test.ts` 测量普通对话空草稿和 Work 短提示词的紧凑高度。Electron 运行结果为 **2 passed (3.1m)**（退出码 0）。
- AC4 — `useComposerEditorFrameSizing.test.tsx` 和 `ComposerSurface.test.tsx` 检查粘贴时保留手动高度及高度切换。`composerManualHeight.test.ts` 检查上限以下的拖拽、粘贴、输入、展开和还原。Electron 运行结果为 **2 passed (3.1m)**（退出码 0）。
- AC5 — `useComposerEditorFrameSizing.test.tsx` 检查会话槽内的作用范围和槽外豁免。`composerManualHeight.test.ts` 覆盖普通对话和 Work，并通过 Work 智能体接收流式回复。Electron 运行结果为 **2 passed (3.1m)**（退出码 0）。
- AC6 — `composerManualHeight.test.ts` 的两个用例都检查追加输入后高度保持稳定、视口存在溢出以及滚轮改变框内滚动位置。Electron 运行（`pnpm test:e2e tests/e2e/smoke/composerManualHeight.test.ts`）结果为 **2 passed (3.1m)**（退出码 0），用例为 `manual composer height survives paste and typing while auto sizing still grows`（2.1m）和 `Work composer caps a long draft and keeps the assistant reply visible`（59.8s）。`pnpm test:renderer src/renderer/components/composer/__tests__/useComposerEditorFrameSizing.test.tsx` 的结果为 **11 passed**。`pnpm typecheck` 和 `pnpm build` 的退出码均为 0。

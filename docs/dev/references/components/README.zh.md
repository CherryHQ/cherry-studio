---
description: 共享渲染进程组件参考入口，涵盖代码块渲染、代码执行、图像预览与 data-ui 语义选择器契约
sources:
  - src/renderer/components/CodeBlockView
  - src/renderer/components/Preview
  - scripts/uiContract
---

# 组件参考

[English](README.md) | 中文

本文是共享渲染进程组件参考文档的入口，涵盖代码块工作台及其 Python 执行路径、图表预览组件族，以及贯穿应用自有 DOM 的 `data-ui` 语义选择器契约。

## 不变量

- `INV-COMPONENTS-01` — 所有文档中声明的受维护 `data-ui` 语义锚点必须在当前源码中保持定义，且 `UiDataSlot` 保持与 Radix `Slot` 一致的属性合并和子元素优先事件处理器组合语义。（执行保障：`scripts/uiContract/__tests__/maintainedAnchors.test.ts`、`scripts/uiContract/__tests__/uiDataSlot.test.ts`）
- `INV-COMPONENTS-02` — `CodeBlockView` 在流式更新期间保持同一只读查看器实例挂载，仅在显式编辑意图下打开代码编辑器，并在编辑器渲染失败时回退到只读查看器。（执行保障：`src/renderer/components/CodeBlockView/__tests__/CodeBlockView.test.tsx`）
- `INV-COMPONENTS-03` — 经由 `useDebouncedRender` 执行的共享图表预览渲染在防抖结束后仅渲染最新内容，取消被覆盖的待执行渲染，并在重试成功后清除错误状态。（执行保障：`src/renderer/components/Preview/__tests__/useDebouncedRender.test.ts`）

| 文档 | 覆盖内容 |
|---|---|
| [代码块渲染](./code-block-view.md) | `CodeBlock` 如何对 Markdown 内容分类以及 `CodeBlockView` 如何在不同流式状态下渲染围栏代码工作台 |
| [代码执行](./code-execution.md) | 通过 Web Worker 中的 Pyodide 实现浏览器内 Python 执行：UI、服务与 Worker 分层 |
| [图像预览组件](./image-preview.md) | 共享 Mermaid / PlantUML / SVG / Graphviz 预览组件、工具栏与 `useDebouncedRender` Hook |
| [UI 语义契约](./ui-semantic-contract.md) | 面向主题、测试与自动化的 `data-ui` 选择器契约及其构建期生成管道 |

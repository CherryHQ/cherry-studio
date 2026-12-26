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

## 所有权与防腐层（Ownership & ACL）

- **代码块工作台**（`src/renderer/components/CodeBlockView/`、`src/renderer/components/chat/messages/markdown/`）：`CodeBlock` 负责对行内代码、文件路径、HTML 产物与围栏代码分类；`CodeBlockView` 拥有 `CodeViewer`、懒加载 `CodeEditor` 与特殊语言预览模式。HTML 产物在 `CodeBlockView` 之外保持独立的预览、安全与授权管线。
- **浏览器内 Python 执行**（`src/renderer/services/PyodideService.ts`、`src/renderer/workers/pyodide.worker.ts`）：在 `chat.code.execution.enabled` 为真时通过共享 Web Worker 执行 `python` 围栏代码块，超时由 `chat.code.execution.timeout_minutes` 控制。该层仅将计算与 React 主线程隔离，并非针对不可信代码的安全沙箱。
- **图表预览边界**（`src/renderer/components/Preview/`、`MermaidRenderService.ts`、`PlantUmlRenderService.ts`）：按需懒加载 Mermaid、PlantUML、SVG 与 Graphviz 预览，统一经由 `useDebouncedRender`、`ImagePreviewLayout` 与 `renderSvgInShadowHost`（DOMPurify 净化 + 开放 Shadow DOM 样式隔离）输出。
- **UI 语义契约**（`scripts/uiContract/`、`packages/ui/docs/variable-catalog.md`）：构建期 Oxc/Vite 插件从显式 `data-ui` / `data-slot` 规范化生成空格分隔的 `data-ui` 令牌（语义角色与 `part:*`）；`ui.custom_css` 为各常规渲染窗口注入无层叠包裹的自定义样式。

## 不变量

- `INV-COMPONENTS-01` — 所有文档中声明的受维护 `data-ui` 语义锚点必须在当前源码中保持定义，且 `UiDataSlot` 保持与 Radix `Slot` 一致的属性合并和子元素优先事件处理器组合语义。（执行保障：`scripts/uiContract/__tests__/maintainedAnchors.test.ts`、`scripts/uiContract/__tests__/uiDataSlot.test.ts`）
- `INV-COMPONENTS-02` — `CodeBlockView` 在流式更新期间保持同一只读查看器实例挂载，仅在显式编辑意图下打开代码编辑器，并在编辑器渲染失败时回退到只读查看器。（执行保障：`src/renderer/components/CodeBlockView/__tests__/CodeBlockView.test.tsx`）
- `INV-COMPONENTS-03` — 经由 `useDebouncedRender` 执行的共享图表预览渲染在防抖结束后仅渲染最新内容，取消被覆盖的待执行渲染，并在重试成功后清除错误状态。（执行保障：`src/renderer/components/Preview/__tests__/useDebouncedRender.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **禁止在图表或 SVG 预览中直接使用 `innerHTML`**：所有预览输出必须经过 `renderSvgInShadowHost`，以保持 DOMPurify 内容安全边界与 Shadow DOM 样式隔离。
- **禁止在流式更新时重建 Markdown 渲染器**：聊天 Markdown 渲染器映射必须定义在模块作用域，并在流式状态切换期间保持同一 `CodeViewer` 挂载；不要将 HTML 产物塞入 `CodeBlockView`。
- **禁止对 `data-ui` 做子串匹配或依赖脆弱选择器**：须使用 `[data-ui~='...']` 令牌匹配（绝不使用子串匹配），自定义 CSS 避免使用 `!important`，且不要将兼容性契约绑定到推断角色、内部类名或已退役的 `code.provider-card` 选择器。
- **禁止将 Pyodide 视作安全沙箱或默认启用执行**：`chat.code.execution.enabled` 必须保持显式开启；请求超时仅拒绝对应 resolver，不会中断 Worker 中已在运行的 Python 代码。

## 文档地图

| 文档 | 覆盖内容 |
|---|---|
| [代码块渲染](./code-block-view.md) | `CodeBlock` 如何对 Markdown 内容分类以及 `CodeBlockView` 如何在不同流式状态下渲染围栏代码工作台 |
| [代码执行](./code-execution.md) | 通过 Web Worker 中的 Pyodide 实现浏览器内 Python 执行：UI、服务与 Worker 分层 |
| [图像预览组件](./image-preview.md) | 共享 Mermaid / PlantUML / SVG / Graphviz 预览组件、工具栏与 `useDebouncedRender` Hook |
| [UI 语义契约](./ui-semantic-contract.md) | 面向主题、测试与自动化的 `data-ui` 选择器契约及其构建期生成管道 |

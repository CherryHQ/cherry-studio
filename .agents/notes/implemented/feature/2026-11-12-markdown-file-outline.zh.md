# Agent Note: Markdown 文件预览大纲

Status: implemented

[English](2026-11-12-markdown-file-outline.md) | 中文

## 问题

Issue #22705 请求为从代理工作区打开的 Markdown 文档提供标题导航。现有 PR 没有实现。当前 main 已在 `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx` 管理 Markdown 文件渲染，因此大纲应属于该预览，而非新建平行文档渲染器或会话大纲。

## 决策

- 为渲染后的 Markdown 文件预览添加可折叠大纲，包括代理从工作区打开的文件。手动打开复用同一预览，不增加代理专用解析器。
- 按文档顺序缩进显示 H1-H3。ID 和标签来自实际 Markdown 渲染流程；重复标题拥有稳定且不同的目标，围栏代码不能产生标题。
- 点击或键盘激活条目时，将所属预览视口滚动到对应标题。滚动更新当前条目。明确焦点行为，仅打开或关闭大纲不能改变阅读位置。
- 窄面板默认折叠；提供可访问的大纲开关和本地化空状态。不占用可编辑源码面板，也不改变文件内容。源码和编辑模式保留现有控件。
- 文件或内容变更时重建条目，切换或卸载时断开观察器；锚点按预览实例隔离，避免同一文件的两个预览互相跳转。

## 已考虑的替代方案

- 浮动跳转菜单：更省空间，但隐藏文档结构；若面板宽度验收失败，可作为后续替代。
- 原样复用 PDF 大纲组件：其 PDF 页码导航不能提供 Markdown 锚点；仅在所有权明确时共享展示层。
- 在共享预览包新增 Markdown 插件：与渲染器现有 Markdown 预览和文件导航生命周期重复。

## 验证

- AC1 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx` 和 `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` 从渲染后的 Markdown 输出提取 H1–H3 条目，排除代码围栏和非标题语法。
- AC2 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx` 和 `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` 按预览实例隔离标题锚点，并正确处理重复、Unicode 与带格式标题。
- AC3 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx`、`src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreviewToolbar.tsx` 和 `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` 验证视口滚动、不抢占焦点的当前标题跟踪及开关大纲时保留阅读位置。
- AC4 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx` 和 `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` 在内容变化时重建条目、在切换/卸载时断开观察器，并保持源码/编辑模式不变。
- AC5 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx`、`src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreviewToolbar.tsx` 和 `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` 实现窄面板默认折叠、无障碍大纲控件及受标题数量约束的观察逻辑。

## 后果

- 独立解析标题文本可能与渲染器 ID 不一致。导航必须以渲染器的实际标题输出为源。
- 观察器或全局 ID 可能跨预览实例；必须明确视口所有权及清理。
- 面板位置和共享预览范围均是提议中的决策。未声称实现或批准；实现等待针对当前 Spec 提交的明确人工批准。

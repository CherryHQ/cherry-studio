# Agent Note：CodeMirror 编辑器只高亮选中的文字

Status: implemented

[English](2027-01-02-code-editor-text-selection.md) | 中文

## 问题

CodeMirror 自带的 `drawSelection` 会把多行选区经过的每个视觉行铺满到行尾。`PromptEditorField` 又给首两个渲染行设置了 `padding-right: 4rem`，让文字避开右上角按钮；而 `drawSelection` 只读取第一个 `.cm-line` 的 padding 计算所有整行选区矩形的右边界。因此提示词编辑器全选后，高亮会在离右边界 4rem 处停止，而最右侧被选中的文字虽然仍在选区中却没有底色。其他 CodeMirror 编辑器也有整行铺满的选区风格，而应用其他区域使用的是文字级选区。

## 决策

在 `CodeEditor` 中用自研选区层替换内置 `drawSelection`，只高亮被选中的字符。该层把选区裁剪到 `visibleRanges`，将折行范围切分为视觉行，通过行的 `bidiSpans` 计算水平边界，并按 `lineBlockAt` 的行盒对齐每行垂直范围。相邻水平片段会合并，避免半透明主题色叠加。自研光标层与隐藏原生选区主题保留多光标、矩形选择、光标闪烁、caret 可见性与现有 `.cm-selectionBackground` / `.cm-cursor` 主题样式。`CodeEditor` 在调用方 options 之后强制 `drawSelection: false`，`PromptEditorField` 保留用于避让按钮的 padding 规则。

## 考虑过的替代方案

- 直接关闭 `drawSelection` 使用浏览器原生选区：最简单，但浏览器原生选区只绘制主选区，会失去额外光标和矩形选择的可见性。
- 保留内置层，把避让改到 `.cm-content` padding 或把按钮移出文本列：能消除截断但保留异常的整行铺满风格，且全局行为不变。
- 打补丁修改 `@codemirror/view` 或在每个调用方自写选区层：改依赖会影响所有 CodeMirror 用法且升级脆弱；每处自写会重复几何逻辑。
- 完整复制 `drawSelection` 实现：比所需更重，且其开放端延伸到行尾正是本次要移除的行为。

## 影响

所有 `CodeEditor` 界面（提示词编辑器、代码块编辑视图、MCP/CLI 配置编辑器、自定义 CSS、笔记源码）在 LTR 与 RTL 文本、折行选择下都只高亮选中字符，同时保留多光标与矩形选择。换行符和空行不会绘制整块底色；行尾空格和折叠占位符会被高亮。选区垂直范围现在覆盖完整行盒而不是字形高度，并依赖 `lineBlockAt` 与设备像素取整。`nativeSelectionHidden` 未由 CodeMirror 导出，因此折行边界的 caret association 保留默认的 DOM selection 校正；光标本身仍由自绘层渲染。`PromptEditorField` 的 `.cm-line:nth-child(-n+2)` 规则仍然命中的是当前渲染的首两行而非固定文档前两行，这是另一个独立的按钮避让问题。

## 验证

- Regression — `packages/ui/src/components/composites/code-editor/__tests__/selection-layer.test.ts` 覆盖可见范围裁剪、软换行边界处的折行切分、空行/仅换行跳过、行尾空格、双向文本方向边界与片段合并。
- Regression — `packages/ui/src/components/composites/code-editor/__tests__/code-editor-selection.test.tsx` 验证即使传入 `drawSelection: true` 也只有一个选区层/光标层，并且多选区仍可编辑。
- Regression — 隔离 dev 实例验证提示词编辑器全选前后对比（基线右边界 1115px，文字级高亮达到 1175px；RTL 按字符矩形测量覆盖 507–751.9px）、部分拖选、Cmd+点击副光标、Option 拖拽矩形选择、中文 IME 组合输入、300 行文档的视口裁剪/滚动，以及暗色主题下自定义 CSS 编辑器的 gutter 与折叠。
- Regression — `pnpm exec tsc --noEmit -p packages/ui/tsconfig.json`、`pnpm exec tsrs --noEmit --fast -p tsconfig.web.json --composite false`、`oxfmt`、`oxlint` 以及受影响的 `code-editor` / `PromptEditorField` Vitest 文件均通过。

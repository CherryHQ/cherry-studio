# Agent Note: 复用流式 Markdown 块内的稳定内容

Status: implemented

[English](2026-12-20-streaming-markdown-blocks.md) | 中文

## Problem

追加一行或几个字时，即使浏览器保留了原节点，渲染器仍可能重新解析和清理整张表格或整个段落，并重新创建元素。未完成的块公式会在 KaTeX 排版和报错之间切换。始终使用自定义分块器也会禁用 Streamdown 对未完成语法的增量修复。

## Decision

仅在源码含方括号公式起始标记时使用专用分块器。生成期间用已有的数学插件显示公式中有效的前缀，结束后恢复正常报错。

规则的竖线表格沿用同一套 Markdown 处理流程，分批解析。每批带上表头以保留列对齐，页面只挂载一份表头和表体，复制时使用完整块源码。对于单行长段落，符合条件的纯文本可以直接追加在同一段落中。两项优化均根据当前源码计算，允许模型修正前文。

## Alternatives considered

- 先显示纯文本再替换成 Markdown 树，会移动文字、控件和选区。
- 仅复用已渲染的行，每次追加仍需解析和清理所有单元格。
- 在任意标点处分割 Markdown，可能改变链接、代码或强调的边界。

## Consequences

正在增长的表格批次仍有少量重复计算。存在歧义的表格和复杂段落尾部保留完整解析。渲染器仍需承担分块和布局成本。公式可能等到下一个有效项到达后才更新。行内分隔符保持原有解释，包括货币写法。

## Verification

- Regression — `AppMarkdown.test.tsx` 覆盖未完成公式、最终错误、文本修正、Unicode 和链接复用。
- Regression — `MarkdownTable.test.tsx` 覆盖前文行修正、链接复用、列对齐、转义竖线、完整复制和导出，以及结束时的行身份。
- Regression — 在 Electron 中使用同一份 DeepSeek Flash 输出回放两种文字显示预设。另用持续增长的测试块测量追加内容的成本。

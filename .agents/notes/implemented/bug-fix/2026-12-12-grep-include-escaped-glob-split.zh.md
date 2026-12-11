# Agent Note: 处理 grep include 切分时的转义字符

Status: implemented

[English](2026-12-12-grep-include-escaped-glob-split.md) | 中文

## 问题

grep 的 `include` 是以逗号分隔的 glob 列表。`splitIncludePatterns()` 原先只跟踪花括号深度和字符类，忽略反斜杠。它把转义后的 `\{` 和 `\[` 当成结构起点，跳过随后的分隔逗号，把整个列表作为一个 `--glob` 参数传入。有效的搜索请求因此返回 `No matches found`。

#27282 中，`literal\{.ts, *.md` 拆成两个 `--glob` 参数后命中 `literal{.ts` 和 `match.md`，`literal\[.ts, *.md` 拆开后命中 `literal[.ts` 和 `match.md`。任一列表作为单条 glob 传入时均无命中。

## 决策

在字符类之外遇到反斜杠时，切分逻辑跳过对下一个字符的结构判定。传给 ripgrep 的每条 glob 保留原有转义。字符类内的反斜杠仍按字面处理。仓库固定使用 ripgrep 14.1.1，其 `--glob` 调用链（`OverrideBuilder::add()` → `GitignoreBuilder::add_line()`）无条件设置 `backslash_escape(true)`，因此所有平台使用同一切分规则。

## 考虑过的替代方案

- 用 `process.platform !== 'win32'` 限定修复范围。ripgrep 在 Windows 上也使用相同的转义规则，这样会让 Windows 用户继续漏搜。
- 按每个逗号切分。这会丢掉 #27059 已建立的花括号组和字符类语义。
- 引入第三方 glob 拆分库。处理这条切分规则无需新增依赖。

## 影响

字符类之外被转义的字符不参与结构判定。末尾孤立的 `\` 原样传给 ripgrep，由它报告错误。不含反斜杠的输入沿用既有的花括号组、嵌套组、字符类和空片段处理规则。

## 验证

- Regression — `pnpm test:main src/main/ai/mcp/servers/filesystem/__tests__/grep.test.ts` 的 22 条测试全部通过，包含真实 ripgrep 用例。新增用例覆盖 `literal\{.ts, *.md`、`literal\[.ts, *.md`、`a\,b.ts, *.md`、`[a\], *.md`，以及花括号和方括号输入在真实 ripgrep 下各自的命中集合。原有 17 条测试的断言保持不变。

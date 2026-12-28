# Agent Note: 通过命令解析器检查 user-data SQLite 的 shell 访问

Status: implemented

[English](2026-12-07-user-data-sqlite-guard-command-parser.md) | 中文

## 问题

`userDataSqliteGuard` 会拦截 Claude Code 和 Pi 中提到 Cherry Studio 自身 SQLite 文件的 shell 命令。它比[结构化命令策略](../architecture/2026-11-13-command-approval-policy.md)更早出现。该策略引入共享语法树解析器后，这个守卫仍保留着自己的手写分词器。结果每条 Bash 和 PowerShell 命令都要解析两次，而且守卫那一套对两种方言都按简化的 Bash 规则解码。

只要私有解码与 shell 不一致，守卫检查的就是 shell 根本不会打开的路径。解错的路径要么丢了 SQLite 后缀，要么被解析到 user data 之外，于是分类结果为 safe，命令被放行：

- PowerShell 的反引号转义（`` cherrystudio.sq`lite ``）和双写单引号（`'O''Brien'`）会多留或少掉 PowerShell 本身不会多留或少掉的字符。
- Bash 的 ANSI-C 引号（`$'…\x6cite'`）既不识别也不解码。
- 嵌套 shell（`bash -c 'sqlite3 …'`）被当成一个词，按工作目录解析成相对路径。

架构决策早已要求不能用 Bash 解析 PowerShell 文本，这个守卫是最后一个仍这样做的 shell 检查方。

## 决策

守卫的 shell 分支改为调用命令策略模块的 `resolveInvocationCommands(command, dialect)`。方言由工具绑定决定：`Bash` 和 `bash` 用 Bash，`PowerShell` 和 `powershell` 用 PowerShell。私有分词器及其导出的 `tokenizeShellCommand` 已删除。

候选路径来自解析结果：各命令的词和环境变量赋值、重定向目标，以及 heredoc 正文（按空白切分，再加上引号字面量）。嵌套的 `bash -c`、`powershell -Command`、`eval` 和命令替换中的代码由共享解析器展开。若命令解析后的可执行文件是内置的 Python、Node.js 或 Bun 解释器，其参数中的引号字面量也会作为候选。路径分类（`classifyPath`）、home 与 `file:` URI 处理、受保护文件规则均保持不变。

解析器不会解码含展开的词。对这类词，守卫检查去掉引号后的原文，因此字面的 `$HOME` 和 `${HOME}` 前缀仍能解析。解析器加载失败时直接拒绝；命令策略在同一失败下本来就会 fail closed。若因输入长度限制或语法错误导致分析不完整，守卫仍会对原始命令做一次字面扫描，扫描对象是引号字符串和按分隔符切出的词，这样解析器丢掉的输入仍在守卫的检查范围内。

共享解析器现在会解码环境变量赋值的值（`DB="/a b"` 得到 `DB=/a b`）。现有调用方只读原文，不受影响。

## 备选方案

- 给私有分词器补上 PowerShell、ANSI-C 引号和嵌套 shell：等于重写共享解析器已覆盖的语法，还要维护两套解析器的一致性。[内置删除守卫](2026-11-05-builtin-delete-guard-command-parsing.md)已因同样理由否决过这种分裂。
- 凡提到 SQLite 后缀的命令一律拒绝：实现简单，但会拦下普通工作区数据库，而守卫文档明确保证 user data 之外的正常 SQLite 用法可用。
- 在解析器之外保留旧分词器作为兜底：这会让有偏差的解码继续存在，而不完整分析时的字面扫描已覆盖解析器丢掉的输入。

## 影响

- Bash 和 PowerShell 命令按 shell 实际执行的方式解码。在 Bash 中未转义的 Windows 路径，按 Bash 实际传入的值检查，而不是按字面写法检查。
- 未加引号的 heredoc 行按空白切分参数。含空格的路径必须加引号才会被检查，这与 sqlite3 的 `.open` 要求一致。
- 除字面 `$HOME` 外的变量、glob、`cd`、拼接出来的解释器路径以及脚本文件内容，仍不在守卫范围内。它依旧是工具调用策略，不是沙箱。
- `resolveInvocationCommands` 额外返回 `heredocs`，命令策略的 barrel 导出了 `CommandWord`。

## 验证

- Regression — `pnpm exec vitest run src/main/ai/toolApproval/__tests__/userDataSqliteGuard.test.ts`（60 个测试）：PowerShell 反引号转义、Bash `$'…'` 引号和 `bash -c` 会被拒绝；重定向目标、赋值、heredoc 输入和超长输入会被拒绝；两组新用例在旧分词器上均失败。
- Regression — `pnpm exec vitest run src/main/ai/toolApproval/commandPolicy/__tests__/commandParser.test.ts`：带引号的赋值值解码为 shell 实际值，含展开的值保持不解码。
- Regression — 命令策略、`piApprovalFacts`、`guardRules`、`settingsBuilder` 与 `assistantCommandSafety` 测试（10 个文件，804 个测试）在共享解析器改动后全部通过。

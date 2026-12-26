# Agent Note: 依赖安装与 mise 守卫只匹配实际执行的命令

Status: implemented

[English](2026-12-07-dependency-guard-command-parser.md) | 中文

## 问题

`dependencyGuard.ts` 有两个检测器。`detectGlobalInstall` 让全局或共享的包安装在 Full Access 之外需要审批。`detectMiseMutation` 在所有权限模式下拦截对 Cherry 托管 mise 状态的直接修改。两者都先按 `&&`、`||`、`;`、`|` 和换行切分原始命令，再对每段文本跑正则，因此「文本」等于「执行」：

- `git commit -m "docs: explain mise use for tools"` 和 `grep -rn "mise install" docs` 在所有模式下都会被拒绝。
- `echo "run npm i -g pnpm first"`、写入含 `brew install jq` 的 README 的 heredoc、`rg "cargo install"` 都需要安装审批。

这种文本模型还会漏掉真正的安装：`npm install --location=global`、带引号的 `"-g"`，以及 `pip3.12 install --user`。

## 决策

两个检测器都接收 shell 方言，并基于命令策略模块的 `resolveInvocationCommands` 报告的实际执行命令进行匹配。每条规则读取解析后的可执行文件、子命令和规范化后的选项。`sudo`、`env`、`timeout` 等包装会被展开，`-gD` 这类组合短选项会被拆开，嵌套的 `bash -c` 和交给 shell 的 heredoc 会被分析；带引号的参数、注释以及写入文件的 heredoc 都不是执行的命令。

规则集合和对用户可见的原因文字保持不变。检测范围现在还覆盖 npm 的 `--location=global`、带版本号的 `pip` 可执行文件、`python -m pip`、`apt-get -y install` 和 `cargo +toolchain install`。Claude Code 的 guard 表按各 shell 工具自身的方言传参；Pi Durable 对 PowerShell 工具传 `powershell`，其余传 `bash`。Claude Code 的权限回调保留只检查 Bash 的判断，因为 guard 表已经拦截了 PowerShell 的安装。

解析器无法加载时，两个检测器都不报告结果。此时命令策略会拒绝所有调用，因此不会有安装或 mise 修改在未被检测的情况下执行。

## 备选方案

- 收紧正则：引号文本、heredoc 和注释没有可用正则描述的边界。[内置删除守卫](2026-11-05-builtin-delete-guard-command-parsing.md)已因同样的误判否决过这种做法。
- 把两个检测器写成 `command-policy.json` 规则：策略的 `ask` 只在 `auto` 模式生效，而安装审批在 Full Access 以外的所有模式都生效，mise 修改则在所有模式下都被拒绝。[命令审批策略](../architecture/2026-11-13-command-approval-policy.md)因此把它们保留为独立守卫。
- 分析不完整时退回文本匹配：会把误拒带回来。这两个守卫仍是尽力而为、不防恶意对抗。

## 影响

- 两个检测器都变为异步，调用方需要 await。
- 藏在脚本文件、别名或拼接出来的可执行文件里的修改仍检测不到；无法解析的命令由命令策略单独处理。
- 对未知可执行文件，子命令之前的选项（例如 `mise -C dir use`）会被当作位置参数，这与之前基于相邻关系的正则一致。

## 验证

- Regression — `pnpm exec vitest run src/main/ai/toolApproval/__tests__/dependencyGuard.test.ts`（95 个测试）：原有检测矩阵保持不变；commit 信息、`grep`、`echo`、`rg` 和写文件的 heredoc 被忽略；`--location=global`、带引号的 `-g`、`-gD`、`pip3.12`、`python3 -m pip`、`apt-get -y`、`cargo +nightly`、`bash -c` 和交给 shell 的 heredoc 会被检测到；PowerShell 使用自己的语法解析。
- Regression — 对旧实现的探针复现了「问题」中列出的每一个误判和漏判。
- Regression — `guardRules`、`settingsBuilder`、`piApprovalFacts`、`PiDurableRuntimeConnection.native`、`DurableBackend.retired` 与 `policyEvaluator` 测试全部通过（7 个文件，835 个测试）。

# Agent Note: 提示文件系统 MCP grep 跳过的超限文件

Status: implemented

[English](2026-12-08-filesystem-grep-oversize-skip-notice.md) | 中文

## Problem

[为文件系统 MCP grep 限定执行范围的改动](2026-12-07-filesystem-grep-bounded-ripgrep.md)（#26683）通过 `--max-filesize` 加入了 50 MiB 的上限。遍历目录时，ripgrep 会跳过超限文件，既没有对应文件的 JSON 记录，也没有 stderr 输出，即使去掉 `--no-messages` 也是如此。没有匹配时，ripgrep 以退出码 1 结束，工具只返回 `No matches found`（#26757）。显式传入同一文件的路径则会绕过此上限，仍能找到匹配。

## Decision

目录 grep 添加 `--debug`，并通过 `streamRipgrep` 的可选 `onStderrLine` 钩子解析 `rg: DEBUG|ignore::walk|…: ignoring <path>: <N> bytes`。该钩子从错误消息中滤除调试输出。grep 返回结果时，如果观察到因大小超限而跳过的文件，就在已有的截断、超时或部分结果提示之后追加一条提示。提示给出观察到的跳过数量，以及最多五条经过 `validatePath` 检查的示例路径。计数只涵盖在原有停止条件生效前观察到的跳过项。

显式文件路径 grep 和 `glob.ts` 继续沿用不带钩子的流式处理。搜索保留 50 MiB 的大小上限、30 秒超时、100 条匹配的上限、`--` 分隔符和现有的 `validatePath` 检查。

## Alternatives considered

- 在工具描述中加入固定说明可以解释上限，但调用方仍无法判断本次搜索是否实际跳过了文件。
- 额外执行一遍 `rg --files`，再做有界的 `fs.stat`，在 macOS APFS 上搜索本仓库时每次约增加 56–153 毫秒（批量并发与串行）。这些元数据调用预计在 NTFS 上开销更大。这一轮处理还需要单独限制耗时或文件数。
- 分别用带上限和不带上限的 `rg --files` 比较文件数，连同搜索共需启动三个 ripgrep 进程。两次列举之间的文件变化可能导致误报。
- 用 Node 的 `readdir`/`stat` 遍历无法遵循 ripgrep 的 `.gitignore` 和 glob 语义。探测时误计入了本仓库中被 Git 忽略的 99 MiB `mise` 二进制文件。
- 提高或移除上限会违反有界执行约束。
- 为保持简单，放弃了读取跳过文件的内容来判断类型，以及要求单独的验证流程。读取文件内容会给仅按大小跳过的操作增加工作。此次改动仅涉及 MCP 工具返回的文本，运行 Electron 实时聊天验证还需要外部测试工具和界面自动化。

## Consequences

提示与匹配来自同一次遍历，遵循相同的忽略、glob 和符号链接规则。计数包含因大小超限而跳过的二进制文件，提示建议通过路径重试被跳过的文本文件。本地探测在本仓库测得约 4 毫秒额外耗时和 206 KiB 调试输出。

接受的代价是依赖 ripgrep 未公开记录的 `--debug` 日志格式。探测在随包分发的 14.1.1 和 Homebrew 的 15.2.0 上确认了这条日志。生产环境优先解析 `mise` shim，其次才使用随包分发的二进制。如果实际选中的版本更改这一行的格式，零匹配的搜索可能悄悄退回到仅返回 `No matches found` 的旧行为。真实二进制集成测试能发现其所用二进制上的这类回归。

## Verification

- AC1 — `grep.test.ts` 中的 `grep MCP real ripgrep integration` 使用一个 52,428,801 字节的文本文件测试已注册的 MCP 工具。两次目录调用都提示文件被跳过、结果可能不完整，按绝对文件路径调用则匹配到第 1 行。
- Regression — `pnpm exec vitest run --project main --reporter=verbose "$fsdir/__tests__/grep.test.ts" "$fsdir/__tests__/streamRipgrep.test.ts" "$fsdir/__tests__/filesystem.test.ts"` 共三个文件、75 项测试通过（`fsdir` 为 `src/main/ai/mcp/servers/filesystem`）。测试覆盖示例路径校验、提示顺序、stderr 分行和缓冲上限，以及文件系统工具的现有行为。
- Regression — `pnpm exec vitest run --project main --reporter=verbose -t "grep MCP real ripgrep integration" "$fsdir/__tests__/grep.test.ts"` 使用 `resources/binaries/darwin-arm64/rg`（`ripgrep 14.1.1 (rev 4649aa9700)`），六项集成测试全部通过。这组测试可发现调试日志格式变化，以及恰好达到上限、小文件有匹配、涉及忽略与包含规则或符号链接、搜索模式或 glob 无效时的回归。
- Regression — `pnpm typecheck:node`、`pnpm exec oxlint --deny-warnings` 和 `pnpm exec oxfmt --check` 通过了类型、lint 和改动文件的格式检查。

验证在 macOS arm64 上执行。通过运行已注册的 MCP 工具取得运行时证据，替代 Electron 实时聊天验证。本次验证范围不包含 Windows 和 Linux 原生运行。

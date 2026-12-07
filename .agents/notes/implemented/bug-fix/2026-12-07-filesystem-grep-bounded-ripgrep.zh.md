# Agent Note: 将文件系统 MCP grep 限定为有界的 ripgrep 搜索

Status: implemented

[English](2026-12-07-filesystem-grep-bounded-ripgrep.md) | 中文

## Problem

内置文件系统 MCP 的 `grep` 工具只接受退出码为 0 和 1 的 ripgrep 结果。只要任一路径出错，ripgrep 就会以 2 退出，即使已经输出了有效匹配。因此一个不可读的目录就会让结果被丢弃，并启动进程内搜索。该回退逐个遍历整棵目录树，整份读取每个文件，在 Electron 主进程中用会回溯的 JavaScript `RegExp` 匹配，而且没有超时。`runRipgrep` 还会缓冲 ripgrep 的全部 stdout，因此 `grep` 和 `glob` 会先把完整输出留在内存中，再保留前 100 条结果。

## Decision

`grep` 和 `glob` 通过 `streamRipgrep` 逐行读取 ripgrep 的 stdout，在超出上限的第一条结果到达时停止，并在此时或 30 秒后结束 ripgrep。`grep` 不再进行进程内搜索。退出码 2 且有 stdout 时按部分结果返回并附提示，因为实际运行过的搜索一定会输出 summary 记录；退出码 2 且没有 stdout 时，把 ripgrep 的 stderr 作为错误返回。`grep` 传入 `--engine auto`，让前瞻、后顾和反向引用由 PCRE2 处理；传入 `--no-messages`，避免逐路径错误写入 stderr；并传入与 `read` 工具 50 MB 上限相同的 `--max-filesize`。

## Alternatives considered

- 为退出码 2 或缺失的二进制保留进程内回退，会让灾难性回溯仍能冻结主进程。ripgrep 随应用分发，`glob` 和 `kb_read` 也都没有回退。
- 按字节数限制 ripgrep 的 stdout，要等 ripgrep 搜索到远超 100 条匹配后才会停止；当 symlink 越界或二进制过滤丢掉前面的记录时，返回的有效匹配还可能少于实际存在的数量。
- 像 Gemini CLI 一样把退出码 2 视为错误，会在任一路径不可读时丢掉所有匹配。

## Consequences

普通搜索返回相同的结果。二进制无法启动时，`grep` 直接失败，不再降级。小于 50 MB 的文件中的匹配行在解析时仍会整行保留在内存中。`kb_read` 使用的 `runRipgrep` 仍然缓冲输出，因为 `kb_read` 要统计全部匹配。未在 Windows 上本地运行。

## Verification

- Regression — `src/main/ai/mcp/servers/filesystem/__tests__/grep.test.ts`：退出码 2 时返回部分结果；模式被拒时返回 ripgrep 的错误；二进制缺失和输出格式异常时失败；读到第 101 条匹配后停止；超时时返回部分结果。
- Regression — `src/main/ai/mcp/servers/filesystem/__tests__/streamRipgrep.test.ts`：提前退出和超时都会结束子进程；超时结束后写到一半的行被丢弃；stderr 有上限；二进制缺失时报告 `started: false`。
- 在 macOS 上用随包分发的 ripgrep 14.1.1 做运行时探测：存在不可读子目录时仍返回匹配；`(?<=foo)bar` 通过 PCRE2 命中；2,000,000 行匹配时约 0.9 秒返回 100 条匹配；`(` 返回 ripgrep 的编译错误。

# Agent Note: Pi 仅在目标 Bash 能解析 RTK 时采用重写

Status: implemented

[English](2026-12-05-pi-rtk-rewrite-requires-target-shell-resolution.md) | 中文

## Problem

Pi Durable 用 RTK 生成的命令替换了原命令，重写结果包含未限定路径的 `rtk`。在报告者的 Windows 11 环境中，Pi 的 Bash 无法解析 `rtk`，导致 `pwd && ls -la` 以退出码 127 失败。`getShellEnv()` 加入托管的 shims 目录和 Cherry Studio 的 `MISE_*` 变量。`mergePiShellExecutionEnv()` 看到任意 `MISE_*` 键就视为调用方自管 mise，并从 `PATH` 移除该目录。在 POSIX 上，Bash 的登录路径前缀可在这种情况下恢复查找。Windows 没有这个前缀。

## Decision

桌面端在 `PiApprovalContext` 上绑定的 `rewriteBashCommand` 仅在原始工具参数没有匹配到 `PATH` 赋值标记，且 Bash 将 `rtk` 解析为绝对路径下可执行的普通文件时采用重写结果。赋值标记覆盖带引号和不带引号的 `PATH` 变量名，以及 `=` 和 `+=` 两种操作符。探测使用工具的工作目录和登录路径前缀，继承 shell 环境并显式清空 `BASH_ENV`，在探测期间抑制该启动钩子。如果实际生效的 `BASH_ENV` 非空，桌面端会跳过探测，因为钩子可能改变获批后启动的 shell 的解析结果。发现标记、没有候选结果、配置了启动钩子、查找失败、超时或启动失败时，逐字节保留原始命令。

## Alternatives considered

- 将重写结果中的命令名替换为绝对路径。这会改变 Claude Code 可见的共享重写结果，且替换可能破坏引号、`bash -c` 和复合命令。
- 修改两次环境合并的逻辑，或恢复 shims 目录。这会让其他工具也能被查找到，并可能改变解析到的 `bash` 或 `powershell`。
- 停用重写。这会让本来能解析 `rtk` 的 Bash 调用失去输出压缩。

## Consequences

通过可执行文件检查时，Bash 调用保留压缩。找不到 `rtk`、文件不可执行或仅解析到相对路径时，回退到普通 Bash 输出。即使 `PATH` 的值没有变化，后续的 `cd` 也可能让相对路径失效。`BASH_ENV` 只要非空会静默停用压缩。查找检查反映 Bash 启动时的可用性。审批卡片打开期间 RTK 仍可能消失，脚本也可能稍后通过 `source`、`eval` 或 `unset PATH` 更改自己的搜索路径。数据中匹配到的 `PATH` 赋值标记也可能跳过压缩，例如 `printf` 字符串中的标记。检查标记可以省去解析 shell 语法。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/durableDesktop.test.ts src/main/ai/runtime/piDurable/piApprovalFacts.test.ts src/main/ai/runtime/piDurable/piShell.test.ts src/main/utils/__tests__/rtk.test.ts` 通过 148 项测试，覆盖可执行文件检查、带引号的 `PATH` 赋值与追加赋值回退、`cd` 前的相对路径查找、拒绝前阻止启动钩子执行、仅含空白字符的 `BASH_ENV` 以及审批参数。
- Regression — `pnpm test:main src/main/utils/__tests__/rtk.test.ts src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/bashOutcomeRecording.test.ts src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts` 通过 360 项测试，覆盖共享 RTK 和 Claude Code 的行为。

探测会抑制 `BASH_ENV`，但 Bash 3.2 仍可能通过远程 shell 启动流程加载 `.bashrc`。实际测得的情形是 `SSH_CLIENT` 搭配 `SHLVL=0`；Bash 同样识别 `SSH2_CLIENT`，而未设置的 `SHLVL` 也能满足同一判断，因此这是一类启动条件而不仅是一个变量。Cherry Studio 自身的启动流程不会产生其中任何一种。

尚未在报告者的 Windows 11 环境中重新验证。缺少 `/bin/bash` 或 `/bin/ls` 时会跳过 POSIX Bash 集成测试。

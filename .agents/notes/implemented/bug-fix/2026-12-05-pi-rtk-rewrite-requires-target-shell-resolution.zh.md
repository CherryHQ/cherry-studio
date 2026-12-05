# Agent Note: Pi 仅在目标 Bash 能解析 RTK 时采用重写

Status: implemented

[English](2026-12-05-pi-rtk-rewrite-requires-target-shell-resolution.md) | 中文

## Problem

Pi Durable 用 RTK 生成的命令替换了原命令，重写结果包含未限定路径的 `rtk`。在报告者的 Windows 11 环境中，Pi 的 Bash 无法解析 `rtk`，导致 `pwd && ls -la` 以退出码 127 失败。`getShellEnv()` 加入托管的 shims 目录和 Cherry Studio 的 `MISE_*` 变量。`mergePiShellExecutionEnv()` 看到任意 `MISE_*` 键就视为调用方自管 mise，并从 `PATH` 移除该目录。在 POSIX 上，Bash 的登录路径前缀可在这种情况下恢复查找。Windows 没有这个前缀。

## Decision

桌面端在 `PiApprovalContext` 上绑定的 `rewriteBashCommand` 仅在原始工具参数通过字面 `PATH=` 标记检查，且 `command -v rtk` 在工具使用的同一 Bash 配置下以退出码 0 结束时采用重写结果。检查使用相同的环境、工作目录和登录路径前缀。发现标记、没有候选结果、退出码非零、超时或启动失败时，逐字节保留原始命令。

## Alternatives considered

- 将重写结果中的命令名替换为绝对路径。这会改变 Claude Code 可见的共享重写结果，且替换可能破坏引号、`bash -c` 和复合命令。
- 修改两次环境合并的逻辑，或恢复 shims 目录。这会让其他工具也能被查找到，并可能改变解析到的 `bash` 或 `powershell`。
- 停用重写。这会让本来能解析 `rtk` 的 Bash 调用失去输出压缩。

## Consequences

Bash 能解析 `rtk` 时保留压缩。原本会因缺少 `rtk` 而以退出码 127 失败的调用现在返回普通 Bash 输出。查找检查反映 Bash 启动时的可用性。审批卡片打开期间 RTK 仍可能消失，脚本也可能稍后通过 `source`、`eval` 或 `unset PATH` 更改自己的搜索路径。数据中的字面 `PATH=` 标记也可能跳过压缩，例如 `printf` 字符串中的标记。检查标记可以省去解析 shell 语法。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/durableDesktop.test.ts src/main/ai/runtime/piDurable/piApprovalFacts.test.ts src/main/ai/runtime/piDurable/piShell.test.ts` 通过 121 项测试，覆盖目标 Bash 查找、回退到原始命令和审批参数。
- Regression — `pnpm test:main src/main/utils/__tests__/rtk.test.ts src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/bashOutcomeRecording.test.ts src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts` 通过 360 项测试，覆盖共享 RTK 和 Claude Code 的行为。

尚未在报告者的 Windows 11 环境中重新验证。缺少 `/bin/bash` 或 `/bin/ls` 时会跳过 POSIX Bash 集成测试。

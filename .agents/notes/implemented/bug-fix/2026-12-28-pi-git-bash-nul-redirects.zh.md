# Agent Note: 在 Windows 的 Git Bash 中丢弃重定向到 NUL 的输出

Status: implemented

[English](2026-12-28-pi-git-bash-nul-redirects.md) | 中文

## Problem

一位 Windows 用户在 [#28354](https://github.com/CherryHQ/cherry-studio/issues/28354) 中反馈，运行智能体后出现了名为 `nul` 的文件。Git Bash 执行 `> nul` 时可能创建这样的文件。Windows 的常规文件操作会访问同名的保留设备，因而很难移除该文件。

## Decision

在 Windows 上，Pi Durable 的 Bash 工具通过 `prepare` 钩子，在前台或后台执行命令前检查输出目标。只有当 `>`、`>>`、`>|`、`&>` 或 `&>>` 的目标是未加引号且单独出现的 `NUL`（不区分大小写）时，才将其替换为 `/dev/null`。替换位置取自 Bash 语法树，文件描述符和周围文本保持原样。PowerShell 和其他平台的行为不变。

运行时和审批检查通过 `shellGrammar.ts` 共享按需初始化的语法资源，每次解析单独持有解析器和语法树。审批仍然独立判断原始命令。

## Alternatives considered

直接替换文本可能改坏引号内的示例、注释和 here-document。事后清理文件又有误删原有文件的风险，因为 Cherry Studio 无法确定文件的来源。

## Consequences

钩子跳过长度超过 65,536 个 UTF-16 代码单元的命令。若语法资源加载或解析失败、语法树包含语法错误，或在检查进度时发现已超过 200 毫秒的处理预算，整条命令保持原样。这些情况下仍可能生成名为 `nul` 的文件。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/piBash.test.ts` 使用测试执行器运行 Pi SDK，检查前后台命令、Unicode 偏移量、相似文件名和异常处理。
- Regression — 在 Windows 的空目录中，Git Bash 执行 `: > nul` 后留下一个零字节文件，执行 `: > /dev/null` 后没有留下文件。另一次执行 `: >/dev/null 2>&1; : 2>>/dev/null; exit 7` 返回 7，目录仍为空。

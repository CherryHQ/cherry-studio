# Agent Note: 移动工作目录以外的文件前先询问，按路径实际指向判断

Status: implemented

[English](2026-12-29-outside-workspace-move-approval.md) | 中文

## Problem

在 auto 模式下，移动或重命名 Agent 工作目录以外的文件时，只有命令恰好命中 `home-path` 规则才会请求审批，而该规则只认识主目录的几种写法。同一操作改用绝对路径、`../`、先执行 `cd`，或经由工作目录内的符号链接，就会不经询问直接执行。内置小助手使用 auto 模式且没有沙箱，因此没有其他机制拦截。

两处解析缺口扩大了同一问题。PowerShell 的逗号列表（如 `Move-Item a,b dir`）会从分析结果中消失，但分析仍被视为完整。Bash 语法库会误读 `!`、`time` 或 `coproc` 之后的复合命令，且不报告错误。

## Decision

[命令审批策略](../architecture/2026-11-13-command-approval-policy.md)新增一条 `ask` 规则 `outside-workspace-move`，适用于所有使用该策略的 Agent。其检测器 `commandPolicy/outsideWorkspaceMove.ts` 检查每条移动、重命名或移入废纸篓的命令，并把每个操作数解析到它实际指向的位置。来源和目标都计入判断，只有全部留在工作目录内时才自动执行。

- **按解析结果，不按写法。** 在真实文件系统上逐级检查路径并跟随符号链接。已知变量、循环变量、通配符和 `$(pwd)` 会被展开，但不会执行任何内容。经过截取或替换的值，会计入它可能得到的每一种结果，包括空值。
- **跟踪 shell 所在目录。** 解析器给出每条命令所在的代码块及其位置，因此 `cd` 或赋值只在确定生效的范围内计入。如果可能没有生效，就检查所有可能的目录。Bash 与 zsh 行为不同时，两种解释都检查。经过符号链接的 `cd` 同时按名称和真实位置计入，因为由 shell 选项决定采用哪一种。
- **未知即视为在外部。** 无法解析的变量、不透明的命令替换、同一条命令新建的链接，或检查步数用尽，都会询问。
- **运行时目录。** Claude Code 会把 shell 的当前目录告知其钩子。钩子和权限回调都以该目录解析相对路径，并以会话工作目录为边界。
- **不复用结果。** 移动的判断结果取决于文件系统，因此每次检查都重新计算，不使用缓存。

PowerShell 逗号列表按独立参数分析。Bash 命令名如果是保留字，则分析标记为不完整并询问。

## Alternatives considered

- **为 `home-path` 增加更多写法。** 每补一种写法，仍会留下下一种，而且主目录以外的位置始终没有覆盖。
- **所有移动都询问。** 简单且完整，但在工作目录内重命名文件是日常操作，频繁弹窗会让用户养成不看就同意的习惯。
- **用操作系统沙箱限制 shell。** 这是唯一完整的方案，仍是独立的边界。它会改变所有命令的能力范围，且并非所有平台都可用。
- **用同一规则覆盖所有写入。** 复制和重定向到 `/tmp`、缓存和 Agent 数据目录很常见，需要单独决定哪些位置应当询问，由[覆盖规则](2026-12-29-outside-workspace-overwrite-approval.md)决定。

## Consequences

一些无害的命令现在会在 auto 模式下询问：移入或移出 `/tmp` 或 Agent 数据目录、路径来自未知变量或命令输出的移动，以及在可能失败的 `cd` 之后进行的相对路径移动。没有响应者时，这类命令会被阻止，而不是执行。

该规则读取的是命令本身，而不是命令启动的程序。脚本文件、构建任务、别名，或顺带移动文件的程序不在覆盖范围内，路径也可能在检查之后、执行之前发生变化。使用自有权限系统的外部 CLI Agent 不使用此策略。Full Access 仍会跳过询问。

## Verification

- Regression — `src/main/ai/toolApproval/commandPolicy/__tests__/outsideWorkspaceMove.test.ts`：在 Bash 和 PowerShell 中，外部路径的各种写法都会询问；不确定的目录变化和赋值会询问；工作目录内的移动和只读命令保持自动执行。
- Regression — `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts`：向外部移动时等待审批，仅在批准后执行，没有响应者时被阻止。
- Regression — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`：钩子和权限回调都按 shell 上报的目录判断相对路径移动。

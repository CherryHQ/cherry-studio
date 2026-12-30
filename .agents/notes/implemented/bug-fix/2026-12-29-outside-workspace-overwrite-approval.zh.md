# Agent Note: 覆盖工作目录以外的已有文件前先询问

Status: implemented

[English](2026-12-29-outside-workspace-overwrite-approval.md) | 中文

## Problem

在 auto 模式下，只要命令没有使用其他规则认识的写法，就可以不经询问替换 Agent 工作目录以外任何已有文件的内容。用绝对路径复制或重定向就足够，原来的内容随之丢失。[移动规则](2026-12-29-outside-workspace-move-approval.md)没有纳入这类写入，因为其中很多是日常操作，需要单独决定哪些位置应当询问。

## Decision

[命令审批策略](../architecture/2026-11-13-command-approval-policy.md)新增一条 `ask` 规则 `outside-workspace-overwrite`，适用于所有使用该策略的 Agent。命令会覆盖工作目录以外已有的文件时询问，新建文件不询问。

- **共用一套路径解析。** 该规则用移动规则的函数跟踪 shell 及其路径。`commandPolicy/overwriteTargets.ts` 只读出命令会写哪些文件，`commandPolicy/outsideWorkspaceOverwrite.ts` 判断这些位置。
- **由真实目标决定。** 在命令执行前，到路径实际指向的位置检查文件是否存在，结果从不缓存。目标是目录时，检查命令会放进去的每个名称。名称未知时（例如解压），目录里只要已有内容就询问。
- **未知即询问。** 只有执行后才知道的路径、经过同一条命令新建的链接的路径，以及检查步数用尽，都会询问。
- **保留原内容的写法不询问。** `>>`、`tee -a`、`cp -n` 等写法不会动已有内容，但只有确定选项会生效时才算数。追加仍可能写入多余的文字，但不会丢失内容。
- **两处例外，按真实路径判断。** 系统临时目录和该 Agent 自己的数据目录保持自动执行。例外不包括 Cherry Studio 自己的文件：它在临时目录中的工作文件（备份时可能含有数据库副本）、应用数据目录和 `~/.cherrystudio`。其中只有专供命令使用的沙箱会话临时目录保持自动执行。

共用的解析器现在还能识别脚本中常见的生成名称和文件列表，例如 `$(mktemp)`、`$(date +%F)`、`$(git rev-parse --show-toplevel)`，以及遍历 `find` 和 `ls` 结果的 `for` 或 `while read` 循环。否则，工作目录内的日常操作也会询问。列文件的命令没有写明路径时，按它所在的目录判断，移动规则此前漏掉了这一点。

## Alternatives considered

- **工作目录以外的所有写入都询问。** 不需要检查目标，但导出新文件是常见需求，也不会丢失任何内容。
- **整个临时目录和应用数据目录都作为例外。** 这会让命令可以替换 Cherry Studio 的设置、数据库、其他 Agent 的记忆，或正在进行的备份。
- **另写一套更简单的路径匹配。** 对同一路径的两种解读会逐渐不一致，而且简单的那套会漏掉链接和目录变化。
- **用操作系统沙箱限制 shell。** 这仍是唯一完整的方案，也是独立的边界。

## Consequences

一些日常命令现在会在 auto 模式下询问：再次写入同一个外部文件、复制或解压到非空的外部文件夹，以及写入路径来自未知变量或任意命令的输出。没有响应者时，这类命令会被阻止，而不是执行。

该规则读取的是命令本身，而不是命令启动的程序。脚本文件、构建任务、别名、自行决定输出文件的程序，以及有第二个硬链接的文件，都不在覆盖范围内。复制或解压带来的链接不会被跟踪，路径也可能在检查之后、执行之前发生变化。使用自有权限系统的外部 CLI Agent 不使用此策略。Full Access 仍会跳过询问。

## Verification

- Regression — `src/main/ai/toolApproval/commandPolicy/__tests__/outsideWorkspaceOverwrite.test.ts`：在 Bash 和 PowerShell 中，外部目标已存在时，覆盖范围内的每种写法都会询问；新文件、保留内容的写法、两处例外和工作目录内的写入保持自动执行；Cherry Studio 自己的文件会询问。
- Regression — `src/main/ai/toolApproval/commandPolicy/__tests__/outsideWorkspaceMove.test.ts`：改用共用解析器后，移动规则的判断不变。
- Regression — `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts`：覆盖文件时等待审批，仅在批准后执行，没有响应者时被阻止。
- Regression — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`：钩子和权限回调都按 shell 上报的目录判断覆盖。

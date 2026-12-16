# Agent Note: 修复 DeepSeek Harness 凭据以适配 DSH 0.1.1

Status: implemented

[English](2026-12-16-dsh-credentials-healing.md) | 中文

## Problem

DSH 0.1.1 的凭据解析器（`@deepseek-ai/dsh-credentials-local`）在 `~/.dsh/.credentials.yaml` 中只接受 `version` / `refs` / `records` 作为顶层键，其他键一律以 `unknown top-level key` 报错。旧版 Cherry 曾把托管的 `CHERRY_STUDIO_CODEMATE_*_API_KEY` 写在顶层，因此 DSH 把文件迁移为 `version: 1` + `refs:` 之后每次启动都会崩溃（CherryHQ/cherry-studio#19267）。网关模式启动完全不碰该文件，旧污染会永远残留。

## Decision

`renderCredentials` 在写入前修复 `version: 1` 文档：标量 `refs` 会被重置为映射，但序列或其他集合永不丢弃；删除所有残留的托管顶层键，并把其他合法的非空顶层字符串收入 `refs:`（仅在不存在嵌套值时写入，冲突时保留嵌套值，与 DSH 自身的 flat 迁移一致）。只有缺失文件才会启用 versioned 布局；已存在但被清空或仅含注释的文件保持 flat，以兼容 DSH 0.1.0。新增 `healDeepSeekHarnessCredentials` 在不写入密钥的情况下执行同样的修复；网关选择先修复再记录预设，远程 cherry 覆盖启动同样会修复，均在既有配置锁内运行。缺失、flat（pre-0.1.1）以及已健康的文件（含仅 records 的存储）一律不动，网关用户缺失文件时也不会新建。

## Alternatives considered

- 只修复托管键会让用户自己的残留顶层字符串继续以同样的错误导致 DSH 0.1.1 崩溃，因此所有合法字符串条目都会被收入 `refs:`。
- 始终写 versioned 布局会破坏仍在使用 DSH 0.1.0 的用户，因此 flat 文档保持不动，由 DSH 自行迁移。
- 经子进程环境传递密钥会暴露给 DSH 终端工具运行的每条 shell 命令；现有的环境变量剥离保持不变。
- 非字符串、空值或命名不合法的顶层条目同样无法放入 `refs:`，将其保留并由 DSH 报错，而不是静默销毁用户数据。

## Consequences

直接模式与网关模式启动最终都落在 DSH 0.1.1 可接受的文件上。旧版残留的托管密钥从顶层移除；用户密钥通过移入 `refs:` 得以保留，冲突时保留嵌套值。序列 `refs` 等无法安全修复的布局保留并由 DSH 报错，网关选择失败时原生预设保持不动。损坏或被手动改坏的文件仍会快速失败，且错误中带有文件名。

## Verification

- Regression — `pnpm exec vitest run src/main/services/deepSeekHarness`（87 项测试）：空文件保持 flat、标量 `refs` 被修复而序列 `refs` 被保留、冲突时嵌套值优先于残留顶层副本、仅 records 的存储保持不动、修复幂等、网关选择在不写密钥的情况下完成修复且失败时不落盘预设、cherry 覆盖启动同样会修复。
- Regression — 相关文件通过 `oxlint` 与 `oxfmt --check`。

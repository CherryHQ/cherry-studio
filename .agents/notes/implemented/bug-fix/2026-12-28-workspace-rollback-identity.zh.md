# Agent Note: 工作区创建失败时先核对目录身份再回滚

Status: implemented

[English](2026-12-28-workspace-rollback-identity.md) | 中文

## Problem

Git 初始化或注册失败后，磁盘上可能留下新建的项目目录。创建期间，其他操作可能移走这个目录并复用原路径。此时按路径删除会误删无关文件。

## Decision

`createEmptyWorkspaceOnDisk` 创建目录后通过 `lstat` 记录设备号、非零 inode 和创建时间。创建失败时再次查询，仅在目录身份一致时尝试递归清理。查询失败、无法确认身份或路径指向符号链接时保留现场。调用方仍收到原始错误。

## Alternatives considered

`mkdir` 成功只能证明创建那一刻的归属。完全放弃清理会让每次普通失败都阻碍用户以同名重试。

## Consequences

文件系统无法提供有效身份信息时可能需要手动清理。检查与删除分两步执行，只能识别第二次查询时可见的目录替换，无法保证原子删除，也无法保护原目录内新增的文件。

## Verification

- Regression — 运行 `pnpm exec vitest run src/main/ai/agents/__tests__/workspaceEmptyCreation.test.ts`。普通失败会清理原目录。若 Git 步骤移走原目录并在相同路径新建另一个目录，替换目录中的文件会保留，调用方收到 Git 错误。

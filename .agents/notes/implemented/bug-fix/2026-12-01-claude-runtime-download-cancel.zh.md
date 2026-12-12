# Agent Note: 可取消的 Claude 运行环境下载与快速失败的任务

Status: implemented

[English](2026-12-01-claude-runtime-download-cancel.md) | 中文

## 问题

Claude Code 运行环境下载一旦开始，就无法从界面取消；下载失败或停滞时，智能体任务会一直等待共享的安装 promise，无法脱身（#23417）。

## 决策

`ClaudeCodeBinaryService.cancel()` 通过已有的 `AbortController` 中止正在进行的下载/安装。中止后安装以稳定的 `error: 'cancelled'` 结算（永不自动重启，只能通过显式的 `ensure(true)` 重试），清理暂存目录并释放等待者：`ensureExecutable()` 抛出 `runtime_unavailable`，任务以明确的错误失败，而不会一直排队。渲染层在 `downloading`/`installing` 阶段的 `ClaudeCodeDownloadStatus` 中展示取消按钮（两个输入框位置均有），取消状态下展示“下载已取消。”并提供重试。

## 考虑过的替代方案

- 点击时直接发布 `cancelled`。同一瞬间完成的下载会被误报为已取消，尽管运行环境已经装好；由结算驱动的状态可以避免这种竞态。
- 复用 `missing` 表示取消状态。`missing` 是瞬态，且不提供重试入口，会让发送按钮一直被禁用而没有出路。
- 把中止上报为 `network`。用户主动取消不是网络故障，不应被隐式重试。

## 影响

`ClaudeCodeBinaryStatus` 新增 `ai.claude_code.binary.cancel` IPC 路由和 `'cancelled'` 错误类型。关闭时的中止现在也上报 `cancelled` 而非 `network`；关闭测试只断言 `error` 阶段。安装阶段的取消发生在最终改名之前，因此已校验的二进制文件不会被丢弃。

## 验证

- Regression — `ClaudeCodeBinaryService.test.ts`：无下载时取消是空操作；取消流式下载会发布 `error/cancelled`、清理 `.download-*`、拒绝 `ensureExecutable()` 等待者、保持稳定状态，显式重试可修复。
- Regression — `ClaudeCodeDownloadStatus.test.tsx`：下载中的取消按钮调用 `ai.claude_code.binary.cancel`；取消状态下发送按钮保持禁用、隐藏取消按钮并提供重试。
- 相关测试套件的 `pnpm vitest run`、完整 `pnpm typecheck`、`oxfmt` 与 `oxlint` 均通过。

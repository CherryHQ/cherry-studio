# Agent Note: 限制已完成终端捕获的保留量

Status: implemented

[English](2026-12-24-terminal-completed-output-retention.md) | 中文

## Problem

`TerminalService` 为每次执行分配 64 KiB 的 `TerminalCapture` 环形缓冲区，并在执行结束后继续保留。为了终端标签页/任务历史与重放回执，执行会一直留在 `conversation.executions` 中；而只要 conversation 仍有 binding 或 execution，`closeConversation()` 就不会删除它。由于没有输出预算，长时间运行的会话在主进程中累积了 3,228 个捕获缓冲区（约 202 MiB）。

## Decision

在明确的保留预算下释放已完成捕获的缓冲区，同时保留资源状态与重放保护。Main 每个 conversation 最多保留 64 个已完成执行的输出后缀，全局最多保留 512 个（每个 64 KiB，即 4 MiB / 32 MiB）。当执行进入 `cleanup: 'confirmed'` 且 `state.outputCursor` 等于捕获游标后，Main 记录完成顺序，并在任一预算超限时淘汰最旧的未受保护捕获。

运行中或清理未确认的执行、存在活跃 `wait()` 的执行，以及被打开视图引用的执行会保持常驻。`TerminalCapture.release()` 释放底层 `Uint8Array` 与来源标记但保留字节游标；此后对未到末尾的游标调用 `read()` 与 `readSourceRun()` 会返回空结果并标记 `truncated: true`。执行状态与重放 binding 仍保留在注册表中，因此 `listForView()`、任务/标签页查找和重复 `start()` 回执的契约不变。

## Alternatives considered

- 立即删除已完成执行：破坏保留的终端历史与重复启动回执。
- 淘汰重放 binding 或回执：失去身份围栏，可能导致重复副作用。
- 只依赖 4,096 个 binding 上限：最多保留约 256 MiB，并且结果是拒绝新准入而不是回收内存。
- 直接缩小 64 KiB 后缀：改变已文档化的保留输出后缀与读取粒度。

## Consequences

重新打开旧的已完成终端时可能看到空且标记为截断的输出视图，而不是已被淘汰的捕获。资源元数据、列表投影和重放回执仍然可用。受活跃等待、打开视图或未确认清理保护的捕获可能暂时超过名义预算，但受各自所有者的数量限制。测试可通过 `TerminalServiceOptions` 注入上限，终端模块 README 也记录了该预算。

## Verification

- Regression — `TerminalCapture.test.ts`：释放捕获会丢弃环形缓冲，同时保留游标与有界的截断读取。
- Regression — `TerminalService.native.test.ts`：预算为两个输出时，三次已完成执行会淘汰最旧捕获，同时保留其已确认资源状态与重放回执。
- Regression — `TerminalService.native.test.ts`：全局预算跨 conversation 淘汰；打开视图保护其捕获，转而淘汰另一个已完成捕获。
- Regression — `TerminalService.native.test.ts`：现有 33 次执行的任务/标签页历史测试在有限保留策略下仍然通过。

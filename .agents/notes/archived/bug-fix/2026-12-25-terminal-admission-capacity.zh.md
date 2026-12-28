# Agent Note: 移除终端准入的历史与固定上限

Status: implemented

[English](2026-12-25-terminal-admission-capacity.md) | 中文

## Problem

`TerminalService` 为每次终端启动和带 key 的 mutation 永久保留重放记录。`bindingCount` 从不减少，`conversation.bindings` 与 `conversation.mutations` 从不淘汰已结算 key；历史计数达到全局 4,096 或单会话 1,024 后，`start()` 与 `mutate()` 会拒绝新工作。因此长时间运行的应用即使没有任何活跃任务或终端，也会对所有 shell 工具报 `Shell admission rejected: capacity_exceeded`，只有重启才能恢复。另外，单会话 4 个活跃 pipe/PTY、全局 16 个活跃 pipe、最多 8 个 Host 的固定上限也会拒绝正常的并行终端使用。

## Decision

历史 replay binding 与 mutation 回执仍保留在内存中，用于重复启动和重复 mutation 的身份围栏，但不再参与准入判断。活跃 Terminal Host、活跃 pipe 与活跃 PTY 不再设上限。空闲 Host 在其资源结算后继续走现有回收流程，失效 Host 在新工作到来时清理。`TerminalHost` 内同类资源最多 4 个的检查也一并移除。只保留瞬时背压：每会话 8 个、全局 32 个 pending admission，以及现有的 mutation 队列 pending 检查。

## Alternatives considered

- 保留历史上限并删除已结算 binding：淘汰会移除重放身份围栏，回执丢失后可能重复执行副作用。
- 保留上限但提高阈值：长时间运行的应用最终仍会拒绝准入直到重启。
- 保留 8 个 Host 并按 LRU 淘汰：会静默结束另一个会话正在使用的终端和命令；固定活跃上限并不是经过测量的容量契约。

## Consequences

Replay map 与保留的执行元数据会在应用进程生命周期内增长；已完成输出捕获仍受现有 64 KiB 后缀预算限制，因此保留的元数据很小。重复 `start()` 与带 key 的 `mutate()` 保持原有身份围栏行为。大量同时活跃的会话会为每个会话创建一个 utility Host，因此系统进程压力成为自然兜底，而不是准入拒绝。由历史计数和固定活跃上限导致的用户可见 shell 失败被移除。

## Verification

- Regression — `pnpm test:main src/main/services/terminal/__tests__/TerminalService.native.test.ts`：43 项通过；证明单会话可超过 4 个活跃 pipe、可同时存在超过 8 个活跃 Host，同时未确认清理与显式重试仍能回收占用。
- Regression — `pnpm test:main src/main/services/terminal/utilityEntries/__tests__/TerminalHost.test.ts src/main/services/terminal/utilityEntries/__tests__/TerminalHost.native.test.ts src/main/ai/runtime/terminal/__tests__/TerminalTools.native.test.ts`：42 项通过；覆盖移除 Host 侧同类上限后的真实 Host 执行、停止/seal 路径与原生终端工具适配器。
- Regression — `pnpm typecheck:node`：在 Node 26.15.1 下通过。
- Regression — 对三个改动的 TypeScript 文件运行 `pnpm exec oxlint --deny-warnings` 与 `pnpm exec oxfmt --write`：0 warning / 0 error。

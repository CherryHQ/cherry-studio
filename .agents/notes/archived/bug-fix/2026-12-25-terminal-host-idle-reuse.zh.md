# Agent Note: 通过短暂宽限期复用空闲终端 Host

Status: implemented

[English](2026-12-25-terminal-host-idle-reuse.md) | 中文

## Problem

`TerminalService` 在最后一个资源结算后立即退役就绪的 Host：`recycle()` 直接把 Host 标记为 `closing` 并停止其 `terminal.host` utility 进程。Agent Bash 工具调用每次都通过同一个会话运行时执行一次短生命周期、`kind: 'pipe'` 的执行，因此连续调用无法复用 Host。生产日志显示每分钟约有 32 次 Host 进程启动与退出，每个顺序 shell 命令都要付出启动和销毁成本。

## Decision

在退役闲置就绪 Host 前，保留 15 秒宽限期（`DEFAULT_HOST_IDLE_GRACE_MS`，可通过 `TerminalServiceOptions.hostIdleGraceMs` 注入）。`recycle()` 为每个 Host 调度一个 unref 定时器；重复调用会取消并替换前一个定时器。同一会话的新工作会取消待处理的退役并复用就绪 Host：`ensureHost()` 复用它，`command()` 与工作区准入会在执行期间将其标记为忙碌，活动结算后会重新安排新的宽限期。在定时器触发后才到达的活动会等待确认退役，并启动新一代 Host。

只有没有待处理准入、准备或资源且就绪的空闲 Host 才会安排退役。显式生命周期操作保持立即退役：`closeConversation()` 取消任意宽限定时器并退役空闲 Host，`prepareReopenConversation()` 在输出排空后立即退役，Host 丢失与 `onStop()` 直接退役，`retire()` 清除定时器。不同会话仍各自拥有独立 Host。

## Alternatives considered

- 保持立即退役并优化 Host 启动：避免闲置进程内存占用，但无法消除每次调用的启动和销毁延迟。
- 跨会话复用同一个 Host：破坏会话所有权、准入围栏以及隔离的工作区和上下文状态。
- 让空闲 Host 无限存活或直到应用退出：会为已放弃的会话泄漏 utility 进程。
- 在 Agent 工具中批处理或防抖命令：会改变工具语义，也无法帮助其他 `TerminalService` 客户端。

## Consequences

同一会话中 15 秒内的连续命令会复用一个 utility 进程，减少顺序启动和销毁。空闲 Host 在最后一个资源结算后最多保留宽限期长度的 utility 进程与 VT 运行时。已释放资源在 Host 仍处于宽限期温存状态时继续返回既有的不可用语义读取结果，Ghostty 运行时初始化失败会被清除以便后续 PTY 启动重试。忙碌或丢失的 Host 仍按既有方式阻塞或替换准入；如果在准入新工作时宽限期到期，Host 会通过既有确认退出路径退役并被替换。定时器状态仅保存在内存中。

## Verification

- Regression — `pnpm test:main src/main/services/terminal/__tests__/TerminalService.native.test.ts`：51 项通过；覆盖宽限期复用、到期退役、新工作重置定时器、工作区准入进行中、宽限期到期后替换、关闭/重开/丢失/销毁立即退役、不同会话隔离以及宽限期内已释放资源的不可用语义读取。
- Regression — `pnpm test:main src/main/services/terminal/utilityEntries/__tests__/TerminalHost.native.test.ts src/main/services/terminal/utilityEntries/__tests__/TerminalHost.test.ts src/main/services/terminal/utilityEntries/__tests__/TerminalHost.search.test.ts`：35 项通过；覆盖临时 Ghostty 初始化失败后的 PTY 恢复以及 Host 生命周期行为。
- Regression — `pnpm test:main src/main/ai/runtime/terminal/__tests__/TerminalTools.native.test.ts src/main/ipc/handlers/__tests__/terminal.native.test.ts src/main/ai/agentSession/__tests__/ShellCompletionStateMachine.native.test.ts`：34 项通过；覆盖默认宽限期下的 Agent Bash 与 IPC 消费者。
- Regression — `pnpm typecheck:node`：在 Node 26.15.1 下通过。
- Regression — 对改动 TypeScript 文件运行 `pnpm exec oxlint --deny-warnings` 与 `pnpm exec oxfmt`：0 warning / 0 error。

# Agent Note: 在后台子智能体完成前结清交互式回复

Status: implemented

[English](2027-01-01-interactive-background-subagent-settlement.md) | 中文

## 问题

根据[边界所有权说明](../simplification/2026-11-05-agent-runtime-boundary-ownership.md)第 12 节，只要 `pendingResultToolCallIds` 非空，Main 就会保持发起回复处于打开状态。对于启动长时间后台子智能体（`run_in_background: true` 或 `background: true`）的交互式会话，这会导致父线程前台回复结束后 `execution` 仍停留在 `turn`、`isAgentSessionRuntimeBusy` 持续为 `true`、主题流保持 live。

在 Claude Code 上，普通跟进消息会无限期停留在本地队列中，而输入框显示 Pause（点击会关闭会话并取消后台子智能体）；只有通过 `⌘+Enter` 执行 steer 才能因切换回复打破保持状态。在 Pi Durable 上，由于前台轮已经结束，`followUp` 与 `steer` 都会因不可用被拒绝并退回等待 `idle` 的 `runtimeState.queue`，导致普通发送和 steer 同时被锁死，直到子智能体结束或被停止。

## 决策

在 `AgentSessionRuntimeReply` 上新增 `holdForBackgroundResults: boolean`（默认 `false`），并支持通过 `begin-turn`、`run-placed`、`autonomous-turn-started` 及 `createAgentSessionRuntimeState` 可选透传。引入辅助判断 `isReplyHeldByBackground(reply)`（`reply.holdForBackgroundResults && reply.pendingResultToolCallIds?.length !== 0`），并在 `reply-results`、`runtime-terminal`、`flush-transition` 与 `isAgentSessionRuntimeAwaitingBackground` 中统一使用。

`AgentSessionRuntimeService` 在所有创建 turn 的入口统一传入 `holdForBackgroundResults: turn.headless === true`。因此交互式回复会在前台完成后立即结清，后台占用继续保持连接存活，状态胶囊（`AgentBackgroundTaskSegment`）展示运行中状态并提供单任务停止入口，后台结果通知通过 `startBackgroundContinuationTurn()` 复用既有回复，与已归档的[后台回复连续性说明](../../archived/bug-fix/2026-11-09-agent-background-reply-continuity.md)中的后台 Bash 语义一致。headless 回复（通道、定时任务、跨会话交付、交付恢复）继续保留第 12 节的保持等待行为。

为避免跨会话 headless 交付与 idle-only headless 轮次（通道、定时任务、MCP 事件）在交互式连接仍有后台任务时误判为 `foreground` 空闲（从而触发 `rebuild` 并在 `waitForBackgroundWorkRelease` 内挂起反锁输入框），`AgentSessionDeliveryService.dispatchOne()`、`startAgentSessionRun()`（`input.headless` 为 `true` 时）以及 `AgentChatContextProvider`（`prepareBranch` 后的 `requireIdle` 重检且 `validated.headless` 为 `true` 时）均改为检查 `scope: 'runtime'` 而非 `scope: 'foreground'`。同时 `AgentSessionRuntimeService` 在后台占用清空（`background-work-state: false` 或连接断开）且前台空闲时触发 `onRuntimeIdle`，以自动唤醒被阻塞的交付。

由于交互式回复现在可能在后台子任务结束或审批完成前提前结清：

- `src/main/ai/toolApproval/piToolGate.ts` 的 `createPiInteractionPorts()` 对非根线程子智能体调用（`call.thread !== root()`，且 `userResponse !== 'unavailable'`）强制使用 `presentation: 'message'`，与 `claudeGate.ts` 对齐。子智能体审批因此以独立持久化行存在，即使父流已结清也能在用户响应、子任务中止（`retireAbandonedApproval`）或权限模式重评估时干净清理。
- `SessionMcpGateway` 在 `onTurnTerminal`（`event.status === 'success' && hasBackgroundWork()`）与 `onRuntimeIdle`（`hasBackgroundWork()` 为 `true`）期间跳过 `rotateTurn()`（通过 `AgentSessionRuntimeService.hasBackgroundWork(sessionId)` 读取），在前台成功结清期间保持后台在途 MCP 调用存活，同时保留 `paused`/`error`、后台结束与连接关闭时的立即中止语义。

## 备选方案

- 保持交互式回复打开，并在 `isAgentSessionRuntimeAwaitingBackground` 为 `true` 时绕过输入框排队：需要把新的等待态穿透到流状态、`ComposerFollowupQueueService`、`AgentComposer` 与 `PiDurableRuntimeConnection.threadInput`，且输入框 Pause 按钮仍可能误杀后台任务。
- 从 runtime adapter 移除 `pendingResultToolCallIds`：会破坏 `ClaudeSdkConnection` 中 MCP 网关的 `turnSignal` 生命周期、异常断开挽救判断、`isIdleForStop()` 以及 headless 保持等待语义。

## 影响

本决策仅针对交互式 turn 部分取代[边界所有权说明](../simplification/2026-11-05-agent-runtime-boundary-ownership.md)第 12 节；headless turn 仍保留第 12 节的保持等待契约。在交互式后台子智能体运行期间，父线程前台回复完成后输入框主按钮立即恢复为 Send，停止单个后台任务的入口位于输入框上方的 `AgentBackgroundTaskSegment` 状态胶囊中。当用户在更早的后台子智能体返回前已发送并完成第二轮对话时，后台通知会追加到最新已接纳回复而不新增第三条助手消息。不修改 runtime 包采集契约、SDK 补丁、依赖项或数据库迁移。

## 验证

- Regression — `src/main/ai/agentSession/__tests__/agentSessionRuntimeState.test.ts`: 交互式回复（`holdForBackgroundResults: false`）在 `pendingResultToolCallIds` 非空或未知时仍于前台 `runtime-terminal(success)` 与 `flush-transition` 立即结清，而 headless 回复（`holdForBackgroundResults: true`）继续保持等待直至排空。
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`: 交互式后台子智能体运行期间 `foreground` 恢复空闲而 `runtime`/`idle`/`archive` 保持 `background_work` 忙碌，允许立即普通发送与流式中 steer，错峰完成写回不产生孤立助手消息或重复计费，`stopBackgroundTask` 与 `stopSession` 后恢复就绪，并保留 headless 保持等待语义。
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts`: 即使 `foreground` 空闲，只要 `scope: 'runtime'` 报告 `background_work`，跨会话 headless 交付就会延迟派发，并在 `onRuntimeIdle` 触发后自动继续派发。
- Regression — `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`: Pi Durable 非根子智能体审批使用 `presentation: 'message'`（根线程保持 `'stream'`、headless 保持 `'unavailable'`），在父流前台结清后批准会更新 SQLite 为 `approval-responded`，中止时会退休为 `output-error`，且无 `approval-requested` 残留。
- Regression — `src/main/ai/mcp/gateway/__tests__/SessionMcpGateway.test.ts`: `hasBackgroundWork()` 为 `true` 时前台 `success` 终态与 `onRuntimeIdle` 不会中止在途 MCP 调用，而后台工作结束、`paused` 与 `error` 仍会立即中止。
- Regression — `src/main/ai/streamManager/api/__tests__/startAgentSessionRun.test.ts` 与 `src/main/ai/streamManager/context/__tests__/AgentChatContextProvider.test.ts`: 当 `foreground` 空闲但 `scope: 'runtime'` 报告 `background_work` 时，idle-only headless 运行被拒绝为 `busy` / `RESOURCE_LOCKED`，而普通交互发送不受影响。

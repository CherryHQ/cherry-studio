# Agent Note: 恢复中断的智能体模型流

Status: implemented

[English](2026-11-28-agent-model-stream-recovery.md) | 中文

## 问题

桌面 Pi 和 Pi Durable 经内部 Gateway 发出模型请求。Gateway 会在转发首个内容块之前重试临时错误。模型流在转发内容后失败时，由于桌面端关闭了原生模型重试，Pi Durable 会将生成任务记录为失败。进程退出后重新打开存储只能恢复尚未结束的任务，所以这条恢复路径无法接续应用运行时已经标为失败的生成任务。 [现有桌面重试策略](../../archived/bug-fix/2026-11-19-subagent-retry-error-projection.md)

## 决策

### 跨模型边界保留失败信息

经受信任的对象传输报告连接失败、响应流中断、真实上游 HTTP 错误和取消。在将错误转换成提供商协议格式前，保留原始传输错误码，以及是否收到了上游 HTTP 错误。Gateway 生成的 HTTP 状态码或没有响应头的未知错误，都无法证明提供商返回了该状态，或本机已经断网。

现有调用方沿用当前 Gateway 重试策略。对启用恢复的 Pi Durable 模型调用，下表覆盖的传输失败直接交给 Harness，跳过 Gateway 对这些失败的重试预算。其他提供商错误沿用现有策略。Pi 和 Pi Durable 的绑定可以共享错误分类。本次先在 Pi Durable 启用恢复。普通 Pi 可以在其原生循环能够于进程内应用规则后接入。Claude Code 展示 SDK 上报的重试，沿用原生执行策略。

### 在原 run 内重试中断的生成

复用 Pi Durable 的生成重试 checkpoint，保留 run、已提交的输入和已提交的工具结果。部分输出作为一次中断的尝试保留，和最终答案分开，且不进入重试请求的上下文。通过同一模型路由，从已提交的上下文重新发起请求。失败尝试中未完成的工具调用不会派发。

| Harness 收到的失败                                         | 行为                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 明确的断网或网络挂起传输错误                               | 持久化等待状态，按有间隔上限的退避重试同一生成，直到新请求成功、遇到适用其他策略的失败，或用户取消。 |
| 缺少明确断网证据的连接重置、响应流提前结束或上游流空闲超时 | 在 Harness 现有重试预算内重试生成。每次尝试重新分类。                                                |
| 真实 HTTP 错误、显式取消、永久传输错误或无法分类的失败     | 按原因沿用现有的 Gateway、取消或终态错误处理。                                                       |

复用当前 run 的重试状态投影，调度状态由 Harness 持有。调度器支持时，系统唤醒可以提前触发一次已经安排的网络尝试。实际收到提供商的响应才能确认恢复。取消会使等待中的尝试失效。旧尝试的调度或回调不能多发一次请求，也不能结束新的尝试。

## 考虑过的替代方案

- 在 AI SDK 重试整个流。内容已转发时，SDK 不掌握原生历史中的尝试边界，也不负责已经派发的工具。
- 唤醒后重新发送用户消息。这样会开启新轮次，并可能重复已经生效的操作。

## 验证

- AC1 — 流式中断后在原输入与原 run 身份下重建请求、排除未完成输出并保留已提交工具结果由 `patches/@earendil-works__pi-durable@1.7.0.patch`、`src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.ts` 与 `packages/agent-runtime-pi-durable/src/projection.ts` 实现，并由 `packages/agent-runtime-pi-durable/tests/projection.test.ts` 与 `src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts` 验证。
- AC2 — 显式离线等待持久化、连接重置/提前断流的有限次重试及 HTTP/TLS 错误保留原原因不进入离线等待由 `src/main/ai/runtime/aiSdk/failureFacts.ts`、`src/main/ai/runtime/aiSdk/retry/retryPolicy.ts` 与 `src/main/ai/runtime/piDurable/gatewayModelBinding.ts` 实现，并由 `src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts` 验证。
- AC3 — 取消等待中 run 阻止后续网络尝试及退出重开存储后无需新用户输入即恢复原待定生成由 `src/main/ai/runtime/piDurable/DurableBackend.ts` 与 `packages/agent-runtime-pi-durable/src/runtime.ts` 实现，并由 `packages/agent-runtime-pi-durable/tests/recoveryConfiguration.test.ts` 与 `packages/agent-runtime-pi-durable/tests/contract/durabilityCases.ts` 验证。
- AC4 — 每次可恢复传输失败仅消耗一次 Harness 尝试且保持既有网关错误处理与 Claude Code SDK 重试投影由 `src/main/ai/AiService.ts`、`src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts` 与 `src/main/features/apiGateway/objectStream.ts` 实现，记录于 `docs/dev/references/ai/model-retry.md`，并由 `src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts` 与 `packages/agent-runtime-pi-durable/tests/projection.test.ts` 验证。

## 影响

- 新请求可能产生额外的提供商用量，也可能生成不同的文本。界面上保留部分输出和中断尝试的归属。
- 缺少传输证据时应保留未知状态。将所有超时或 Gateway 生成的错误判为断网，可能让永久失败一直处于等待。

# Agent Note: 任务级 Token 消耗控制

Status: proposed

[English](2026-12-01-task-token-consumption-controls.md) | 中文

## Problem

用户向 Assistant 发送一条普通消息时，可能在后台触发多轮模型调用、联网检索与工具执行，既没有执行前确认，也不展示每次调用的消耗明细，形成不可控的“黑盒”Token 消耗（issue #25333）。用户在费用产生之前无法预知、批准或审计本次任务的消耗。

## Proposal

为 Assistant 聊天运行时增加任务级消耗控制：(1) 纯函数、与框架无关的策略核心（`shared/ai/taskTokenControl.ts`），负责任务风险分级与有效单任务预算解析；(2) 执行前确认，对涉及联网搜索/抓取、MCP 工具或委派的任务默认开启，通过将这些工具以内联（`defer: 'never'`）+ `needsApproval` 方式挂载，使现有审批卡片触发，而不新增 IPC 协议；(3) 单任务总 Token 预算，以循环停止条件强制执行，超限即停并给出明确的预算错误；(4) 全局 `chat.task.auto_multi_step_enabled` 总开关，关闭后所有自动多轮工具调用都必须先获得明确授权；(5) 消息明细 UI 中的单次调用 Token 明细，数据源为已持久化的用量记录；(6) 全局与按助手两级设置，未配置时 fail-open，保持现有行为不变。

## Alternatives considered

- 新增阻塞式发送前确认弹窗并给出精确费用预估：体验更完整，但需要在聊天与 Agent 两端新增 IPC 协议与 composer 接线；为控制范围，本次复用现有按工具审批链路，后续再议。
- 精确的执行前 Token 预测：不实际跑一遍循环就无法得知；本层不展示估算，而是以按工具审批加预算熔断来约束消耗。
- 不经用户直接静默限流或禁用工具：能保住预算但剥夺用户控制权；“审批 + 熔断”把决定权留给用户。

## Acceptance criteria

- AC1 — 将自动执行联网搜索、MCP 工具或委派的任务，在产生副作用调用前默认弹出审批确认。(verification: unit)
- AC2 — 完成的多轮消息展示单次调用 Token 明细，每次计费请求对应一行输入/输出/总量。(verification: renderer)
- AC3 — 超出所配单任务总 Token 预算的任务停止并给出明确的预算错误，而非无限制执行。(verification: unit)
- AC4 — 关闭全局自动多轮开关后，所有多轮工具任务都强制走确认。(verification: unit)

## Risks

强制审批改变了联网/MCP 用户现有的自动执行行为——以“默认开启、可按助手与全局关闭”缓解。延迟挂载（defer）工具的配合：被强制审批的工具保持内联以触发 SDK 原生审批门，`tool_invoke` 对审批门控工具直接拒绝作为兜底。偏好设置项为手工增补，生成器同步待补。

范围限制（本层的有意非目标）：caller-owned 请求（Pi Agent、API 网关）沿用既有权限规则，不进入本策略；Agent 会话流在抵达本层挂载的 AI-SDK 参数管道之前即分流至 Agent 会话运行时，因此既不会走强制审批，也不会受预算停止条件约束；临时话题（Quick Assistant）因无法通过 `continue-conversation` 恢复审批而豁免；当任务确认拦截了无函数调用能力的模型的服务端原生路由时，该请求将在无此能力的情况下执行（fail closed），而不在审批前执行任何检索。

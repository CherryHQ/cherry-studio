# Agent Note: 为 Pi Durable 中的文本形式工具调用展示未执行工具提示

Status: implemented

[English](2026-12-01-pi-durable-text-form-tool-call-notice.md) | 中文

## 问题

在使用 `pi-durable` 运行时且本地模型从不输出结构化 `tool_calls` 时，模型会在回复中以纯文本写出 JSON 工具调用并编造命令输出（[Issue #26028](https://github.com/CherryHQ/cherry-studio/issues/26028)）。尽管请求携带了完整的工具定义，Pi Durable 只执行结构化调用，因此实际上没有任何工具运行；但所有交互式与非交互式产品界面都将这段文本呈现得与已完成工具执行无异。

## 决策

在已提交最终答复的首个可见文本分片上记录唯一的产品层事实：`providerMetadata.cherry.toolExecutionNotice = 'no-tool-executed'`。交互式消息视图会在该文本分片上方展示本地化警告提示；非交互式文本出口（跨会话投递结果行、定时任务结果和渠道回复）会在文本开头前置一次本地化提示，且 `AgentSessionDeliveryService` 会等待待决回复结算完成后再定稿投递结果。该提示绝不写入原生 `pi-durable` 对话记录，`readSessionHistory` 在为新原生绑定重建产品历史上下文时也会剥离 `toolExecutionNotice`。

仅当以下四个保守条件全部满足时才发出提示，以避免影响普通文本、真实工具执行和示例说明：

- 原生运行正常完成，且整次运行中已执行或尝试的结构化工具调用与工具结果数量均为零（`paused`、截断和报错回合均排除）。
- 产出该已提交答复的历史请求确实提供了工具，依据按位置记录的 `pi.system` / `contextSources.tools` 条目（含继承的工具声明和 `beforeRequest` 后的生效工具列表）解析，在恢复路径上不读取当前配置。
- 最终可见助手文本（排除思考/推理块）中包含独立的完整 JSON 对象（裸文本或无语言标注/`json` 围栏代码块内），其 `name` 或 `tool` 字段与提供的工具名精确区分大小写匹配，且 `arguments` 为普通 JSON 对象。
- 所属用户输入不是明确的示例、格式演示、引用或禁止执行请求。

## 考虑过的替代方案

- 解析文本形式的 JSON 调用并执行——会扩大执行面，并在没有结构化工具调用契约与审批路径的情况下执行不受信任的模型文本。
- 新增消息分片类型或布局元素——`providerMetadata.cherry` 通道已存在，可在不改变分片身份、不要求所有分片消费者适配新联合类型的前提下承载产品层事实。
- 在提示词中要求模型不要编造工具输出——提示词不是产品契约，模型忽略指令时仍无法改变产品界面呈现的内容。
- 直接将该回合标记为错误失败——模型产出了合法的已完成文本答复，只是没有执行工具，并非运行时或传输故障。

## 影响

分类器仅读取最终可见助手文本与所属用户输入，因此对“运行 pwd”和“展示运行 pwd 的 JSON，不要执行”产生相同答复时，依赖用户输入启发式规则加以区分；规则未覆盖的新示例或禁止执行措辞仍可能触发提示。未闭合代码围栏、XML 工具标签、非 JSON 围栏、字符串化的 `arguments`、字段别名以及仅靠散文编造执行结果的文本仍有意不予检测。

导出、doctor 诊断、通知预览、MCP 证据及其他运行时不在本次范围内，另行跟踪。让不支持工具调用的本地模型发出真实结构化 `tool_calls` 不属于本次修复范围。

## 验证

- Regression — `packages/agent-runtime-pi-durable/tests/replyHistory.test.ts`（5 项通过）：`resolves inherited historical tool offers, disables tools on later turns, and proves zero vs non-zero tool activity per run` 与 `uses effective post-beforeRequest tool declarations via runtime.readReply`。
- Regression — `src/shared/data/types/__tests__/uiParts.test.ts`（42 项通过）：`accepts toolExecutionNotice when set to no-tool-executed and rejects arbitrary strings` 与 `writes toolExecutionNotice onto a TextUIPart while preserving text, state, and existing metadata`。
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`（134 项通过，1 项仅限 Windows 跳过）：`Case 1 (%s): marks fabricated text-form tool calls and prepends notice on delivery`（`standalone`、`fenced`）、`Case 2: executes real write tool calls without regressing or emitting a false notice`、`Case 3: enforces conservative classification, example exclusion, and non-success terminal gates` 与 `Case 4: isolates runs across turns, recovers with historical offers after tool removal, and keeps native transcript clean`。
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts`（`applies toolExecutionNotice when Stop races a completed Durable run`、`holds delivery settlement for a followed completed reply and decorates it once drained`、`applies toolExecutionNotice during native-run-complete before subsequent turn events proceed`）、`AgentSessionDeliveryService.test.ts`（`defers delivery finalization while reply settlement is pending and finalizes once released`）与 `sessionHistory.test.ts`（`strips product toolExecutionNotice from reference history while keeping assistant text and other metadata`）。
- Regression — `src/main/ai/agents/__tests__/runAgentTask.test.ts`（`starts task execution result with the no-tool-executed notice when flagged and leaves unflagged replies unchanged`）与 `src/main/ai/streamManager/listeners/__tests__/ChannelAdapterListener.test.ts`（`prepends the no-tool-executed notice once before sanitizing final channel delivery without affecting live updates`）；涉及的 10 个 `main` 测试文件共 793 项通过、1 项仅限 Windows 跳过。
- Regression — `src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx`（112 项通过）：`renders the localized no-tool-executed alert above a flagged assistant text part and omits it otherwise`。

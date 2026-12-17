# Agent Note: 内置 ask_expert 工具与 Agent 级专家模型

Status: proposed

[English](2026-10-30-ask-expert.md) | 中文

## Problem

一个 Agent 全程只运行在单一执行模型上。对于常规工具循环，低成本、高速度的执行模型是合理默认；但在少数高杠杆节点——敲定架构方案、跳出连续失败循环、验收任务是否真正完成——引入更强的复核模型价值显著。为了这些节点而全程使用昂贵强模型成本过高，且部分供应商本身并不提供多档位模型组合。

Anthropic 的服务端 advisor 工具（#14170）从未在 Cherry Studio 中落地，仅限 Anthropic 一方模型，且早期 beta 请求头已失效（#16135）。跨任意供应商的用户仍缺少一种内置、与供应商无关的方式，为 Agent 指定按需咨询的更强专家模型。

## Proposal

在 Agent 上新增可空的 `expertModel` 配置（`agent.expert_model` 外键关联 `user_model(id)` 且带 `ON DELETE SET NULL`），并在进程内 `cherry-tools` MCP 服务中新增内置咨询工具 `ask_expert`。

### 运行时范围与条件暴露

- **支持范围**：仅面向挂载 `cherry-tools` 的 `claude-code` 与 `pi-durable` 运行时。`local` Agent 不挂载 `cherry-tools`，因此 `AgentService` 应对 `type === 'local'` 拒绝 `expertModel`（与 `model`、`planModel`、`smallModel` 保持一致）。
- **按配置条件注册**：通过 `resolveAgentMcpToolExposure` 控制，仅在配置了 `expertModel` 时才注册 `ask_expert`。未配置的 Agent 不承担任何工具 schema token 开销，也不会发起无意义的失败调用；同时将该标志纳入 `claude-code`（`agentSessionWarmup.ts`）和 `pi-durable`（`piConnectionSignature.ts`）的连接重建签名，确保开关变更即时生效。
- **发现性与运行时安全元数据**：暴露时声明 `_meta: { [MCP_ALWAYS_LOAD_META_KEY]: true }`（避免在 `pi-durable` 中被隐藏到 `tool_search` 后）、`annotations: { readOnlyHint: true }`、`callers: ['model']`（阻止 `codemode` 循环脚本误调用），并在 `buildAgentPrompt.ts` 注入简洁的条件使用指引；慢速咨询优先经 `tasks.runAsTaskIfSupported(...)` 执行。

### 咨询契约与执行安全

- **严格定向、单轮、无工具调用**：通过 `AiService.generateText` 调用时显式传入 `contextOwner: 'caller'` 与 `requestOptions: { maxRetries: 0 }`，避免全局 `chat.retry.fallback_model_ids` 在遇错时静默切到其他（可能更弱的）模型；调用前校验目标供应商与模型存在、已启用且支持对话。
- **推理模型兼容**：不得硬编码过小的 `maxOutputTokens`（如 `4096`）或会触发 Claude 推理模型 HTTP 400 的固定 `temperature`，并按目标模型声明的推理控制安全启用推理能力。
- **输入上限、预算与超时**：采用精简自包含输入（`objective`、`context`、`question_type` 及可选 `attempts`、`boundaries`、`output_format`，去掉无用字段），用显式定界符隔离不可信上下文，按全部字段总字符数执行上限检查；增加显式超时与中止传播；按单连接会话限制成功调用次数（默认 8 次；调用失败与用户中止不扣减预算，并发调用各自捕获准确序号）。
- **用量归属**：将专家模型的 token 消耗归属到对应 Agent 会话，而非无主的 `'chat'` 用量。
- **UI 与自配置对齐（待 Spec 评审确认）**：在改版后的分页 `AgentEditDialog` 中放置专家模型选择器（使用 AI-SDK 聊天模型过滤器而非执行器运行时过滤器），并确认是否同步接入 `agentConfigTool` / `ProfilePaneSettings`，同时维持现有隐藏 `planModel`/`smallModel` 的设计。

## Alternatives considered

- **采用 Anthropic 服务端 advisor 工具**——放弃：绑定 Anthropic 一方模型且强耦合供应商 beta 请求头（#16135）。
- **无条件注册 `ask_expert` 并在未配置时返回 `not_configured` 错误**——放弃：会向所有 Agent 会话白白注入约 1,800 字符 schema 并诱发无效调用。
- **复用 `planModel` / `smallModel`**——放弃：二者是面向特定运行时的别名，已在当前 `AgentEditDialog` 中隐藏，与跨供应商 AI-SDK 咨询模型概念不同。
- **全局设置单一专家模型**——放弃：会在用户未显式开启的情况下让所有 Agent 静默产生额外费用。
- **以可调用工具的子代理形式运行专家**——放弃：会复制执行器的工具循环与延迟，而非提供有界的第二意见。

## Acceptance criteria

- AC1 — 新增带 `ON DELETE SET NULL` 的可空 `agent.expert_model` 外键列，通过迁移链检查，且 `AgentService` 对 `type === 'local'` 的 Agent 拒绝设置 `expertModel`（verification: unit）
- AC2 — Agent 设置界面提供按 AI-SDK 聊天模型过滤的专家模型选择器，设置、修改与清空 `expertModel` 完整往返生效，且不影响 `planModel` 与 `smallModel`（verification: renderer）
- AC3 — 未配置 `expertModel` 时 `cherry-tools` 不注册 `ask_expert`；配置后在 `claude-code` 与 `pi-durable` 上以 always-load、只读、仅模型调用元数据暴露，附带提示词引导并接入连接重建签名（verification: unit）
- AC4 — `ask_expert` 严格向所选已启用模型发起单轮无工具调用且禁用全局回退，兼容推理模型而不强制温度或过低输出上限，正确传播超时/中止并将 token 用量归属至所属 Agent 会话（verification: unit）
- AC5 — 调用供应商前对全部输入字段总长度设限并隔离不可信上下文，并发调用序号准确，失败或中止不消耗会话预算，超出预算以 `max_uses_exceeded` 拒绝（verification: unit）
- AC6 — 全部支持的渲染层语言目录包含完整翻译并通过 `pnpm i18n:check`（verification: unit）

## Risks

- **Token 开销。** 已配置的 Agent 最多可在单会话内调用专家模型至预算上限。Agent 级显式开启、无全局默认、仅模型可调与输入长度上限共同控制风险；若维护者倾向每次调用弹出确认以增强费用透明度，可在实现前将审批策略由 `auto` 调整为 `required`。
- **无法自动读取完整对话历史。** 客户端跨供应商工具无法直接看到会话上下文，建议质量取决于执行器提炼问题的清晰度。
- **预算按连接会话计数。** 计数器驻留在每会话的 `cherry-tools` 实例上，重连后会重置；跨重连持久化台账不在首层范围内。
- **UI 信息密度膨胀。** `AgentEditDialog` 近期刚精简掉 `planModel` 与 `smallModel`，`expertModel` 放在 `Advanced` 还是 `Run` 分页需在代码实现前先由维护者拍板。

# Agent Note：对启用推理的 OpenAI 请求省略采样参数

Status: implemented

[English](2026-12-26-openai-reasoning-sampling-params.md) | 中文

## 问题

OpenAI 推理模型在推理开启或始终开启时会拒绝 `temperature` 和 `top_p`（见 `#28940`）。在[已归档的模型采样支持笔记](../../archived/bug-fix/2026-11-18-model-sampling-support.md)记录的基础过滤规则之外，仍有四类缺口会让采样参数漏进外发请求或被过早误删：

- 带中转前缀、命名空间或路由后缀的模型 ID（如 `openai/gpt-5.5`、`openai/gpt-5.6-luna:online`）会绕过裸 ID 判定。
- 采样参数在合并 `customParameters` 和 API 网关 `callOverrides` 之前就被计算，且 `translateService.resolveRequestParameters` 等前置调用方会在自定义 `reasoning_effort: 'none'` 覆盖生效前提前丢弃已开启的 `temperature`/`topP`。
- 按 schema 过滤参数的原生 SDK 命名空间（如 `openai`）会丢弃不会被序列化的别名字段（`reasoning_effort`、嵌套 `reasoning`、`thinking` 和 `extra_body`），而 `bodyParams` 仍会决定实际发包，OpenRouter 的嵌套 `reasoning` 也会与顶层 effort 别名竞争；同时空白 `reasoningEffort` 字符串在兼容 Chat Completions 适配器上可能覆盖同级的有效 `reasoning_effort`。
- `ProviderRegistryService` 和 `ModelService` 会把用户的 `userDefaultReasoningEffort` 复制到 `model.reasoning.defaultEffort`，在省略推理参数时容易被误判为服务端默认开启推理。

## 决策

将 OpenAI 推理采样策略保持在主进程 `src/main/ai/utils/modelParameters.ts` 与 `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts` 中：

- 对模型 ID 做归一化（`normalizeOpenAIModelId`）并解析点号/连字符次版本号且避免误判日期快照（`gpt-5-2025-08-07`），将模型归类为 `'always-omit'`（o 系列、GPT-5.0、GPT-6+、`selectableEfforts` 不含 `'none'` 的 GPT-5.1+ 以及 Codex/Pro 兜底）、`'omit-when-active'`（支持 `'none'` 的 GPT-5.1+）或 `'none'`（图像变体、非推理聊天变体、`gpt-oss`、GPT-4* 以及非 OpenAI 模型）。
- 仅在 `stripUnsupportedModelParams` 中执行 OpenAI 推理采样省略（不再放在 `getTemperature` / `getTopP` 中），使翻译等前置调用方保留已开启的采样参数直到端点投影和自定义覆盖项合并完成；Claude 与推理相关的 `temperature` 省略和 `topP` 钳制继续留在 `getTemperature` / `getTopP`。
- 通过 `getCatalogDefaultReasoningEffort` 读取模型目录本身的服务端默认值（优先取 `control.default`，存在 `userDefaultReasoningEffort` 时忽略 `reasoning.defaultEffort`），让 `'omit-when-active'` 模型仅在目录默认值处于激活状态（`!== 'none'`）时于 `omit` 情形省略采样参数。
- 在序列化前通过 `stripBlankReasoningEffortAliases` 剔除当前 `providerOptions` 命名空间里的空白 `reasoningEffort` / `reasoning_effort` 别名，避免空白字符串在兼容适配器上覆盖同级有效 effort。
- 在 `buildAgentOptions` 合并 `callOverrides.providerOptions` 之后，通过按适配器 schema 感知的 `readProviderOptionsReasoningKind` 解析 `effectiveReasoning`（`openai` 在接受 `reasoningEffort` 前先核对与 `@ai-sdk/openai` 一致的原生 Responses 线模型 ID、`forceReasoning` 与 `supportedReasoningEfforts` 资格，`open-responses` 则直接接受 `reasoningEffort`；`xai` 只读 `reasoningEffort`；`anthropic`/`google-vertex-anthropic` 只读 `thinking`/`effort`；`google`/`google-vertex` 只读 `thinkingConfig`/`thinkingLevel`；`bedrock` 只读 `reasoningConfig`；`openrouter` 优先读嵌套 `reasoning`，再读 `reasoning_effort` 与 `extra_body`；透传型兼容适配器读 `reasoningEffort`、`reasoning_effort`、嵌套 `reasoning`、`thinking` 与 `extra_body`），随后再回退到 `bodyParams` 与 `bodyParams.extra_body`。
- 基于按端点投影后的 `invocationModel` 和覆盖后的 `effectiveReasoning` 调用 `stripUnsupportedModelParams(params, invocationModel, provider, effectiveReasoning)`，保持 `provider` 为第 3 个参数、`reasoning` 为第 4 个参数。

## 考虑过的替代方案

- 在 `patches/@ai-sdk__openai@3.0.150.patch` 中无条件剥离采样参数：未采用，因为通过 Responses 路由的第三方推理模型可以接受采样参数。
- 把 OpenAI 推理采样辅助函数放到 `src/shared/`：未采用，因为渲染进程没有调用方，留在 `src/main/` 可以避免扩大改动影响范围。
- 在 `getTemperature` / `getTopP` 中拦截 OpenAI 推理采样：未采用，因为 `translateService.resolveRequestParameters` 会在合并自定义覆盖项前调用它们，导致 `customParameters` 将 `reasoning_effort` 设为 `'none'` 时已开启的采样参数被提前丢弃。
- 对所有推理模型禁用采样参数：未采用，因为非 OpenAI 推理模型（如 `qwen3-max`、`deepseek-v3.2`、`doubao-seed-*`）以及将推理设为 `'none'` 的 GPT-5.1+ 请求仍支持采样参数。
- 先检查 `bodyParams` 再检查 `providerOptions` 或忽略 SDK 命名空间 schema：未采用，因为在 `createCustomParamsFetch` 中 SDK 序列化的 `providerOptions` 会覆盖 `bodyParams`，而原生命名空间里不会被序列化的别名会被 SDK 丢弃，不应遮蔽 `bodyParams`。

## 影响

界面对话、翻译、自定义参数和 API 网关覆盖路径上的 OpenAI 推理请求不再同时发送冲突的 `temperature` 和 `top_p`，同时覆盖带命名空间和路由后缀的中转模型 ID。非 OpenAI 推理模型、关闭或未启用推理的 GPT-5.1+ 请求以及翻译反向覆盖请求继续保留采样参数。兼容 Chat Completions 请求体上的有效 effort 也不再被空白别名覆盖。无需修改数据库结构、偏好设置键、IPC 格式、补丁文件或共享模块。

## 验证

- Regression — `pnpm test:main src/main/ai/utils/__tests__/modelParameters.test.ts`（154 项通过）：验证模型 ID 归一化、日期快照处理、始终省略/按激活省略/非 OpenAI 策略、忽略 `userDefaultReasoningEffort` 的目录默认值判定、Gemini 3 `topK` 剥离，以及 OpenAI 推理采样省略从 `getTemperature` / `getTopP` 延后至 `stripUnsupportedModelParams`。
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts`（425 项通过）：验证按适配器 schema 区分的覆盖后 `effectiveReasoning` 优先级（含忽略 `openai.reasoning_effort`/`openai.reasoning` 以及在带前缀模型 ID 上省略的 `openai.reasoningEffort`）、剔除空白 `reasoningEffort` 及 Chat Completions 发包验证、OpenRouter 嵌套 `reasoning`、按端点投影的 `invocationModel`、翻译反向覆盖保留以及自定义关闭项过滤。
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/openaiReasoningSampling.aimock.integration.test.ts`（10 项通过）：通过 `@copilotkit/aimock` 回环 HTTP 服务端经由 `AiService.generateText` 与 `translateService.resolveRequestParameters` 端到端验证 Responses 与 Chat 两种 HTTP 400 拒绝守卫、启用推理时省略采样、关闭推理时保留采样、翻译反向覆盖与启用推理路径、平铺 `reasoning` 优先于被忽略或被省略的 `openai` 别名，以及兼容 Chat Completions 下的空白 `reasoningEffort` 处理。
- Regression — `pnpm test:main src/main/ai/provider/__tests__/openaiResponsesSamplingParamsPatch.test.ts src/main/ai/provider/__tests__/reasoningModelTransform.test.ts src/main/features/apiGateway/adapters/__tests__/providerOptionsMapper.test.ts src/main/services/translate/__tests__/translateService.test.ts`（125 项通过；全部 7 个套件共 714 项通过）：确认补丁行为未变、推理转换、网关映射与翻译调用方兼容。
- Regression — 对 5 个改动/新增 TS 文件运行 `pnpm exec oxfmt --check` 与 `pnpm exec oxlint --deny-warnings`，以及运行 `pnpm typecheck:node` 和 `pnpm docs:check`：确认格式整齐、零 lint 警告、类型检查通过并满足全部 11 项文档治理检查。

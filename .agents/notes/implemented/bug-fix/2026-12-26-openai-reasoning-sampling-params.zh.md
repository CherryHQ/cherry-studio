# Agent Note：对启用推理的 OpenAI 请求省略采样参数

Status: implemented

[English](2026-12-26-openai-reasoning-sampling-params.md) | 中文

## 问题

OpenAI 推理模型在推理开启或始终开启时会拒绝 `temperature` 和 `top_p`（见 `#28940`）。在[已归档的模型采样支持笔记](../../archived/bug-fix/2026-11-18-model-sampling-support.md)记录的基础过滤规则之外，仍有四类缺口会让采样参数漏进外发请求：

- 带中转前缀、命名空间或路由后缀的模型 ID（如 `openai/gpt-5.5`、`openai/gpt-5.6-luna:online`）会绕过裸 ID 判定。
- 采样参数在合并 `customParameters` 和 API 网关 `callOverrides` 之前就被计算，导致覆盖项开启推理后仍保留助手的 `temperature` 或 `topP`。
- 按 schema 过滤参数的原生 SDK 命名空间（如 `openai`）会丢弃未知的 `providerOptions.extra_body`，而 `bodyParams.extra_body` 仍会透传；同时 OpenRouter 的嵌套 `reasoning` 会与顶层 effort 别名竞争。
- `ProviderRegistryService` 和 `ModelService` 会把用户的 `userDefaultReasoningEffort` 复制到 `model.reasoning.defaultEffort`，在省略推理参数时容易被误判为服务端默认开启推理。

## 决策

将 OpenAI 推理采样策略保持在主进程 `src/main/ai/utils/modelParameters.ts` 与 `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts` 中：

- 对模型 ID 做归一化（`normalizeOpenAIModelId`）并解析点号/连字符次版本号且避免误判日期快照（`gpt-5-2025-08-07`），将模型归类为 `'always-omit'`（o 系列、GPT-5.0、GPT-6+、`selectableEfforts` 不含 `'none'` 的 GPT-5.1+ 以及 Codex/Pro 兜底）、`'omit-when-active'`（支持 `'none'` 的 GPT-5.1+）或 `'none'`（图像变体、非推理聊天变体、`gpt-oss`、GPT-4* 以及非 OpenAI 模型）。
- 通过 `getCatalogDefaultReasoningEffort` 读取模型目录本身的服务端默认值（优先取 `control.default`，存在 `userDefaultReasoningEffort` 时忽略 `reasoning.defaultEffort`），让 `'omit-when-active'` 模型仅在目录默认值处于激活状态（`!== 'none'`）时于 `omit` 情形省略采样参数。
- 在 `buildAgentOptions` 中合并 `callOverrides.providerOptions` 之后再解析 `effectiveReasoning`：先检查 `providerOptions[providerOptionsKey]` 再检查 `bodyParams`；对原生 schema 过滤 SDK（`openai`、`anthropic`、`google`、`vertex`、`xai`、`bedrock`）跳过 `providerOptions[key].extra_body`；在 OpenRouter 下让嵌套 `reasoning` 优先于无法识别的平铺 effort 键；并让空白 `reasoningEffort` 字符串回退到 `reasoning_effort`。
- 基于按端点投影后的 `invocationModel` 和覆盖后的 `effectiveReasoning` 调用 `getTemperature`、`getTopP` 与 `stripUnsupportedModelParams(params, invocationModel, provider, effectiveReasoning)`，保持 `provider` 为第 3 个参数、`reasoning` 为第 4 个参数。

## 考虑过的替代方案

- 在 `patches/@ai-sdk__openai@3.0.150.patch` 中无条件剥离采样参数：未采用，因为通过 Responses 路由的第三方推理模型可以接受采样参数。
- 把 OpenAI 推理采样辅助函数放到 `src/shared/`：未采用，因为渲染进程没有调用方，留在 `src/main/` 可以避免扩大改动影响范围。
- 对所有推理模型禁用采样参数：未采用，因为非 OpenAI 推理模型（如 `qwen3-max`、`deepseek-v3.2`、`doubao-seed-*`）以及将推理设为 `'none'` 的 GPT-5.1+ 请求仍支持采样参数。
- 先检查 `bodyParams` 再检查 `providerOptions`：未采用，因为在 `createCustomParamsFetch` 中 SDK 序列化的 `providerOptions` 会覆盖 `bodyParams`。

## 影响

界面对话、自定义参数和 API 网关覆盖路径上的 OpenAI 推理请求不再同时发送冲突的 `temperature` 和 `top_p`，同时覆盖带命名空间和路由后缀的中转模型 ID。非 OpenAI 推理模型以及关闭或未启用推理的 GPT-5.1+ 请求继续保留采样参数。无需修改数据库结构、偏好设置键、IPC 格式、补丁文件或共享模块。

## 验证

- Regression — `pnpm test:main src/main/ai/utils/__tests__/modelParameters.test.ts`（211 项通过）：验证模型 ID 归一化、日期快照处理、始终省略/按激活省略/非 OpenAI 策略、忽略 `userDefaultReasoningEffort` 的目录默认值判定，以及与 OpenAI 规则并存的 Gemini 3 `topK` 剥离。
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts`（412 项通过）：验证 `providerOptions`、`bodyParams`、`extra_body`、OpenRouter 嵌套 `reasoning`、空白 `reasoningEffort`、按端点投影的 `invocationModel` 以及 Responses 与 Chat Completions 自定义关闭项过滤下的覆盖后 `effectiveReasoning` 优先级。
- Regression — `pnpm test:main src/main/ai/provider/__tests__/openaiResponsesSamplingParamsPatch.test.ts src/main/ai/provider/__tests__/reasoningModelTransform.test.ts src/main/features/apiGateway/adapters/__tests__/providerOptionsMapper.test.ts src/main/services/translate/__tests__/translateService.test.ts`（125 项通过；全部 6 个套件共 748 项通过）：确认补丁行为未变、推理转换、网关映射与翻译调用方兼容。
- Regression — 对 4 个改动 TS 文件运行 `pnpm exec oxlint --deny-warnings`，以及运行 `pnpm typecheck:node` 和 `pnpm docs:check`：确认零 lint 警告、类型检查通过并满足全部文档治理检查。

# Agent Note：跨 AI SDK 供应商兼容非标准流式 tool_calls

Status: implemented

[English](2026-12-23-streaming-tool-calls-compat.md) | 中文

## 问题

第三方 OpenAI 兼容中转以及部分上游供应商会返回违反严格 OpenAI Chat Completions 约定的流式 `tool_calls` 分片（GitHub issue #12397）：在真实工具名到达前先发送 `function.name` 缺失、`null` 或空白的骨架分片；在流尾部追加空骨架；在续传分片中切换 `tool_calls[].id`；在每次增量中重复累积的 `function.arguments` 前缀；或在 `function.name` 到达前因 `length`、`content_filter` 或 EOF 截断。上游 `@ai-sdk/provider-utils` 会在首个骨架分片处直接抛出 `Expected 'function.name' to be a string.`，多个供应商适配器还存在更严格的 Zod schema 限制（`function.name` 不可为 `null`、`toolCall.id` 必填，或各自维护独立解析逻辑）。此外，`apiGateway` 将无状态码的 `AI_InvalidResponseDataError` 映射为 HTTP 500 而非 502，且历史消息回放路径会透传纯空白工具名。

## 决策

- 在 `patches/@ai-sdk__provider-utils@4.0.69.patch`（`StreamingToolCallTracker`）中集中实现宽容的 `Pending → Active` 状态机：在 `function.name` 到达前暂存前置未命名分片、将续传切换的 `id` 映射到对应 `index` 的活跃调用、按 `index` 隔离 `resolveToolCall` 查找、去除重复累积的 `arguments` 前缀，并在流结束时结合 `finishReason` 安全 flush（忽略空骨架以及 `length`/`content-filter`/EOF 截断，同时对非截断且带非空参数的未命名调用继续报错）。
- 将 `@ai-sdk/*` 供应商包统一对齐至 `ai-v6`（`@ai-sdk/provider@3.0.19` 与 `@ai-sdk/provider-utils@4.0.69`，包括将 `@ai-sdk/openai-compatible` 升至 `2.0.96` 并移除旧版 `deepseek` override），使 `@ai-sdk/openai-compatible`、`@ai-sdk/deepseek`、`@ai-sdk/openai`、`@ai-sdk/groq`、`@ai-sdk/xai`、`@ai-sdk/mistral` 保持薄补丁并共享同一套状态机。
- 对未共享该 tracker 的供应商应用对等兼容：在自带打包 `provider-utils` 的 `patches/@openrouter__ai-sdk-provider@2.10.0.patch` 中内联相同状态机；在 `patches/ollama-ai-provider-v2@3.3.1.patch` 中忽略空白 `function.name` 骨架并避免对字符串参数二次序列化。
- 加固 `src/main/features/apiGateway/errors.ts`，将无状态码的 `AI_InvalidResponseDataError` 映射为 HTTP 502 并向外部返回安全错误文案（内部鉴权调用保留诊断信息）；同时在 `src/main/ai/messages/messageRules.ts` 及 OpenAI、Anthropic、Gemini 网关转换器中过滤空白工具名。

## 考虑过的替代方案

- 在每个 `@ai-sdk/*` 供应商补丁中重复拷贝状态机逻辑被否决，因为这会成倍放大补丁体积并增加后续升级漂移风险。
- 在 AI SDK 之外通过自定义 HTTP `fetch` 包装层改写原始 SSE 响应被否决，因为各供应商协议 schema、非 SSE 的 NDJSON（Ollama）以及 finish-reason/metadata 处理本就归属于 SDK 流式解析层。
- 维持旧版 `@ai-sdk/*` 并长期背负大型历史补丁被否决，因为对齐 `ai-v6` 可以同时瘦身现有的 `@ai-sdk/google` 与 `@ai-sdk/anthropic` 补丁，并让所有供应商统一收敛到 `provider-utils@4.0.69`。

## 影响

- 后续升级 `@ai-sdk/*`、`@openrouter/ai-sdk-provider` 或 `ollama-ai-provider-v2` 时，必须确认上游已原生支持或保留对应的 `StreamingToolCallTracker` 容错与 chunk schema 放宽，避免误删补丁导致回归。
- 相对上游 `@ai-sdk/provider-utils` 的严格契约有两处有意差异：首个分片缺失 `function.name` 时改为暂存等待有效工具名或非截断 flush 校验；尾部空骨架不再发出多余的空 `tool-input-delta`。
- 不涉及数据库 schema、IPC 契约或用户配置格式变更。

## 验证

- Regression — 对受影响的 24 个供应商、消息规则与网关测试文件运行 `pnpm test:main`（含 `streamingToolCallCompatPatches.test.ts`、`streamingToolCallCompat.aimock.integration.test.ts`、`openaiCompatibleToolCallSkeletonPatch.test.ts`、`mistralToolCallIdOptionalPatch.test.ts`、`errors.http.test.ts`、`emptyToolName.serialization.test.ts` 与 `messageRules.test.ts`），验证全部 8 类供应商的流式兼容、基于 `@copilotkit/aimock` 真实 TCP HTTP 的多轮回放以及网关 502 与空白工具名过滤。
- Regression — 运行 `pnpm exec vitest run --project aiCore --project ai-sdk-provider` 与 `pnpm exec tsc --noEmit -p tsconfig.node.json --composite false`，验证 `ai-v6` 对齐后的包及下游供应商封装。

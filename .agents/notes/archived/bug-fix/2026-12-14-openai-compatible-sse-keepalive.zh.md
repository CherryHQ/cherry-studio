# Agent Note: 在 OpenAI 兼容聊天流中过滤独立的 `: keepalive` SSE data 事件

Status: implemented

[English](2026-12-14-openai-compatible-sse-keepalive.md) | 中文

## Problem

`eventsource-parser@3.1.1` 按照 WHATWG SSE 规范忽略裸 `: keepalive` 注释。有些自定义 OpenAI 兼容中转会把心跳包装成 `data: : keepalive` 或 `data:: keepalive`。在 `@ai-sdk/provider-utils` 中，`parseJsonEventStream` 只跳过 `[DONE]`，因此会把 `": keepalive"` 交给 `safeParseJSON`。由此产生的 `AI_JSONParseError` 使 `@ai-sdk/openai-compatible` 发出 `error` 块。如果心跳最先到达，`Agent.stream()` 会立即中止本轮对话，用户只看到通用解析错误，收不到助手回复。

## Decision

`src/main/ai/utils/sseKeepaliveFilter.ts` 仅导出 `withSseKeepaliveFilter(baseFetch)`。在 `src/main/ai/provider/config.ts` 的 `resolveProviderAiSdkConfig` 末尾，仅当解析后的配置满足 `config.providerId === 'openai-compatible'` 且端点为 `OPENAI_CHAT_COMPLETIONS` 或 `undefined` 时，才在 `withReasoningParamFallback` 外层、`httpTraceFetch` 内层加上过滤器。原样传递 `(input, init)` 可保留 `HTTP_TRACE_FINAL_BODY_SLOT` 和 `AbortSignal`。

过滤器只处理响应体不为 null的 2xx 响应，且要求 `Content-Type` 中第一个分号前的媒体类型去除首尾空白并转为小写后严格等于 `text/event-stream`。其余情况直接返回原 `Response` 实例。重建响应时会移除可能失效的 `content-length` 和 `content-encoding` 响应头。

在 `TextDecoderStream` 和 `TextEncoderStream` 之间，转换流用五个状态单次扫描输入。它只暂存最长 17 个字符的候选行和后续注释，按 `MAX_HELD_CHARS = 256` 限制暂存长度。其余内容立即转发，前置注释和透传状态下不含换行符的分块可整块转发。这样，即使事件迟迟没有结束，`eventsource-parser@3.1.1` 也能执行 `@ai-sdk/provider-utils@4.0.69` 设置的 `maxBufferSize` 限制（67,108,864）。

遇到空行时，若唯一的非注释行严格等于 `data: : keepalive` 或 `data:: keepalive`，转换流就将暂存内容和终止空行替换为一行 SSE 注释 `: <omitted keepalive>\n`。若出现其他字段、后续注释超限或流结束时事件尚未终止，则原样透传。

## Alternatives considered

- 在 `patches/` 下添加补丁更接近 `parseJsonEventStream`，但非标准心跳来自中转。`pnpm-workspace.yaml` 有意对全局锁定版本的 `@ai-sdk/provider-utils` 保持无补丁状态。绑定版本的补丁需要在频繁升级时同时维护 CJS 和 ESM 两套产物，仍无法覆盖 `@openrouter/ai-sdk-provider` 内联的解析器。
- 若对所有提供商过滤，只含包装心跳的流就可能从报 `AI_JSONParseError` 变成静默返回空回复。`@ai-sdk/openai` 的 Chat 和 Responses、`@ai-sdk/open-responses` 及 `@openrouter/ai-sdk-provider` 都将 `finishReason` 初始化为 `{ unified: 'other' }`。兼容聊天适配器已有 `finishReason == null` 检查，无需额外记录状态就能识别空流并按原有路径报错。
- 逐行正则替换可能把 `data: : keepalive\ndata: {"choices":[]}\n\n` 这样的单个畸形事件误修成合法 JSON。在下游 `LanguageModelMiddleware` 中吞掉错误也无法撤销适配器已设置的 `finishReason = 'error'`，因而无法恢复纯心跳流应有的失败行为。

## Consequences

聊天流中夹带裸心跳或独立的包装心跳时，助手可以正常完成回复。只含裸心跳或包装心跳的流仍沿用兼容聊天适配器已有的 `MissingFinishReasonError` 失败路径。其他畸形 JSON 仍报 `AI_JSONParseError`，分类保持为 `parse`。

过滤器不处理缺少媒体类型或媒体类型并非 SSE 的响应，也不处理与字面量不符的变体和命名事件。`newapi`、`aihubmix`、`dmxapi` 和 `cherryin` 等多后端扩展与 Responses 路由共用同一个 fetch 函数，因此保持原样。

即使流以包装心跳结束且没有 `[DONE]`，注释开头的 `:` 也能让解析器确认前一个仅用 CR（`\r\r`）分隔的事件边界并派发该事件。`httpTracePayloads.serializeBody` 保留这行注释，因此失败消息的 HTTP 跟踪记录可区分纯包装心跳响应和空响应。对于失败的 HTTP 跟踪记录，`serializeBody` 在检测 SSE 前移除一个前导 BOM，并识别 CRLF、CR 和 LF 三种换行符。它使用 LF 拼接同一事件的各个 `data:` 字段，再对完整 JSON 统一脱敏，覆盖跨行的敏感值和敏感容器。对于无效 JSON 或包含无法识别字段的事件，每个事件只输出一个省略标记。序列化时保留与 `: keepalive`、`: <omitted keepalive>` 和 `event: error` 完全匹配的行，其他注释和元数据不写入导出的响应体。空行标志着新事件的开始，流结束时最后一个已捕获的事件也遵循相同的脱敏规则。

## Verification

- Regression — `pnpm test:main` 运行了 `sseKeepaliveFilter.test.ts`（46）、`config.test.ts`（178）和 `sseKeepalive.integration.test.ts`（31）共 3 个文件的 255 项测试，全部通过。覆盖跨分块的事件边界、注释超限时原样透传、解析器缓冲上限和适配器隔离。
- Regression — `sseKeepalive.integration.test.ts`: 在仅用 CR 分隔且没有 `[DONE]` 的真实 HTTP 流中，SDK 能在末尾包装心跳前收到 `OK`/`stop`，也能在 `stop` 后遇到畸形帧时报出 `AI_JSONParseError`（`parse`）。通过生产环境的 fetch 组合验证，空响应、纯裸心跳和纯包装心跳均触发 `MissingFinishReasonError`，且失败跟踪记录各不相同。
- Regression — `pnpm test:main` 运行了可观测性和 `customFetch` 共 3 个文件的 54 项测试（`httpTraceFetch.test.ts` 20、`applyHttpTrace.test.ts` 3、`customFetch.test.ts` 31），全部通过。`DiagnosticBundleService.test.ts` 另有 39 项通过（7 个文件共 348 项）。`oxfmt --check`、`oxlint --deny-warnings`、`typecheck:node`、`docs:check` 和 `check --plan` 均以 0 退出。
- Regression — 故障注入复现了仅用 CR 分隔的失败跟踪记录泄露 `access_token` 原值、多行事件泄露可独立解析的 JSON 字符串片段、包装心跳后的无前缀续行泄露敏感字段，以及带前导 BOM 的未过滤响应泄露敏感值。按事件序列化后，拼接得到的有效 JSON 会统一脱敏，格式错误或存在歧义的事件会被省略。回归用例还验证了任意元数据不会被导出、流结束时敏感容器仍会脱敏、在 JSON 字符串内部断行的内容仍被判定为无效，以及空行后的事件能恢复正常处理。
- Regression — `pnpm test:main`: 故障注入证实，绕过过滤器会导致包装心跳再次中断回复，放宽为匹配任意冒号前缀则会误删 `data: : error`。

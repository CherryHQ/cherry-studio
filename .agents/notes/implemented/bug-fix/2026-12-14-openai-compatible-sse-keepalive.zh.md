# Agent Note: 在 OpenAI 兼容聊天流中过滤独立的 `: keepalive` SSE data 事件

Status: implemented

[English](2026-12-14-openai-compatible-sse-keepalive.md) | 中文

## Problem

`eventsource-parser@3.1.1` 按照 WHATWG SSE 规范忽略裸 `: keepalive` 注释。有些自定义 OpenAI 兼容中转会把心跳包装成 `data: : keepalive` 或 `data:: keepalive`。在 `@ai-sdk/provider-utils` 中，`parseJsonEventStream` 只跳过 `[DONE]`，因此会把 `": keepalive"` 交给 `safeParseJSON`。由此产生的 `AI_JSONParseError` 使 `@ai-sdk/openai-compatible` 发出 `error` 块。如果心跳最先到达，`Agent.stream()` 会立即中止本轮对话，用户只看到通用解析错误，收不到助手回复。

## Decision

`src/main/ai/utils/sseKeepaliveFilter.ts` 仅导出 `withSseKeepaliveFilter(baseFetch)`。在 `src/main/ai/provider/config.ts` 的 `resolveProviderAiSdkConfig` 末尾，仅当解析后的配置满足 `config.providerId === 'openai-compatible'` 且端点为 `OPENAI_CHAT_COMPLETIONS` 或 `undefined` 时，才在 `withReasoningParamFallback` 外层、`httpTraceFetch` 内层加上过滤器。原样传递 `(input, init)` 可保留 `HTTP_TRACE_FINAL_BODY_SLOT` 和 `AbortSignal`。

过滤器只处理响应体不为 null的 2xx 响应，且要求 `Content-Type` 中第一个分号前的媒体类型去除首尾空白并转为小写后严格等于 `text/event-stream`。其余情况直接返回原 `Response` 实例。重建响应时会移除可能失效的 `content-length` 和 `content-encoding` 响应头。

在 `TextDecoderStream` 和 `TextEncoderStream` 之间，Web Streams 转换流每次缓冲一个事件，暂留分块末尾的 `\r`，以判断它是否与下一块组成 CRLF。遇到空行时，只有忽略 `:` 注释后恰好剩下一行且该行严格等于 `data: : keepalive` 或 `data:: keepalive`，才丢弃整个事件及其终止空行。裸注释、拼写变体、粘连的多行 `data`、含 `event:` 或 `id:` 的事件、畸形 JSON 以及流结束时尚未终止的事件均原样透传。

## Alternatives considered

- 在 `patches/` 下添加补丁更接近 `parseJsonEventStream`，但非标准心跳来自中转。`pnpm-workspace.yaml` 有意对全局锁定版本的 `@ai-sdk/provider-utils` 保持无补丁状态。绑定版本的补丁需要在频繁升级时同时维护 CJS 和 ESM 两套产物，仍无法覆盖 `@openrouter/ai-sdk-provider` 内联的解析器。
- 若对所有提供商过滤，只含包装心跳的流就可能从报 `AI_JSONParseError` 变成静默返回空回复。`@ai-sdk/openai` 的 Chat 和 Responses、`@ai-sdk/open-responses` 及 `@openrouter/ai-sdk-provider` 都将 `finishReason` 初始化为 `{ unified: 'other' }`。兼容聊天适配器已有 `finishReason == null` 检查，无需额外记录状态就能识别空流并按原有路径报错。
- 逐行正则替换可能把 `data: : keepalive\ndata: {"choices":[]}\n\n` 这样的单个畸形事件误修成合法 JSON。在下游 `LanguageModelMiddleware` 中吞掉错误也无法撤销适配器已设置的 `finishReason = 'error'`，因而无法恢复纯心跳流应有的失败行为。

## Consequences

聊天流中夹带裸心跳或独立的包装心跳时，助手可以正常完成回复。只含裸心跳或包装心跳的流仍沿用兼容聊天适配器已有的 `MissingFinishReasonError` 失败路径。其他畸形 JSON 仍报 `AI_JSONParseError`，分类保持为 `parse`。

过滤器不处理缺少媒体类型或媒体类型并非 SSE 的响应，也不处理与字面量不符的变体和命名事件。`newapi`、`aihubmix`、`dmxapi` 和 `cherryin` 等多后端扩展与 Responses 路由共用同一个 fetch 函数，因此保持原样。

仅用 CR（`\r\r`）分隔的流若以被丢弃的包装心跳结尾且没有 `[DONE]`，`eventsource-parser@3.1.1` 会缓冲前一事件末尾的 `\r`，导致该事件未派发，考虑到这种情况罕见且使用 LF、CRLF 或后续带有 `[DONE]` 的流均不受影响，过滤器不为此插入合成字节或跨事件延迟派发。

## Verification

- Regression — `pnpm test:main src/main/ai/provider/__tests__/sseKeepalive.integration.test.ts`: 在 `127.0.0.1` 上运行的 21 个真实 HTTP 用例全部通过。夹带裸心跳或包装心跳时均得到 `OK`/`stop`（修复前包装心跳会触发 `AI_JSONParseError`，出错文本为 `: keepalive`）。纯心跳流触发 `MissingFinishReasonError`。畸形帧、变体和粘连事件仍报 `AI_JSONParseError`（`parse`）。
- Regression — `pnpm test:main src/main/ai/utils/__tests__/sseKeepaliveFilter.test.ts src/main/ai/provider/__tests__/config.test.ts`: 验证 LF、CRLF、CR、UTF-8 和 BOM 输入按字节拆分时的精确事件边界、非 SSE 响应透传、取消传递、错误对象引用不变，以及其他适配器和非聊天端点不受影响。
- Regression — `pnpm test:main`: 覆盖 12 个文件的聚焦回归套件通过 `476/476`。故障注入证实，绕过过滤器会导致包装心跳再次中断回复，放宽为匹配任意冒号前缀则会误删 `data: : error`。

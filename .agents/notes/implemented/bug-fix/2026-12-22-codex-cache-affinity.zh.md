# Agent Note: Codex 多轮请求的缓存亲和性

Status: implemented

[English](2026-12-22-codex-cache-affinity.md) | 中文

## Problem

#29621 报告，即使前缀不变，OpenAI Codex 连续多轮请求的缓存读取量也经常为零。智能体请求已有缓存键，但传输层缺少两个路由请求头。清空上下文后，话题或计费会话仍可延续，同一会话下也可能有多个独立线程。

## Decision

对于 Codex，网关在有原生线程标识时用它派生 `prompt_cache_key`。只读查询分支继承父线程标识，以读取父线程的提示缓存。分支用量不计入父回合，分支的重试和传输故障也不触发父回合的恢复逻辑。用量仍归属原智能体会话。两种传输都优先保留显式配置的请求头，缺省时将缓存键写入 `session-id` 和 `x-client-request-id`。缺少缓存键时使用话题标识的哈希值。聊天每次请求（包括回退）仅在实际提供商为 Codex 时将最近的清空标记附加到话题标识。

Vercel 的 `@vercel/ai-sdk-openai-websocket-fetch` 负责连接复用、构造 `response.create` 和转换 SSE。ESM 补丁允许 Cherry 注入代理和握手头、观察首个事件并处理取消和异常断流。上游支持这些能力后即可移除补丁。

只有带会话标识的流式 Responses 请求可以复用 WebSocket。每轮发送完整请求。连接忙时，并发调用走 HTTP。Chromium 每轮为 WebSocket 选择路由，全局 Node 代理保留该选择，包括直连。一次性健康检查携带相同的路由头，直接走 HTTP SSE，避免静默连接耗尽探测时间。握手头、URL、代理配置或所选路由变化后，旧连接不再复用。登出和应用退出时关闭连接池。停机期间完成的令牌刷新无法再发起请求。

## Alternatives considered

仅补请求头仍需依赖 HTTP 的连接复用。增量请求会让重放依赖服务端状态。调整指令位置也会改变既有聊天请求体。

## Consequences

代理解析和升级共用五秒，连接建立后等待首个事件的时限为十五秒。首个事件前发生传输故障时回退到 HTTP SSE。五分钟冷却范围取决于故障阶段。代理解析失败时暂停整个端点，升级失败时暂停该端点的所选路由，新连接建立后若在首个事件前断开则仅暂停该会话。复用的连接失败后可在下一轮重连。开始输出后发生中断时交由 Pi Durable 恢复，不通过 HTTP 重放。取消时丢弃连接。401 仍交给现有 OAuth 重试逻辑处理，错误帧依次从嵌套错误、响应和外层事件中选取首个给出有效重试建议的来源。`Retry-After` 和 `Retry-After-Ms` 共同遵循这一优先级。连接亲和性不能保证缓存命中。

## Verification

- Regression — `gatewayModelBinding.test.ts` 验证只读预测复用父线程的缓存标识，子代理使用独立标识，且只有父回合上报用量。
- Regression — `AiService.test.ts` 验证 Codex 健康检查能在服务端接受升级但仅通过 HTTP SSE 返回数据时成功。
- Regression — `codexWebSocket.test.ts` 用本地服务验证连接复用、隔离、用量传递、PAC 变化、路由头变更、升级挂起、429 响应体截断、重试时机、故障恢复、取消和 OAuth 重试。
- Regression — `proxyStream.promptCacheKey.test.ts` 和 `PersistentChatContextProvider.compaction.test.ts` 检查线程和清空边界，并确认其他提供商行为保持不变。
- Regression — `buildAgentParams.test.ts` 检查回退请求头和包含顶层指令的序列化聊天请求。

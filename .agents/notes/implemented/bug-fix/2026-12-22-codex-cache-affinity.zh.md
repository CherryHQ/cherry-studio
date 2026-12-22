# Agent Note: Codex 多轮请求的缓存亲和性

Status: implemented

[English](2026-12-22-codex-cache-affinity.md) | 中文

## Problem

#29621 报告，即使前缀不变，OpenAI Codex 连续多轮请求的缓存读取量也经常为零。智能体请求已有缓存键，但传输层缺少两个路由请求头。清空上下文后，话题或计费会话仍可延续，同一会话下也可能有多个独立线程。

## Decision

对于 Codex，网关在有原生线程标识时用它派生 `prompt_cache_key`。只读分支每次使用独立标识。用量仍归属原智能体会话。两种传输都将缓存键写入 `session-id` 和 `x-client-request-id`。缺少缓存键时使用会话请求头的哈希值。除非显式配置该请求头，聊天会根据话题和最近的清空标记生成它。

只有带会话标识的流式 Responses 请求可以复用 WebSocket。每轮发送完整请求。连接忙时，并发调用走 HTTP。账号、凭据、URL 或生效代理变化后，旧连接不再复用。登出和应用退出时关闭连接池。

## Alternatives considered

仅补请求头仍需依赖 HTTP 的连接复用。增量请求会让重放依赖服务端状态。调整指令位置也会改变既有聊天请求体。

## Consequences

首个事件前发生传输故障时回退到 HTTP SSE，五分钟内暂停升级。开始输出后重放可能重复执行任务。取消或流中断时丢弃连接。401 仍交给现有 OAuth 重试逻辑处理。连接亲和性不能保证缓存命中。

## Verification

- Regression — `codexWebSocket.test.ts` 用本地服务验证连接复用、隔离、用量传递、故障恢复、取消和 OAuth 重试。
- Regression — `proxyStream.promptCacheKey.test.ts` 和 `PersistentChatContextProvider.compaction.test.ts` 检查线程和清空边界，并确认其他提供商行为保持不变。
- Regression — `buildAgentParams.test.ts` 检查包含顶层指令的序列化聊天请求。

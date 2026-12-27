# Agent Note: 避免空的 sub2api 计时事件中断聊天回复

Status: implemented

[English](2026-12-27-sub2api-timing.md) | 中文

## Problem

部分 OpenAI 兼容中转服务会在聊天分片之间插入 `{"type":"sub2api.timing","delta":""}`。这条元数据既没有 `choices`，也没有 `error`。SDK 校验失败，回复在下一段内容到达前中断（[#30453](https://github.com/CherryHQ/cherry-studio/issues/30453)）。

## Decision

现有聊天 SSE 过滤器只将内容完全匹配的独立事件替换为可追踪的 SSE 注释。它接受 `data:` 和 `data: ` 两种前缀，并等待事件分隔符。匹配器限制缓冲长度，原样传递不完整事件、含额外字段的事件和非空增量。

## Alternatives considered

跳过所有缺少 `choices` 的分片可能掩盖供应商错误。对每个 SSE 事件做 JSON 解析，则需要在 SDK 收到数据前缓冲大小不定的消息体。

## Consequences

其他 JSON 序列化形式和未知中转事件仍交给 SDK 校验。单独一条计时事件无法让回复正常结束。

## Verification

- Regression — `sseKeepaliveFilter.test.ts` 覆盖逐字节拆分、换行符和相似事件。`sseKeepalive.integration.test.ts` 验证聊天 Agent 通过本地 HTTP 接收流式回复，并检查仅含计时事件时的失败追踪记录。

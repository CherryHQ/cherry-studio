# Agent Note: 让 DeepSeek Responses 的工具调用与结果成组发送

Status: implemented

[English](2026-11-30-deepseek-responses-tool-order.md) | 中文

## Problem

AI SDK 会把同一步的助手正文和函数调用拆成独立的 Responses 请求项，再追加客户端工具结果。如果该步骤先发起调用再输出正文，DeepSeek 即使在请求后面能找到对应结果，也可能返回 HTTP 400。DeepSeek 要求在下一条消息项之前收到这一组调用的全部结果。[Issue #18741](https://github.com/CherryHQ/cherry-studio/issues/18741) · [DeepSeek 工具调用顺序](https://api-docs.deepseek.com/guides/tool_calls/#inserting-tool-calls-mid-conversation)

## Decision

上下文准备完成后，DeepSeek Responses 中间件把有匹配结果的普通同步客户端调用移到同一条助手消息的最后一个正文块之后。调用组和结果组各自保持原顺序。规则适用于 Responses 路由上可识别的 DeepSeek 模型，覆盖当前工具循环和已保存历史。

## Alternatives considered

在公共历史里另拆步骤会把同一步的正文放到工具结果之后，还可能拆散并行调用。改写已保存的记录也会改变原本接受该顺序的路由上的重放行为。

## Consequences

DeepSeek 先收到正文，再收到相邻的调用组和结果组。已保存的历史和通用转换保留原顺序。缺少匹配结果的调用、提供商工具和异步调用沿用各自的处理方式。

## Verification

- Regression — `deepseekResponsesToolOrder.test.ts`：验证当前工具循环和历史重放中的请求项顺序及并行调用结果配对，并以 OpenAI 为对照。
- API — 同一段合成历史按原顺序提交时，DeepSeek V4 Pro 返回 HTTP 400。调整顺序后，模型返回 HTTP 200 并完成回复。
- Electron — 使用保存了 13 轮历史的合成会话追问，DeepSeek V4 Pro 通过官方 Responses 端点完成续聊。

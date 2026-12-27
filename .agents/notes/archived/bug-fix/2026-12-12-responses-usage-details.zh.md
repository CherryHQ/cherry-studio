# Agent Note: 补齐 Responses usage 中严格客户端要求的字段

Status: implemented

[English](2026-12-12-responses-usage-details.md) | 中文

## Problem

Cherry 的网关向原生智能体运行时提供 `openai-responses` 接口，内置的 Codex 运行时只声明支持这一种端点。上游只上报输入与输出 token 数时，终态 `response.completed` 事件的 `usage` 对象不带 `input_tokens_details` 和 `output_tokens_details`。这两个成员在 Responses 协议里是必填的，把载荷解码成结构体的客户端会在回答已经流出之后中断整轮，报出 `missing field input_tokens_details`，用户看到的是内部序列化错误而不是回复。

## Decision

`buildUsage()` 在所有 Responses 载荷里都输出这两个细分子对象。用量投影没有上报的细分写为 `0`，已上报的值和网关的 `cache_write_tokens` 扩展保持不变。Chat Completions 适配器维持缺失即未知的现状，因为该接口上 `prompt_tokens_details` 的成员是可选的。

## Alternatives considered

保留缺失字段并把中断归为客户端缺陷，会让一个受支持的运行时在上游不报缓存或推理细分时始终无法完成一轮。只在终态事件里补默认值，会让同一个协议对象出现两种形状，非流式路径也仍然不合规。

## Consequences

在这个接口上，消费方无法再区分“上报为 0”和“没有上报”，两者都读作 `0`。缓存写入与推理计数仍在上游上报时原样转发。

## Verification

- Regression — `src/main/features/apiGateway/adapters/__tests__/AiSdkToOpenAiResponsesSse.test.ts`: 未上报细分时 usage 现在输出 `input_tokens_details: { cached_tokens: 0 }` 与 `output_tokens_details: { reasoning_tokens: 0 }`，另有按必填成员定义的 schema 解析终态事件。
- Regression — `src/main/features/apiGateway/adapters/__tests__/protocolFidelity.test.ts`: 上报为零的缓存写入保持 `0`，Responses 细分保留必填的 `cached_tokens` 成员。

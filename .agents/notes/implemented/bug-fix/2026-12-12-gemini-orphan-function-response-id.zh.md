# Agent Note: 为 id 不匹配任何调用的 Gemini 函数响应配对

Status: implemented

[English](2026-12-12-gemini-orphan-function-response-id.md) | 中文

## Problem

API 网关的 Gemini 流输出的 `functionCall` 只包含 `name` 和 `args`（[AiSdkToGeminiSse.ts](../../../../src/main/features/apiGateway/adapters/stream/AiSdkToGeminiSse.ts)）。gemini-cli 在 2026 年 5 月那次修改之前的版本，会给对应的 `functionResponse` 加上客户端生成的 id（例如 `read_file-1`），但不会把这个 id 回写到历史中的调用上。[GeminiMessageConverter.ts](../../../../src/main/features/apiGateway/adapters/converters/GeminiMessageConverter.ts) 把每个带 id 的响应都按 id 建索引，而没有 id 的调用只能通过按名称的队列配对。于是这个响应永远到不了它的调用：工具部分停留在 `input-available`，结果被丢弃，模型重复发起同一个工具调用。

## Decision

`toUIMessages` 收集函数响应时，先收集请求中所有 `functionCall` 的 id。只有当响应的 id 与其中某个调用匹配时，才按 id 建索引。其余带名称的响应进入按名称的先进先出队列，也就是无 id 响应原本走的路径。id 能匹配调用的响应仍然按 id 精确配对，因此带 id 的同名并行调用不受影响。

## Alternatives considered

- 在网关的 SSE 输出中给每个 `functionCall` 生成 id：不回传历史 id 的客户端仍会发来不匹配的响应；按单次流生成的 id（例如 `call_0`）还可能在同一段历史的不同轮次中重复，把响应配给错误的调用。
- 保持现状，依赖新版 gemini-cli：使用旧版本的用户会持续循环同一个工具调用，而网关侧没有任何提示。

## Consequences

id 不匹配任何调用的响应会按文档顺序以名称配对，因此两侧 id 一致的客户端不受任何影响。id 和名称都匹配不到任何调用的孤立响应仍然保持未配对，与之前相同。如果移除对调用 id 的检查，所有只给响应加 id 的客户端都会重新陷入循环。

## Verification

- Regression — `src/main/features/apiGateway/adapters/__tests__/GeminiMessageConverter.test.ts` 先发送一个无 id 的 `functionCall`，再发送带客户端生成 id 的 `functionResponse`，并断言工具部分进入 `output-available` 且带有响应输出；在修复前的转换器上，该部分停留在 `input-available`。

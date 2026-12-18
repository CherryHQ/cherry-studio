# Agent Note: 上游 HTTP/2 流失败的分类与重试

Status: implemented

[English](2026-11-29-upstream-http2-stream-recovery.md) | 中文

## Problem

Agent（Work 模式）与 Pi 运行时的轮次以原始传输字符串 `Upstream HTTP/2 stream failed` 中断，经由 `agentLoop error` 与 `Pi prompt failed` 以及 `AiStreamManager` 执行循环错误报出。该文本不属于任何 `stream` 分类，因此 `recoverableModelTransportFailure` 返回 `undefined`，不触发重试，失败轮次携带未知错误且没有可操作提示。上游条件持续期间手动重试同样失败。该消息由上游端点或网关转发，而非本地流解析产生。

## Decision

上游 HTTP/2 传输文本（`upstream http/2 stream failed`、`http/2 stream`、`http2 stream`、`rst_stream`、`goaway`、`nghttp2`、`err_http2_*`、`http2_protocol_error`）在共享错误分类中归为 `stream`。AI SDK 传输检查在 `APICallError` 状态门禁之前识别这些文本并返回 `interrupted`。通用 `TypeError`/`ReferenceError`/`SyntaxError` 缺陷以及无关文本（例如 `network failure` 或原始 `net::ERR_*`）保持原有分类，以免把应用缺陷误判为 provider 失败；Pi 在没有 SDK 返回失败时沿用同样的仅 stream 回退。

命中失败被规范化为 `Connection interrupted while receiving the response. Retry the turn.`，原始错误保留在 `cause` 中，并携带 `providerErrorCategory: stream` 与 `isRetryable`，因此执行失败上报为 `stream_interrupted`，而非原始上游字符串。

重试只发生一次，且仅在尚未产生可观察输出之前，因此重试不会复制已有部分内容。Agent 流循环在可恢复传输失败且尚未写入内容时重新执行，通过 `data-retry` 的 retrying/settled 包裹第二次尝试。网关对象传输在没有传输感知调用方负责重试时对启动失败重试一次；Pi Durable 保留 Harness 预算重试，网关不再重复。已写入的部分内容保留在写入器与累加器中；仍然失败的 Pi 轮次保留投影，不因传输错误退役原生状态，会话可继续用于下一轮。本记录仅覆盖分类、首包前重试与可操作消息；Harness 重试预算与离线等待策略仍归属提议中的 [stream-recovery Spec](../../proposed/architecture/2026-11-28-agent-model-stream-recovery.md)。

## Alternatives considered

- 在已转发部分输出后再重试：第二次尝试会复制被截断的前缀，且与工具已派发后的原生尝试边界冲突。
- 把所有含 `network` 字样的文本都归为预期传输错误：会掩盖应用缺陷，并改变现有测试覆盖的原始 `net::ERR_*` 与 `network failure` 的上报行为。
- 同一次失败同时在网关对象传输与 Pi Durable Harness 重试：连接重置的预算尝试会从 3 次翻倍为 6 次。
- 强制单次请求回退到 HTTP/1.1：Electron `net.fetch` 走 Chromium 网络栈，不支持按请求指定版本，重试是可用的恢复手段。

## Consequences

上游 HTTP/2 流中断以上报为预期的 `stream`/`stream_interrupted` 传输失败，附带可操作消息，原始文本经由 `cause` 保留在日志中。Agent 在尚未输出可观察内容时重试一次；网关对象调用在无 Harness 负责时于启动阶段重试一次；Pi Durable 保留既有预算恢复。失败轮次后会话保持可用，部分输出得以保留。

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts`：215 通过。
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/loop/__tests__/agentLoop.test.ts`：27 通过，包含既有 onError-retry 中止行为。
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/__tests__/failureFacts.test.ts src/main/ai/runtime/__tests__/errorReporting.test.ts`：24 通过，包含原始 `net::ERR_*` 与 `network failure` 仍可上报。
- Regression — `pnpm vitest run src/main/features/apiGateway/__tests__/objectStream.startup.test.ts`：17 通过。
- Regression — `pnpm vitest run src/main/ai/runtime/pi/gatewayIntegration.test.ts -t "uses the original failure"`：3 通过，确认 Durable 对连接重置的恢复仍限定为 3 次请求。

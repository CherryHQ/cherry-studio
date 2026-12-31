# Agent Note: 上游 HTTP/2 流失败的分类与重试

Status: implemented

[English](2026-11-29-upstream-http2-stream-recovery.md) | 中文

## Problem

Agent（Work 模式）与 Pi 运行时的轮次以原始传输字符串 `Upstream HTTP/2 stream failed` 中断，经由 `agentLoop error` 与 `Pi prompt failed` 以及 `AiStreamManager` 执行循环错误报出。该文本不属于任何 `stream` 分类，因此 `recoverableModelTransportFailure` 返回 `undefined`，不触发重试，失败轮次携带未知错误且没有可操作提示。上游条件持续期间手动重试同样失败。该消息由上游端点或网关转发，而非本地流解析产生。

## Decision

上游 HTTP/2 传输文本（`upstream http/2 stream failed`、`http/2 stream`、`http2 stream`、`rst_stream`、`goaway`、`nghttp2`、`err_http2_*`、`http2_protocol_error`）在共享错误分类中归为 `stream`。AI SDK 传输检查在 `APICallError` 状态门禁之前识别这些文本并返回 `interrupted`。通用 `TypeError`/`ReferenceError`/`SyntaxError` 缺陷以及无关文本（例如 `network failure` 或原始 `net::ERR_*`）保持原有分类，以免把应用缺陷误判为 provider 失败；Pi 在没有 SDK 返回失败时沿用同样的仅 stream 回退。

命中失败被规范化为 `Connection interrupted while receiving the response. Retry the turn.`，原始错误保留在 `cause` 中，并携带 `providerErrorCategory: stream` 与 `isRetryable`，因此执行失败上报为 `stream_interrupted`，而非原始上游字符串。原错误上附着的回退归属（fallback attribution）会携带到规范化后的替代错误上；纯对象 provider 错误（OpenAI 兼容 SSE `error` 帧）沿 `cause`/`error`/`errors` 链遍历，与 `Error` 实例同样分类与重试。若错误链中带有 `APICallError`，替代错误为携带可操作消息的新鲜 `APICallError`（丢弃原始响应体），从而使 provider 的 HTTP 状态与允许转发响应头（请求 ID、速率限制头）在序列化与内部网关转发后得以保留，而不会扁平化为无响应头的 500；纯对象链则把结构化状态/响应头复制到普通替代错误上。可操作消息本身亦被识别为上游 HTTP/2 失败，因此序列化往返把 `cause` 字符串化之后，传输感知（Pi/Harness）判断仍把规范化后（或序列化后）的替代错误归类为中断。

重试只发生一次，且仅在尚未产生可观察输出之前，因此重试不会复制已有部分内容。Agent 流循环在可恢复传输失败且尚未写入内容时重新执行，通过 `data-retry` 的 retrying/settled 包裹第二次尝试。网关对象传输在没有传输感知调用方负责重试时对启动失败重试一次；Pi Durable 保留 Harness 预算重试，网关不再重复。缺少完成原因（finish reason）的失败（空流或仅心跳流）通过 `isPreOutputTransportRetryable` 从两层的一次性重试中排除：它对传输感知调用方仍为 `interrupted`，但重试只会以第二次 provider 请求重复一个确定性的空响应。`RetryError` 包装的失败同样从两层的一次性重试中排除：该包装只在已配置的聊天重试/回退预算已用尽后才出现，再次运行执行会把该预算重复花费一次。规范化保留原始错误（包括可能的 `RetryError` 包装）为 `cause`，Agent 的捕获路径传入原始错误而非解包后的终局错误，因此网关对象传输也能看到同样的预算耗尽标记——没有传输感知调用方的只读提示预测（read-only fork）只花费内部预算（4 次 provider 请求），不会再花费第二组完整的请求（8 次）。已写入的部分内容保留在写入器与累加器中；仍然失败的 Pi 轮次保留投影，不因传输错误退役原生状态，会话可继续用于下一轮。本记录仅覆盖分类、首包前重试与可操作消息；Harness 重试预算与离线等待策略仍归属已实现的 [stream-recovery Spec](../architecture/2026-11-28-agent-model-stream-recovery.md)。

## Alternatives considered

- 在已转发部分输出后再重试：第二次尝试会复制被截断的前缀，且与工具已派发后的原生尝试边界冲突。
- 把所有含 `network` 字样的文本都归为预期传输错误：会掩盖应用缺陷，并改变现有测试覆盖的原始 `net::ERR_*` 与 `network failure` 的上报行为。
- 同一次失败同时在网关对象传输与 Pi Durable Harness 重试：连接重置的预算尝试会从 3 次翻倍为 6 次。
- 在 Agent 流循环或对象传输中重试缺少完成原因的失败：空流或仅心跳流确定性地缺少完成原因，重试只会复制请求（及 provider 交换）而结果不变；`sseKeepalive` 回归测试锁定单次失败请求与失败跟踪。
- 强制单次请求回退到 HTTP/1.1：Electron `net.fetch` 走 Chromium 网络栈，不支持按请求指定版本，重试是可用的恢复手段。

## Consequences

上游 HTTP/2 流中断以上报为预期的 `stream`/`stream_interrupted` 传输失败，附带可操作消息，原始文本经由 `cause` 保留在日志中。Agent 在尚未输出可观察内容时重试一次；网关对象调用在无 Harness 负责时于启动阶段重试一次；Pi Durable 保留既有预算恢复。失败轮次后会话保持可用，部分输出得以保留。

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts`：481 通过。
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/loop/__tests__/agentLoop.test.ts`：40 通过，包含既有 onError-retry 中止行为、缺少完成原因不重试用例、`RetryError` 预算耗尽不重试用例与纯对象 HTTP/2 重试用例。
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/__tests__/failureFacts.test.ts src/main/ai/runtime/__tests__/errorReporting.test.ts`：40 通过，包含原始 `net::ERR_*` 与 `network failure` 仍可上报、缺少完成原因的失败仍可恢复但被排除在首包前重试之外，以及 `RetryError` 排除（包含规范化替代错误上）、经真实 provider SSE 反序列化识别纯对象错误、HTTP 503 状态/响应头经规范化保留到网关包装层，与规范化时保留回退归属。
- Regression — `pnpm vitest run src/main/features/apiGateway/__tests__/objectStream.startup.test.ts`：38 通过，包含委托调用方不重试、缺少完成原因不重试、规范化后预算耗尽不重试与纯对象启动重试用例（原 Pi `gatewayIntegration.test.ts` 已在 #26394 中随上游移除，委托行为改在此锁定）。
- Regression — `pnpm vitest run src/main/ai/provider/__tests__/sseKeepalive.integration.test.ts`：33 通过，确认空流/仅心跳流在单次 provider 请求后以 `MissingFinishReasonError` 失败。

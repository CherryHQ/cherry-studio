# Agent Note: Classify and retry upstream HTTP/2 stream failures

Status: implemented

English | [中文](2026-11-29-upstream-http2-stream-recovery.zh.md)

## Problem

Agent (Work mode) and Pi runtime turns aborted with the raw transport string `Upstream HTTP/2 stream failed`, surfaced through `agentLoop error` and `Pi prompt failed` followed by `AiStreamManager` execution-loop errors. The text matched no `stream` category, so `recoverableModelTransportFailure` returned `undefined`, no retry ran, and the failed turn carried an unknown error with no actionable message. Retrying manually repeated the failure while the upstream condition lasted. The message is forwarded from the upstream endpoint or gateway rather than raised by local stream parsing.

## Decision

Upstream HTTP/2 transport texts (`upstream http/2 stream failed`, `http/2 stream`, `http2 stream`, `rst_stream`, `goaway`, `nghttp2`, `err_http2_*`, `http2_protocol_error`) are classified as `stream` in the shared error category. The AI SDK transport check recognizes those texts before the `APICallError` status gate and returns `interrupted`. Generic `TypeError`/`ReferenceError`/`SyntaxError` defects and unrelated texts (for example `network failure` or raw `net::ERR_*`) keep their existing classification so application bugs are not mistaken for provider failures; Pi applies the same stream-only fallback when no SDK-returned failure is present.

Failures that match are normalized to `Connection interrupted while receiving the response. Retry the turn.`, preserving the original error as `cause` and carrying `providerErrorCategory: stream` with `isRetryable`, so execution failures report `stream_interrupted` instead of the raw upstream string. Fallback attribution attached to the original error is carried onto the normalized replacement, and plain-object provider errors (OpenAI-compatible SSE `error` frames) are walked through `cause`/`error`/`errors` links so they classify and retry the same way as `Error` instances.

Retry happens once and only before the first observable output, so a retry can never duplicate partial content. The Agent stream loop re-runs the execution when a recoverable transport fails with nothing written, emitting `data-retry` retrying/settled around the second attempt. Gateway object transports retry a failed startup the same way when no transport-aware caller owns the retry; Pi Durable keeps its Harness budgeted retry and the gateway does not double it. A missing-finish-reason failure (an empty or keepalive-only stream) is excluded from this one-shot retry in both layers by `isPreOutputTransportRetryable`: it remains `interrupted` for transport-aware callers, but retrying it would repeat a deterministic empty response with a second provider request. A `RetryError`-wrapped failure is likewise excluded from this one-shot retry in both layers: the wrapper only appears after the configured chat-retry/fallback budget was spent, so re-running the execution would spend that budget twice. Partial chunks already written stay in the writer and accumulator, and Pi turns that still fail keep the projection and leave the session usable for the next turn instead of retiring native state on transport errors. This note covers classification, pre-content retry, and the actionable message; Harness retry budget and offline-wait policy remain owned by the implemented [stream-recovery Spec](../architecture/2026-11-28-agent-model-stream-recovery.md).

## Alternatives considered

- Retry after partial output was already forwarded: duplicates the truncated prefix on the second attempt and conflicts with native attempt boundaries once tools are dispatched.
- Reclassify every `network`-looking text as expected transport: hides application bugs and changes Sentry reporting for raw `net::ERR_*` and `network failure` cases covered by existing tests.
- Retry in both the gateway object transport and the Pi Durable Harness for the same failure: doubles budgeted attempts (3 becomes 6) for connection resets.
- Retry missing-finish-reason failures in the Agent loop or object transport: an empty or keepalive-only stream deterministically ends without a finish reason, so the retry duplicates the request (and provider exchange) without changing the outcome; the `sseKeepalive` regression pins a single failed request and trace.
- Force an HTTP/1.1 fallback per request: Electron `net.fetch` runs on the Chromium stack with no per-request version pin, so retry is the available recovery.

## Consequences

Upstream HTTP/2 stream cuts are reported as expected `stream`/`stream_interrupted` transport failures with an actionable message and the raw text retained in logs via `cause`. Agent turns retry once when nothing observable was emitted; gateway object calls retry once at startup when no Harness owns the retry; Pi Durable keeps its existing budgeted recovery. Sessions stay usable after the failed turn and partial output is preserved.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts`: 481 passed.
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/loop/__tests__/agentLoop.test.ts`: 40 passed, including the preserved onError-retry abort behavior, the missing-finish no-retry case, the `RetryError`-exhausted no-retry case, and the plain-object HTTP/2 retry case.
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/__tests__/failureFacts.test.ts src/main/ai/runtime/__tests__/errorReporting.test.ts`: 37 passed, including raw `net::ERR_*` and `network failure` staying reportable, missing-finish failures staying recoverable while excluded from the pre-output retry, `RetryError` exclusion, plain-object recognition, and fallback-attribution preservation through normalization.
- Regression — `pnpm vitest run src/main/features/apiGateway/__tests__/objectStream.startup.test.ts`: 37 passed, including the delegated-caller no-retry, missing-finish no-retry, and plain-object startup-retry cases (the former Pi `gatewayIntegration.test.ts` was removed upstream in #26394, so delegation is pinned here instead).
- Regression — `pnpm vitest run src/main/ai/provider/__tests__/sseKeepalive.integration.test.ts`: 33 passed, confirming empty/keepalive-only streams fail with `MissingFinishReasonError` after a single provider request.

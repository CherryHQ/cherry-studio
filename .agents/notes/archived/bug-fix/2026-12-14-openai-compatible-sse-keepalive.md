# Agent Note: Drop standalone `: keepalive` SSE data events on OpenAI-compatible chat streams

Status: implemented

English | [中文](2026-12-14-openai-compatible-sse-keepalive.zh.md)

## Problem

`eventsource-parser@3.1.1` ignores bare `: keepalive` comments as the WHATWG SSE standard specifies. Some custom OpenAI-compatible relays wrap the heartbeat in `data: : keepalive` or `data:: keepalive`. In `@ai-sdk/provider-utils`, `parseJsonEventStream` skips only `[DONE]` and passes `": keepalive"` to `safeParseJSON`. The resulting `AI_JSONParseError` makes `@ai-sdk/openai-compatible` emit an `error` chunk. If the heartbeat arrives first, `Agent.stream()` aborts the turn immediately and the user sees a generic parse error with no assistant reply.

## Decision

`src/main/ai/utils/sseKeepaliveFilter.ts` exports only `withSseKeepaliveFilter(baseFetch)`. At the end of `resolveProviderAiSdkConfig` in `src/main/ai/provider/config.ts`, the filter wraps `withReasoningParamFallback` inside `httpTraceFetch` only when the resolved `config.providerId === 'openai-compatible'` and the endpoint is `OPENAI_CHAT_COMPLETIONS` or `undefined`. Forwarding `(input, init)` unchanged preserves `HTTP_TRACE_FINAL_BODY_SLOT` and the `AbortSignal`.

The filter requires a 2xx response with a non-null body and a `Content-Type` whose media type before the first semicolon, trimmed and lowercased, equals `text/event-stream`. It returns the same `Response` otherwise. Rebuilt responses omit stale `content-length` and `content-encoding` headers.

Between `TextDecoderStream` and `TextEncoderStream`, a five-state transform scans the input once. It holds only a candidate line of at most 17 characters and trailing comments, using `MAX_HELD_CHARS = 256` as the buffering threshold. It forwards everything else immediately, including whole chunks without line endings in the leading-comment and passthrough states. This lets `eventsource-parser@3.1.1` enforce the `maxBufferSize` of 67,108,864 set by `@ai-sdk/provider-utils@4.0.69` even if an event never ends.

At a blank line, if the only non-comment line is exactly `data: : keepalive` or `data:: keepalive`, the transform replaces the held text and delimiter with one SSE comment, `: <omitted keepalive>\n`. Another field, oversized trailing comments or EOF before the delimiter causes the event to pass through unchanged.

## Alternatives considered

- A patch under `patches/` would sit closer to `parseJsonEventStream`, but the relay introduces the nonstandard heartbeat. The globally pinned `@ai-sdk/provider-utils` is deliberately unpatched in `pnpm-workspace.yaml`. A version-specific patch would require maintaining both CJS and ESM builds across frequent upgrades and still miss the inline parser in `@openrouter/ai-sdk-provider`.
- Filtering every provider would let wrapped-heartbeat-only streams silently return empty replies where they now raise `AI_JSONParseError`. Chat and Responses in `@ai-sdk/openai`, `@ai-sdk/open-responses` and `@openrouter/ai-sdk-provider` initialize `finishReason` to `{ unified: 'other' }`. Compatible chat already checks `finishReason == null`, so the existing failure path needs no extra state to detect empty streams.
- A line regex could turn a single malformed event such as `data: : keepalive\ndata: {"choices":[]}\n\n` into valid JSON. Suppressing errors downstream in `LanguageModelMiddleware` cannot undo the adapter's `finishReason = 'error'` or restore the expected failure for heartbeat-only streams.

## Consequences

Chat replies complete with bare or standalone wrapped heartbeats interleaved. Streams containing only heartbeats of either kind still fail through the existing `MissingFinishReasonError` path in compatible chat. Other malformed JSON retains `AI_JSONParseError` and the `parse` classification.

Missing or non-SSE content types, nonliteral variants and named events remain outside the filter. Multi-backend extensions such as `newapi`, `aihubmix`, `dmxapi` and `cherryin` share their fetch function with Responses routes, so they remain untouched.

The comment's leading `:` gives the parser enough lookahead to dispatch the preceding CR-delimited (`\r\r`) event even when the stream ends with a wrapped heartbeat and no `[DONE]`. Because `httpTracePayloads.serializeBody` preserves the comment, failed-message HTTP traces distinguish a wrapped-heartbeat-only response from an empty one. For failed HTTP traces, `serializeBody` removes one leading BOM before SSE detection and recognizes CRLF, CR and LF line endings. It joins each event's `data:` fields with LF and redacts the resulting JSON once, including multiline sensitive values and containers. Invalid JSON and events with unrecognized fields produce one omission marker per event. The serializer preserves the exact `: keepalive`, `: <omitted keepalive>` and `event: error` lines and excludes other comments and metadata from the exported body. A blank line starts a fresh event, and the same redaction rules apply to the final captured event at EOF.

## Verification

- Regression — `pnpm test:main` passed all 255 tests across 3 files (`sseKeepaliveFilter.test.ts` 46, `config.test.ts` 178 and `sseKeepalive.integration.test.ts` 31). Coverage includes event boundaries across chunks, passthrough on comment overflow, the parser's buffer limit and adapter isolation.
- Regression — `sseKeepalive.integration.test.ts`: over real HTTP with CR-only delimiters and no `[DONE]`, the SDK receives `OK`/`stop` before a terminal wrapped heartbeat and reports `AI_JSONParseError` (`parse`) for a malformed frame after `stop`. With the production fetch wrappers, empty, bare-heartbeat-only and wrapped-heartbeat-only responses all trigger `MissingFinishReasonError` and produce distinct failed traces.
- Regression — `pnpm test:main` passed all 54 observability and `customFetch` tests across 3 files (`httpTraceFetch.test.ts` 20, `applyHttpTrace.test.ts` 3 and `customFetch.test.ts` 31), plus 39 in `DiagnosticBundleService.test.ts` (348 tests across 7 files). `oxfmt --check`, `oxlint --deny-warnings`, `typecheck:node`, `docs:check` and `check --plan` all exited 0.
- Regression — Fault injection reproduced unredacted `access_token` values in CR-only failed traces, standalone JSON string fragments in multiline events, an unprefixed sensitive continuation after a wrapped heartbeat and BOM-prefixed unfiltered responses. Event-level serialization redacts valid joined JSON and omits malformed or ambiguous events. The regression fixtures also verify that arbitrary metadata is excluded, sensitive containers remain redacted at EOF, a split inside a JSON string stays invalid and subsequent events resume normally after a blank line.
- Regression — `pnpm test:main`: fault injection showed that bypassing the filter broke wrapped-heartbeat recovery and matching any colon prefix dropped `data: : error`.

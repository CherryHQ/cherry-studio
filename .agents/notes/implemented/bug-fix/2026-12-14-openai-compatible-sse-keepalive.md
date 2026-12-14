# Agent Note: Drop standalone `: keepalive` SSE data events on OpenAI-compatible chat streams

Status: implemented

English | [中文](2026-12-14-openai-compatible-sse-keepalive.zh.md)

## Problem

`eventsource-parser@3.1.1` ignores bare `: keepalive` comments as the WHATWG SSE standard specifies. Some custom OpenAI-compatible relays wrap the heartbeat in `data: : keepalive` or `data:: keepalive`. In `@ai-sdk/provider-utils`, `parseJsonEventStream` skips only `[DONE]` and passes `": keepalive"` to `safeParseJSON`. The resulting `AI_JSONParseError` makes `@ai-sdk/openai-compatible` emit an `error` chunk. If the heartbeat arrives first, `Agent.stream()` aborts the turn immediately and the user sees a generic parse error with no assistant reply.

## Decision

`src/main/ai/utils/sseKeepaliveFilter.ts` exports only `withSseKeepaliveFilter(baseFetch)`. At the end of `resolveProviderAiSdkConfig` in `src/main/ai/provider/config.ts`, the filter wraps `withReasoningParamFallback` inside `httpTraceFetch` only when the resolved `config.providerId === 'openai-compatible'` and the endpoint is `OPENAI_CHAT_COMPLETIONS` or `undefined`. Forwarding `(input, init)` unchanged preserves `HTTP_TRACE_FINAL_BODY_SLOT` and the `AbortSignal`.

The filter requires a 2xx response with a non-null body and a `Content-Type` whose media type before the first semicolon, trimmed and lowercased, equals `text/event-stream`. It returns the same `Response` otherwise. Rebuilt responses omit stale `content-length` and `content-encoding` headers.

Between `TextDecoderStream` and `TextEncoderStream`, a Web Streams transform buffers one event, holding a trailing `\r` across chunks in case it starts CRLF. At a blank line it drops the entire event, including the delimiter, only if ignoring `:` comments leaves exactly one line equal to `data: : keepalive` or `data:: keepalive`. Bare comments, spelling variants, joined `data` lines, events with `event:` or `id:`, malformed JSON and unterminated events at EOF pass through unchanged.

## Alternatives considered

- A patch under `patches/` would sit closer to `parseJsonEventStream`, but the relay introduces the nonstandard heartbeat. The globally pinned `@ai-sdk/provider-utils` is deliberately unpatched in `pnpm-workspace.yaml`. A version-specific patch would require maintaining both CJS and ESM builds across frequent upgrades and still miss the inline parser in `@openrouter/ai-sdk-provider`.
- Filtering every provider would let wrapped-heartbeat-only streams silently return empty replies where they now raise `AI_JSONParseError`. Chat and Responses in `@ai-sdk/openai`, `@ai-sdk/open-responses` and `@openrouter/ai-sdk-provider` initialize `finishReason` to `{ unified: 'other' }`. Compatible chat already checks `finishReason == null`, so the existing failure path needs no extra state to detect empty streams.
- A line regex could turn a single malformed event such as `data: : keepalive\ndata: {"choices":[]}\n\n` into valid JSON. Suppressing errors downstream in `LanguageModelMiddleware` cannot undo the adapter's `finishReason = 'error'` or restore the expected failure for heartbeat-only streams.

## Consequences

Chat replies complete with bare or standalone wrapped heartbeats interleaved. Streams containing only heartbeats of either kind still fail through the existing `MissingFinishReasonError` path in compatible chat. Other malformed JSON retains `AI_JSONParseError` and the `parse` classification.

Missing or non-SSE content types, nonliteral variants and named events remain outside the filter. Multi-backend extensions such as `newapi`, `aihubmix`, `dmxapi` and `cherryin` share their fetch function with Responses routes, so they remain untouched.

We avoid synthetic bytes and cross-event delays for a rare case confined to CR-only streams (LF, CRLF and a subsequent `[DONE]` are unaffected) — when a CR-only (`\r\r`) stream ends with a discarded wrapped heartbeat and no `[DONE]`, `eventsource-parser@3.1.1` buffers the preceding event's final `\r` and leaves that event undispatched.

## Verification

- Regression — `pnpm test:main src/main/ai/provider/__tests__/sseKeepalive.integration.test.ts`: 21 real HTTP cases on `127.0.0.1` passed. Bare and wrapped heartbeats allow `OK`/`stop` (wrapped previously failed with `AI_JSONParseError` on `: keepalive`). Heartbeats alone trigger `MissingFinishReasonError`. Malformed frames, variants and joined events retain `AI_JSONParseError` (`parse`).
- Regression — `pnpm test:main src/main/ai/utils/__tests__/sseKeepaliveFilter.test.ts src/main/ai/provider/__tests__/config.test.ts`: checks exact event boundaries across byte splits in LF, CRLF, CR, UTF-8 and BOM input, non-SSE passthrough, cancellation, error identity and isolation of other adapters and non-chat endpoints.
- Regression — `pnpm test:main`: the focused 12-file suite passed `476/476`. Fault injection showed that bypassing the filter broke wrapped-heartbeat recovery and matching any colon prefix dropped `data: : error`.

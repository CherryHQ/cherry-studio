# Agent Note: Codex cache affinity across turns

Status: implemented

English | [中文](2026-12-22-codex-cache-affinity.zh.md)

## Problem

In #29621, consecutive turns on OpenAI Codex often reported zero cached tokens even with an unchanged prefix. Agent requests carried a cache key, but the transport sent neither routing header. A topic or billing session can also outlive a cleared context and include several independent threads.

## Decision

For Codex, the gateway derives `prompt_cache_key` from the native thread when available. A read-only query fork inherits the parent thread’s identity to read its prompt cache. The parent turn excludes fork usage from its totals and ignores fork retries and transport failures during recovery. The gateway still attributes usage to the original Agent session. Both transports preserve explicit headers and default to the key for `session-id` and `x-client-request-id`. Without a key, they hash the topic identity. Each chat attempt, including a fallback, adds the latest clear marker to the topic only for Codex.

Vercel’s `@vercel/ai-sdk-openai-websocket-fetch` owns connection reuse, `response.create` framing and SSE conversion. The ESM patch lets Cherry supply the proxy and handshake headers, observe the first event and handle cancellation and interrupted streams. Remove the patch when upstream supports those contracts.

Only streaming Responses requests with an identity can reuse a WebSocket. Each turn sends the full request. A busy connection leaves concurrent calls on HTTP. Chromium selects the WebSocket route each turn. The global Node proxy respects that choice, including direct connections. One-off health checks use HTTP SSE with the same routing headers so a silent socket cannot consume the probe deadline. A change to the handshake headers, URL, proxy configuration or selected route prevents reuse. Logout and shutdown close the pool. A refresh finishing during shutdown cannot dispatch a request.

## Alternatives considered

Headers alone leave connection reuse to HTTP. Incremental requests would couple replay to server state. Changing the placement of instructions would also change the established chat payload.

## Consequences

Proxy lookup and upgrade share five seconds. Once connected, the first event has fifteen seconds. Earlier transport failures fall back to HTTP SSE. The five-minute cooldown covers the endpoint for lookup failures, the selected route on that endpoint for failed upgrades and only the session for a newly opened socket that drops before its first event. A reused socket can reconnect next turn. After output starts, interruptions reach Pi Durable recovery without HTTP replay. Cancellation discards the connection. A 401 reaches the existing OAuth retry and error frames use the first valid retry advice from the nested error, response or outer event, in that order. This priority applies across both `Retry-After` and `Retry-After-Ms`. Affinity cannot guarantee a cache hit.

## Verification

- Regression — `gatewayModelBinding.test.ts` checks that a read-only prediction shares the parent’s cache identity, a child has its own identity and only the parent turn reports usage.
- Regression — `AiService.test.ts` checks a Codex probe against a server that accepts upgrades but sends data only over HTTP SSE.
- Regression — `codexWebSocket.test.ts` exercises socket reuse, isolation, usage delivery, PAC and routing header changes, stalled upgrades, truncated 429 bodies, retry timing, recovery, cancellation and OAuth retry against local servers.
- Regression — `proxyStream.promptCacheKey.test.ts` and `PersistentChatContextProvider.compaction.test.ts` check thread and clear boundaries while preserving other providers.
- Regression — `buildAgentParams.test.ts` checks fallback headers and the serialized chat request including top-level instructions.

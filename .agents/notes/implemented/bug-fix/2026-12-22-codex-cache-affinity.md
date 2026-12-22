# Agent Note: Codex cache affinity across turns

Status: implemented

English | [中文](2026-12-22-codex-cache-affinity.zh.md)

## Problem

In #29621, consecutive turns on OpenAI Codex often reported zero cached tokens even with an unchanged prefix. Agent requests carried a cache key, but the transport sent neither routing header. A topic or billing session can also outlive a cleared context and include several independent threads.

## Decision

For Codex, the gateway derives `prompt_cache_key` from the native thread when available. A read-only fork gets a fresh identity. Usage stays with the original Agent session. Both transports send the key as `session-id` and `x-client-request-id`. Without a key, they hash the session header. Chat derives that header from the topic and latest clear marker unless explicitly configured.

Only streaming Responses requests with an identity can reuse a WebSocket. Each turn sends the full request. A busy connection leaves concurrent calls on HTTP. Changing the account, credential, URL or applied proxy prevents reuse. Logout and shutdown close the pool.

## Alternatives considered

Headers alone leave connection reuse to HTTP. Incremental requests would couple replay to server state. Changing the placement of instructions would also change the established chat payload.

## Consequences

Before the first event, transport failures fall back to HTTP SSE and suppress upgrades for five minutes. After output starts, replay could duplicate work. Cancellation and interrupted streams discard the connection. A 401 reaches the existing OAuth retry. Affinity cannot guarantee a cache hit.

## Verification

- Regression — `codexWebSocket.test.ts` exercises socket reuse, isolation, usage delivery, recovery, cancellation and OAuth retry against local servers.
- Regression — `proxyStream.promptCacheKey.test.ts` and `PersistentChatContextProvider.compaction.test.ts` check thread and clear boundaries while preserving other providers.
- Regression — `buildAgentParams.test.ts` checks the serialized chat request including top-level instructions.

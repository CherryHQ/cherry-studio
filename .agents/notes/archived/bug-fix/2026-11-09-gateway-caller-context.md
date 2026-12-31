# Agent Note: Preserve caller-owned gateway context through AI SDK

Status: implemented

English | [中文](2026-11-09-gateway-caller-context.zh.md)

## Problem

Pi Durable sends its identity and skill catalog in a Responses developer message. The gateway normalized that message to a system message, then `buildAgentParams` assembled Cherry's deferred-tool prompt and set `systemMessageMode: 'remove'`. The outgoing request lost the caller's system messages and sent only Cherry's replacement instructions. This removed the caller's skill catalog before inference; preserving that catalog does not guarantee correct model answers.

Moving Cherry-owned chat prompts to Responses instructions remains intentional: it prevents relays from supplying default instructions and avoids duplicating the assembled prompt. The bug was applying this policy to caller-owned context.

## Decision


`contextOwner: 'caller'` covers prompts and tools as well as history. Caller requests retain `request.system` and client tool definitions without Cherry's prompt assembly, registry selection, deferred exposition, or web-tool routing. `disableTools` remains effective. Normal chat retains its existing prompt assembly and Responses instructions behavior.

For authenticated internal Anthropic Agent requests targeting Anthropic Messages in the `anthropic` provider options namespace, the gateway applies a Provider's explicitly saved cache TTL to existing `ephemeral` breakpoints during AI SDK conversion when caching is enabled (`1h` sets `ttl: '1h'`, and `5m` removes the `ttl` field). A missing saved TTL, disabled caching (including `tokenThreshold: 0`), or an external gateway request preserves the incoming breakpoints, and the TTL override only applies to existing breakpoints.

For Responses input targeting Responses output, adapters that consume `providerOptions.instructions` receive top-level `instructions` independently of the input messages, including empty instructions and trusted reasoning overrides. Open Responses and xAI Responses derive instructions from messages instead: keep the converter's leading system message for those adapters. Endpoint protocol alone does not establish support for the provider option. Cross-protocol requests retain converter-based prompt mapping. System/developer turns stay in the message sequence; AI SDK may normalize their wire roles.

The existing AI SDK execution path, `messageRules`, feature collection, compatibility middleware, and tracing remain active. Context ownership is not a raw HTTP bypass or a guarantee that unknown protocol fields survive SDK conversion.

Caller-owned requests use AI Core's `streamText` / `generateText` with one step,
zero retries, and tool execution removed. They do not construct `ToolLoopAgent`
or install AI tool repair or `prepareStep`; AiService also omits retry/fallback
wrappers. The shared stream lifecycle retains usage observers, cancellation,
and error delivery. Ordinary Cherry chat keeps its tool loop.

## Alternatives considered

- A raw proxy without shared compatibility policy: loses provider middleware. The SDK forwarding path retains shared provider and schema rules.
- Remove `systemMessageMode: 'remove'` globally: changes normal chat delivery and leaves gateway prompt injection in place.
- Rely on tools having no `execute` inside `ToolLoopAgent`: leaves AI repair and future continuation behavior coupled to the gateway.
- Restore only the skill catalog: repairs one symptom while leaving identity and later system turns vulnerable.

## Consequences

Gateway clients own tool discovery and agent context. Cherry no longer adds deferred-tool instructions just because a client exposes `tool_search`. Provider compatibility transformations still apply. Trusted gateway requests join the owning Agent session trace through in-process correlation.

## Verification

- Regression — `src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` covers absent, empty, and explicit instructions, multiple system turns, caller tools, and the active Responses `strict: false` compatibility middleware. Normal chat instructions tests remain in the same suite.
- Regression — `src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts` uses the real Responses converter to keep instructions separate from developer messages with a trusted reasoning override.
- Regression — Isolated Electron Pi Durable → Qwen3.8 Flash preserved the developer prompt exactly (25,734 characters, 14 skills), without diagnostic body replacement. HTTP 200, SDK/HTTP tracing, and one usage record were verified. The model still invented additional skills in this sample; context preservation does not guarantee answer quality.

- Regression — `src/main/ai/runtime/aiSdk/loop/__tests__/singleStep.test.ts` exercises real AI SDK execution: one outgoing call, no local execution or repair, no retry after HTTP 503, preserved middleware and message normalization, cancellation before invocation, and ordinary chat tool continuation.

- Regression — `src/main/ai/runtime/pi/gatewayIntegration.test.ts` captures production gateway output through the actual Open Responses, xAI Responses and OpenAI adapters, including default adapter selection. The Open Responses and xAI cases lost caller instructions before the fix; all four routes now preserve the instructions and developer catalog.

- Regression — `src/main/features/apiGateway/__tests__/anthropicAgent.integration.test.ts` checks the positions and values of outbound `/v1/messages` cache breakpoints, TTL precedence, and external request isolation. `src/main/features/apiGateway/adapters/__tests__/AnthropicMessageConverter.test.ts` checks TTL precedence for top-level and tool history breakpoints.

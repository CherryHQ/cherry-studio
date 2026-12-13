# Agent Note: Complete the Responses usage details strict clients require

Status: implemented

English | [中文](2026-12-12-responses-usage-details.zh.md)

## Problem

Cherry's gateway exposes the `openai-responses` surface to native agent runtimes, and the bundled Codex runtime advertises only that endpoint. When an upstream reported just input and output token counts, the terminal `response.completed` event carried a `usage` object without `input_tokens_details` or `output_tokens_details`. Both members are required by the Responses schema, so a client that decodes the payload into a typed struct aborted the turn with `missing field input_tokens_details` after the answer had already streamed, and the user saw an internal serialization error instead of the reply.

## Decision

`buildUsage()` emits both detail objects on every Responses payload. A breakdown the usage projection did not report is written as `0`; reported values and the gateway's `cache_write_tokens` extension are unchanged. The Chat Completions adapter keeps its absent-means-unknown behavior because `prompt_tokens_details` members are optional on that surface.

## Alternatives considered

Keeping the members absent and treating the abort as a client defect would leave a supported runtime unable to finish a turn against any upstream that omits cache or reasoning reporting. Emitting the defaults only on the terminal event would give the same wire object two shapes and leave the non-streaming path non-conformant.

## Consequences

A consumer can no longer tell a reported zero from an unreported breakdown on this surface; both read as `0`. Cache-write and reasoning counts are still forwarded exactly when the provider reports them.

## Verification

- Regression — `src/main/features/apiGateway/adapters/__tests__/AiSdkToOpenAiResponsesSse.test.ts`: usage without a reported breakdown now yields `input_tokens_details: { cached_tokens: 0 }` and `output_tokens_details: { reasoning_tokens: 0 }`, and a schema mirroring the required members parses the terminal event.
- Regression — `src/main/features/apiGateway/adapters/__tests__/protocolFidelity.test.ts`: a reported zero cache write stays `0`, and the Responses details keep the required `cached_tokens` member.

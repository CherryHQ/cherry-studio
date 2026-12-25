# Agent Note: Tolerate non-standard streaming tool_calls across AI SDK providers

Status: implemented

English | [中文](2026-12-23-streaming-tool-calls-compat.zh.md)

## Problem

Third-party OpenAI-compatible gateways and several upstream providers emit streaming `tool_calls` deltas that violate strict OpenAI Chat Completions invariants (GitHub issue #12397): leading skeleton chunks with `function.name` missing, `null`, or blank before the real name arrives; trailing empty skeletons; swapped `tool_calls[].id` values on continuation chunks; cumulative `function.arguments` prefixes repeated on each delta; or truncated streams ending on `length`, `content_filter`, or EOF before `function.name` arrives. Upstream `@ai-sdk/provider-utils` rejected the first skeleton immediately with `Expected 'function.name' to be a string.`, and several provider adapters also had stricter Zod schemas (`function.name` non-nullable, `toolCall.id` required, or duplicate tool-call parsers). Separately, `apiGateway` mapped statusless `AI_InvalidResponseDataError` failures to HTTP 500 instead of 502 and forwarded whitespace-only tool names during history replay.

## Decision

- Centralize tolerant `tool_calls` streaming assembly in `patches/@ai-sdk__provider-utils@4.0.69.patch` (`StreamingToolCallTracker`) using a `Pending → Active` state machine: buffer leading unnamed chunks until `function.name` arrives, map swapped continuation `id` values to the active index, isolate `resolveToolCall` lookups by `index`, deduplicate cumulative `arguments` prefixes, and flush cleanly on terminal `finishReason` (dropping empty skeletons and `length`/`content-filter`/EOF truncations while still rejecting non-truncated unnamed chunks with non-empty arguments).
- Align `@ai-sdk/*` provider packages to `ai-v6` (`@ai-sdk/provider@3.0.19` and `@ai-sdk/provider-utils@4.0.69`, including upgrading `@ai-sdk/openai-compatible` to `2.0.96` and removing the older `deepseek` override) so provider patches stay thin and share one tracker implementation across `@ai-sdk/openai-compatible`, `@ai-sdk/deepseek`, `@ai-sdk/openai`, `@ai-sdk/groq`, `@ai-sdk/xai`, and `@ai-sdk/mistral`.
- Apply matching tolerance where providers do not share the tracker: inline the tracker into `patches/@openrouter__ai-sdk-provider@2.10.0.patch` (which bundles its own `provider-utils`), and ignore blank `function.name` skeletons and already-serialized string arguments in `patches/ollama-ai-provider-v2@3.3.1.patch`.
- Harden `src/main/features/apiGateway/errors.ts` to map statusless `AI_InvalidResponseDataError` to HTTP 502 with a safe public message while retaining internal diagnostic detail for authenticated callers, and filter blank/whitespace tool names in `src/main/ai/messages/messageRules.ts` and the OpenAI, Anthropic, and Gemini gateway converters.

## Alternatives considered

- Duplicating tolerant state-machine logic inside every `@ai-sdk/*` provider patch was rejected because it multiplies patch size and drift across future SDK upgrades.
- Rewriting raw SSE responses in a custom HTTP `fetch` wrapper outside AI SDK was rejected because provider-specific wire schemas, non-SSE NDJSON (Ollama), and per-provider finish-reason/metadata handling already live inside the SDK stream parsers.
- Keeping `@ai-sdk/*` packages pinned on older versions with large legacy patches was rejected because aligning to `ai-v6` allowed slimming existing `@ai-sdk/google` and `@ai-sdk/anthropic` patches and sharing `provider-utils@4.0.69` across every provider.

## Consequences

- Future `@ai-sdk/*`, `@openrouter/ai-sdk-provider`, or `ollama-ai-provider-v2` upgrades must preserve or verify upstream adoption of the `StreamingToolCallTracker` tolerance and chunk schema relaxations before dropping these patches.
- Intentionally departs from upstream `@ai-sdk/provider-utils` strictness on two error-throwing behaviors (missing `function.name` on the first delta now buffers until a valid name or non-truncated flush, and empty tail skeletons emit no spurious empty `tool-input-delta`).
- No database schema, IPC contract, or user configuration format changes.

## Verification

- Regression — `pnpm test:main` across the 24 affected provider, message-rule, and gateway test files (including `streamingToolCallCompatPatches.test.ts`, `streamingToolCallCompat.aimock.integration.test.ts`, `openaiCompatibleToolCallSkeletonPatch.test.ts`, `mistralToolCallIdOptionalPatch.test.ts`, `errors.http.test.ts`, `emptyToolName.serialization.test.ts`, and `messageRules.test.ts`) verifies streaming wire tolerance across all 8 providers, multi-turn replay over real TCP HTTP via `@copilotkit/aimock`, and gateway 502/blank-name handling.
- Regression — `pnpm exec vitest run --project aiCore --project ai-sdk-provider` and `pnpm exec tsc --noEmit -p tsconfig.node.json --composite false` verify aligned `ai-v6` packages and downstream provider wrappers.

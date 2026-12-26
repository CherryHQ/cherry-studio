# Agent Note: Chat vision payloads rely on AI SDK data-URL conversion; diagnostics omit undefined

Status: implemented

English | [中文](2026-11-28-chat-multimodal-data-url-prefix.zh.md)

## Problem

Issue #19254 reported images not reaching vision models in single-model chat (GLM-4V-Flash error 1213, DeepSeek vision seeing text only). Tracing the current pipeline shows the intermediate half of the original diagnosis is real but the wire half is not: `convertToModelMessages` copies a `data:<mime>;base64,<payload>` `FileUIPart.url` verbatim into `ModelMessage` file `data`, yet the AI SDK prompt conversion that every `generateText`/`streamText` call runs before the provider (`convertToLanguageModelV3DataContent` in `ai@6.0.185` `prompt/data-content`) strips the `data:` prefix and derives the media type from the data URL header. The provider converters (OpenAI-compatible, DeepSeek, Anthropic, …) therefore already emit a single-prefixed, correctly labelled `image_url`. The v2.0.8 capture behind #19254 (image missing from the request entirely) was fixed by #19236 and #19260, both already in the base. Separately, `safeSerialize` rendered omitted `undefined` fields as literal `"[undefined]"` strings, making `requestBodyValues` diagnostics look like literal wire values.

## Decision

There is no Cherry-side `data:` stripping: `ModelMessage` file/image payloads stay as `convertToModelMessages` produces them, and the pinned AI SDK prompt conversion owns prefix stripping and header-derived media types at the provider boundary. The contract is locked by a wire-boundary regression test (`messageRules.dataUrlWire.test.ts`) that runs the real OpenAI-compatible converter behind a mock `fetch` and asserts a single prefix, the header-derived media type (including a gateway-labelled `image/png` part carrying a JPEG data URL, and an `application/octet-stream` part carrying a PNG data URL on the direct generate path), and user text preserved alongside the image. `safeSerialize` now omits `undefined` like `JSON.stringify` (object keys dropped, array items become `null`, top-level becomes `null`) instead of emitting `"[undefined]"`, composed with the shared-reference/cycle handling from #28408.

## Alternatives considered

- Strip `data:` prefixes in Cherry (`normalizeModelMessageFileData` in `toModelMessages()` and `Agent.generate()`) while keeping the part's original `mediaType`: rejected. It is redundant in the stream pipeline (the AI SDK already stripped and re-labelled before the provider) and it regresses the direct generate path, where Cherry-side stripping runs first and destroys the header-derived media type — a JPEG behind a gateway `image/png` label is mislabelled as PNG, and a PNG behind `application/octet-stream` is silently dropped by DeepSeek/OpenAI-compatible converters.
- Strip `data:` prefixes in Cherry but overwrite `mediaType` from the data URL header: rejected. It duplicates `convertToLanguageModelV3DataContent` exactly, adding a permanent speculative layer for a double-prefix mechanism that does not occur at the provider boundary, and it cannot carry the header media type on `image` parts, which have no `mediaType` field. Divergence risk (uppercase headers, non-base64 payloads) stays with the pinned SDK instead.
- Return bare base64 from `fileProcessor.materializeNativeFilePart`: rejected because the `UIMessage` `FileUIPart.url` contract expects `data:`/`file:` URLs and renderer preview, token counting, and persistence rely on it.
- Keep `"[undefined]"` as an explicit-debug marker: rejected because it misreads as wire content; omission matches `JSON.stringify` semantics.

## Consequences

User `text + image` turns reach OpenAI-compatible and DeepSeek wires as `[{type:text},{type:image_url}]` with exactly one `data:` prefix and the media type declared in the attachment's data URL, unchanged from the pre-existing SDK behaviour — this change adds no vision-path behaviour change, only the regression lock and the removal of the regressing Cherry-side stripping. Error diagnostics no longer show `"[undefined]"` for omitted optionals.

## Verification

- Regression — `pnpm exec vitest run src/main/ai/messages/__tests__/messageRules.dataUrlWire.test.ts`: real OpenAI-compatible wire bodies carry a single `data:` prefix with header-derived media types for native attachments, gateway-mislabelled parts, `application/octet-stream` file parts, and `image` parts; user text preserved.
- Regression — `pnpm exec vitest run src/shared/utils/__tests__/serialize.test.ts`: omits `undefined` like `JSON.stringify`; shared references and cycles still handled.
- Regression — `pnpm exec vitest run src/main/ai/messages/__tests__/messageRules.test.ts src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/messageCapabilities.test.ts src/main/ai/messages/__tests__/messageRules.emptyHistorySerialization.test.ts`: message pipeline, attachment routing, media gating, and existing wire-boundary captures unchanged.
- Regression — `pnpm exec vitest run src/shared/ai/__tests__/providerError.test.ts`: provider error serialization unchanged.

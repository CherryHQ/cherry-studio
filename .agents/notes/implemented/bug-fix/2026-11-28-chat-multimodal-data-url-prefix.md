# Agent Note: Chat multimodal payload sends bare base64 media data

Status: implemented

English | [中文](2026-11-28-chat-multimodal-data-url-prefix.zh.md)

## Problem

Single-model chat materializes user image attachments as `data:<mime>;base64,<payload>` `FileUIPart.url` values. `convertToModelMessages` copies that URL verbatim into `ModelMessage` file `data`, and the OpenAI/DeepSeek/Zhipu chat adapters build `data:<mime>;base64,${convertToBase64(part.data)}` while returning strings as-is. The result is a double-prefixed `image_url` (`data:...;base64,data:...`), which strict vision endpoints reject or ignore: DeepSeek vision saw text only, GLM-4V-Flash returned 1213. Separately, `safeSerialize` rendered `undefined` fields as `"[undefined]"`, making `requestBodyValues` diagnostics look like literal wire values.

## Decision

Normalize `ModelMessage` file/image payloads to bare base64 when the payload is a base64 `data:` URL, in `normalizeModelMessageFileData()` applied in the `toModelMessages()` pipeline and in `Agent.generate()` for the non-streaming path. Text parts are preserved untouched. `safeSerialize` now omits `undefined` like `JSON.stringify` (object keys dropped, array items become `null`) instead of emitting `"[undefined]"`.

## Alternatives considered

- Return bare base64 from `fileProcessor.materializeNativeFilePart`: rejected because the `UIMessage` `FileUIPart.url` contract expects `data:`/`file:` URLs and renderer preview, token counting, and persistence rely on it.
- Fix the upstream AI SDK adapters to detect `data:` URLs: rejected because Cherry cannot wait on upstream and the Cherry-side normalization is wire-safe for OpenAI-compatible and Anthropic adapters, which both expect bare base64.
- Keep `"[undefined]"` as an explicit-debug marker: rejected because it misreads as wire content; omission matches `JSON.stringify` semantics.

## Consequences

User `text + image` turns reach OpenAI-compatible wires as `[{type:text},{type:image_url}]` with a single `data:` prefix. Vision input works on DeepSeek and Zhipu chat models. Error diagnostics no longer show `"[undefined]"` for omitted optionals.

## Verification

- Regression — `pnpm vitest run src/main/ai/messages/__tests__/messageRules.test.ts`: strips `data:` prefixes, leaves non-base64 URLs untouched, preserves user text alongside native image file parts end-to-end.
- Regression — `pnpm vitest run src/shared/utils/__tests__/serialize.test.ts`: omits `undefined` like `JSON.stringify`.
- Regression — `pnpm vitest run src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/messageCapabilities.test.ts`: attachment routing and media gating unchanged.
- Regression — `pnpm vitest run src/main/ai/__tests__/AiService.test.ts`: chat service unchanged.
- Regression — `pnpm vitest run src/shared/ai/__tests__/providerError.test.ts`: provider error serialization unchanged.

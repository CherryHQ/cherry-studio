# Agent Note: Normalize tool-result image URLs for OpenAI-compatible wires

Status: implemented

English | [中文](2026-12-05-openai-compatible-image-urls.zh.md)

## Problem

Strict OpenAI-compatible servers (vLLM, LM Studio) reject any `image_url` whose scheme is not http(s), data, or file with HTTP 400. A screenshot tool result whose image reference is not a usable URL — empty string, bare filesystem path, app-internal `cherry-media:` reference, non-image base64, or a malformed `data:` payload — fails the whole model request. Because the reference lives on in persisted and replayed tool output, every later message in the session fails the same way (#26506).

## Decision

Three layers normalize-or-flag an image reference before it can reach the wire:

- Message layer (`routeToolResultMedia` in `src/main/ai/messages/messageCapabilities.ts`): `image-data` tool outputs that are not usable (non-string, empty, foreign-scheme, or non-base64-alphabet) are replaced in place with an omitted note instead of being relocated into a synthetic user message.
- Provider layer (`normalizeOpenAICompatibleImageUrls` as `transformRequestBody` in `buildOpenAICompatibleConfig`, helpers in `src/main/ai/utils/imageUrl.ts`): on the serialized chat body, http(s)/data/file URLs pass through untouched; scheme-less base64 that decodes to recognized image magic (PNG/JPEG/GIF/WebP/BMP/TIFF/AVIF/HEIC/ICO) is wrapped as a `data:` URL, the same shape read-tool attachments use; anything else — including malformed `data:` payloads such as double-prefixed values — becomes a `[image omitted: …]` text part. The Zhipu and LM Studio variants compose their transforms after this normalization. A well-formed `data:` payload can still carry non-image bytes under an image label (an MCP resource claiming `image/png` over `hello`): when the declared media type is magic-checkable, the payload head must sniff as some recognized image or the part becomes the same omit note; exotic declared types keep the pass-through behavior.
- Resource producer (`readSavedImage` in `McpResourceReadTool.ts`): a saved MCP resource blob is projected as `image-data` only when its bytes pass the same declared-magic head check, so mislabeled bytes never enter the model output on any wire; the saved-file JSON output is kept instead.

## Alternatives considered

- Validating only at the AI-SDK `image` part layer: insufficient — SDK converters prefix every string with `data:` and download-or-throw URL objects client-side, so malformed references either fail differently or throw before the request; only the wire transform sees the final value.
- Dropping the whole message turn on a bad image: loses the surrounding text and tool context; a per-part text note keeps the turn valid and tells the model what was omitted.
- Fully decoding every `data:` payload per request: cost without benefit. The declared-magic check decodes only the payload head (12 bytes), which is enough to reject mislabeled non-image bytes while preserving validated attachments and formats whose magic we do not sniff.

## Consequences

Valid screenshots and attachments reach vLLM-class servers unchanged as `data:` URLs. A single unusable image reference degrades to a same-role text note on every turn instead of permanently breaking the conversation, so later messages still reach the model. LM Studio multi-image bare-base64 behavior is preserved because normalization runs before its strip transform.

## Verification

- Regression — `src/main/ai/utils/__tests__/imageUrl.test.ts`: 74 checks for scheme detection, base64/magic sniffing (including AVIF/HEIC/ICO), declared-magic usability gating, and keep/normalize/drop classification.
- Regression — `src/main/ai/provider/__tests__/openaiCompatibleImageUrls.test.ts`: transform unit checks plus a full `generateText` wire capture against a mock OpenAI-compatible endpoint (valid relocation stays `data:`, bare base64 normalizes, foreign-scheme/empty/malformed/mislabeled payloads become the omit note, non-openai-compatible providers unaffected).
- Regression — `src/main/ai/messages/__tests__/messageCapabilities.test.ts`: unusable `image-data` is flagged in place with no synthetic user message; usable base64 still relocates.
- Regression — `src/main/ai/tools/adapters/aiSdk/builtin/__tests__/mcpToolResourceRead.test.ts` and `McpResourceTools.test.ts`: a real PNG resource is still projected as `image-data`; a resource labeled `image/png` over the bytes `hello` is not projected and keeps the saved-file JSON output.
- Regression — provider suites (56 files / 1000 tests, including `lmstudio` with real PNG/JPEG fixtures), `messageRules`, builtin tools, `toolMediaStore`, and retry suites pass after merging current `main`.

# Agent Note: Chat image per-image byte cap enforcement

Status: implemented

English | [中文](2026-12-15-chat-image-byte-cap.zh.md)

## Problem

A normal-chat turn carrying a ~19 MiB image was rejected by an OpenAI-compatible provider with `HTTP 400 (Image at index 1 exceeds the single image size limit of 10485760 bytes, got 19948980 bytes)`. `materializeNativeFilePart` (`src/main/ai/messages/fileProcessor.ts`) inlined chat attachments unchanged: a 100M-pixel decode guard, JPEG-MPF flattening, and a 15px edge pad, but no byte-size check and no downscale. `clampImageForModel` (2000px edge) existed but was wired only to MCP tool-result images and OCR. The whole turn aborted at the provider and the surfaced error never named the offending file.

## Decision

Enforce a universal `MODEL_IMAGE_MAX_BYTES = 10_485_760` in `src/main/utils/image.ts` via `clampImageToByteBudget()`, which by default enforces both the 2000px model-bound edge cap and the per-image byte cap in one animation-aware pass (format-preserving, resizes from the original, 0.8 steps, 256px floor, throws `ImageByteBudgetExceededError` when the floor still exceeds the cap). `validateImage` applies it before the tiny-image pad so history caching stores sendable bytes, but with only the byte cap passed in: edge sizing stays with the downstream provider-specific layers (outbound media budget, CherryIN compression middleware), because a universal resize in materialization would defeat their cross-provider fallback isolation, tall-screenshot readability protection, and caller-owned preserve-geometry handling. Unshrinkable images throw `AttachmentImageTooLargeError` (filename, original bytes, limit) instead of reaching the provider. Chat routing (`attachmentRouting.ts`) degrades that error to a model-visible omission note naming the file and the limit (`[image attachment "handle" omitted: "file" is X MiB, exceeding the Y MiB per-image limit]`) and continues the turn; agent runtimes (`localContent.ts`, `ClaudeSdkConnection.ts`) fall back to the local path. Animated PNGs within the byte cap pass through unchanged even when over the edge cap, because a sharp resize would drop every frame after the first; only an APNG over the byte cap fails closed, so its rejection genuinely exceeds the stated limit. Deterministic too-large rejections are cached by content digest (sizes only) and rebuilt with each caller's filename, so repeated history images are not re-decoded every turn.

## Alternatives considered

- Provider-specific per-model byte table: rejected because the observed cap is the only confirmed value and every vision provider downscales below 2000px anyway; one conservative constant keeps the contract simple until a provider needs more (marked `ponytail` for a future `Model` field).
- Hard-reject the turn with a user-facing error: rejected because a single historical oversized image would make every later turn unsendable; degrading to a named note keeps the conversation usable.
- JPEG quality-only recompression: rejected because it changes format expectations and still needs a dimension fallback for incompressible PNGs; iterative resize covers all formats uniformly.
- Renderer composer pre-check: deferred because history, pasted, and legacy `file://` attachments all funnel through the main-process clamp, which is the authoritative boundary.
- Universal edge resize inside `validateImage`: rejected after the provider-specific edge layers landed upstream — resizing every byte-fitting image to 2000px in materialization would leak CherryIN-style sizing into non-CherryIN fallbacks, collapse tall screenshots the CherryIN layer deliberately protects, and break caller-owned preserve-geometry. The byte cap is the universal hard limit; edge policy remains per-provider downstream.

## Consequences

Images over the byte cap are downscaled until they fit, whatever their edge; byte-fitting images pass through materialization unchanged at any edge, leaving edge sizing to the downstream provider-specific layers (the `clampImageToByteBudget` utility still enforces its 2000px edge default for callers that pass no edge). Animated PNGs over the byte cap fail closed instead of being resized to their first frame. Successfully clamped turns send normally. Unshrinkable images no longer reach the provider: chat continues with a named omission note, agent runtimes continue with the file path. Tiny-image padding behavior is unchanged (only sub-15px images grow, far under the cap). Repeated history images still decode once via the existing digest cache, too-large rejections included. Known limitation: the 10 MiB value is the observed raw-byte limit at one OpenAI-compatible endpoint, not a universal provider ceiling — Anthropic/Bedrock base64-encoded limits are lower, so those transports can still reject a near-cap image until a per-provider cap exists.

## Verification

- Regression — `pnpm vitest run src/main/utils/__tests__/image.test.ts src/main/ai/messages/__tests__/fileProcessor.test.ts src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/corruptImageRouting.test.ts src/main/ai/runtime/__tests__/localContent.test.ts src/main/ai/runtime/aiSdk/params/features/__tests__/cherryInImageCompression.test.ts src/main/ai/__tests__/AiService.test.ts`: 355 tests pass across 7 files, including a byte-boundary noisy 2000px PNG over 10 MiB clamped under the cap, the utility's 2000px edge enforcement, byte-fitting tall images passing materialization unchanged, and CherryIN fallback isolation / preserve-geometry on pass-through bytes.
- Regression — `pnpm vitest run src/main/ai/messages/__tests__ src/main/ai/runtime/__tests__/localContent.test.ts`: 323 tests pass across 25 files.
- Regression — `pnpm run typecheck:node`: passes with no output.
- Regression — `pnpm exec oxlint` / `oxfmt --check` on touched source/test files: passes / clean after write.

# Agent Note: Chat image per-image byte cap enforcement

Status: implemented

English | [中文](2026-12-15-chat-image-byte-cap.zh.md)

## Problem

A normal-chat turn carrying a ~19 MiB image was rejected by an OpenAI-compatible provider with `HTTP 400 (Image at index 1 exceeds the single image size limit of 10485760 bytes, got 19948980 bytes)`. `materializeNativeFilePart` (`src/main/ai/messages/fileProcessor.ts`) inlined chat attachments unchanged: a 100M-pixel decode guard, JPEG-MPF flattening, and a 15px edge pad, but no byte-size check and no downscale. `clampImageForModel` (2000px edge) existed but was wired only to MCP tool-result images and OCR. The whole turn aborted at the provider and the surfaced error never named the offending file.

## Decision

Enforce a universal `MODEL_IMAGE_MAX_BYTES = 10_485_760` in `src/main/utils/image.ts` via `clampImageToByteBudget()`, which enforces both the 2000px model-bound edge cap and the per-image byte cap in one animation-aware pass (format-preserving, resizes from the original, 0.8 steps, 256px floor, throws `ImageByteBudgetExceededError` when the floor still exceeds the cap). `validateImage` applies it before the tiny-image pad so history caching stores sendable bytes; unshrinkable images throw `AttachmentImageTooLargeError` (filename, original bytes, limit) instead of reaching the provider. Chat routing (`attachmentRouting.ts`) degrades that error to a model-visible omission note naming the file and the limit (`[image attachment "handle" omitted: "file" is X MiB, exceeding the Y MiB per-image limit]`) and continues the turn; agent runtimes (`localContent.ts`, `ClaudeSdkConnection.ts`) fall back to the local path. Animated PNGs within the byte cap pass through unchanged even when over the edge cap, because a sharp resize would drop every frame after the first; only an APNG over the byte cap fails closed, so its rejection genuinely exceeds the stated limit. Deterministic too-large rejections are cached by content digest (sizes only) and rebuilt with each caller's filename, so repeated history images are not re-decoded every turn.

## Alternatives considered

- Provider-specific per-model byte table: rejected because the observed cap is the only confirmed value and every vision provider downscales below 2000px anyway; one conservative constant keeps the contract simple until a provider needs more (marked `ponytail` for a future `Model` field).
- Hard-reject the turn with a user-facing error: rejected because a single historical oversized image would make every later turn unsendable; degrading to a named note keeps the conversation usable.
- JPEG quality-only recompression: rejected because it changes format expectations and still needs a dimension fallback for incompressible PNGs; iterative resize covers all formats uniformly.
- Renderer composer pre-check: deferred because history, pasted, and legacy `file://` attachments all funnel through the main-process clamp, which is the authoritative boundary.

## Consequences

Images over the byte cap but within the edge cap are downscaled until both caps hold; images over the edge cap are clamped even when bytes already fit, except animated PNGs within the byte cap, which keep their original bytes and frames. Successfully clamped turns send normally. Unshrinkable images no longer reach the provider: chat continues with a named omission note, agent runtimes continue with the file path. Tiny-image padding behavior is unchanged (only sub-15px images grow, far under the cap). Repeated history images still decode once via the existing digest cache, too-large rejections included. Known limitation: the 10 MiB value is the observed raw-byte limit at one OpenAI-compatible endpoint, not a universal provider ceiling — Anthropic/Bedrock base64-encoded limits are lower, so those transports can still reject a near-cap image until a per-provider cap exists.

## Verification

- Regression — `pnpm vitest run src/main/utils/__tests__/image.test.ts src/main/ai/messages/__tests__/fileProcessor.test.ts src/main/ai/messages/__tests__/attachmentRouting.test.ts src/main/ai/messages/__tests__/corruptImageRouting.test.ts src/main/ai/runtime/__tests__/localContent.test.ts`: 108 tests pass, including a byte-boundary noisy 2000px PNG over 10 MiB clamped under the cap and edge-cap enforcement for a 3000px tall image.
- Regression — `pnpm vitest run src/main/ai/messages/__tests__`: 267 tests pass across 22 files.
- Regression — `pnpm run typecheck:node`: passes with no output.
- Regression — `pnpm exec oxlint` on all 8 touched source/test files: passes; `pnpm exec oxfmt --check` clean after write.

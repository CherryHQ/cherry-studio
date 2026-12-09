# Agent Note: Flatten transparent base images for Nano Banana 3 masked edits

Status: implemented

English | [中文](2026-12-09-nano-banana-3-mask-base-image-opacity.zh.md)

## Problem

Google's `gemini-nano-banana-3` rejects RGBA base images with transparent pixels in `BASE_IMAGE + MASK` requests with `400 INVALID_ARGUMENT`. Previously, `normalizeImageEditInputs` only handled JPEG HDR gain maps, so transparent PNGs reached the API unchanged and masked edits failed. See the [Nano Banana 3 image model note](../feature/2026-12-09-nano-banana-3-image-model.md).

## Decision

- For requests with input images, `AiService.generateImage` calls `normalizeImageEditInputs` once before either `generateImageViaJob` or `resolveTransportFor`. Normalizing at this point precedes key rotation. It enables `flattenBaseImageAlpha` only when `!useJobTransport && Boolean(request.mask) && isNanoBanana3ModelId(getRawModelId(model))`.
- When enabled, `normalizeImageEditInputs` uses Sharp metadata to inspect alpha on the first (`index === 0`) non-JPEG base64 data URL. If `metadata.hasAlpha === true`, it uses `autoOrient().flatten({ background: '#ffffff' }).png().toBuffer()` to produce an opaque three-channel PNG upload copy. The original `FileEntry` on disk stays intact.
- Errors thrown while reading the header with Sharp's `metadata()` (including the pixel-limit check) or flattening and re-encoding a base image with alpha propagate through the existing error path. For `metadata.hasAlpha === false`, normalization reads only the header and passes the original bytes through, as it does for ordinary non-HDR JPEGs.

## Alternatives considered

- Block transparent base images in the renderer. Users would have to remove transparency externally, a channel-based check could flag fully opaque four-channel screenshots, and main-process callers would bypass the restriction.
- Add a transparency warning or a background color picker to the editor. This would require scanning pixels in the renderer or adding IPC, plus maintaining strings in 18 languages.
- Copy the EXIF orientation with `withExif`. Keeping pixels in their original orientation would misalign the base image with the `MASK` exported in Chromium's display dimensions.
- Normalize after `resolveTransportFor`. Invalid input or cancellation could advance the key rotation cache before normalization fails.
- Use `stats().isOpaque` to skip RGBA images whose alpha values are all 255, or fully decode PNGs without alpha to check for pixel-stream corruption. Skipping RGBA could leave a four-channel image the server would reject. Full decoding would remove the header-only fast path.

## Consequences

- The uploaded `BASE_IMAGE` is composited over pure white (`#ffffff`), which can reduce contrast for white foreground elements. Fully opaque four-channel RGBA images such as macOS screenshots also become three-channel RGB. Original files, regular reference images, unmasked `UPSCALE` and edits, and job-based requests retain their alpha channels.
- Bare remote `http(s)://` URLs passed by callers outside the UI are passed through without downloading or flattening them. A PNG without alpha whose header is readable but pixel stream is damaged also passes through the fast path, and the downstream service reports the error.

## Verification

- Regression — `normalizeImageEditInputs.test.ts` (16 passed) covers the opaque white composite, channel removal for fully opaque RGBA, display orientation, original-byte passthrough for RGB PNGs and reference images, and rejection of unreadable base image headers.
- Regression — `AiService.test.ts` (146 passed) captures the 512×512 masked request to check the opaque base image and unchanged mask bytes. The transparent `UPSCALE` case checks that the request sends only the original source bytes, with no `aspectRatio`.
- Regression — `googleImageModel.test.ts` and `gatewayImageModel.test.ts` (32 passed in the first verification round) cover `BASE_IMAGE` and `MASK` part metadata, rejection of masks without a base image, and the `UPSCALE` request shape.

Live Google API and Electron UI checks were not run.

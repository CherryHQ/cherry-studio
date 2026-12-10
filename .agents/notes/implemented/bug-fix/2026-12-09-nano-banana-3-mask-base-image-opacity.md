# Agent Note: Flatten transparent base images for Nano Banana 3 masked edits

Status: implemented

English | [中文](2026-12-09-nano-banana-3-mask-base-image-opacity.zh.md)

## Problem

Google's `gemini-nano-banana-3` rejects RGBA base images with transparent pixels in `BASE_IMAGE + MASK` requests with `400 INVALID_ARGUMENT`. Previously, `normalizeImageEditInputs` only handled JPEG HDR gain maps, so transparent PNGs reached the API unchanged and masked edits failed. See the [Nano Banana 3 image model note](../feature/2026-12-09-nano-banana-3-image-model.md).

In #27034, Sharp applied WebP EXIF Orientation during flattening. Chromium kept the original pixel coordinates for the preview and mask, so the uploaded base image and mask diverged.

## Decision

- For requests with input images, `AiService.generateImage` calls `normalizeImageEditInputs` once before either `generateImageViaJob` or `resolveTransportFor`. Normalizing at this point precedes key rotation. It enables `flattenBaseImageAlpha` only when `!useJobTransport && Boolean(request.mask) && isNanoBanana3ModelId(getRawModelId(model))`.
- When enabled, `normalizeImageEditInputs` uses Sharp metadata to inspect alpha on the first (`index === 0`) non-JPEG base64 data URL. If `metadata.hasAlpha === true`, it calls `autoOrient()` only when Sharp detects `metadata.format !== 'webp'` from the bytes. Chromium's WebP decoder ignores EXIF Orientation, as observed in Electron 45.2.2, so the preview and `MASK` use the original pixel coordinates. The pipeline then uses `flatten({ background: '#ffffff' }).png().toBuffer()` to produce an opaque three-channel PNG upload copy. The original `FileEntry` on disk stays intact.
- Errors thrown while reading the header with Sharp's `metadata()` (including the pixel-limit check) or flattening and re-encoding a base image with alpha propagate through the existing error path. For `metadata.hasAlpha === false`, normalization reads only the header and passes the original bytes through, as it does for ordinary non-HDR JPEGs.
- For direct masked Nano Banana 3 edits, the Google `POST …:generateContent` fetch wrapper measures the serialized JSON body in UTF-8. Above 20,000,000 bytes, it re-encodes only the inline `BASE_IMAGE` as an opaque JPEG at quality 85 and preserves its display dimensions. If the base image cannot be re-encoded or the new body still exceeds the cap, the wrapper reports the localized generation error before calling the underlying fetch.

## Alternatives considered

- Block transparent base images in the renderer. Users would have to remove transparency externally, a channel-based check could flag fully opaque four-channel screenshots, and main-process callers would bypass the restriction.
- Add a transparency warning or a background color picker to the editor. This would require scanning pixels in the renderer or adding IPC, plus maintaining strings in 18 languages.
- Copy the EXIF orientation with `withExif`. For formats such as PNG where Chromium applies EXIF Orientation, keeping pixels in their original orientation would misalign them with the `MASK` exported in Chromium's display dimensions.
- Normalize after `resolveTransportFor`. Invalid input or cancellation could advance the key rotation cache before normalization fails.
- Use `stats().isOpaque` to skip RGBA images whose alpha values are all 255, or fully decode PNGs without alpha to check for pixel-stream corruption. Skipping RGBA could leave a four-channel image the server would reject. Full decoding would remove the header-only fast path.

## Consequences

- The uploaded `BASE_IMAGE` is composited over pure white (`#ffffff`), which can reduce contrast for white foreground elements. Fully opaque four-channel RGBA images such as macOS screenshots also become three-channel RGB. Original files, regular reference images, unmasked `UPSCALE` and edits, and job-based requests retain their alpha channels.
- Bare remote `http(s)://` URLs passed by callers outside the UI are passed through without downloading or flattening them. A PNG without alpha whose header is readable but pixel stream is damaged also passes through the fast path, and the downstream service reports the error.
- Google requests within the cap pass through unchanged. The fallback preserves the mask, references, prompt, and generation settings.

## Verification

- Regression — `normalizeImageEditInputs.test.ts` (16 passed) covers the opaque white composite, channel removal for fully opaque RGBA, display orientation, original-byte passthrough for RGB PNGs and reference images, and rejection of unreadable base image headers.
- Regression — `AiService.test.ts` (146 passed) captures the 512×512 masked request to check the opaque base image and unchanged mask bytes. The transparent `UPSCALE` case checks that the request sends only the original source bytes, with no `aspectRatio`.
- Regression — `googleImageModel.test.ts` and `gatewayImageModel.test.ts` (32 passed in the first verification round) cover `BASE_IMAGE` and `MASK` part metadata, rejection of masks without a base image, and the `UPSCALE` request shape.
- Regression — The 2800×2800 masked WebP case in `AiService.test.ts` recorded 29,589,610 UTF-8 bytes on the baseline and 6,576,175 bytes after the fix through the real Google SDK. `maskedGoogleInlineLimit.test.ts` covers the exact byte boundary, display orientation, aborts, and local rejection.

- Regression — #27034: The two focused test files had 9 failures and 208 passes before the fix, then 217 passes after it. Orientations 2–4 changed the corner order. Orientations 5–8, the WebP declared as `image/png`, and the captured Google SDK request had a rotated `160×200` base image before the fix. The fixed request contains an opaque, EXIF-free `200×160` `BASE_IMAGE` and a `200×160` `MASK`. The white mask sample aligns with the red quadrant composited over white.

Local #27034 probe output for a `200×160` four-quadrant sample with alpha 128 and EXIF Orientation 6. The Electron probe measured `<img>.naturalWidth/Height` and sampled the four corners with `drawImage`.

```text
sharp 0.35.5 / libvips 8.18.7
WEBP metadata: {w:200,h:160,o:6,fmt:'webp',alpha:true}
WEBP sharp.autoOrient().flatten().png() -> {w:160,h:200}
WEBP sharp.flatten().png() -> {w:200,h:160}
PNG  metadata: {w:200,h:160,o:6,fmt:'png',alpha:true}

Electron 45.2.2 / Chromium 156.0.8078.80
WEBP -> naturalSize 200×160, TL=[255,0,2,128] TR=[0,255,0,128] BL=[0,0,255,128] BR=[255,255,0,128]
PNG  -> naturalSize 160×200, TL=[0,0,255,128] TR=[255,0,0,128] BL=[255,255,0,128] BR=[0,255,0,128]
```

Verification for #27034 used the Electron decoder probe and a main-process test that captures the Google SDK request at `fetch`. That verification did not include a full Electron UI-to-HTTP replay or live Google API checks.

The Playwright + Electron replay in `.context/verification/issue-27035/paintingsInlinePayloadCap.test.ts` used the same 2800×2800 semi-transparent WebP and mask against a loopback `:generateContent` endpoint with a 20,000,000-byte cap. Before the fix, the one recorded request was 29,771,459 bytes with a 2800×2800 `image/png` base image and received HTTP 413. The error dialog blocked the second send. After the fix, two consecutive requests each measured 6,758,024 bytes with a 2800×2800 `image/jpeg` base image and received HTTP 200. Both `MASK` byte hashes matched (`133827971d…28d5c96`). The local artifacts are in `.context/verification/issue-27035/baseline-results/` and `.context/verification/issue-27035/candidate-results/` and are kept outside version control.

The loopback endpoint simulated HTTP 413. Enforcement by the live Google API remains unverified. The UI reuses the existing `paintings.generate_failed` message for local rejection of oversized requests.

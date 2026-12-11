# Agent Note: Integrate Google Nano Banana 3 image model

Status: implemented

English | [中文](2026-12-09-nano-banana-3-image-model.zh.md)

## Problem

Google's `gemini-nano-banana-3` (`Nano Banana 3`) adds image generation and editing capabilities that previous Gemini image entries and the pinned `@ai-sdk/google@3.0.146` bundle did not express: `8K` output resolution, native background transparency (`imageConfig.background`), task modes (`imageConfig.task` for `UPSCALE` and `SVG_LAYERING`), and hard-mask editing via `Part.imageMetadata` (`BASE_IMAGE` / `MASK`). Upstream `@ai-sdk/google` (`3.0.152` on v3 and `4.0.133` on v4) also lacked those fields at integration time.

In addition, the Paintings UI had no Draw/Upscale mode switch, no vector-layer (`image/svg+xml`) output handling (Google/AI SDK can report generated SVG bytes as `image/png`), and no pixel-aligned binary mask editor. Meanwhile, rendering multiple buttons in `ComposerSurface`'s `leadingContent` slot wrapped onto a second line because the host wrapper was a plain block `<div>`.

## Decision

- **Provider registry (`@cherrystudio/provider-registry`)**: Register `gemini-nano-banana-3` in `packages/provider-registry/src/creators/google.ts` (`131072` context, `65536` max output tokens, `minimal`/`medium`/`high` effort defaulting to `medium`, `web-search` eligibility across `gemini`, `vertexai`, `cherryin`, `aihubmix`, `new-api`, and `poe`).
  - `generate` and `edit` modes declare `aspectRatio` (`auto` plus 14 explicit ratios, default `auto` so uncropped generation and edits adapt to prompt/input context per Google's documentation), `imageResolution` (`1K`/`2K`/`4K`/`8K`, default `1K`), `background` (`auto`/`transparent`/`opaque`, default `auto`), `outputFormat` (`auto`/`svg`, default `auto`), and `maxInputImages: 14`.
  - `upscale` mode declares `requirePrompt: false`, `maxInputImages: 14`, and `imageResolution` (`2K`/`4K`/`8K`, default `2K`) with `aspectRatio` omitted.
- **SDK patch & multi-provider routing**: Extend `patches/@ai-sdk__google@3.0.146.patch` so `imageSize` accepts `"8K"`, `imageConfig` forwards `background` and `task`, `Part.imageMetadata` tags `BASE_IMAGE` and `MASK` for masked edits, `UPSCALE` omits text prompts and `aspectRatio`, and `SVG_LAYERING` defaults `responseModalities` to `['TEXT', 'IMAGE']`. Wire the same options across `wireProfile.ts`, `AiService.ts` (including `resolveGeneratedImageMediaType` base64 sniffing to detect `<svg`/`<?xml` payloads mislabeled as `image/png`), `cherryin-provider.ts`, `aihubmixImageModel.ts`, `dmxapiImageRouting.ts`, and `gatewayImageModel.ts`.
- **Paintings UI, preview-integrated mask editor, and slot alignment**:
  - Add a `Draw | Upscale` mode switch (`PaintingComposer.tsx`) that resets/seeds mode-specific fields and drops any draft mask when switching to upscale or replacing the first reference image.
  - Detect SVG artifacts via `paintingSvgFile.ts` and `usePaintingFileDisplayUrl.ts`, showing an SVG badge and supporting SVG copy/download in `Artboard.tsx` and raster thumbnail preference in `PaintingStrip.tsx`.
  - Implement `PaintingMaskEditorDialog.tsx` as a full-screen zoomable/pannable mask canvas reusing `useImagePreviewTransform` from `@cherrystudio/ui` while keeping `packages/ui`'s `image-preview` read-only. Trigger mask editing and clearing directly from `ImagePreviewToolbar` when clicking the first reference image (`PaintingImageGallery.tsx` -> `ImageViewer.tsx`), and expose `useImagePreviewTransform` in `tests/renderer.setup.ts`.
  - Fix the `leadingContent` slot container in `ComposerSurface.tsx` and `ComposerSurfaceRuntime.tsx` (`flex shrink-0 items-center gap-1`) so multi-control callers stay horizontally aligned; track broader slot-contract enforcement and Paintings URL import consolidation in [#26942](https://github.com/CherryHQ/cherry-studio/issues/26942).

## Alternatives considered

- **Upgrading `@ai-sdk/google` instead of patching**: Checked `3.0.152` and `4.0.133`; neither included Nano Banana 3's `8K`, `background`, `task`, or `imageMetadata` fields, so extending the local patch was required.
- **Embedding canvas drawing directly inside `@cherrystudio/ui`'s `ImagePreviewDialog`**: Keeps only one overlay component, but couples brush/undo/binary-PNG export state and pointer handling to rotation/flip transforms across every non-painting image preview caller (chat, files, diagrams). Launching `PaintingMaskEditorDialog` from a preview `toolbarActions` item keeps `image-preview` read-only and lean.
- **Keeping a standalone mask button in the Paintings bottom toolbar**: Crowds the composer controls and separates mask editing from inspecting the base image.
- **Defaulting `aspectRatio` to `ASPECT_1_1`**: Matches older Nano Banana presets, but forces `aspectRatio: "1:1"` onto edits of non-square input images unless manually changed; `'auto'` omits `aspectRatio` so Google's model adapts naturally.

## Consequences

- `patches/@ai-sdk__google@3.0.146.patch` must be revisited or dropped once upstream `@ai-sdk/google` adds native Nano Banana 3 support.
- The pinned Vertex image adapter uses the patched Google serializer to send `BASE_IMAGE` and `MASK` on Nano Banana 3 edits, including `models/`-prefixed IDs and PNG URL masks. Google documents binary mask editing on the global endpoint with base images up to about 4.2 MP. The base image determines the output dimensions regardless of the selected 1K or 2K tier, so oversized inline base images are rejected before transport resolution. Vertex upscale request formatting is tracked separately in [#26988](https://github.com/CherryHQ/cherry-studio/issues/26988).
- Live Gemini `BASE_IMAGE + MASK` requests reject transparent RGBA base images with `400 INVALID_ARGUMENT` while accepting opaque PNG base images.

## Verification

- AC1 — `pnpm --filter @cherrystudio/provider-registry test` (45 files / 672 tests), `pnpm --filter @cherrystudio/provider-registry compat:check` (v4 compatible), `typecheck`, and `build` validate `gemini-nano-banana-3` schema, defaults, modes, and web-search eligibility.
- AC2 — `pnpm --filter @cherrystudio/ai-sdk-provider test` (2 files / 46 tests) and `pnpm test:main src/main/ai/provider/__tests__/googleImageModel.test.ts src/main/ai/__tests__/AiService.test.ts` (2 files / 153 tests after final registry update) plus the custom routing/wire test suites (`wire/__tests__/buildImageRequest.test.ts`, `aihubmixImageModel.test.ts`, `dmxapiRouting.test.ts`, `gatewayImageModel.test.ts`) cover wire mapping, SVG sniffing, and provider routing.
- AC3 — `pnpm test:renderer` passes across `PaintingMaskEditorDialog.test.tsx`, `PaintingImageGallery.test.tsx`, `PaintingImageGallery.url.test.tsx`, `PaintingComposer.test.tsx`, `Artboard.test.tsx`, `PaintingStrip.test.tsx`, and `imageGenerationToFields.test.ts`, alongside `pnpm typecheck:web`, `oxlint --deny-warnings`, and `oxfmt --check`.
- AC4 — Ephemeral Electron CDP verification confirms `8K` + `transparent` generation, prompt-free `UPSCALE` mode, clicking the reference thumbnail to enter the zoomable full-screen mask editor from `ImagePreviewToolbar`, and layered `.svg` + `.png` artboard controls.
- AC5 — Live Gemini API calls against `https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3` verify model discovery, `1K` RGBA transparent output, `2K` alpha-preserving `UPSCALE`, hard-mask editing on opaque PNG input, `SVG_LAYERING` multi-part output with `image/svg+xml` sniffing, and `8K` (`8192×8192`) generation.

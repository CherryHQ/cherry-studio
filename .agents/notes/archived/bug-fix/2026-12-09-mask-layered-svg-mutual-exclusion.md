# Agent Note: Hard masks and Layered SVG are mutually exclusive

Status: implemented

English | [中文](2026-12-09-mask-layered-svg-mutual-exclusion.zh.md)

## Problem

The [Nano Banana 3 integration](../feature/2026-12-09-nano-banana-3-image-model.md) introduces hard-mask editing via `BASE_IMAGE` and `MASK` in `Part.imageMetadata` and Layered SVG via `imageConfig.task: 'SVG_LAYERING'`. Without a guard, `gemini-nano-banana-3` can carry both in the same Google request, which Google documents as incompatible. The unguarded Paintings composer allows users to apply a mask and select `outputFormat: 'svg'` together without warning.

## Decision

- `PaintingComposer.tsx` blocks Send when an active mask on the first reference image coexists with Layered SVG in a mask-editable mode. It explains the conflict through `paintings.mask.svg_conflict`, which tells users to remove the mask or switch Output Format to Auto.
- `AiService.generateImage` rejects Nano Banana 3 requests outside upscale mode when `mask` is non-empty and `outputFormat` equals `svg` case-insensitively. The guard runs after `buildVendorProviderOptions` assembles the options locally, before the `withNanoBanana3UpscaleTask` branch and before any image generation call to the provider. Checking the requested mode, mask, and output format before dispatch prevents a renderer that bypasses the composer from sending the invalid combination.

## Alternatives considered

- Add a third guard in `patches/@ai-sdk__google@3.0.146.patch` and `gatewayImageModel.ts`. Changing the Google SDK patch requires updating the distribution hunks and refreshing the patch hash. Every current production call that can send a hard mask to the Google image model already passes through `AiService.generateImage`.
- Throw on the conflict in `src/renderer/pages/paintings/model/canonicalGenerate.ts`. The composer already blocks Send before request assembly, and direct IPC callers reach the service guard. A throw here would add redundant validation.
- Disable the Layered SVG choice in the `outputFormat` control in Settings when a mask is active and disable gallery mask editing when Layered SVG is selected. That spreads the change through shared form primitives. Blocking Send satisfies the accepted behavior and keeps the painted mask intact.

## Consequences

Masked edits with `outputFormat: 'auto'` and unmasked Layered SVG generation continue to work. Removing the mask while keeping the reference image and Layered SVG restores Send. Switching to Auto restores Send with the painted mask intact.

The wire adapters and SDK patch deliberately omit this check. The accepted coverage gap is a future caller that reaches the Google image model directly, bypassing `AiService.generateImage`.

## Verification

- Regression — `pnpm test:renderer src/renderer/pages/paintings/components/__tests__/PaintingComposer.test.tsx` (38 passed). Covers blocked Send, the conflict reason, and re-enabling Send after either recovery action.
- Regression — `pnpm test:main src/main/ai/__tests__/AiService.test.ts` (146 passed). Covers zero outbound Google requests for both `svg` and `SVG` with a mask, hard-mask metadata for Auto, and SVG and PNG persistence for an unmasked Layered SVG request.
- Regression — `pnpm i18n:check` (passed, 137242 translations). Validates the locale catalogs containing the conflict message.

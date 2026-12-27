# Agent Note: Record the requested size with each generated image

Status: implemented

English | [中文](2026-12-15-painting-requested-size-receipt.zh.md)

## Problem

After #27612, Artboard used the editable draft for the requested-size label whenever `showDraftSize` matched the draft provider and model to the output record. In #27896, switching from DALL-E 3 to Qwen Image and back reset the draft to the model default. Artboard then showed `1024×1024 → 1792×1024` even though the user had requested and received 1792×1024.

Editing the size on the same model or reloading and reopening the history item could also change the label. The current draft can contain edits the user never submitted.

## Decision

At submission, `requestedSizeFromParams` reads the final sanitized parameters once. It checks `SIZE_PREVIEW_KEYS` in order, skips blanks, `auto` and `custom`, and preserves canonical tokens such as `1K`. Migration `0057` adds the nullable receipt column `painting.requested_size` without a default or backfill.

The successful generation PATCH sends `requestedSize` together with the output files. Ordinary saves omit it. History hydration and result sync carry the receipt independently of the draft.

For an output file, Artboard shows the recorded requested size and omits that label if the receipt is missing. Without an output file, it keeps the existing draft label.

## Alternatives considered

- Keeping the identity check from #27612 would still allow different sizes under the same provider and model IDs.
- Reading the original painting row cannot recover the request size. The row is a frozen receipt. The draft lives only in renderer React state and is discarded on exit.
- Storing the receipt in draft `params` would let later edits overwrite it.
- Backfilling old rows would require guessing. The returned pixels already tell users the natural image size.

## Consequences

Model identity no longer determines the label. Legacy rows keep `NULL`, so Artboard shows the natural image size without a requested-size label.

## Verification

- Regression — `Artboard.test.tsx`: Keeps the receipt when the draft disagrees and after switching models away and back twice.
- Regression — `canonicalGenerate.test.ts`: Checks sanitized sizes, skipped placeholders and canonical tokens.
- Regression — `paintingMappers.test.ts`, `usePaintingHistory.test.ts` and `usePaintingResultSync.test.ts`: Cover receipt hydration and refresh on history reopen or reload, including unchanged file references and local draft edits.
- Regression — `usePaintingGeneration.test.ts`: Checks that the success PATCH includes the receipt and output files together.
- Regression — `PaintingService.test.ts`: Checks that prompt-only saves preserve the receipt and migration `0057` preserves legacy references with a null requested size.

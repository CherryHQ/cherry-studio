# Agent Note: Painting iterate-as-input and session params retention

Status: implemented

English | [中文](2026-12-03-painting-iterate-params.zh.md)

## Problem

Paintings had two gaps behind #25593. The Artboard toolbar offered only paging, zoom, rotate and reset, so a generated image could not be fed back as the next input without a manual download-and-re-upload round-trip (#16637). Separately, the persisted painting record carries no `params` or `mode`, so selecting a painting from history rebuilt the draft with model defaults and wiped the user's size/quality choice. Full persistence needs a new column plus migration (#22510 item 3, awaiting maintainer decision).

## Decision

Stay on the same painting draft for iterate: the Artboard reports the displayed output file, the page resolves it to a `FileEntry` and appends it to `inputFiles` while preserving `params`, `mode` and prompt, and the composer appends the matching reference chip without disturbing other draft attachments. The next generate still creates a new painting row, leaving the original in history. For generate-only models the input is kept and the user is guided to switch to an edit-capable model instead of failing silently.

Remember the actually-sent settings per painting id in a session-scoped cache (`paintingParamsCache`) and merge them back on history hydration, history render and strip selection, so re-selecting a painting generated this session restores size/quality instead of resetting to defaults.

## Alternatives considered

- Create a fresh draft on iterate. Rejected: it would hide the original output, force a composer remount, and diverge from the stay-on-draft generate flow that already creates the new row.
- Persist `params` now with a new column plus migration. Rejected for this layer: it is the already-open #22510 item 3 and needs a maintainer decision; the session cache removes the in-session reset without changing the frozen receipt contract.
- Lock the composer during generation. Rejected: it would prevent preparing the next request while a run completes (same tradeoff as the prior draft-preservation fix).

## Consequences

In-session strip navigation preserves size/quality; cross-restart selection still resets until the migrated column lands. Iterate works for multi-image outputs via the displayed index and dedupes repeated taps on the same entry. Generate-only models keep the input and prompt a model switch.

## Verification

- Regression — `paintingParamsCache.test.ts`: remembers, recalls and merges size/quality without touching files.
- Regression — `paintingMappers.test.ts`: hydration restores remembered size/quality for a record generated this session.
- Regression — `Artboard.iterate.test.tsx`: iterate action reports the displayed output; hidden while generating or without output.
- Regression — `usePaintingComposerInputFiles.append.test.ts`: iterate append preserves existing draft chips and materializes via cache.
- Regression — `pnpm vitest run --project renderer src/renderer/pages/paintings`: 50 files, 394 tests passed.

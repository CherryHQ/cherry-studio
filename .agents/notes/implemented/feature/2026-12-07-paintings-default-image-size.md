# Agent Note: Default image size for new Paintings tasks

Status: implemented

English | [中文](2026-12-07-paintings-default-image-size.zh.md)

## Problem

New Paintings tasks started with the provider registry's fixed size preset even when the selected model offered Auto. Users who wanted Auto had to select it for each image. Models without Auto still need their own fallback because their size options cannot accept it.

## Decision

Paintings owns the default for the `size` enum. A valid size chosen for the painting takes precedence. Otherwise, the form uses `feature.paintings.default_image_size` when it exactly matches a declared option for the selected model and mode, then declared `auto`, then the registry's `spec.default`. Switching models preserves a compatible selection and uses this order to reset an incompatible enum value. A switch to a free-form size input clears a carried `auto` and preserves concrete dimensions.

Settings → Default Model places Default Image Size next to Painting Model. The row offers common presets, stores them in `WxH` format with a lowercase `x`, and clears the preference to `null` when the user selects “Default (Auto when supported)”.

The form can display the default while a fresh draft's parameters stay empty. On submit, a missing `size` is filled only for a fresh draft (origin captured before persistence) when the stored preference exactly matches an enum option for the effective mode, including edit mode when images are attached. Reopened persisted receipts and any unset, cleared, or unsupported preference leave a missing size out of the request. The existing GIF override and custom dimension handling still apply.

## Alternatives considered

- Flip `size.default` in the provider registry. The registry also supplies defaults to chat tools, so this would change chat-tool geometry and churn generated registry artifacts.
- Use an inline ternary for the form without preference or submit handling. An Auto fallback alone cannot honor a user preset. A form-only preset would display a concrete size while the request omitted it.
- Write the default into each new draft. Populating its parameters would break the untouched-draft check.
- Match the nearest supported size. Approximation can silently submit different dimensions than the user selected. Exact matching keeps the fallback predictable.
- Query the settings options from the default painting model. Paintings can use a different model or mode, so the settings query would tie a global preference to options that might not apply to the next task.
- Accept free-form dimensions in Settings. A fixed list keeps the preference to presets that can be checked against declared options. Custom dimension validation stays with the per-painting controls.

## Consequences

New Paintings tasks show Auto when the model offers it and no supported preset is saved. Models without Auto use their registry default when the saved preset is unavailable. The decision is local to Paintings `size`, so chat-tool geometry, registry sources and generated artifacts, `aspectRatio`, `imageResolution`, and the database schema and migrations are unchanged.

Painting receipts still omit request parameters. When a persisted painting is reopened, the requested-size label uses the current default, which may differ from the original request and the delivered pixel dimensions. The label already fell back to a default before this change.

Regenerating a reopened receipt without touching Size leaves `size` omitted from the request rather than injecting the saved preference, because submit-time preference fill is gated on fresh-draft origin captured before persistence. Explicitly picking a size on the reopened receipt still submits that choice, and persisting request parameters on receipts remains out of scope here.

## Verification

- AC1 — `imageGenerationToFields.test.ts` checks the Auto default for chips and selects. `PaintingSettings.test.tsx` checks the active Auto chip, and `PaintingComposer.test.tsx` checks the toolbar summary on an untouched draft.
- AC2 — `computeModelFieldReset.test.ts` checks the registry fallback when switching away from Auto, clearing carried Auto for a text field, and preserving concrete dimensions. `PaintingSettings.test.tsx` checks the active registry preset and absence of an Auto option on a model without Auto.
- AC3 — `ModelSettings.test.tsx` checks saving and clearing the preset, `settingsSearchIndex.test.ts` checks English and Chinese discovery, and `PreferenceService.setMultiple.test.ts` checks both values after service reinitialization against SQLite. `imageGenerationToFields.test.ts`, `PaintingSettings.test.tsx`, and `PaintingComposer.test.tsx` check the override and fallback. `usePaintingGeneration.test.ts` checks pre-persist draft-origin capture, and `paintingPipeline.test.ts` checks outbound size fill for fresh drafts, omission for reopened receipts and unset/unsupported preferences by effective mode, and preservation of explicit sizes.
- AC4 — The implementation scope check confirmed that registry sources and generated artifacts have no diff. `canonicalGenerate.test.ts` checks the existing GIF, custom dimensions, and omitted-size behavior with the Paintings default resolved locally.
- Regression — `usePaintingModelSwitch.test.ts` and `PaintingComposerSwitch.test.tsx` passed unchanged, covering provider switches and attachment handling. `paintingSize.test.ts` checks the artboard label and ratio for Auto and a supported preset.

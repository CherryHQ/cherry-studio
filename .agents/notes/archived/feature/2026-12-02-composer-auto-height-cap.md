# Agent Note: Cap automatic composer height in conversations

Status: implemented

English | [中文](2026-12-02-composer-auto-height-cap.zh.md)

## Problem

PR #21595 removed the composer’s automatic height cap. A long draft could then fill the available conversation area and hide the replies the user was referring to. The December 2, 2026 product decision `cd128c8aa0f` for Issue #26238 restores a relative cap and keeps overflow scrolling inside the composer.

## Decision

Inside `ConversationComposerSlot`, detected by `useComposerContext() !== null`, automatic sizing caps the editor frame at `Math.max(minHeight, Math.floor(stageHeight * 0.5 - chromeHeight))`. The editor stays compact for short drafts and scrolls internally once content exceeds the cap.

Manual resizing and Expand use the full available height. Both the collapse and restore animation paths target the content height within the automatic cap. The paste behavior for manually chosen heights continues to follow the [manual height decision](../bug-fix/2026-11-09-composer-manual-height.md).

## Alternatives considered

- Lower `maxHeight` for all modes. This would limit manual resizing and reduce the space available through Expand.
- Forward the `embedded` prop or test for `[data-composer-stage]`. The slot context already represents conversation ownership. A stage test would include the painting page and omit the text-selection Agent conversation, which has no stage.
- Add a height setting. The relative default addresses this issue without introducing a preference.

## Consequences

The minimum editor height takes precedence when the surrounding controls and minimum together exceed half the stage. The painting page and the initial text-selection Agent input sit outside the conversation slot and retain their available-height limit.

## Verification

- AC1 — `useComposerEditorFrameSizing.test.tsx` checks the cap for a conversation stage with controls. `composerManualHeight.test.ts` checks long paste and continued typing at the cap with an earlier reply visible. The Electron run finished with **2 passed (3.1m)** (exit 0).
- AC2 — `useComposerEditorFrameSizing.test.tsx` checks shrinkage and the minimum-height fallback. `composerManualHeight.test.ts` measures the cap and reply visibility after resizing the main window. The Electron run finished with **2 passed (3.1m)** (exit 0).
- AC3 — `composerManualHeight.test.ts` measures compact height for an empty chat draft and a short Work prompt. The Electron run finished with **2 passed (3.1m)** (exit 0).
- AC4 — `useComposerEditorFrameSizing.test.tsx` and `ComposerSurface.test.tsx` check manual paste ownership and height transitions. `composerManualHeight.test.ts` checks below-cap dragging, paste, typing, Expand and Restore. The Electron run finished with **2 passed (3.1m)** (exit 0).
- AC5 — `useComposerEditorFrameSizing.test.tsx` checks conversation scoping and the exemption outside the slot. `composerManualHeight.test.ts` covers Chat and Work with a reply streamed through the Work Agent. The Electron run finished with **2 passed (3.1m)** (exit 0).
- AC6 — Both cases in `composerManualHeight.test.ts` check stable frame height after extra input, viewport overflow and a wheel-driven change in internal scroll position. The Electron run (`pnpm test:e2e tests/e2e/smoke/composerManualHeight.test.ts`) finished with **2 passed (3.1m)** (exit 0): `manual composer height survives paste and typing while auto sizing still grows` (2.1m) and `Work composer caps a long draft and keeps the assistant reply visible` (59.8s). `pnpm test:renderer src/renderer/components/composer/__tests__/useComposerEditorFrameSizing.test.tsx` reported **11 passed**. `pnpm typecheck` and `pnpm build` each exited with code 0.

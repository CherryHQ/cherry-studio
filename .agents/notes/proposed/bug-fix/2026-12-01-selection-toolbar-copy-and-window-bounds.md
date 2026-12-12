# Agent Note: Close the selection toolbar after copying and keep the result window in view

Status: proposed

English | [中文](2026-12-01-selection-toolbar-copy-and-window-bounds.zh.md)

## Problem

Copying selected text leaves the floating selection toolbar open. A result window can also extend beyond the usable desktop area or hide its bottom controls when the available height is small.

## Proposal

Close the selection toolbar after a successful clipboard write for that same selection. On failure, keep the current toolbar open and show the existing failure feedback. A completion from an older selection must not dismiss the current toolbar. This does not change Copy inside the result window or write text back to the source application.

Fit the result window inside the selected display’s work area, which excludes the taskbar or dock. When following the toolbar, use its display and move the result upward if it would run past the bottom. Constrain oversized remembered dimensions in both centered and follow modes. Let the result body scroll independently while keeping bottom controls visible and reachable.

## Alternatives considered

- Dismissing immediately on click removes the failure feedback; waiting for successful copy preserves it.
- Clamping only the window position cannot fit a remembered size larger than the work area. Making the whole panel scroll can still bury its controls.

## Acceptance criteria

- AC1 — Copy writes the selected text and closes the toolbar only on success; on failure the toolbar stays open and shows feedback (verification: main and renderer)
- AC2 — A delayed completion must not dismiss a newer selection, including a selection with identical text (verification: main)
- AC3 — A bottom-edge launch or oversized remembered window stays inside the display work area in centered and follow modes, including on a secondary display (verification: Electron)
- AC4 — With long content or a short result window, the body scrolls and the bottom controls remain visible and operable (verification: Electron)

## Risks

Clipboard completion is asynchronous and the toolbar can be reused. Work-area origins may be negative on secondary displays. Do not treat geometry tests as proof of native behavior on untested platforms. Keep automatic replacement, local packaging, and profile migration out of scope.

# Agent Note: Keep an interrupted long press from opening the row menu

Status: implemented

English | [中文](2026-12-13-longpress-interrupted-release.zh.md)

## Problem

The session row in the topic list opens its context menu from a 500 ms touch hold (`useLongPressToContextMenu`).
That hold only listened to `pointermove`, `pointerup` and `pointercancel`, so any other way of interrupting the
gesture left the timer running. Two user-visible failures followed.

Cancelling an activated drag with Escape still opened the row menu, because the release path that
`DragDropRoot.releaseRowLongPress` synthesizes is a `pointermove` without a `pointerId` and without displacement,
which reaches neither the cancel branch nor the fire branch. Opening global search with `Command+Shift+F` about
120 ms into the hold produced the same menu: the popup took focus first, the timer then fired at 500 ms, the
menu opened and took focus back; releasing the finger removed the search box.

Fixing the menu alone exposed a second failure on the same gesture. Touch only produces one `pointerdown`, so
Chromium synthesizes the compatibility `mousedown` → `mouseup` → `click` at the release point. When a popup or
dialog opened mid-hold, that stale `mousedown` blurred the popup's input and the stale `click` landed on the
dialog overlay (wrapped in `DialogPrimitive.Close asChild`), dismissing it.

## Decision

`useLongPressToContextMenu` treats any interruption of a pending hold as a cancelled hold:

- `keydown` (capture, any key), `focusin` outside the press target (capture) and window `blur` call `interrupt()`,
  which clears the timer, drops the target and marks the gesture interrupted, but keeps the pointer tracking.
- On that pointer's `pointerup` the hook arms a one-shot suppressor that swallows the trailing compatibility
  `mousedown` and `click`. It tears down on the consumed click, on the next `pointerdown`, on unmount, or after
  400 ms as a fallback for a browser that emits no compatibility click.
- `pointercancel`, movement past the tolerance and a fresh `pointerdown` reset the interrupted state; `pointercancel`
  never arms the suppressor, since a cancelled touch produces no compatibility click.
- The previous release shape is unchanged: an uninterrupted hold still fires once, and a press that ends before
  the delay still counts as a click.

The suppressor deliberately sits in the gesture layer rather than in the shared dialog primitive: a click whose
`pointerdown` predates the dialog must not dismiss it, and enforcing that inside `packages/ui` would change every
dialog in the renderer, including the twenty-odd tests that click the overlay directly. Swallowing keyboard-activated
clicks (`detail === 0`) is avoided by the 400 ms fallback, so a dialog opened by keyboard still closes normally.

## Alternatives considered

- Wrapping the menu opening in a check for `firedRef` only: does not help, the timer legitimately reaches its
  threshold; the gesture was never cancelled.
- Cancelling the hold on `keyup` instead of `keydown`: the menu would still open between press and release, and
  Escape would arrive too late for the drag it is meant to cancel.
- Restricting the cancel to Escape only: the issue's second scenario uses `Command+Shift+F`; a modifier-key
  allowlist would have to enumerate every shortcut that can move focus.
- Guarding the dialog overlay instead of the gesture: correct for the popup, but it leaves the stale `mousedown`
  blurring the input and turns every overlay click into a two-event dance for all dialogs. The gesture layer owns
  the mistake — a gesture that was interrupted should not synthesize a click anywhere.

## Consequences

A keyboard press during a touch hold cancels the hold even if the user meant to keep holding, so a rare hold with
a keystroke mixed in must be repeated. The suppression window can swallow a real click only in the moment between
the release and the compatibility click, which in practice is the same tick: the compatibility click consumes it,
so a following deliberate tap is unaffected.

## Verification

- Regression — `src/renderer/hooks/__tests__/useLongPress.test.tsx`: an interrupted hold dispatches no `contextmenu` after 500 ms for Escape, `Meta+Shift+F`, an external `focusin` and a window `blur`; a hold whose focus stays inside the press target still fires exactly once; the release suppressor swallows one `mousedown` plus `click` and stops after that click, after the next `pointerdown`, after 400 ms, and is never armed by `pointercancel`.
- Regression — Electron smoke with CDP touch on a seeded topic row: an uninterrupted hold opens the row menu, an Escape-cancelled drag leaves it closed, and with global search opened at 120 ms the input keeps focus while held, stays visible and focused after release, accepts typed text, while a later real click still closes the popup; the same smoke fails on the Escape assertion at the base commit.

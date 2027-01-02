# Agent Note: Session row ignores the first click after a long-press menu is dismissed

Status: implemented

English | [中文](2026-12-13-session-row-first-click-after-long-press-menu.zh.md)

## Problem

Rows in the agent session list open their context menu on touch long-press. After that menu was dismissed — for example with `Escape` — the next independent mouse click on another row did nothing; a second click was needed to switch sessions.

`useLongPressToContextMenu` sets `firedRef` when the long-press timer fires so that the release click of the same gesture does not also select the row. The flag was only cleared by `onClickCapture` on the row wrapper. The reported gesture moved the pointer horizontally (26 px) after the menu opened, so the browser produced no release click on that wrapper at all. The flag therefore survived the whole gesture, and the next unrelated mouse click was consumed by `onClickCapture` (`stopPropagation` + `preventDefault`) purely to clear it.

## Decision

The suppression window belongs to the gesture that opened the menu, not to whatever click arrives next.

- `onPointerDown` clears any stale `firedRef` at the start of a **new primary pointer press**, after the existing `enabled` / `isPrimary` gates. It does not select the row, cancel the event, or start the long-press timer for mouse and pen; the timer is still touch-only.
- `onClickCapture` lets `event.detail === 0` through. Keyboard and programmatic activation (`element.click()`, which `ResourceList.Item` uses for Enter/Space) never belong to a touch gesture and must not be checked against the flag.
- Everything else stays as it was: the release click of a real long-press gesture is still suppressed once, `onPointerUp` keeps the flag, and `onPointerCancel` still clears it.

## Alternatives considered

- Clear the flag on `pointerup` or on menu close. Both reintroduce the symptom the flag exists for: a release click that lands after the menu already closed would select the row.
- Track `pointerId` or a full gesture state machine. The reported failure is fully explained by one boolean surviving a gesture; a state machine adds state that no observed case needs.
- Require a double click, remove the long-press menu, or disable drag reordering. These change the interaction instead of fixing the defect.
- Make the click that dismisses a menu stop reaching the row underneath. In `cherry` presentation mode a plain right-click menu behaves the same way — clicking outside closes it and selects the clicked row — so this would be a product-wide behaviour change, not a fix for #27498.

## Consequences

The refusal window now ends with the gesture that opened the menu. A user who dismisses the menu and then clicks a row switches sessions with that single click. The same hook also backs the topic list and the resource entity rail; both mount one wrapper per row, so the per-row flag cannot leak across rows. Long press, right click, mouse, pen, drag reorder and keyboard activation keep their previous behaviour.

## Verification

- Regression — `src/renderer/hooks/__tests__/useLongPress.test.tsx`: the existing release-click suppression case plus two new cases (first mouse click after a long press that produced no release click; keyboard activation while the flag is still set). On the previous hook the new cases fail with `expected "vi.fn()" to be called once, but got 0 times`; with this change all eight cases pass. `ResourceList`, `Sessions`, `SessionItem` and `CommandMenus` suites pass unchanged (244 tests).
- Electron — a Playwright smoke scenario on the built app reproduced the reported sequence (touch long-press, 26 px horizontal move, no synthetic release click, `Escape`, single mouse click). On the previous hook it fails at the first click after `Escape` with `menu.presentation_mode=cherry`; with this change it passes. `menu.presentation_mode=native` was not exercised because the CDP-driven harness cannot operate OS popup menus.

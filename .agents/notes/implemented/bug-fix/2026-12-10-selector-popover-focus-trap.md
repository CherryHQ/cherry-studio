# Agent Note: Selector keeps focus inside its host dialog when Tab closes the list

Status: implemented

English | [中文](2026-12-10-selector-popover-focus-trap.zh.md)

## Problem

`Selector` renders its options as `tabIndex={-1}` buttons inside a non-modal `Popover`, and its listbox viewport is portaled into the nearest dialog's content node so that focus traps and dismiss layers see the nested overlay as part of the dialog (see `usePortalContainer`). After #27081 added arrow-key navigation, opening a `Selector` inside the Notes settings `ContentPopup` and pressing `Tab` first parked focus on the body-level `[data-radix-focus-guard]` and then on page controls behind the overlay, while the settings dialog stayed open.

Two independent causes combined. First, with every option at `tabIndex={-1}` there is no tabbable descendant in the popover, and `FocusScope` only intercepts Tab when focus sits on the container itself; meanwhile the parent dialog `FocusScope` is suspended while the popover owns the layer, so nothing handled the key. Second, the initial focus ran from the viewport's callback ref, i.e. during the commit that mounts the popover, before the popover `FocusScope` pushed itself. Because the portaled list sits inside the dialog's DOM, the dialog `FocusScope` recorded the option button as `lastFocusedElementRef`; the option then unmounted, so the dialog's later `.focus()` targeted a detached node (`isConnected === false`) and silently failed, disabling the trap entirely.

## Decision

`Selector` owns two behaviours and nothing else:

- Initial focus moved from the viewport callback ref to `PopoverContent`'s `onOpenAutoFocus`, which cancels Radix's default and focuses the selected enabled option (or the first enabled one), keeping the `requestAnimationFrame(scrollIntoView)` reveal. With an empty or fully disabled list it does not cancel, so Radix focuses the container as before.
- `PopoverContent` handles `Tab` and `Shift+Tab` without alt/ctrl/meta by calling `preventDefault()` and closing the list. Focus restoration is left to Radix: the non-modal popover's own `onCloseAutoFocus` returns focus to the trigger, and the dialog `FocusScope` resumes normally, so the next Tab continues in dialog order.

The parent dialog, the shared popover/dialog primitives, the Radix patch, and every other `Selector` caller stay unchanged.

## Alternatives considered

- Keep the callback-ref focus and only intercept Tab. That truncates the escape chain but leaves the dialog `FocusScope` remembering a detached option, so Escape, option selection, and click-outside closes keep losing the trap.
- Restore focus manually with a `triggerRef` after closing. The popover already restores focus on unmount when the close was not caused by an outside interaction; a second `.focus()` duplicates that path and can fight the dismissal layer.
- Add focus guards, a Tab traversal helper, or a global "trap" wrapper in `packages/ui`. The escape is the missing interception in `Selector`'s popover, and the loss of the trap afterwards is the mount-time focus ordering; neither is a missing guard in the shared primitives, which already behave correctly.

## Consequences

Tab at either end of the list closes the list, returns focus to the trigger, and keeps the keyboard inside the dialog. During the 100 ms exit animation a second rapid Tab/Shift+Tab is consumed by the closing content, so the caret does not advance on that keystroke; that is accepted — the issue requires focus to stay inside the dialog, not to advance on every keypress during a close animation. Arrow keys, Home/End, Enter/Space, Escape, and mouse selection are unchanged, and multi-select focus retention is preserved because `onOpenAutoFocus` fires once per mount. Removing the Tab handler brings the escape back; moving the initial focus back into the mount-time ref instead brings back the stale `lastFocusedElementRef` and the silent failures after the list closes.

## Verification

- Regression — `pnpm test:renderer src/renderer/components/__tests__/Selector.focus.test.tsx`: fails on the pre-fix file (forward Tab lands on `[data-radix-focus-guard]`, focus does not return to the trigger) and passes after the change; covers forward Tab, backward Shift+Tab, and Escape closing only the list.
- Regression — `pnpm test:renderer src/renderer/components/__tests__/Selector.test.tsx`: 7 existing cases, covering option rendering, multi-select toggling, disabled state, ArrowDown/arrow-key focus movement, and focus retention across re-renders.
- Regression — Electron end-to-end on a locally built app from this branch (`electron-vite build`, then `electron . --remote-debugging-port=<port> --user-data-dir=<tmp>`, macOS): Launchpad → Notes → `More` → `More Settings`, focus the `Default View` selector, press ArrowDown and then Tab three times while reading `document.activeElement`. With the pre-fix file the first Tab lands on `span[data-radix-focus-guard]` outside the dialog and the third lands on a page control behind the overlay; with this change every keystroke stays inside the dialog and focus settles on the combobox. Both runs used the same built app, swapping only `Selector.tsx` between the `origin/main` version and this branch.
- Regression — real Chromium probe (Playwright, 100 ms exit animation, selector placed first, middle, and last in a modal dialog): baseline escaped the dialog on 4 of 9 recorded keystrokes; the fixed file keeps every one of 15 recorded keystrokes inside the dialog. The probe harness and its raw output were kept outside the repository, so these counts are not replayable from the tree; the Electron run above covers the same key sequence.

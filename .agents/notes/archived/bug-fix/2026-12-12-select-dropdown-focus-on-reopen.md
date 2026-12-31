# Agent Note: SelectDropdown focus ownership on quick reopen

Status: implemented

English | [中文](2026-12-12-select-dropdown-focus-on-reopen.zh.md)

## Problem

Reopening the `SelectDropdown` list quickly after closing it left focus on the trigger, so the first arrow key press only moved focus into the list instead of moving the selection. The reported sequence is: open the target list in the History batch-move dialog, press Space, press Escape, press Enter, and then press ArrowUp once; the selection moved to the previous option only on the second press. Waiting 500 ms before reopening hid the defect.

The component owned focus in one place: a callback ref on the listbox that focused the selected option when the node mounted. Two Radix behaviours defeat that assumption once the list is closed and reopened inside the popover close animation. First, `Presence` keeps the popover content mounted for the 100 ms exit animation, so a reopen during that window reuses the same listbox node and the mount-only callback ref never runs again. Second, `FocusScope` returns focus to the trigger from a deferred `setTimeout(..., 0)` when the unmounting content is finally removed, which can land after a newer popover has already focused an option.

## Decision

`SelectDropdown` owns its focus transitions synchronously, and the popover no longer contributes a competing focus path.

The listbox callback ref depends on the open state, so React detaches and reattaches it whenever the popover opens, including a reopen that reuses an exiting node. It still stays stable while the list is open, so ordinary rerenders do not move focus back to the selected option, and it keeps the existing mutation observer for virtualized rows that mount after the popover. Escape and option selection return focus to the trigger synchronously: Escape through the popover's escape handler while the list is open, selection through a shared helper that focuses the trigger before closing and before notifying the consumer. The popover cancels its deferred close autofocus, so the queued unmount timer cannot take focus back. Outside dismissal keeps focus at its destination and the parent dialog keeps ownership when the component unmounts.

## Alternatives considered

- Keeping the mount-only callback ref and adding a timer or requestAnimationFrame retry contradicts the report's constraint that the fix must not add waiting, and leaves the two focus paths racing.
- Disabling the exit animation removes the animation window but not the deferred close autofocus, so an immediate Enter still misses the trigger.
- Returning focus from a generic close handler that checks where focus currently is cannot tell an escape from an outside pointer dismissal, and misclassifies dismissal while focus is still inside the popover.
- Relying on the popover's open autofocus hook only runs on a fresh mount, so a reopen that reuses the exiting node is not covered.

## Consequences

Focus transitions inside this component are synchronous, which makes the ordering observable in tests and removes the dependency on animation timing. Any future consumer that wants to move focus itself must do so inside its selection callback, because the trigger is focused before that callback runs. The close animation is preserved. Escape pressed a second time inside the exit animation still reaches the exiting popover layer, which is the pre-existing Radix behaviour shared with every other popover in the application.

## Verification

- Regression — `packages/ui/src/components/composites/select-dropdown/__tests__/select-dropdown.test.tsx` covers three consecutive quick close-and-reopen passes on a retained node, a reopen that races the deferred close autofocus, the no-jump rerender guarantee, synchronous trigger focus on Escape with a populated and an empty list, Enter/Space/click selection with an immediate reopen, and outside dismissal. Four of these cases fail on the pre-fix component.
- Regression — `packages/ui/src/components/primitives/__tests__/popover.test.tsx` passes unchanged, confirming the shared popover primitive is untouched.
- Regression — a Playwright session against Google Chrome with the compiled Tailwind motion classes reproduces the reported sequence in the History batch-move dialog: on the pre-fix component the list stays closed after Space, Escape and Enter, and the first ArrowUp only opens it; with the fix three consecutive passes focus the selected option, one ArrowUp reaches the previous option, and Escape returns focus to the trigger.

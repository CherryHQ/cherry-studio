# Agent Note: Inline rename owns IME keys; lists suspend drags while renaming

Status: implemented

English | [中文](2026-11-28-rename-ime-keyboard-drag.zh.md)

## Problem

Renaming a conversation or agent session with a CJK input method could freeze the list: confirming an IME candidate with `Space` or `Enter` started a sortable keyboard drag that left a stuck `DragOverlay`, blocking pointer interaction until the window remounted (CherryHQ/cherry-studio#18700). `RenameField` returned early on composing keys without `stopPropagation`, so the keydown bubbled to the `@dnd-kit/react` keyboard sensor, and the renaming row stayed draggable.

## Decision

`ResourceList.RenameField` and `EditNameDialog` stop propagation for every rename-input keydown, including while `isComposing` (or legacy `keyCode === 229`). Composing keys still commit nothing: `Enter` confirms the IME candidate, `Escape` dismisses the candidate window, and only a post-composition `Enter` commits or `Escape` cancels.

`VirtualDraggableItems` disables all item and group drags list-wide while `state.renamingId` is set, so even a key that escapes the input can never start a keyboard drag mid-rename. Drags resume when the rename commits or cancels.

## Alternatives considered

- Relying on the input's `stopPropagation` alone leaves any future nested input or missed key path one bubble away from the same stuck overlay.
- Re-registering dnd-kit activator nodes for the new `@dnd-kit/react` stack (as #19344 did for `@dnd-kit/core`) was rejected as a larger change for the same guarantee the central drag guard already provides.
- Cancelling a stuck overlay after activation treats the symptom instead of preventing the invalid drag.

## Consequences

While any row is renaming, keyboard and pointer drags do not start in that list; all other interactions are unchanged. Composing `Space`/`Enter` never commits the raw pinyin buffer and never reaches the listbox or sensor handlers.

## Verification

- Regression — `src/renderer/components/chat/resourceList/base/__tests__/ResourceList.test.tsx`: composing `Space`/`Enter`/`Escape` in `RenameField` neither commit nor bubble to a parent `onKeyDown`; a new case starts a drag before rename, rejects `startRowDrag` for the renaming row and a sibling while renaming, and drags again after `Escape`.
- Regression — `src/renderer/components/VirtualList/__tests__/GroupedSortableVirtualList.keyboard.test.tsx`: composing keys from a nested input start no drag.

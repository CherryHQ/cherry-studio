# Agent Note: Independent scrolling for expanded assistant conversations

Status: proposed

English | [中文](2026-11-30-assistant-group-scroll.zh.md)

## Problem

In the Chat sidebar's assistant grouping, each assistant initially shows five conversations. Selecting Show more reveals every conversation in the shared outer virtual list. A long group pushes other assistants and the Collapse action out of view, making the action to restore the short list hard to reach.

## Proposal

Keep the initial five-conversation view and the existing Show more action. Once a group reveals more than its default number of conversations, place its visible conversations in a bounded, independently scrolling viewport below the assistant header. Place the existing action immediately below that viewport, outside its scrollable content. When all conversations have been revealed it reads Collapse and returns the group to the default count. The viewport uses the existing row height, grows with short groups, and is capped at the smallest of ten rows, half the window height, and the outer list's available height. Scrolling one assistant does not change another assistant's scroll position; the outer list continues to scroll between groups.

Extend the shared grouped virtual list to support a nested virtualized group viewport within its existing drag root. Keep logical item ordering, group identity, selection, active descendant, reveal requests, and drag payloads intact. A focused or revealed conversation scrolls both the outer list and its group's viewport as necessary. Keep the dragged row mounted through both virtualizers while it remains the drag source. Use the shared UI scroll area and native wheel chaining. Preserve scroll positions for expanded groups while their outer rows are temporarily unmounted.

Pending scroll requests identify the conversation rather than holding a group index. Resolve its current location when the viewport is ready, follow it if it moves to another group, and discard the request when it is superseded, removed, collapsed, or interrupted by new keyboard, pointer, or wheel input. A request scheduled for an unmounted viewport must not run against a later instance. Keyboard navigation leaves the viewports in place when the target is already visible inside both. Observe the outer viewport's size only while this feature is enabled, and reread the window height when it is re-enabled.

For expanded groups, position virtual rows with their layout `top` instead of a transform. The drag library's keyboard sensor uses layout offsets when it brings the source into view; transformed virtual rows otherwise appear to it at the top of the list and it resets the inner scroll position. Lists without expanded group viewports keep their existing positioning.

Number shortcuts reveal the selected conversation in both viewports. Keyboard navigation measures the option itself and scrolls each viewport only as far as needed to expose it. Pointer drops over expanded conversations use the visible part of each row so clipped rows cannot intercept drops on the assistant header or the Collapse action.

Apply this behavior only to assistant-grouped conversations in the left Chat panel. Time grouping, the right Chat panel, and Agent sessions retain their current behavior. No new user setting or translated label is needed.

This interaction builds on the existing [conversation scrollbar](../../implemented/bug-fix/2026-11-04-conversation-scrollbar-spacing.md) and [grouped drag list](../architecture/2026-11-19-grouped-drag-lists-on-dnd-kit-react.md) decisions; it does not supersede either one.

## Alternatives considered

- Keep one outer viewport and move Collapse to the header: easier to find, but a large assistant still pushes the other groups away.
- Render every conversation inside a plain scrolling element: simpler, but removes bounded row virtualization for large histories and would need separate drag registration.
- Give each group a separate drag root: isolates scrolling but breaks existing cross-group drag and drop.

## Acceptance criteria

- AC1 — In the left Chat panel grouped by assistant, Show more reveals the group's conversations in a bounded scroll viewport with the assistant header and Collapse action outside that viewport; Collapse returns to the initial five conversations. (verification: renderer, Electron)
- AC2 — Two expanded assistants scroll independently, retain their positions when the outer list scrolls them off screen and back, and allow normal wheel chaining at the inner viewport's boundaries. (verification: Electron)
- AC3 — Mouse and keyboard navigation, selection, shortcuts, and reveal requests can reach a conversation inside or outside either viewport without losing the active item. Clipping only the row padding leaves the outer scroll position in place. (verification: renderer, Electron)
- AC4 — Existing within-group and permitted cross-group dragging, insertion indicators, keyboard dragging, and auto-scroll continue to work, including when the source or target is in an expanded group. An item dropped on its own assistant header keeps its order, and a drop on Collapse places the item at the end of the group. (verification: renderer, Electron)
- AC5 — Conversation rows remain virtualized for long histories; time grouping, the right Chat panel, and Agent sessions retain their existing pagination and interactions. (verification: renderer, Electron)
- AC6 — The bounded viewport, header, action, and scrollbar remain usable in light and dark themes and at short window heights. (verification: Electron)

## Risks

Nested virtualizers can unmount a drag source, leave keyboard focus on an unmounted option, or scroll only one of the two viewports. Cross-group dragging and scroll-boundary wheel behavior require real browser or Electron verification; a DOM-only test cannot prove the geometry. The viewport height is a layout default, not a persisted user preference.

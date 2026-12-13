# Agent Note: One live progress row while a chat reply calls tools

Status: implemented

English | [中文](2026-12-14-chat-single-live-tool-row.zh.md)

## Problem

A chat reply that was calling a tool rendered the same progress row twice, one above the other: the outer `ActiveProcessHeader` of `MessageProcessGroup` (icon, current step, elapsed time) and a nested `ToolBlockGroup` header emitted from `renderNestedHistory` (same icon and title, no elapsed time). Only the nested copy was clickable, and only after the user found it.

The structure predates #26892; that change made the two rows look identical by letting the outer header show the running tool's icon and semantic title, and it skipped the nested header only where live steps start expanded. `renderNestedHistory` skipped the nested header through `skipNestedToolGroup = toolProcessCount === 1 && (!isLiveNested || nestedDefaultExpanded)`, and chat sets `expandLiveToolSteps: false`, so the nested copy stayed for every live single-tool turn. Hiding that copy alone would have removed the only control that opened live steps, because the outer header was a plain, non-interactive `div`.

## Decision

A single tool process group has exactly one row, and that row is the group's own disclosure.

`renderNestedHistory` now skips the nested header whenever `toolProcessCount === 1`, for live and finished histories alike. The active branch of `MessageProcessGroup` renders the same Radix `Accordion` shape the completed branch already uses: the existing header content becomes the trigger, the body is rendered through `CompletedProcessContent` so a closing animation never sees a `null` render, and the disclosure key is scoped by phase (`live-process[:groupId]` vs `completed-process[:groupId]`) so expanding a live row does not change how the finished history starts. The default follows the caller: `ActiveMessageProcess` passes `expandLiveToolGroups` or "the user keeps reasoning visible", `AddressedProcessHistory` passes `expandLiveToolGroups`, and a reasoning-only group (no tool items) still starts expanded because it has no nested header to duplicate. The chevron appears on hover or focus, matching `ToolBlockGroup`, so a running agent turn that starts expanded looks unchanged.

## Alternatives considered

- Hide the nested row with CSS. The duplicate header would remain in the DOM and in the accessibility tree, so the row is still announced twice.
- Keep the nested row as the only row and move elapsed time into `ToolBlockGroup`. That lifts the "should a nested header render" decision, which depends on the tool items of the enclosing process item, into the outer group, and it still duplicates the outer row when a process item holds several tool items.
- Revert the #26892 header change so the two rows read differently. The duplicate row stays.
- Turn `expandLiveToolSteps` on for chat. Steps would start expanded, which contradicts the reported expectation and changes a stored preference.
- Keep both rows and only hide one on hover or on narrow widths. The duplicate is a contract violation, not a space problem.

## Consequences

Finished histories, the reasoning-sync behaviour, `expandToolSteps`/`expandLiveToolSteps` values and the nested groups of multi-group turns are untouched; agent sessions still show one expanded row. A live row now reacts to clicks, and because the trigger is a button it takes focus on click, which the existing focus pin (`canComplete && !hasFocus`) reads as "the user is interacting" for the duration of the focus. `flattenSingleExploreFold` narrows in one scene: when a process item has a single visible entry and also holds another nested item, the single Explore fold is now kept instead of flattened, which matches what agent sessions already did.

## Verification

- Regression — `src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx` covers a running chat tool: no `child-tool-group`, exactly one live row, collapsed by default, and the steps appear then disappear on successive clicks. The same case fails on the pre-fix source with the nested group still mounted.
- Regression — the same file keeps agent-session coverage: one live row, expanded by default, no nested group, plus the settled-tool, web-search, terminal-layout and steer cases moved to the live row.
- Regression — `MessageProcessGroup.test.tsx` covers the active disclosure contract: collapsed by default, content mounted only while open, and `defaultExpanded` opening it initially.
- Manual — a Playwright Electron smoke run seeded a pending chat reply with one running `dynamic-tool` part. Pre-fix: two rows, `child-tool-group` count 1. Post-fix: one row reading `Processing... · 3s`, `child-tool-group` count 0, one click opens the steps, the next closes them.

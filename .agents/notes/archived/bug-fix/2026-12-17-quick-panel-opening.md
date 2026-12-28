# Agent Note: Show the composer quick panel with its current rows on the first frame

Status: implemented

English | [中文](2026-12-17-quick-panel-opening.zh.md)

## Problem

Opening the panel mounted rows beneath a shell-wide `:has()` selector. Chromium invalidated the conversation's styles, so longer conversations made a local menu more expensive. The virtual list also inherited a zero-height viewport from the closed panel. Rows waited for a resize while a maximum-height transition moved their container. On first open the MCP prompt and resource tools subscribed to the same agent again, making the work page render its message history during revalidation.

## Decision

Keep the active-tab selectors on the tab bar and style the adjacent content wrapper. Seed the virtualizer with the list height and fixed row size the panel already knows. Open at the target height with the toolbar actions present. Preserve the original 140 ms slide and 200 ms fade-in without animating layout. Retain the editor's focus when the mouse activates the plus button.

The view consumes the full panel state. Tool publishers subscribe to the active session, so publishing rows does not rerender every tool. Button opens can paint the current entries before loading additional data. Key handlers and the Tab suggestion follow the visible panel immediately. When editing a message, only the active composer publishes rows and footer actions. The hidden draft keeps its attachments. While an agent slash search is open, catalog updates keep the selected result by ID and refresh its action. When an empty search gains its first match, the keyboard can accept it immediately. Dismissing the search ends that suggestion so a later update cannot reopen it. The plus button ends the active slash or ideographic comma suggestion before starting its own filter. Selecting a result preserves the preceding draft.

MCP menus use the composer's live agent bindings. After first use, they continue to receive server list changes while closed. The prompt and resource menus read the main process catalog on each opening, including after a catalog change on the same server. Closing the panel releases the catalog results. If the last server disappears during a request, the menu shows the empty state and ignores late results. The notes tool revalidates the configured path without dropping a healthy directory subscription to that same path. Only the current validation can make files selectable. A changed configuration invalidates the old selection immediately. Entering the notes submenu shows a loading row while the path is checked again, in case a previously unavailable directory has recovered.

## Alternatives considered

- Keeping a hidden copy of a previously opened menu could retain obsolete actions, even for identical labels.
- Shortening the transition alone would leave the empty first frame and conversation-wide style work in place.

## Consequences

Search results and tool actions can still change while the panel is open. The tab bar and content area must remain adjacent. The panel height model and row geometry must stay in sync.

## Verification

- Regression — `src/renderer/components/composer/__tests__/ComposerSurfaceRuntime.test.tsx`: open with the plus button before a viewport resize, hide the Tab suggestion when the panel handles the key, navigate with the keyboard, dismiss and reopen, switch from a slash or ideographic comma search to button filtering, and execute the current action after a catalog change.
- Regression — `src/renderer/components/composer/tools/definitions/__tests__/mcpPromptTool.test.tsx` verifies that a server enabled while the panel is closed contributes a selectable prompt on immediate reopen and that selection inserts its text.
- Regression — `src/renderer/components/composer/tools/definitions/__tests__/mcpResourceTool.test.tsx`: the resource menu follows the current agent's bindings, including removal of the last Claude Code binding, refreshes a changed catalog on reopen, and ignores responses from servers removed during loading.
- Regression — `src/renderer/components/composer/tools/definitions/__tests__/noteReferenceTool.test.tsx`: reopening preserves a healthy directory subscription, a restored directory supersedes the fallback, path changes invalidate earlier results, and the active editor receives the attachment even when requests finish out of order.
- Regression — `pnpm debug` in Electron: compare frames after clicking the plus button on an empty composer and in a populated conversation. Check the first visible label, the opening and closing transitions, keyboard paging, reopening, reduced motion, and the active tab outline.

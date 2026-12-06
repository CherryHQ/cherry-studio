# Agent Note: Standalone windows for conversation browser pages

Status: proposed

English | [中文](2026-12-06-browser-popout-window.zh.md)

## Problem

A browser page in a conversation sidebar occupies the same window as the conversation. Users need to compare pages alongside their conversations and place pages on separate monitors. The existing tab context menu can open a copy in a new window. It leaves the original page in the sidebar and provides no return path for navigation in the new window.

## Proposal

Add a pop-out action to the conversation browser toolbar. Reuse the native SubWindow and standalone browser route. Rebuild the guest in its existing security partition to preserve cookies and local storage. Remove the captured source page only after the new window opens successfully and the captured guest still belongs to that page. Close the browser pane when its last page is removed. Keep [conversation-owned browser tabs](2026-11-14-session-browser-tabs.md) AC1, AC4 and AC5 for embedded pages and their control bindings.

Track each pop-out by window ID. While it is live, record its latest URL, title, security profile and normal window geometry. On destruction, save geometry and restore the page to the originating Agent session or chat Topic at most once. Explicit re-dock brings the source window forward. Native close restores silently, and app quit saves geometry only. If the original conversation has lost its owner, open a top-level browser tab with the appropriate security profile.

Remember normal outer bounds and maximized state per display. Prefer the last-used connected display, then the source window’s display. Fit the restored rectangle inside the display work area, and use a centered default when the display has no saved bounds.

Send annotations, selected text and screenshots only when the source window’s active composer belongs to the original conversation. Editing an annotation updates its existing chip. Use the existing screenshot attachment acknowledgment and media release path for both webpage and region capture. A region capture started from a pop-out leaves that window visible. If the source composer is unavailable, the region overlay opens without a chat recipient.

## Alternatives considered

- Move the live guest between windows. Rebuilding it in the same partition keeps guest lifetime and control bindings isolated to their owners.
- Reuse tab return for re-dock. The conversation page has its own identity and needs to restore to that conversation’s browser pane.
- Switch the current conversation automatically to deliver shared content. This would interrupt the user’s current work, so delivery requires an active source composer.

## Acceptance criteria

- AC1 — Clicking pop-out in the embedded browser panel opens a standalone native BrowserWindow preserving the current URL and the cookie-backed login session without re-authentication; a site whose only login token lives in page-level sessionStorage may require signing in again in the new window. (verification: unit, renderer, and Electron; owner: browser lifecycle)
- AC2 — Multiple standalone browser pop-out windows can remain open concurrently without overwriting each other's pages or state. (verification: unit, renderer, and Electron; owner: browser lifecycle)
- AC3 — Closing a pop-out window or clicking re-dock restores the latest URL and the cookie-backed login session to its origin embedded panel. Rebuilt page state is limited to what the security partition persists: scroll position, unsubmitted form input and page-level sessionStorage do not carry over, so a site whose only login token lives in page-level sessionStorage may require signing in again after re-dock. (verification: unit, renderer, and Electron; owner: browser lifecycle)
- AC4 — Pop-out window position and size persist per display and restore inside the visible work area on subsequent pop-outs, including display disconnect fallback. (verification: unit and Electron; owner: window geometry)
- AC5 — From a pop-out window, page annotations, selected text, and screenshots deliver to the originating conversation's active composer only, without leaking to other conversations. When the source window has switched to another conversation, nothing is delivered and neither the original nor the switched-to composer receives the artifact. Annotation checks cover Agent session browser panes; chat Topic panes supply no annotation callback. (verification: unit, renderer, and Electron; owner: composer integration)
- AC6 — Existing MCP/CDP standalone browser windows, tool actions, popups, and browser history reopening continue working unchanged, backed by coexistence regression tests. (verification: unit and integration; owner: browser control)

## Risks

Rebuilding the guest leaves scroll position, unsubmitted form input and tab-level sessionStorage behind. Window coordinates and maximization depend on the operating system and compositor. Verify native close and re-dock, partition continuity, guest keyboard shortcuts, annotation updates and screenshot acknowledgment in Electron. Verify geometry with macOS external displays, Windows mixed DPI and Linux X11 and Wayland where equipment is available.

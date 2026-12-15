# Agent Note: One dockable workbench for Agent tools

Status: proposed

English | [中文](2026-12-15-agent-workbench.zh.md)

## Problem

[AgentRightPaneShortcuts](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx) gives Files, Browser, Terminal and Trace separate buttons next to [session details](../../implemented/feature/2026-11-08-agent-session-details-card.md). A person looking for a file must recognize the icon. Adding a button for every plugin makes that harder. A terminal also competes with the conversation for width.

## Proposal

### Open a tool

Keep Session details as its own popover. Replace the other four shortcuts with one Workbench toggle. On first use, open a grid on the right with a localized name under each available tool. Selecting Terminal opens it directly. Collapse the panel, then reopen it to resume the same terminal. No setup or tutorial precedes this path.

| Control | Result |
| --- | --- |
| Grid | Show the launcher without closing resources. Escape returns to the previous valid view when one exists. |
| Resource tabs and + | Keep [existing resource actions](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentResourceTabs.tsx), including new terminals, new pages and cleanup. Add “All tools” to +. Trace and plugin panels can use the grid without becoming resource tabs. |
| More | Offer Dock right, Dock bottom, Customize tools and Restore defaults. Keep the menu reachable even when all tools are hidden. |
| Panel close | Collapse and return focus to the toggle. Closing a resource still uses its own close action and unsaved-change checks. |

### Floating horizontal toolbar

Anchor a 32–36 px high capsule to the upper right of the conversation, level with the workspace name. Use a translucent surface, subtle border and shadow, and stronger contrast on hover or keyboard focus. Reserve space in the header so the capsule never obscures the workspace control or messages. Keep the session list and app navigation unchanged.

From left to right, show pinned tools, a divider, Session details and Workbench. Start with no pins or divider. Pins extend left. Keep the two fixed actions in place as pins change. When space runs out, move the leftmost pins into an overflow menu in their saved order. Restore them as space returns. Truncate long workspace names without losing the selector.

Pin a built-in or plugin tool from its launcher context menu. Click its shortcut to open or switch tools, and click the active shortcut to collapse. Highlight only the visible active tool. Drag pins to reorder independently of the grid and right-click to unpin. The customization list offers all these edits by keyboard, including moving items up or down. Hiding a tool unpins it but preserves open resources and explicit links. Restore defaults resets customization, position and sizes without closing resources or replaying hints.

### Discover advanced actions

| Moment | Guidance | When to stop |
| --- | --- | --- |
| First launcher visit | Inline footer “Drag to reorder. Right-click to pin to the toolbar.” | Dismissal, leaving the launcher, reordering or pinning |
| First manual Terminal open on the right | Anchor “Move the workbench to the bottom for a wider terminal” to the handle. Offer Dock bottom and Dismiss. | Dismissal, leaving Terminal or a prior successful move |
| Handle hover or focus | Tooltip explains dragging and the More menu. During drag, highlight the candidate edge and name the destination. | Hide on blur or pointer exit. Clear targets on drop or cancellation. |
| Newly installed tool | Mark the new tile “New” on its first visible launcher visit. | Clear on activation or leaving the launcher. Never mark the initial inventory or a routine restart. |

Show at most one proactive hint at a time. Record display once per user across sessions, skip learned actions, and offer “Don't show tips again” on either hint. Never steal focus, cover the input, or open the panel to teach. Passive labels and menus stay available.

### One panel, two docking positions

Within [ChatAppShell](../../../../src/renderer/components/chat/shell/ChatAppShell.tsx), keep the conversation, splitter and one panel host in stable order. The conversation owns the toolbar, messages and composer. The panel owns its handle, resource controls and launcher or tool content. Change the flex direction and splitter axis together without moving the active view between React parents.

| State | Panel | Toolbar |
| --- | --- | --- |
| Closed | Leave all available space to the conversation. | Upper right of the conversation. |
| Right | Share a row with the conversation. | Follow the conversation’s right edge. |
| Bottom | Sit below the composer, within the conversation column. | Keep its anchor. |
| Maximized | Fill the workspace inside the navigation boundaries. Keep Restore in the panel header. | Hide until restored. |

All tools share the last user-selected position. Maximize only when `canMaximize` permits it. Restore the previous position and size within current bounds. Switching to a tool that forbids maximizing restores the dock first. Maximizing never overwrites dock dimensions.

### Sizing and movement

Use these initial targets for Electron evaluation. Measure available space after navigation and the splitter. Keep the [existing width policy](../../../../src/renderer/components/chat/shell/paneWidthPolicy.ts) and panel presets authoritative for right docking. Bottom height must not enter horizontal sidebar collapse calculations.

| Position | Initial size | Panel minimum target | Conversation minimum target |
| --- | --- | --- | --- |
| Right | 40% of width | 320 px | 420 px |
| Bottom | 32% of height | 180 px | 280 px |

Resize the splitter by pointer or keyboard. Remember width and height independently. Double-click resets only the current axis. Clamp on resize without overwriting the saved size. Disable infeasible destinations with a reason and suppress their prompts. If shrinking leaves no usable space for the composer, collapse the panel without losing its resources or changing the preferred position.

Drag the docked panel by its handle. Show eligible right and bottom targets, then preview the resolved size at the hovered edge without reflowing live content. Commit only on valid drop or menu selection. Escape or an invalid drop cancels. Moving must preserve browser pages, running terminals and unsaved drafts.

### Ownership and compatibility

Extend [agentRightPanelSlot](../../../../packages/plugin-sdk/src/ui/agent/index.ts) with optional `launcher` metadata for a localized label, icon and default order. The [existing adapter](../../../../src/renderer/components/plugins/usePluginRightPanelCapabilities.tsx) projects opted-in contributions alongside built-ins. Use the registered identity for preferences. Keep existing resolution, error boundaries and permissions. Contributions without metadata retain their current entry points. Profiles and individual tool flows stay contextual.

Keep grid order, ordered pin IDs, hidden IDs, placement and hint choices in Preference. Cache disposable dimensions. Resource owners retain live state. Follow [instance identity](../../implemented/bug-fix/2026-10-31-right-panel-presentation-identity.md) on resume. If the selected instance disappears, close the panel and remove stale shortcuts. The next manual open shows the launcher. Never auto-select another tool. Browser gating and automatic opening rules still apply. Surface terminal cleanup warnings on the collapsed toggle and Terminal tile.

## Alternatives considered

A toolbar menu alone saves space but hides tool names after selection and gives users no stable place to arrange icons. Two docks and movable tabs allow simultaneous previews and terminals at the cost of extra focus, sizing and restoration rules. Defer both that complexity and a separate launcher registry. A single panel means switching tools to compare them.

## Acceptance criteria

- AC1 — With default preferences, only Session details and Workbench remain from the shortcut group. Details leaves panel geometry unchanged. The grid lists eligible tools by name and respects disabled Browser. (verification: renderer)
- AC2 — Open Terminal, visit the grid, return and reopen after collapse. The same terminal remains available, with new-resource actions and cleanup warnings reachable. (verification: Electron)
- AC3 — Keyboard users can reorder, pin, hide all and restore tools. Customization survives restart and reset preserves open resources. (verification: Electron)
- AC4 — Fresh users see each eligible hint once without focus changes. After dismissal, prior use or global opt-out, the relevant hints stay suppressed across sessions. Hover and focus still explain docking. (verification: renderer)
- AC5 — Drag and menu moves reach both positions. Cancellation leaves geometry unchanged. Restart restores placement, resizing preserves composer access and the classic session list stays independent. (verification: Electron)
- AC6 — Move each live view both ways. A running terminal command continues, a browser page retains unsaved form input without reload and an edited file retains its dirty buffer. (verification: Electron)
- AC7 — An opted-in plugin appears once with a one-visit badge after installation. An unlisted contribution still opens explicitly. Disabling the active plugin removes its entry without opening another tool. (verification: renderer)
- AC8 — Changing sessions with a different browser instance never reveals the old page or opens an unrelated tool. Explicit file and citation actions still target the requested resource. (verification: Electron)
- AC9 — Pin built-in and plugin tools, reorder and narrow the window. Overflow preserves order and access, the workspace selector and fixed actions stay reachable, and removing the final pin removes the divider. (verification: Electron)
- AC10 — The toolbar follows the conversation when docked right and stays put when docked below the composer. Switching tools preserves placement. Maximize hides the toolbar, Restore returns it, and restricted tools cannot maximize. (verification: Electron)
- AC11 — Drag previews match the committed bounds. Pointer and keyboard resizing retain independent dimensions across moves and maximize cycles. Double-click resets only the active axis. Unavailable targets explain why and never prompt. (verification: Electron)

## Risks

Frequent users pay an extra click until they pin a tool. Capture first-use and pinned paths alongside the current toolbar. Record a round trip with live resources in Electron. A screenshot alone cannot demonstrate continuity.

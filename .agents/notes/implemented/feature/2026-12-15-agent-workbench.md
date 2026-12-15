# Agent Note: Dockable per-tab Agent Workbench across right and bottom panes

Status: implemented

English | [中文](2026-12-15-agent-workbench.zh.md)

## Problem

[AgentRightPaneShortcuts](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx) placed separate Files, Browser, Terminal, and Trace triggers next to [Session details](../../implemented/feature/2026-11-08-agent-session-details-card.md). Users had to decode ambiguous icons before finding features, and each new plugin contribution crowded the toolbar further. Swapping an entire monolithic pane between right and bottom also prevented viewing a browser preview or document side-by-side on the right while running a wider terminal at the bottom.

## Decision

### Opening tools

Session details remains a separate dialog/inline card trigger, while built-in tool triggers (`Files`, `Changes`, `Browser`, `Terminal`, `Trace`) merge into a single Workbench entry. Opening the Workbench on first use opens a Launcher grid on the right showing localized names beneath each available tool icon. Selecting a tool opens that resource tab directly, and collapsing/reopening the Workbench restores active resources without configuration or tutorials.

| Control | Behavior |
| --- | --- |
| Launcher & Back | Opening `+ -> All tools` shows the Launcher in that group while keeping open tabs intact. Instead of a permanent top-left grid button, an `ArrowLeft` Back button (or `Escape`) returns when a valid prior tab exists in that group. |
| Resource tabs & + menu | [Existing resource actions](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentResourceTabs.tsx) (new terminal, new browser, cleanup, etc.) run per group tab bar, with `All tools` at the bottom of `+`. Opened Trace, tool flow, and plugin panels participate as movable tab instances. |
| Unified More menu | A single `•••` header button combines workbench layout actions (`Move this tab to bottom` / `Move this tab to right`, `Customize tools...`, `Restore defaults`) with the active resource's settings menu, remaining reachable when all tools are hidden. |
| Pane close & Right toggle | `PanelBottomClose` on Bottom and the close button on Right collapse only that group while preserving the opposite pane; closing the last visible pane returns focus to Workbench. The top-right Workbench toggle always controls the Right pane independently when Bottom is open. |

### Horizontal floating toolbar

A 34px (`h-8.5`) capsule floating toolbar sits in the conversation header's top-right corner on the workspace bar row, using `p-[3px]` outer padding and `size-6.5` (`26px`) circular icon buttons for concentric corner alignment. Translucent background, hairline border, soft shadow, increased contrast on hover/focus, and reserved top clearance keep messages and workspace controls unobstructed while leaving the left sidebar and main nav unchanged.

From left to right, the capsule renders pinned tools, a divider, Session details, and Workbench. By default no tools are pinned and the divider is omitted. Adding pins extends the capsule leftward without shifting the two fixed triggers. When width tightens, leftmost pins collapse into an overflow menu in saved order and return as width recovers; long workspace names truncate so selector controls remain clickable.

Users pin tools via Launcher tile context menu and unpin via toolbar icon context menu (`Tooltip asChild` wrapping outside `ContextMenuTrigger asChild`). Clicking a pin activates or opens that tool, or collapses its focused pane if already active; any active tool in either pane highlights its corresponding pin. Pins drag-reorder independently of Launcher order, and `AgentWorkbenchCustomizeDialog` provides full keyboard editing (`Move up`/`Move down`, visibility toggles, `Restore defaults`). Hiding auto-unpins while preserving open tabs and explicit links; `Restore defaults` resets customization, placements, and pane dimensions without closing resources or replaying hints.

### Progressive discovery

| Trigger | Guidance | Stop condition |
| --- | --- | --- |
| First Launcher visit | Footer toast: "Drag tiles to reorder, or right-click to pin to the top-right bar." | Dismissed, leaves Launcher, reordered, or pinned |
| First manual terminal open on Right | Anchored hint on that terminal tab: "Move this terminal tab to bottom for a wider view" with action button and dismiss. | Dismissed, leaves that terminal tab, or already moved any tab |
| Tab hover or focus | Tooltip explains dragging tabs or moving via right-click / More menu; drag highlights valid drop zones and shows placement preview. | Blurs/leaves; preview clears on drop or cancel |
| Newly installed plugin tool | New plugin entry shows a one-round `New` badge on first Launcher render. | Opened or leaves Launcher; skipped for defaults and normal restarts |

At most one active prompt shows at a time. Dismissal and completion state persist per user across sessions, skipping learned hints and offering "Don't show guides again" on both prompts without stealing focus, blocking the composer, or auto-opening panes. Passive tab hints and menus stay always available.

### Per-tab dragging and dual-pane cooperation

Inside [ChatAppShell](../../../../src/renderer/components/chat/shell/ChatAppShell.tsx), the conversation column (messages, composer, and lower [BottomPaneHost](../../../../src/renderer/components/chat/shell/BottomPaneHost.tsx)) and [RightPaneHost](../../../../src/renderer/components/chat/shell/RightPaneHost.tsx) remain resizable siblings under the workspace container. Each open resource tab instance (`files`, `changes`, `file:...`, `browser:...`, `terminal:...`, `cleanup:...`, `trace`, `flow:...`, or plugin slot) tracks its own `right` or `bottom` group assignment rather than sharing one pane-wide side.

| Action or state | Right & Bottom panes | Floating toolbar |
| --- | --- | --- |
| Drag or menu-move one tab from Right to Bottom | Moves and activates only that tab instance in Bottom; sibling tabs (including another terminal or browser) stay put. Right stays open unless emptied. | Tracks Right pane's left edge while Right stays open; anchors at top-right when Right collapses empty. |
| Drag into existing opposite group | Appends and activates the moved tab inside the open target group without altering existing tab order; source collapses only when empty. | Tracks conversation right edge whenever Right is open. |
| Drag or menu-move one tab back to Right | Moves and activates only that tab in Right (reopening Right if collapsed); Bottom stays open if tabs remain, otherwise collapses. | Immediately tracks Right pane's right boundary once Right opens. |
| Dual-pane coexistence | Right and Bottom stay open simultaneously with independent active tab selections. | Tracks conversation right edge while Right is open. |
| Escape or invalid drop | Cancels drag immediately with zero change to tab ownership, selection, or pane geometry. | Unchanged. |
| Maximize | Any pane whose active tab sets `canMaximize` maximizes independently over the work area with a header restore action. | Hidden until restored. |

Only maximizable tabs enter maximized state; switching to a restricted tab (`Trace`, Launcher, `Flow`, profile/details, or restricted plugin) restores docked layout first. Maximization never overwrites saved Right width or Bottom height.

### Sizing, layout, and cold-boot restoration

Usable workspace excludes sidebar navigation and splitter gutters. Right pane reuses the [existing width policy](../../../../src/renderer/components/chat/shell/paneWidthPolicy.ts) and presets, while Bottom pane height never triggers horizontal sidebar collapse.

| Pane | Default size | Minimum pane target | Minimum chat target |
| --- | --- | --- | --- |
| Right | 40% width | 320 px | 420 px |
| Bottom | 32% height | 180 px | 280 px |

Independent horizontal and vertical splitters support pointer and keyboard resize and double-click axis-only reset. Tighter windows clamp dimensions temporarily without overwriting custom presets, disable unavailable dock targets in context/`More` menus with reasons, skip unavailable hints, and auto-collapse overflowing panes on extreme shrink without losing open tabs. Dragging renders predicted placement frames without unmounting views and commits only on valid drop or menu choice, keeping `<webview>` form state, concurrent PTY shells, and dirty `FileEditor` buffers live.

During cold-boot async hydration (`sessionId`, `workspacePath`, `developerMode`, pending plugins), `AgentWorkbenchContext` holds saved tab candidates via `pendingRestorableToolIdsRef` and `pendingRestoreOpenRef`, avoids pruning `'pending'` entries, skips empty-workspace cleanup (`buildAgentFileWorkspaceKey` `'\0'` guard), and uses `openRequestPendingRef` in `RightPanel` so same-commit parent effects do not cancel restored dock opens.

### Ownership and compatibility

[agentRightPanelSlot](../../../../packages/plugin-sdk/src/ui/agent/index.ts) adds optional `launcher` metadata (localized label, icon, default order) alongside `agentDiffSourceSlot` and `openDiffReview`. Built-in `Changes` (`changes`, `canMaximize: true`) renders `AgentChangesRightPanel` inside Workbench group panes without duplicating `RightPanelHeaderControls` and routes `openDiffReview` requests to its owning dock group (`right` or `bottom`). [The plugin capability adapter](../../../../src/renderer/components/plugins/usePluginRightPanelCapabilities.tsx) maps launcher-opted plugins alongside built-in tools using existing readiness, error boundaries, and permission checks while leaving non-launcher contributions on explicit entry points. Session profile and the classic right-side session list remain independent panels.

Launcher order, pinned tool IDs, hidden tool IDs, and hint state live in `Preference` (`agent.workbench.*`); per-session tab placements and pane size presets live in persist `Cache` (`ui.agent.workbench.tab_groups`). [AgentBrowserRuntimeHost](../../../../src/renderer/components/AgentBrowserRuntimeHost.tsx), [TerminalResourcesProvider](../../../../src/renderer/components/terminal/TerminalResourcesProvider.tsx), and file editor buffers stay mounted above both pane hosts to prevent reload or forced save during tab migration while preserving [presentation identity rules](../../implemented/bug-fix/2026-10-31-right-panel-presentation-identity.md). Disappearing session resources or disabled plugins remove stale tabs cleanly and collapse empty groups without flashing old pages; cleanup and browser-disabled badges surface on Workbench, tiles, and pins.

## Alternatives considered

An earlier design swapped one whole pane between right and bottom, which prevented viewing reference material on the right beside a wider bottom terminal and forced unrelated same-type tabs to move together. Grouping individual tab instances across sibling Right and Bottom hosts directly enables per-tab cross-pane dragging and side-by-side comparison while keeping each group as a flat tab strip.

## Consequences

Dual-pane layouts split available viewport height and width, so tight viewports clamp and auto-collapse gracefully while retaining tab assignments for restoration. Wrapping `Tooltip` outside `ContextMenuTrigger` is required so pin right-click handlers reach Radix triggers. Keeping runtime hosts above both pane slots trades extra orchestration complexity inside `AgentWorkbenchContext` for uninterrupted terminal PTYs, webviews, and unsaved editor drafts.

## Verification

Post-merge checks on Node v26.15.0 (after merging `origin/main` `3edae6a4c2156`) passed across all targeted gates: `pnpm test:protocol` (1 file / 4 passed), `pnpm test:plugin-sdk` (2 files / 19 passed), `pnpm test:main src/main/ai/agents/__tests__/AgentLifecycleService.workspace.test.ts` (1 file / 71 passed, 1 skipped on darwin), `pnpm test:renderer` filtered across 56 affected files (56 files / 748 passed), `pnpm --filter @cherrystudio/protocol typecheck`, `pnpm --filter @cherrystudio/plugin-sdk typecheck`, `pnpm typecheck:web`, `pnpm typecheck:node`, `pnpm i18n:check` (`145,926` translations), and `pnpm lint` (`0` errors / `0` warnings across `11,212` files; `15,946` case-collision check). Live Electron verification scripts (`verify-electron-all.mjs`, `verify-electron-restart.mjs`) ran cleanly prior to merging `origin/main` (`Changes`, `#27943`, `#27932`) and are not re-run post-merge here; CI executes full suite checks separately.

- AC1 — `AgentRightPane.test.tsx`, `AgentChatArtifactPane.test.tsx`, and `AgentWorkbench.test.tsx` (`748` post-merge renderer tests total): default toolbar keeps only Session details and Workbench without divider; details opening leaves dock geometry unchanged; Launcher lists localized tools (including `Changes`) and excludes disabled Browser entries.
- AC2 — Pre-merge Electron (`verify-electron-all.mjs` `[AC2] PASSED`) plus post-merge `AgentRightPane.test.tsx` and `AgentChatArtifactPane.test.tsx`: Grid button absent, `+ -> All tools` opens Launcher with `ArrowLeft` Back and `Escape` return, cleanup warning badges pass via IPC, closing last visible pane focuses Workbench button.
- AC3 — Pre-merge Electron cold restart (`verify-electron-restart.mjs` `[AC3 RESTART] PASSED`) plus post-merge `AgentWorkbench.test.tsx` (`RightPanel.test.tsx`): keyboard pin reorder, custom tool order, and per-tab placements (`changes`, `trace` Bottom; `files` Right) survive app restart and async cold-boot hydration; `Restore defaults` preserves resources without replaying dismissed hints.
- AC4 — Post-merge `AgentWorkbench.test.tsx`: Launcher footer hint and first manual Right terminal `Move this terminal tab to bottom` hint appear non-intrusively once per user without stealing focus, suppress permanently after dismiss/move/disable, and keep passive tab hover/focus hints available.
- AC5 — Pre-merge Electron (`verify-electron-all.mjs` `[AC5+AC10+AC11] PASSED`) plus post-merge `AgentWorkbench.test.tsx`, `AgentChatArtifactPane.test.tsx`, `ChatAppShell.test.tsx`, and `AgentRightPane.test.tsx`: per-tab drag and menu moves transfer single tabs (`changes` alongside `files`, terminals, files) between Right, Bottom, and existing groups while keeping external `openDiffReview` routed to Bottom; empty source only collapses; `Escape`/invalid drop no-ops; extreme shrink keeps composer usable and classic right session list independent.
- AC6 — Pre-merge Electron (`verify-electron-all.mjs` `[AC6] PASSED`, 259-frame `roundtrip-continuity.mp4` + light/dark pairs): two live PTY terminals (`Terminal 1` & `Terminal 2`), zero-reload `<webview>` form (`__loadId` unchanged + `unsaved-browser-draft-42`), and dirty `notes.md` survive single-tab Right->Bottom->existing-group->Right round-trip with empty Bottom auto-collapse.
- AC7 — Post-merge `usePluginRightPanelCapabilities` tests, `AgentWorkbench.test.tsx`, `pnpm test:protocol` (`4/4`), and `pnpm test:plugin-sdk` (`19/19`): `launcher`-opted plugins render a one-round `New` badge, non-launcher plugins require explicit open, and disabled active plugins clean up without opening unrelated tools.
- AC8 — Pre-merge Electron (`verify-electron-all.mjs` `[AC8+AC9] PASSED`) plus post-merge `AgentRightPane.test.tsx` & `AgentChatArtifactPane.test.tsx`: switching to a session with another browser instance shows no stale content, next Workbench click opens Launcher cleanly, and explicit file/reference links still open targets.
- AC9 — Pre-merge Electron (`verify-electron-all.mjs` `[AC8+AC9] PASSED`) plus post-merge `AgentWorkbench.test.tsx`: built-in & plugin tools pin, drag-reorder, right-click unpin cleanly, overflow into menu at `440x800` preserving order and truncating long workspace labels while keeping controls reachable, restore on widen, and hide divider when empty.
- AC10 — Pre-merge Electron (`verify-electron-all.mjs` `[AC5+AC10+AC11] PASSED`): 34px floating capsule tracks Right edge when Right is open, anchors top-right when only Bottom is open, hides while either pane maximizes, restores split layout and saved sizes on unmaximize, and unmaximizes before switching to restricted views.
- AC11 — Pre-merge Electron (`verify-electron-all.mjs` `[AC5+AC10+AC11] PASSED`) plus post-merge `workbenchDockLayout.test.ts`, `BottomPaneHost.test.tsx`, `RightPaneHost.test.tsx`, and `splitterA11y.test.ts`: drag preview outlines match drop targets, independent Right width & Bottom height survive moves and maximize cycles, double-click resets only active axis, existing custom widths are respected, and unavailable destinations disable with reasons and suppress hints.

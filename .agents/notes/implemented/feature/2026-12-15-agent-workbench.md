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
| Ephemeral New Tab Page (`+`) | Clicking a group's tab-bar `+` (`New tab`) keeps its full tab bar and open resources intact and appends a closable temporary `New tab` rendering the compact Launcher icon grid without a separate header, standalone title, or Back/`Escape` navigation. Selecting an instance tool (`Terminal`, `Browser`) from `New tab` creates a new resource replacing the temporary tab in-place (for instance creating `Terminal 3` when `Terminal 1` and `2` exist); singleton tools (`Files`, `Changes`, `Trace`, plugins) reuse and activate their open instance without disturbing the opposite group. Clicking any existing tab or closing `New tab` returns directly; empty groups render the Launcher without a tab pill. |
| Terminal menu & resource tabs | Each pane renders only [AgentWorkbenchGroupPane](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchGroupPane.tsx) tabs directly (`+` no longer duplicates resource-create dropdowns or [AgentResourceTabs](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentResourceTabs.tsx)); terminal tabs include `"New terminal"` in their right-click context menu. Opened Trace, tool flow, and plugin panels participate as movable tab instances. |
| Unified More menu | A single `•••` header button combines workbench layout actions (`Move this tab to bottom` / `Move this tab to right`, `Customize tools...`, `Restore defaults`) with conditional unconfirmed terminal cleanup recovery and `terminal.history_limited` notice, plus the active resource's settings menu, remaining reachable when all tools are hidden. |
| Pane close & Right toggle | `PanelBottomClose` on Bottom and the close button on Right collapse only that group while preserving the opposite pane; closing the last visible pane returns focus to Workbench. The top-right Workbench toggle always controls the Right pane independently when Bottom is open. |

### Typography and shortcuts

Launcher tile labels use regular `400` weight (`text-xs leading-4 font-normal`) instead of `font-medium`, while Workbench tabs keep `400` weight when inactive and at most `500` medium (`data-[state=active]:font-medium`) when active (including `New tab`), scoped strictly to [AgentWorkbenchGroupPane](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchGroupPane.tsx) and [RightPaneTabs](../../../../src/renderer/components/RightPaneTabs.tsx) `triggerClassName` so unrelated pages remain unaffected. Under each built-in Launcher icon, a lightweight muted `<Kbd>` pill displays only that page's single key (`F`, `C`, `B`, `T`, `R` in `font-normal`, never concatenated with global chords like `T · ⌘J`). Live customizable global shortcuts appear exclusively in hover/focus Tooltips (using localized `New terminal` + chord for Terminal), beside `New terminal` in Terminal tab context menus (resolved dynamically in both Cherry and native popup menus with `registerAccelerator: false`), and in [ShortcutSettings](../../../../src/renderer/pages/settings/ShortcutSettings.tsx), updating immediately on rebind or disable.

Keyboard shortcuts integrate into the shared [command registry](../../../../src/shared/utils/command/definitions.ts) and [ShortcutSettings](../../../../src/renderer/pages/settings/ShortcutSettings.tsx) via [AgentWorkbenchShortcuts](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchShortcuts.tsx), bound stably by command ID rather than tile order:

| Action | Default binding | Scope & behavior |
| --- | --- | --- |
| Toggle right sidebar (`topic.sidebar.toggle`) | `CommandOrControl+]` | Unchanged (`RightPanelKeyboardShortcut`); controls the right pane independently of Bottom. |
| New terminal (`agent.workbench.open_terminal`) | `CommandOrControl+J` | Creates a new terminal instance directly (including alongside multiple open terminals) in the focused group (`right` or `bottom`) when Agent workbench context is active (`agent.workbench.active && !input.focused && !webview.focused`). |
| New workbench tab (`agent.workbench.new_tab`) | Empty (disabled until bound) | Customizable in Shortcut Settings without conflicting with `topic.rename` (`CommandOrControl+T` remains exclusive to `topic.rename` across all platforms including disabled defaults). `+` tooltip reflects custom bindings dynamically. |
| Built-in tool commands (`open_files`, `open_changes`, `open_browser`, `open_trace`) | Empty (disabled until bound) | Customizable per tool in Shortcut Settings; plugin slots are not auto-assigned shortcuts. |
| Focused Launcher single keys | `F`, `C`, `B`, `T`, `R` | Active only while focus is inside the visible Launcher (`F` Files, `C` Changes, `B` Browser, `T` Terminal, `R` Call Chain). Clicking `+` or triggering `agent.workbench.new_tab` moves focus into Launcher so `T` immediately follows; clicking the top-right Workbench toggle preserves AC4 toggle focus. |

Global workbench handlers and Launcher single keys ignore unavailable/hidden tools and never intercept text inputs, [TerminalPane](../../../../src/renderer/components/terminal/TerminalPane.tsx) surfaces (`data-terminal-surface`), `<webview>` guests (`!webview.focused`), or active IME composition.

### Dark workbench surface and contrast

In dark mode, [AgentWorkbenchGroupPane](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchGroupPane.tsx) owns one opaque container surface (`dark:bg-sidebar`, resolving `--sidebar` = `#1f1f1f`) for both Right and Bottom panes and scopes three derived overrides onto `[data-workbench-group]` without altering global `.dark` tokens, light mode, or classic views:

- `--background: var(--sidebar)` unifies descendant inheritance (including [TerminalCanvas](../../../../src/renderer/components/terminal/TerminalCanvas.tsx) and [ArtifactPane](../../../../src/renderer/components/chat/panes/ArtifactPane.tsx) sticky folder backgrounds) while removing redundant translucent `bg-background` wrappers from Launcher and [TerminalPane](../../../../src/renderer/components/terminal/TerminalPane.tsx) and removing `bg-card` from group/flow headers cleanly behind hairline `0.5px` dividers.
- `--resource-list-row-hover: color-mix(in oklab, var(--accent) 55%, transparent)` separates hover fills (`#2b2b2b`) from `--resource-list-row-selected` (`#3f3f3f`) across tabs, Launcher tiles, file rows, and trace rows.
- `--muted-foreground: color-mix(in oklab, var(--sidebar-foreground) 76%, var(--sidebar))` raises inactive tabs, secondary labels, icons, and `<Kbd>` pills (`dark:bg-muted/70`) to `#bfbfbf` (`WCAG 8.96:1`, `APCA |Lc| = 66.1` on `#1f1f1f`; `<Kbd>` `|Lc| = 63.2`), while `ArtifactPane`/`AgentFlowPanel` `<EmptyState>` headings (`[&_h3]:font-medium [&_h3]:text-foreground`) sit clearly above muted descriptions.
- Scoped `dark:[[data-workbench-group]_&]:bg-transparent` lets [BrowserChrome](../../../../src/renderer/components/BrowserChrome.tsx), [WebviewNavigation](../../../../src/renderer/components/WebviewNavigation.tsx) outer bars, [TracePage](../../../../src/renderer/components/chat/trace/TracePage.tsx), and [TraceTree](../../../../src/renderer/components/chat/trace/TraceTree.tsx) inherit `#1f1f1f`, while Browser address `<Input>` uses `dark:[[data-workbench-group]_&]:bg-input/30` (`#262626`) and embedded `<webview>` pages (`bg-white`), terminal ANSI colors, syntax highlighting, and semantic alerts remain intact.

### Horizontal floating toolbar

A 34px (`h-8.5`) capsule floating toolbar sits in the conversation header's top-right corner on the workspace bar row, using `p-[3px]` outer padding and `size-6.5` (`26px`) circular icon buttons for concentric corner alignment. Translucent background, hairline border, soft shadow, increased contrast on hover/focus, and reserved top clearance keep messages and workspace controls unobstructed while leaving the left sidebar and main nav unchanged.

From left to right, the capsule renders pinned tools, a divider, Session details, and Workbench. By default no tools are pinned and the divider is omitted. Adding pins extends the capsule leftward without shifting the two fixed triggers. When width tightens, leftmost pins collapse into an overflow menu in saved order and return as width recovers; long workspace names truncate so selector controls remain clickable.

Users pin tools via Launcher tile context menu and unpin via toolbar icon context menu (`Tooltip asChild` wrapping outside `ContextMenuTrigger asChild`). Clicking a pin activates or opens that tool, or collapses its focused pane if already active; any active tool in either pane highlights its corresponding pin. Pins drag-reorder independently of Launcher order, and `AgentWorkbenchCustomizeDialog` provides full keyboard editing (`Move up`/`Move down`, visibility toggles, `Restore defaults`). Hiding auto-unpins while preserving open tabs and explicit links; `Restore defaults` resets customization, placements, and pane dimensions without closing resources or replaying hints.

### Progressive discovery

| Trigger | Guidance | Stop condition |
| --- | --- | --- |
| First Launcher visit | Footer toast: "Drag tiles to reorder, or right-click to pin to the top-right bar." | Dismissed, leaves Launcher, reordered, or pinned |
| First manual terminal open on Right | Anchored hint on that terminal tab: "Move this terminal tab to bottom for a wider view" with action button and dismiss. | Dismissed, leaves that terminal tab, or already moved any tab |
| Tab hover or focus | Concise tooltip ("Drag to dock"); drag highlights valid drop zones and shows placement preview (right-click and More menus keep move actions). | Blurs/leaves; preview clears on drop or cancel |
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

Post-final-edit checks on Node v26.15.0 passed across main menu adapters (`nativeMenuAdapter.test.ts` + `nativePopupMenu.test.ts`: `2` files, `11` tests), shared command definitions (`keybindings.test.ts` + `definitions.i18n.test.ts`: `2` files, `80` tests), targeted renderer suites (`14` files, `327` tests across `CommandMenus.test.tsx`, `useCommandShortcuts.test.tsx`, `ShortcutSettings.test.tsx`, `agentWorkbenchTabLayout.test.ts`, `AgentWorkbench.test.tsx`, `AgentRightPane.test.tsx`, `AgentWorkspaceOpenShortcut.test.tsx`, `AgentChatArtifactPane.test.tsx`, `RightPaneTabs.test.tsx`, `SessionBrowserView.test.tsx`, `WebviewNavigation.test.tsx`, `TracePage.test.tsx`, `TraceTree.test.tsx`, and `ArtifactPane.test.tsx`), `pnpm --filter @cherrystudio/plugin-sdk typecheck`, `pnpm typecheck:web`, `pnpm typecheck:node`, `pnpm i18n:check`, and `pnpm lint`. Pre-revision Electron (`verify-electron-all.mjs`, `verify-electron-restart.mjs`) covered initial multi-tab drag-and-drop, cold restart, sizing, and continuity, while post-revision live Electron (`verify-new-tab-page.mjs` and `verify-dark-workbench.mjs`, CDP port `9226`) verified Ephemeral New Tab Page, typography weights, live shortcuts, concise `Drag to dock` / `拖动以停靠` tab tooltips, BEFORE/AFTER dark surface/contrast targets (`#1f1f1f` opaque containers, `#2b2b2b` hover vs `#3f3f3f` selected, `#bfbfbf` secondary labels/tabs/icons at `WCAG 8.96:1` / `APCA |Lc| = 66.1`), and clean Light regression:

- AC1 — `AgentRightPane.test.tsx`, `AgentChatArtifactPane.test.tsx`, `AgentWorkbench.test.tsx`, and `verify-new-tab-page.mjs`: default toolbar keeps only Session details and Workbench without divider; details opening leaves dock geometry unchanged; Launcher lists localized tools (`Files`, `Changes`, `Browser`, `Terminal`, `Trace`) with `400` weight labels (`12px`/`16px` EN and narrow ZH) and excludes disabled Browser entries.
- AC2 — `AgentWorkbench.test.tsx`, `AgentRightPane.test.tsx`, `AgentChatArtifactPane.test.tsx`, `RightPaneTabs.test.tsx`, `agentWorkbenchTabLayout.test.ts`, and `verify-new-tab-page.mjs`: clicking `+` appends a closable temporary `New tab` without dropdown or Back/`Escape` header navigation, creates `Terminal`/`Browser` instances in-place, preserves `"New terminal"` on terminal context menus, supports `Cmd/Ctrl+J` (`CommandOrControl+J`), preserves `Cmd/Ctrl+]` and `topic.rename` (`CommandOrControl+T` exclusivity across all platforms in `keybindings.test.ts`), and binds Launcher `F/C/B/T/R` cleanly by ID with input/terminal/webview/IME/disabled guards.
- AC3 — Pre-revision Electron cold restart (`verify-electron-restart.mjs`) plus post-edit `AgentWorkbench.test.tsx` (`ShortcutSettings.test.tsx` / `useCommandShortcuts.test.tsx`): keyboard pin reorder, custom tool order, custom command shortcuts (`agent.workbench.new_tab` and built-in tools defaulting empty), and per-tab placements survive restarts and async hydration; `Restore defaults` preserves resources without replaying dismissed hints.
- AC4 — `AgentWorkbench.test.tsx` & `verify-new-tab-page.mjs`: Launcher footer hint and first manual Right terminal `Move this terminal tab to bottom` hint appear non-intrusively once without stealing focus (and Workbench toggle preserves AC4 button focus while `+`/`agent.workbench.new_tab` focus Launcher), suppress after dismiss/move/disable, and keep passive tab hints available.
- AC5 — Pre-revision Electron (`verify-electron-all.mjs`) plus `AgentWorkbench.test.tsx`, `AgentChatArtifactPane.test.tsx`, `AgentRightPane.test.tsx`, and `verify-new-tab-page.mjs`: single tabs (`Terminal`, `Browser`, `Files`, `Changes`) move across Right, Bottom, and existing groups without disturbing sibling tabs or the opposite group, collapsing source panes only when empty; `Escape`/invalid drop no-ops; narrow composer and classic right list remain usable.
- AC6 — Pre-revision Electron (`verify-electron-all.mjs`, 259-frame `roundtrip-continuity.mp4`) plus post-revision `verify-new-tab-page.mjs`: concurrent live PTY shells, `<webview>` form state, and dirty `FileEditor` buffers stay intact across single-tab cross-pane round-trips with empty Bottom auto-collapse.
- AC7 — `AgentWorkbench.test.tsx`, `usePluginRightPanelCapabilities`, and pre-revision `pnpm test:protocol` / `pnpm test:plugin-sdk`: `launcher`-opted plugins render a one-round `New` badge without auto-assigned global shortcuts, non-launcher plugins stay on explicit entry points, and disabled active plugins clean up without opening unrelated tools.
- AC8 — `AgentRightPane.test.tsx`, `AgentChatArtifactPane.test.tsx`, and `AgentWorkbench.test.tsx`: switching to a session with another browser instance shows no stale content, next Workbench click opens Launcher cleanly, and explicit file/reference links still open targets.
- AC9 — `AgentWorkbench.test.tsx` & `verify-new-tab-page.mjs`: built-in & plugin tools pin, drag-reorder, right-click unpin cleanly, collapse leftmost pins into overflow at `440x800` while keeping workspace selector and controls reachable, restore on widen, and hide divider when empty.
- AC10 — Pre-revision Electron (`verify-electron-all.mjs`) plus `AgentWorkbench.test.tsx`: 34px (`h-8.5`, `p-[3px]`, `size-6.5`) floating capsule tracks Right edge when Right is open, anchors top-right when only Bottom is open, hides while either pane maximizes, and restores split layout and saved sizes on unmaximize.
- AC11 — Pre-revision Electron (`verify-electron-all.mjs`) plus `agentWorkbenchTabLayout.test.ts` & `AgentWorkbench.test.tsx`: drag preview outlines match drop targets, independent Right width & Bottom height survive moves and maximize cycles, unavailable destinations disable cleanly, and tab titles use `400` inactive / `500` active weights.

### Known limits

- Re-enabling both `topic.rename` and an unedited `agent.workbench.new_tab` on the same custom chord requires clearing or choosing distinct bindings in [ShortcutSettings](../../../../src/renderer/pages/settings/ShortcutSettings.tsx); by default `agent.workbench.new_tab` is unbound (`enabled: false`) so `CommandOrControl+T` remains exclusive to `topic.rename`.
- Each agent conversation enforces a hard limit of 4 concurrent PTY shells in [TerminalService](../../../../src/main/services/terminal/TerminalService.ts); further `Cmd/Ctrl+J` triggers cannot create a 5th PTY until an existing terminal closes.
- Preserving the shared semantic error token `text-destructive` without modifying global `.dark` tokens yields `4.43:1` contrast (`#f04546` on `#1f1f1f`, slightly below `4.5:1`) in dark Call Chain error rows.
- On-demand Playwright E2E ([agent-panel-intent.ts](../../../../tests/e2e/ondemand/specs/agent-panel-intent.ts)) was updated from `workbench-grid-button` to `agent-resources-plus` and typechecked, not executed locally against a built Playwright suite.

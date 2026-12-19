# Agent Note: Agent session sidebar Show menu and plugin badge slots

Status: implemented

English | [中文](2026-12-20-agent-session-sidebar-show.zh.md)

## Problem

The Agent session sidebar only offered Group by and Sort by controls. Row metadata was hard-coded: agent avatars appeared only in the left leading slot under Project grouping (visually competing with project folder icons), while timestamps, project labels, model names, worktrees, and pull request status could not be toggled from the sidebar. The `agent.session.sidebarBadge` slot existed in the plugin SDK but had no host call site or Show menu metadata.

## Decision

Add a reusable `showMenu` prop to `ConversationListOptionsMenu` and wire a **Show** submenu into `SessionListOptionsMenu`, backed by the global preference `agent.session.show` (`AgentSessionShowConfig`: `agentAvatar`, `time`, `project`, `model`, and `slots: Record<string, boolean>`).

1. **Global preference with grouping suppression**: One global preference governs all Agent session grouping modes. The dimension already represented by the active grouping mode is automatically suppressed at render time (`time` in Time grouping, `project` in Project grouping, `agentAvatar` in Agent grouping or single-agent right-panel filtering), while remaining toggleable in the Show submenu with a quiet `Grouped` hint. `model` and plugin badges are never suppressed by grouping.
2. **Right-side agent avatar and conditional two-line rows**: Move the agent avatar to the right edge of the primary row so the left leading slot stays reserved for hierarchy indentation and channel icons. When any built-in second-line field (`project`, `time`, `model`) or enabled plugin badge renders, show a compact metadata row aligned under the title and switch `ResourceListVirtual` from fixed 40px rows to measured variable-height rows (re-measuring whenever row height estimation changes). Rows whose metadata area is empty collapse back to single-line height via `:empty` styling.
3. **Domain-neutral plugin badge slot**: Extend `AgentSessionScope` in `@cherrystudio/protocol` with optional `environment` metadata (`id`, `name`, `path`, `pluginId`, `provisionerId`; hidden for system workspaces and released environments). Extend `agentSessionSidebarBadgeSlot` in `@cherrystudio/plugin-sdk/ui/agent` with `labelKey`, `icon`, `svgIcon`, and `defaultVisible` (defaults to `false`). Mount enabled contributions through `AgentSessionSidebarBadgeSlots` with per-plugin error and scope isolation.
4. **Built-in plugin contributions**:
   - `builtin.vcs` registers `worktree` displaying `scope.environment.name` when provisioned by `builtin.vcs` / `worktree` (no RPCs).
   - `builtin.github` registers `pr-status` displaying the primary PR state icon, `#number`, optional CI check status dot, and `+N` overflow count from branch detection (`workspace.status`) and existing `pr_agent_sessions` links, using a concurrency-limited (max 2) abortable scheduler and a 30-second unavailable backoff. Manual PR linking is intentionally out of scope for this change.

Each Show toggle uses a functional updater. Keeping a second copy in the menu would leave other subscribers reading stale values. The renderer preference service publishes each edit immediately and combines pending saves per key. A failed final save restores the latest confirmation, including changes from another window.

## Alternatives considered

- **Separate Show preferences per grouping mode**: rejected because users expect toggling an item (such as Model or Worktree) to persist when switching grouping modes; automatic suppression avoids redundant display without forcing repeated reconfiguration.
- **Keep the agent avatar in the left leading slot**: rejected because agent avatars visually collide with project folder icons inside Project groups.
- **Manual PR linking UI in this change**: deferred by scope decision; the PR badge surfaces branch-detected PRs and existing PR-Inbox bindings immediately without adding new linking dialogs.
- **Hard-code Worktree and PR toggles in core**: rejected because both capabilities belong to their owning built-in plugins and must flow through `agentSessionSidebarBadgeSlot`.

## Consequences

- `agent.session.show` defaults to `{ agentAvatar: true, time: false, project: false, model: false, slots: {} }`, preserving compact single-line rows by default while showing right-side agent avatars outside Agent grouping.
- Chat topics do not yet expose a Show submenu, though `ConversationListOptionsMenu` accepts `showMenu` so it can adopt the pattern later.
- Switching Show options between single-line and two-line layouts triggers virtualizer re-measurement in both plain and sortable lists.
- Disabling `builtin.vcs` or `builtin.github` cleanly removes its Show menu entry and sidebar badges without affecting the host or other plugins.

## Verification

- AC1 — `sessionShowHelpers.test.ts` covers preference normalization, grouping suppression (`time`, `workdir`, `agent`, `hasAgentFilter`), plugin slot defaults/overrides, and model label resolution.
- AC2 — `ConversationListOptionsMenu.test.tsx` verifies built-in and plugin sections, persistent open state across checkbox toggles, and grouped hints.
- AC3 — `SessionItem.test.tsx` and `Sessions.test.tsx` verify right-side agent avatars (including coexistence with channel icons), grouping suppression, and second-line metadata rendering (hiding Project on system workspaces).
- AC4 — `PluginHostIntegration.test.tsx` and `packages/plugin-sdk/tests/boundary/dependencies.test.ts` verify plugin slot registration, error isolation, and domain-neutral SDK/protocol boundaries.
- AC5 — `VcsWorktreeSidebarBadge.test.tsx` and `GitHubPrSidebarBadge.test.tsx` verify worktree rendering, workspace PR detection, `pr_agent_sessions` bindings, overflow counts, and cache-clear resets.
- AC6 — `SessionListOptionsMenu.test.tsx` checks three immediate toggles with two saves. `PreferenceService.test.ts` covers sender echoes, external changes and rollback.

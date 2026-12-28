# Agent Note: Personal Assistant L4 Worktree Review, Quiet Hours, Plan Receipts, and Memory

Status: proposed

English | [中文](2026-12-28-pa-sota-l4-worktree-quiet-hours-receipts-memory.zh.md)

## Problem

After L1 (`#29973`), L2 (`#30608`), and L3 (`feat/pa-sota-l3`) established PA orchestration, IM channels, Playbook rule proposals, and MCP event wakeups, four user-facing workflow gaps remained:

1. **Isolated Worktree handoff gap**: PA can dispatch workers into isolated Git worktrees (`assistant_work.environment_id`), but users have no way inside PA to inspect the diff, safely merge changes back into the base repository, handle merge conflicts by delegating a rebase back to the worker, or clean up the finished worktree without deleting the worker session history.
2. **Silent background wakeup opacity**: Scheduled plans (`PlanCard`) run headlessly in the background; when a check finds nothing to report, users cannot tell whether the plan ran cleanly and stayed silent or failed to run at all.
3. **Nighttime notification fatigue**: Background schedules and event wakeups deliver immediately at any hour, with no simple quiet-hours window or morning summary grouping.
4. **Hidden PA global memory**: Cherry Studio already provides per-agent four-file memory (`SOUL.md`, `USER.md`, `memory/FACT.md`, `memory/JOURNAL.jsonl`) and `<AgentMemoryPanel>`, but built-in PA does not expose it in `SharedAssistantSettings`.

## Proposal

Deliver all four capabilities on `feat/pa-sota-l4` with zero new SQLite schema migrations by reusing existing Cherry Studio infrastructure:

1. **Isolated Worktree review, non-destructive local merge, and safe cleanup**:
   - Project `worktree` metadata (`environmentId`, `sessionId`, `path`, `repoRoot`, `branch`, `baseRef`, `releasedAt`) onto `WorkCardData` in `AssistantPublicationService`.
   - Add Main-verified PA IPC routes (`ai.personal_assistant.worktree.summary`, `.merge`, `.create_pr`, `.inspect_release`, `.release`) backed by `paWorktreeLifecycle.ts`:
     - `merge` requires clean worktree and base repo working trees, attempts `--ff-only` then `--no-edit`, and immediately aborts (`git merge --abort`) on conflict so the base working tree stays untouched while returning conflicting filenames.
     - `create_pr` pushes the committed worktree branch and opens (or returns an existing) GitHub PR via `gh`, or returns `fallback_needed` when `gh`/remote is unavailable so the UI can prefill a worker handoff prompt.
     - `release` verifies the worker session is idle, closes any idle runtime connection, detaches `environmentId` from `work.sessionId` so `WorkProcess` history remains intact, releases the environment via `WorkspaceEnvironmentService.release`, and restores the attachment if release fails or reports unconfirmed risks.
   - Mount compact changed-file rows and actions in `WorkDetailsPanel` (`WorkWorktreeSection`) and reuse Cherry's native docked `LazyDiffReviewPanel` (`DiffFileTree` + `StyledDiffView` + line-level review comments feeding back into `PersonalAssistantComposer`).
2. **One-line wakeup receipts on `PlanCard` and MCP Event Subscriptions**:
   - Project up to 5 recent settled runs (`recentRuns`) deterministically from `agent_task_run` onto `PlanCardData` (`notified`, `dispatched_work`, `no_change`, `quiet_hours`, `failed`, `missed`) and display a compact one-line status row expandable to the last 5 runs.
   - Expose PA MCP event subscriptions via `/pa/event-subscriptions` (`GET`, `PATCH`, `DELETE`) with per-subscription 1-line receipts and a plain `Notify during quiet hours` toggle in `SharedAssistantSettings` (`Channels` tab), plus one-click mute on event alerts that bypassed quiet hours in `CoordinatorTimeline`.
3. **Plain-language Quiet Hours and Morning Brief**:
   - Store `quietHours` (`enabled`, `start`, `end`) on Global PA settings (`PaSettings`), allow per-plan opt-out via `notifyDuringQuietHours` in `PaPlan`, and allow per-event-subscription opt-out in `app_state` (`pa.mcp_events.state`) with an invisible hourly override safeguard.
   - Buffer automatic scheduled notices (when `!notifyDuringQuietHours`) and event wakeup notices (unless opted in and within safeguard limits) during quiet hours in `app_state` (`pa.quiet_hours.buffer`), draining them into a single Morning Brief `AssistantEntry` (`briefItems`) once outside quiet hours or when disabled.
   - Render Morning Briefs in `CoordinatorTimeline` as a single-line compact row opening the full list in `WorkDetailsPanel`, and expose a single switch + time-range tab in `SharedAssistantSettings`.
4. **Global Memory tab, cross-harness delegation hint & single-project `WorkRow` clarity**:
   - Mount existing `<AgentMemoryPanel>` in a `Memory` tab inside `SharedAssistantSettings`, and instruct the built-in PA prompt to include task-relevant user preferences from `USER.md` or `FACT.md` when delegating to external workers.
   - Omit redundant workspace labels on `WorkRow` when a conversation only spans a single workspace, while preserving multi-workspace disambiguation whenever two or more workspaces appear.

## Alternatives considered

- **Building a custom Diff modal in PA**: Rejected because Cherry Studio already ships `LazyDiffReviewPanel` (`@pierre/diffs`, `DiffFileTree`, unified/split toggle, and line comments) inside the exact same `RightPanel` shell.
- **Creating a separate PA global memory SQLite table**: Rejected to avoid dual-write divergence from Cherry's existing agent memory files (`USER.md` / `FACT.md`).
- **Exposing multi-tier priority jargon (`P0/P1`, `Digest/Auto`, hourly break-glass caps) in Quiet Hours UI**: Rejected in favor of a plain switch + time range plus a per-plan `Notify during quiet hours` checkbox, keeping rate limiting as an invisible backend safeguard.

## Acceptance criteria

- AC1 — `WorkCardData` projects active/released worktree metadata, `ai.personal_assistant.worktree.summary` lists changed files, `.merge` merges cleanly or aborts non-destructively with `conflictFiles`, `.create_pr` creates/returns a PR or reports `fallback_needed`, and `.release` cleans up idle worktrees while preserving `WorkProcess` history (verification: unit)
- AC2 — `WorkDetailsPanel` shows `WorkWorktreeSection` (including `Create PR` with PR link banner or worker prefill fallback), opens Cherry's docked `LazyDiffReviewPanel` with line comments prefilling `PersonalAssistantComposer`, and offers one-click worker rebase on merge conflict (verification: renderer)
- AC3 — `PlanCardData` projects up to 5 deterministic `recentRuns` receipts and `notifyDuringQuietHours`, rendered as a one-line expandable receipt and plain edit checkbox in `PlanCard`; `/pa/event-subscriptions` exposes PA event subscriptions with 1-line receipts, `Notify during quiet hours` toggle, unsubscribe action, and one-click mute on bypassed timeline alerts (verification: unit, renderer)
- AC4 — `PaSettings.quietHours` buffers automatic schedule and event notices during quiet hours (respecting `notifyDuringQuietHours` and never buffering manual runs or interactive replies), flushes them into a Morning Brief `AssistantEntry` (`briefItems`) rendered as a single-line row opening in `WorkDetailsPanel` (verification: unit, renderer)
- AC5 — `SharedAssistantSettings` mounts `<AgentMemoryPanel>` under a `Memory` tab and plain-language `Quiet Hours` controls under a `Quiet Hours` tab, and `CoordinatorTimeline` hides redundant single-workspace labels on `WorkRow` while keeping multi-workspace disambiguation (verification: renderer)

## Risks

- Local merge modifies the user's base repository working tree; enforcing clean working-tree checks on both sides and immediate `git merge --abort` on conflict ensures zero destructive side effects.
- Detaching `environmentId` on `work.sessionId` before `WorkspaceEnvironmentService.release` must roll back cleanly whenever release reports unconfirmed risks so the user can still inspect or retry cleanup.
- Quiet-hours buffering relies on local/plan timezone evaluation; invalid time strings are rejected by `PaQuietHoursSchema`, and draining on conversation read + settings toggle guarantees buffered notices are never stranded.

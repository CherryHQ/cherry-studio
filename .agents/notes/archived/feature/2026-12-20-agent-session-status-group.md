# Agent Note: Agent session status grouping (Needs you / Active / Idle / Done)

Status: implemented

English | [中文](2026-12-20-agent-session-status-group.zh.md)

## Problem

The Agent session sidebar could group conversations by time, project, or agent, but users running multiple sessions in parallel had no way to separate sessions waiting for their attention from active work and explicitly finished conversations. `Ready / Unread` already appears as an inline green dot at the end of a row, whereas `Done` requires an explicit user action that persists across restarts.

## Decision

Add a fourth `Group by` mode, `status`, organizing unpinned and ungrouped sessions into **Needs you**, **Active**, **Idle**, and **Done** with `Done` collapsed by default, backed by a nullable `completed_at` column on `agent_session`.

1. **Persisted completion state (`completed_at`)**:
   - Store `completedAt` (epoch ms, nullable) on `agent_session` via appended migration `0064_agent_session_completed_at.sql`. Historical sessions default to `NULL`.
   - Expose `completedAt` on `AgentSessionEntity` and accept boolean intent `completed` on `PATCH /agent-sessions/:sessionId` (`UpdateAgentSessionSchema`), letting the main process write `Date.now()` or `null` without bumping `lastActivityAt`.
   - Clear `completedAt` atomically inside `AgentSessionService.advanceLastActivityAtTx` only when the incoming activity timestamp strictly advances past both `lastActivityAt` and `completedAt`, so new messages, published staged follow-ups, and scheduled-task runs reopen completed sessions while delayed or repeated ACP updates preserve `Done`.
   - Exclude completed empty placeholders from `reuseOrCreatePlaceholderWithImpact` so creating a new task does not silently reopen a session marked `Done`.
2. **Four-state priority model**:
   - `resolveAgentSessionStatusBucket(session, streamState)` resolves sessions in strict order:
     1. Pending tool approval or a child that requires action → **Needs you**.
     2. Live stream, running child agent or local workflow → **Active**, even after the parent reply ends.
     3. Explicit completion (`completedAt != null`) → **Done** (takes precedence over historical `error` so users can dismiss failed sessions).
     4. Terminal stream `error` → **Needs you**.
     5. Remaining sessions, including those with only background commands → **Idle**.
   - `Sessions.tsx` subscribes to stream and background snapshots for status grouping or filtering. Background work leaves the turn’s `isPending` flag unchanged.
3. **Flat group order, default collapse, and drag rules**:
   - Order: `Pinned` (if any) → custom groups (if any) → `Needs you` → `Active` → `Idle` → `Done`, hiding empty status groups.
   - Store collapse state independently under `ui.agent.session.expansion.status` / `ui.window.agent.session.expansion.status`, defaulting to `[SESSION_STATUS_DONE_GROUP_ID]` so only **Done** starts collapsed.
   - Disallow cross-status-group drags so completion remains an explicit menu action while keeping custom-group drags and manual within-group reordering.
4. **Context-menu-only toggle and clean completed rows**:
   - Add `session.toggle-done` (`Mark as done` / `Mark as not done`, disabled while `isBusy` or `isDeleting`) inside the session context menu only; do not add hover shortcut buttons or header buttons.
   - Completed sessions render no extra row icon (`conversationRowStatus` resolves to `null` when `completedAt != null` and no live state applies), suppressing stale historical `error` and unread `done` indicators while still yielding to live approval/streaming states.

## Alternatives considered

- **Adding a fourth `Ready / Unread` group**: rejected because unread completion is already communicated cleanly by the inline green dot and would make rows jump when clicked.
- **Deriving `Done` automatically from `topic.stream.statuses`**: rejected because stream status is ephemeral in-memory state and cannot represent user-acknowledged completion across restarts.
- **Inline hover / header quick-complete buttons**: rejected to keep row density and visual chrome minimal; the context menu action is sufficient.
- **Allowing drag-and-drop between status groups**: rejected because changing completion state should stay explicit through the context menu.

## Consequences

- Historical sessions without live work or a completion mark default to **Idle**. A background server can run indefinitely, so the row shows a clock for reported commands without keeping the session active.
- Switching between `time`, `workdir`, `agent`, and `status` preserves each mode's independent expansion state.
- Grouping and filtering share the same priority rules.
- Completed sessions suppress stale historical `error` and unread `done` indicators without adding a redundant checkmark icon.

## Verification

- AC1 — `AgentSessionService.test.ts` verifies `completedAt` persistence via `completed: true / false`, unchanged `lastActivityAt`, automatic clearing on `advanceLastActivityAtTx`, and skipping completed placeholders in `reuseOrCreatePlaceholderWithImpact`.
- AC2 — `sessionListHelpers.test.ts` verifies all five priority rules of `resolveAgentSessionStatusBucket`, flat group order (`Pinned` → custom → `Needs you` → `Active` → `Idle` → `Done`), and cross-status drag rejection.
- AC3 — `useAgentSessionStreamStatuses.test.ts` verifies `isStreaming` and `isAwaitingApproval` for both terminal `'awaiting-approval'` and mid-stream `awaitingApprovalAnchors`.
- AC4 — `sessionItemActions.test.tsx`, `SessionItem.test.tsx`, and `Sessions.test.tsx` verify context-menu toggle behavior, busy disabling, suppression of stale error indicators for completed sessions, `Status` grouping, default-collapsed `Done`, recessed bucket header styling, and persisted expansion state.
- AC5 — Verified on a live isolated Electron dev instance (`Status` grouping toggle, context-menu-only `Mark as done` / `Mark as active`, default-collapsed `Done`, clean completed rows with no trailing checkmark, and SQLite/preference persistence across restart; auto-reopen on real LLM send is covered by `AgentSessionService.test.ts`).
- Regression — `useAgentSessionStreamStatuses.test.ts` covers a child waiting for action, a remaining shell command and removal of the task snapshot.

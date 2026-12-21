# Agent Note: Manual unread marks in conversation sidebars

Status: implemented

English | [中文](2026-12-20-sidebar-mark-unread.zh.md)

## Problem

After glancing at a conversation, users need a reminder to return to it. A stream completion dot disappears on opening and cannot express that intent.

## Decision

Chat topic and Agent session rows opt into a read/unread context menu action. Each row subscribes to its own membership in `ui.chat.unread_topic_ids` or `ui.agent.unread_session_ids`. The renderer uses `RendererPersistCache` for local persistence and cross-window updates.

Marking the active row leaves it open. Opening a row again or choosing Mark as read clears the mark. When the active ID loads late, the list compares it with the last used ID captured at mount so restoring the same conversation preserves the reminder.

## Alternatives considered

- Reusing stream receipts would tie reminders to individual turns and lose them on restart.
- SQLite would support main-process queries and slim backups but require a migration for a display choice that does not affect sorting or pagination.

## Consequences

The title stays semibold while approval, running, error or completion indicators take priority over the manual dot. Bound tasks retain their status. History menus omit this action. Sidebar deletions remove known IDs. Deletions elsewhere can leave stale IDs because a partial page cannot prove deletion. Clearing local storage or restoring only a slim backup loses the reminders.

## Verification

- AC1 — `topicContextMenuActions.test.tsx` and `sessionItemActions.test.tsx` check both labels and hide the action without explicit support.
- AC2 — `Topics.test.tsx` and `Sessions.test.tsx` check explicit read, reopening and marking an active row.
- AC3 — `useConversationUnread.test.ts` reloads persisted IDs into a new cache instance. `sidebarMarkUnread.test.ts` checks Chat selection changes and renderer reloads in Electron.
- AC4 — `SessionItem.test.tsx` and `ConversationRowStatus.test.tsx` check bound tasks and distinct status indicators.
- AC5 — `pnpm i18n:check` validates the catalogs. The renderer tests failed on the original sidebar and passed with the new actions.

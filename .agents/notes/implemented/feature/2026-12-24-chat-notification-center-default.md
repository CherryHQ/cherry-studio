# Agent Note: Chat notifications stay out of the notification center by default

Status: implemented

English | [中文](2026-12-24-chat-notification-center-default.zh.md)

## Problem

Every finished assistant reply, agent run and failed conversation result was persisted as a `system` notification and shown in the notification center. Because chat completions happen far more often than backup, knowledge-base or release notices, the center filled with conversation results and its unread badge reflected noise instead of actionable notices.

The existing `system` category switch could not solve this alone: turning it off also hid backups, knowledge-base work and other system notices, and it suppressed delivery rather than filtering the center history. The popup preferences are separate and must keep working independently.

## Decision

`app.notification.center.chat.enabled` is a boolean preference defined in `scripts/data-classify/data/target-key-definitions.json` and generated into `src/shared/data/preference/preferenceSchemas.ts` with a default of `false`.

The Notification center settings group exposes a dedicated **Chat** switch before System, Usage and Official, and its row is registered in settings search. All locales carry a translation of `notification.center.chat`.

The DataApi `/notifications` and `/notifications/unread-count` handlers read this preference and pass `excludeConversationTargets` to `NotificationRecordService` when chat is off. The filter excludes records whose stored target kind is `conversation` from the center list and the unread count, while the rows remain stored. Existing conversation records are therefore hidden immediately when the default applies, and reappear within their 30-day retention window if the user enables Chat. The notification center provider refetches the unread count when the preference changes.

Conversation notifications still use the existing delivery path: the `system` center category still gates persistence, OS popups and completion sounds remain governed by their own popup preferences, and stored conversation records remain available for popup activation and read tracking. Non-conversation system records such as backups are unaffected by the Chat switch.

## Alternatives considered

- Flipping `app.notification.center.system.enabled` to `false` was rejected because it also removes backup, knowledge-base and other system notices from the center.
- Suppressing conversation record creation entirely was rejected because popups and toast activation need the stored record and its target, and disabling the Chat switch must not silently disable OS or in-app popups.
- Filtering only in the renderer was rejected because pagination would leave short pages and the unread badge would still count hidden rows.
- Creating a new stored notification category was rejected because it would require a database migration and schema change for a display preference.

## Consequences

New and existing profiles hide chat completion and task-result records from the notification center until they opt in, clearing chat-only unread badges by default. Hidden rows continue to consume retention storage until the daily purge and can reappear as unread history when the switch is enabled; that is the intended way to preserve older notices in the same 30-day window. The preference is a standard generated key, so it persists and follows profile switches without custom storage.

## Verification

- Regression — `pnpm exec vitest run src/shared/data/preference/__tests__/preferenceSchemas.test.ts --project shared`: asserts the generated default is `false` while System, Usage and Official remain enabled.
- Regression — `pnpm exec vitest run src/main/services/__tests__/NotificationService.test.ts --project main`: asserts chat records are hidden from `/notifications` and `/notifications/unread-count` while the Chat switch is off, non-chat system records remain visible, and OS popup delivery still occurs; enabling the switch exposes both records and counts.
- `pnpm typecheck:node`: passes with the new preference key and handler/service options.
- `pnpm typecheck:web`: passes for the settings UI, search entry, translations and notification center provider.
- `pnpm i18n:check`: all 164,298 translations pass the catalog checks.

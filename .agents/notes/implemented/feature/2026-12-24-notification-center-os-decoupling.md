# Agent Note: Notification center and OS delivery are decoupled

Status: implemented

English | [中文](2026-12-24-notification-center-os-decoupling.zh.md)

## Problem

Every assistant reply, agent run and conversation task result wrote a `system` record to the notification center and raised its unread badge. Those turns are the most frequent events in the app, so they buried backup, knowledge-base and release notices and taught users to ignore the bell.

Center delivery and OS delivery were coupled. `NotificationService.publish()` returned as soon as no notification-center record was written, so turning off a center category silently disabled its OS notifications too, and clicking an OS notification looked up the record to find its target. Users could not keep OS alerts while dropping the noisy center history.

## Decision

`NotificationService.publish()` now resolves center persistence and OS delivery independently. Center category switches (`app.notification.center.*.enabled`) gate only `notification_record` writes and reads; OS switches (`app.notification.assistant/backup/knowledge/update/mini_app/usage.os.enabled`) gate only Electron notifications. Completion sound and focused in-app toasts are separate decisions. The rule is recorded next to `publish()`: center records are for outcomes the user cannot see where they acted (background work, app or account events) and may want to read later; assistant and agent conversation turns stay out of the center (foreground toast, background OS).

Conversation turns (`target.kind === 'conversation'`) no longer create notification-center records or raise the badge. This covers reply completions (`task-completion` and `queue-completion`) and conversation task results (`task-result` for succeeded, failed and interrupted turns; cancelled turns stay silent). When a full-chrome window is focused and the conversation is not active, they still show an in-app toast through the generalized `notification.conversation` event, including the conversation target, message anchor and toast tone; clicking it navigates directly through `navigation.focus_or_open_conversation`. When the app is in the background they deliver OS notifications under the existing Assistant OS switch, keep `app.notification.completion_sound.enabled` working, and suppress delivery while the conversation is active in the focused window. Conversation task results keep their durable `notification:consumed:` tombstone so duplicates across restarts still stay quiet; repeated completion event keys are deduplicated in a bounded in-memory set. Keeping the foreground toast is an explicit product decision that overrides the issue's original "no in-app toast" wording.

OS notifications no longer require a record to activate. `notificationActivation.ts` exposes `activateNotificationTarget()`, which navigates directly from the stored target (conversation, scheduled task, settings, knowledge, or release fallback) and is used by OS clicks when no record exists. Stored records still go through `activateNotification()` so clicking them marks the record read and can reveal release details. The DataApi notification list and unread count still exclude legacy conversation-target records, so pre-existing chat history stays out of the center while the rows age out under the 30-day retention window.

Call-site audit against the center rule:

- `ConversationNotificationService` completion and unsuccessful outcomes: no center records; foreground in-app toast or background OS notification.
- `NotificationService.publishTaskResult`: conversation targets stay out of the center; scheduled-task targets keep center records and are unchanged.
- Knowledge-base indexing (`knowledge-complete`), backup results, and tool-schema warnings: center `system` records plus their own OS switches.
- Official announcements: center `official` records only; release available: center `official` record plus the update OS switch.
- Daily token budget, Cherry Cloud sign-out and subscription updates: center `usage` records plus the usage OS switch; expired subscription updates remain `recordOnly`.
- Mini-app capability and the renderer `notification.send` IPC: OS-only through `sendNotification`, gated by the mini-app OS switch.
- Conversation approval requests: already OS/in-app presentation with direct conversation navigation and no center record.

## Alternatives considered

- Flipping `app.notification.center.system.enabled` to `false` by default was rejected because it also removes backup, knowledge-base and other system entries from the center and silences their OS notifications.
- Adding a center Chat toggle (the earlier draft in this PR) was rejected because conversation turns should not enter the center; a toggle would only expose legacy rows and imply new chat records still exist.
- Removing foreground in-app toasts entirely was considered (the initial implementation of #26595's wording) and rejected by a product decision: with the Assistant OS switch off by default, a foreground user viewing another conversation would get no feedback at all. The toast is retained as a transient channel without a center record.
- Filtering conversation rows only in the renderer was rejected because cursor pagination would leave short pages and the unread badge would still count hidden rows.
- Creating a new stored notification category was rejected because it would require a database migration and still would not decouple OS delivery from center persistence.

## Consequences

New and existing profiles stop receiving notification-center entries and unread badges for assistant and agent turns. Foreground users viewing another conversation keep a transient in-app toast that navigates by target without a record; background OS notifications remain available under the Assistant switch, which stays off by default. Legacy conversation records are hidden from center reads and drop out through the existing retention sweep. Turning a center category off no longer blocks OS notifications for backup, knowledge, update, usage or scheduled-task results. Scheduled-task results still write center records as before. Conversation OS clicks work without a record, while legacy stored records retain read-marking and release-detail behavior.

## Verification

- Regression — `pnpm exec vitest run src/main/services/__tests__/NotificationService.test.ts --project main`: conversation completions and results create no center records and raise no unread count, show focused foreground toasts through `notification.conversation` with tone and message anchors, deliver background OS notifications and completion sound, dedupe repeats across retries/restarts, and activate directly from their conversation target; center category switches no longer block backup, knowledge, release, usage or scheduled-task OS delivery; center records still persist when their OS switch is off; legacy conversation rows stay hidden from `/notifications` and `/notifications/unread-count`.
- Regression — `pnpm exec vitest run src/renderer/components/__tests__/ConversationNotificationRuntime.test.tsx --project renderer` and `src/renderer/components/__tests__/NotificationCenter.test.tsx --project renderer`: completion and failed-result toasts use success/error tones, navigate with message anchors, remain suppressed for the active conversation, and the notification center drawer stays unchanged after removing the Chat switch.
- Static — `pnpm typecheck:node` and `pnpm typecheck:web` pass.
- Catalog — `pnpm i18n:check` passes with no new keys; `pnpm docs:check` passes for updated pairing and documentation.

# Agent Note: Notification center drawer and task result presentation

Status: implemented

English | [中文](2026-10-29-notification-center-redesign.zh.md)

## Problem

The notification entry should follow the account area introduced by [#23043](https://github.com/CherryHQ/cherry-studio/pull/23043). The closed [#21772](https://github.com/CherryHQ/cherry-studio/pull/21772) and [#21884](https://github.com/CherryHQ/cherry-studio/pull/21884) contain reusable notification storage, announcement polling and task-result behavior. Their toolbar popover, numeric badge, category tabs and detailed task rows do not match the intended presentation. Those PRs stay closed; new implementation PRs reuse their relevant changes.

Users need one quiet inbox, a reachable unread indicator and a short answer to who finished or failed. They should open the original conversation or task for details. Returning to the app should also refresh official announcements without creating concurrent requests.

## Decision

### Delivery and ownership

The dependency chain is `#23043 → Spec → notification center → task results`. This Spec changes documentation only. Both implementation layers require approval of the current Spec head. Keep the note proposed in the intermediate layer; the final layer records actual evidence for every AC before moving the bilingual triplet to implemented.

| Layer | Responsibility | Acceptance criteria |
|---|---|---|
| Notification center | Entry, unread dots, drawer, unified list, existing notification storage and official announcements | AC1–AC10 |
| Task results | Compact task presentation, runtime outcomes, delivery policies and result navigation | AC11–AC14 |

The account-menu behavior remains owned by [Account menu cache and interaction](../../archived/bug-fix/2026-10-29-account-menu-cache.md). This proposal adds the notification entry beside that experience; it does not redesign account actions.

The approved implementation separates business producers from delivery. `ConversationNotificationService` owns AI completion, unsuccessful-outcome and approval subscriptions; `UsageBudgetNotificationService` owns usage subscriptions, daily thresholds and budget cycles. Both depend on `NotificationService`. That service owns notification preferences, foreground policy, persistence calls and delivery, and depends only on `ConversationNavigationService` among WhenReady services. `notificationActivation.ts` owns target validation and navigation. `NotificationRecordService` remains the durable record and consumption owner.

Scheduled outcomes come from the existing awaited `agentTaskJobHandler.onSettled` hook through `agentTaskNotification.ts`. The adapter reads the committed terminal job and schedule, then supplies a complete result to `NotificationService.publishTaskResult`. An explicit `AgentTaskOutput.kind` distinguishes `executed` from `skipped`; completed skipped runs do not produce success notifications. Stream completion and unsuccessful events both respect the result owner captured at registration, even after its listener is removed. Ordinary conversation success retains its turn/batch identity, and unsuccessful outcomes retain their attempt identity.

`AgentJobsService`, `AutoBackupService` and `AppUpdaterService` declare their notification dependency. JobManager remains generic and retains its existing shutdown settlement wait; no notification-specific dependency or new event bus is added. Result persistence remains callable after notification subscriptions stop, while BeforeReady data services remain available through stop. Shutdown deadlines and native delivery failures still apply; this does not introduce crash replay, an outbox or exactly-once OS delivery.

### Entry and unread indicator

- Remove standalone settings and notification buttons from the sidebar. Keep Settings in the existing account menu. The notification entry is the account-menu row labeled “Notifications” (“通知” in Chinese), with a bell on the left and a chevron on the right. Do not keep a standalone notification fallback in the tab bar.
- Show a small red unread dot on both the account trigger and the notification row, before its chevron, whenever the shared unread count is positive. Show no numeric badge. Opening the account menu or drawer does not mark notifications read; reading, mark-all-read and dismissal refresh both indicators through the existing unread-count owner.
- Full, icon-only and temporarily revealed hidden sidebars use the same account-menu entry and the same drawer. A temporarily revealed sidebar must not mount another drawer or duplicate notification subscriptions.
- Keep accessible labels for the notification entry and unread state. Unread rows use a semibold foreground title and an accessible unread description, with no visible Unread label. Read rows use a normal-weight muted title while body text remains readable. Reuse the unread-count API and provider state; do not introduce another counter or request owner.

### Left drawer

Use the existing [Drawer primitive](../../../../packages/ui/src/components/primitives/drawer.tsx). Add an optional overlay control with the existing behavior as its default. The notification drawer uses non-modal behavior without a dark overlay; other consumers keep their current behavior.

The drawer slides in from the left and overlays content without changing the chat layout width. With a visible sidebar, its left boundary follows the sidebar's right edge. With a hidden sidebar, it starts at the window's left edge. Keep the window's top controls accessible. Default width is 384px, capped by the available content width. Clip the slide animation at the sidebar boundary so it never covers the sidebar. Use the adjacent content panel’s 12px corner radius. The header stays visible while the list scrolls independently to the bottom of the drawer.

The header contains the notification title, mark-all-read action and a collapse-panel icon distinct from the per-row X delete icon. Row deletion uses the fixed tooltip and accessible label “Delete this notification”. Do not render a footer or history-retention notice; the existing 30-day data-retention policy remains unchanged. Selecting Notifications closes the account menu and opens the drawer. When handing focus to the drawer, suppress the menu’s automatic return to the avatar so it cannot immediately dismiss the new drawer. Outside interaction or Esc closes the drawer. An outside click can continue to its underlying control; there is no invisible modal barrier. Opening moves focus into the drawer. Keyboard dismissal returns focus to the currently visible account trigger, including after a sidebar layout change. Honor reduced-motion preferences.

Each main window owns one drawer and one open/requested-notification state. The account-menu entry and account-trigger unread indicator share that state. A `notification.open` event opens the same drawer and reveals its requested record without duplicating it or breaking time order. Layout changes while open reposition the drawer instead of resetting its list. Opening the account menu dismisses the drawer through the normal outside interaction.

### One notification list

Remove the All, System, Usage and Official tabs and their filter state. Fetch the existing paginated list without a category parameter and retain descending creation-time order. Do not add replacement grouping headings or category chips. Internal categories and category preference switches remain available for delivery policy.

Retain pagination, load more, mark all read, per-row dismissal, loading, empty state, failed-load retry and unavailable-target feedback. Opening the drawer alone does not mark rows read. Keep the current activation rules: content rows mark read when opened; task rows mark read through activation and navigate to their target. Dismissing a row must not also activate or expand it. Place dismissal beside the row's information, without reserving a separate full-height column. Align each row’s primary name, body and time to the same left edge without reserving a separate icon column. Place system, usage, official and scheduled-task type icons at the bottom right, on the same line as the left-aligned time, with tertiary emphasis; keep Agent and Assistant avatars immediately after their source names. Expanded release details and announcement links use the same content alignment. Unread dots must not shift the content.

Official announcements remain literal plain text with line breaks. A faded collapsed preview expands inside the same row; do not insert a second copy. Existing optional HTTPS source links appear only when expanded. API announcements do not fabricate a URL. Release notes keep Markdown and the existing update action. Backup and usage notices retain their meaningful content.

### Compact task rows

Apply the same compact layout to Agent, Assistant and scheduled-task rows, including successful batches and failed, cancelled or interrupted outcomes. This change applies only inside the drawer. Application toasts, operating-system notifications and their delivery settings retain their current presentation.

| Row | Icon | Primary name | Result |
|---|---|---|---|
| Agent | Agent avatar | Agent name | Brief reply preview on success; otherwise Completed, Failed, Cancelled or Interrupted |
| Assistant | Assistant avatar | Assistant name | Brief reply preview on success; otherwise Completed, Failed, Cancelled or Interrupted |
| Scheduled task | Task icon | Scheduled-task name | Completed, Failed, Cancelled or Interrupted |

Show the icon, primary name, result and time. Use one identity icon rather than adding a second generic category icon. Resolve identity through the existing entity APIs; if unavailable, use an existing saved identity/name where valid, then the default source name and icon. A deleted source must not make the row disappear. Do not parse display text to recover identity.

Successful Agent and Assistant rows show the existing brief reply preview, excluding the conversation-name prefix. Keep the existing preview length and fade; fall back to Completed when no reply is available. Scheduled-task rows retain status text. Hide conversation titles, detailed errors, elapsed duration and successful-batch counts. Keep those stored values unchanged for target pages and other delivery surfaces. Long names truncate with their full value available on hover or focus. Show local time for today's records and a short local date plus time for older records; do not show a timestamp tooltip. Keep a full timestamp accessible to assistive technology. Failed, cancelled and interrupted outcomes retain status text so color is not the only signal. Failure/interruption can use the existing error color, without coloring the entire card.

Clicking a task row keeps the existing navigation contract: a message anchor locates that message, an explicit end target opens the end, and a missing anchor falls back to the end after history loads. Scheduled results open task details with the saved error summary. A missing or deleted target reports that it is unavailable instead of creating a replacement conversation.

### Official announcement refresh

Keep the startup delay of five seconds after all services are ready. After each completed poll, including failures, choose a fresh random delay of 27–33 minutes (30 minutes ±10%). Polling continues in the background. A background-to-foreground transition checks immediately only when at least five minutes have elapsed since the last poll started, including failed polls. Changing the application language still cancels the old session and checks immediately. The initial startup focus is not an extra transition; switching Cherry Studio windows, tabs, account menus or the notification drawer is not an app foreground transition.

Observe application focus in the main process and aggregate it at app level. Only a transition from no focused Cherry Studio application window to a focused one requests a poll. Coalesce transient blur/focus events during an internal window handoff. Do not create one polling timer or one network request owner per renderer.

Timer and foreground triggers use one request entry point. If a poll is already running, that poll satisfies the new trigger; do not overlap or queue another copy. Starting a foreground poll replaces a pending timed check. When the poll finishes, schedule the next check with a new random delay. Foreground transitions inside the five-minute cooldown do not request or queue a poll and do not postpone the existing timer. The cooldown survives preference reconfiguration; explicit language changes bypass it.

Disabling announcements or stopping the service removes the focus subscription, cancels the request and timer, and invalidates the old session. Old results cannot write notifications or schedule a replacement timer. Re-enabling uses the existing startup scheduling and recent-history rules.

Keep the public endpoint `https://api.cherry-ai.com/api/announcements` and Electron `net.fetch`. Community clients, including both global and China editions, request `product=community`; map Windows/macOS/Linux to `windows`/`macos`/`linux`. Resolve the current `app.language` preference (or application locale): Chinese locales request `language=zh`, all other locales request `language=en`. The API returns only the selected translation as `title/content`, never a bilingual payload, and excludes announcements without that translation. Language changes cancel stale requests and immediately refresh the new language without a second polling owner. Validate product, platform, language and offset-aware RFC3339 timestamps before persistence. Enterprise and mobile clients are outside this integration.

Send no login, signature or management credentials. Each round starts at offset zero with pages of 100, a 15-second timeout per request and the last 30 days of publications; records exactly at the retention boundary are expired. Existing records are not a pagination stopping condition. Stop at an expired record, the total or an empty page. Keep the original `published_at` string, including fractional seconds, in `announcement:api:${JSON.stringify([id, published_at])}`; parsed time only serves ordering and retention. A live correction or language change updates the same local row's title, summary and full content while preserving read/dismissed state and notification identity. Unchanged duplicates do not emit data changes. Unpublication retains local history; republication with a new timestamp creates a new event. Failure ends the round and retains saved history; a later poll retries unsaved records.

### Reuse and compatibility

Reuse the closed implementations' single notification table, list/detail/read APIs, preferences, SQLite deduplication, scheduler and navigation. This proposal adds no table beyond that notification table, no new DataApi endpoint, no dependency and no enterprise-edition detection. It does not remove internal notification categories or settings. When transplanting the old code, generate any required notification-table migration after the verified base's migrations; do not restore obsolete draft migration numbers.

Keep the existing task-result contract: publish durable outcomes after terminal listeners or committed job settlement, preserve stable result identities and persist consumption with the optional notification. Scheduled tasks own publication so stream and job events cannot double-notify. Approval waits are not failures; confirmed user stops are cancelled and other interrupted runs do not become successful output. Foreground success is silent; existing read-state, background notification and sound policies remain unchanged. Do not reintroduce context-capacity notices or add task-dashboard coupling, terminal-event replay or crash recovery.

### Validation approach

The Spec PR runs documentation, translation-pairing and scoped formatting checks only. No product behavior is implemented or accepted by those checks. Each implementation layer runs explicitly filtered existing tests plus focused regressions for its ACs, affected type/lint/translation checks and Windows development-window checks in light and dark themes. Use real SQLite fixtures for persistence, controlled focus events for polling and local content fixtures for the drawer. Do not create live announcements. Report native platform and real-provider verification limits accurately.

## Alternatives considered

- Keep the toolbar popover and numeric badge: retains the separated entry and visual noise this design removes.
- Use a right drawer, a dark modal overlay or a layout-pushing panel: conflicts with the selected left-side, non-modal interaction.
- Keep category tabs or replace them with groups: makes users choose a bucket instead of scanning one ordered inbox.
- Retain detailed task errors and duration in every row: obscures the source and outcome; details remain available at the destination.
- Simplify toasts and OS notifications at the same time: expands beyond the selected drawer-only change.
- Fetch from every renderer focus event or add a second announcement cache: duplicates ownership and weakens cancellation/deduplication guarantees.
- Combine all implementation into one PR: loses the requested separation between notification-center behavior and task-result integration.

## Verification

- AC1 — `src/renderer/components/UserAccountPanel.tsx`, `src/renderer/components/app/Sidebar.tsx`, and `src/renderer/components/layout/ShellTabBarActions.tsx` move Notifications into the account menu across sidebar layouts without a tab-bar bell; covered by `src/renderer/components/app/__tests__/Sidebar.test.tsx` and `src/renderer/components/layout/__tests__/ShellTabBarActions.test.tsx`.
- AC2 — `src/renderer/components/UserAccountPanel.tsx` and `src/renderer/components/NotificationCenter.tsx` show red unread dots without numeric badges and keep read/unread visual and accessible states; covered by `src/renderer/components/__tests__/NotificationCenter.test.tsx`.
- AC3 — `src/renderer/components/NotificationCenter.tsx` and `packages/ui/src/components/primitives/drawer.tsx` implement the non-modal left overlay drawer respecting sidebar boundaries; covered by `src/renderer/components/__tests__/NotificationCenter.test.tsx`.
- AC4 — `src/renderer/components/NotificationCenter.tsx` and `src/renderer/components/UserAccountPanel.tsx` handle menu-to-drawer focus handoff, Esc/outside dismissal, and single-drawer ownership per window; covered by `src/renderer/components/__tests__/NotificationCenter.test.tsx`.
- AC5 — `src/renderer/components/NotificationCenter.tsx` and `src/main/data/api/handlers/notifications.ts` render one unified descending-time list without category tabs; covered by `src/renderer/components/__tests__/NotificationCenter.test.tsx`.
- AC6 — `src/main/data/services/NotificationRecordService.ts` and `src/renderer/components/NotificationCenter.tsx` preserve read state on drawer open and persist activation, mark-all-read, and dismissal in SQLite; covered by `src/main/services/__tests__/NotificationService.test.ts` and `src/renderer/components/__tests__/NotificationCenter.test.tsx`.
- AC7 — `src/renderer/components/NotificationCenter.tsx` renders literal plain-text announcements with in-place expansion and Markdown release notes with update actions; covered by `src/renderer/components/__tests__/NotificationCenter.test.tsx`.
- AC8 — `src/main/services/OfficialAnnouncementService.ts` implements startup delay, 27–33 minute randomized background polling, 5-minute foreground cooldown, and immediate language-change refresh; covered by `src/main/services/__tests__/NotificationService.test.ts`.
- AC9 — `src/main/services/OfficialAnnouncementService.ts` shares one in-flight poll across triggers and invalidates cancelled/stopped sessions; covered by `src/main/services/__tests__/NotificationService.test.ts`.
- AC10 — `src/main/services/OfficialAnnouncementService.ts` and `src/main/data/services/NotificationRecordService.ts` handle `product=community`, platform/language mapping, 30-day retention, raw `published_at` deduplication, and in-place correction updates; covered by `src/main/services/__tests__/NotificationService.test.ts`.
- AC11 — `src/renderer/components/NotificationCenter.tsx` and `src/renderer/components/NotificationTaskIdentity.tsx` render compact Agent, Assistant, and scheduled-task rows with identity fallbacks; covered by `src/renderer/components/__tests__/NotificationCenter.test.tsx`.
- AC12 — `src/main/services/notificationActivation.ts` and `src/renderer/components/NotificationCenter.tsx` preserve message/end navigation, missing-anchor fallback, and deleted-target feedback; covered by `src/main/services/__tests__/NotificationService.test.ts`.
- AC13 — `src/main/services/ConversationNotificationService.ts`, `src/main/services/UsageBudgetNotificationService.ts`, and `src/main/ai/agents/agentTaskNotification.ts` publish terminal outcomes once without double-notifying scheduled runs; covered by `src/main/services/__tests__/NotificationService.test.ts`.
- AC14 — `src/main/services/NotificationService.ts` and `src/main/data/services/NotificationRecordService.ts` preserve foreground silence, delivery/sound preferences, and consumed-outcome persistence; covered by `src/main/services/__tests__/NotificationService.test.ts`.

## Consequences

- A shared Drawer change can affect unrelated surfaces. Its new overlay option must preserve the existing default, and the notification use must be non-modal in behavior as well as appearance.
- Sidebar hover, layout changes and multiple windows can create duplicate UI owners or false foreground transitions. Validate these transitions explicitly; `RuntimeActivityService` tracks sleep holds, not foreground presence.
- Compact rows reveal less context, especially when several conversations use the same Agent. This is intentional; retain target navigation and accessible full names instead of restoring hidden summaries.
- Closed-PR tests and old development profiles are historical evidence. Reconcile the new base and migration chain, retain old profiles, and use isolated fixtures; a green documentation check does not validate the implementation.

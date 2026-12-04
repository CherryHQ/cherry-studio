# Agent Note: Notification center bulk selection, bulk clear, and unread-only filter

Status: implemented

English | [中文](2026-11-30-notification-center-bulk-actions.zh.md)

## Problem

In the in-app notification center drawer (`NotificationCenter.tsx`), users previously had to inspect and clear notifications one at a time, and read notifications remained mixed with unread ones without a filter. Users requested multi-select / select-all, bulk mark-read, bulk clear with confirmation, and an unread-only filter while keeping read notifications unarchived and existing pagination and 30-day retention policies unchanged.

## Decision

Add multi-select controls, bulk actions with confirmation, and a client-side unread-only filter inside the notification center drawer while adding two batch DataApi endpoints for selected records:

- **Shared schema (`src/shared/data/api/schemas/notifications.ts`)**: add `NotificationBatchIdsSchema` (`z.strictObject({ ids: z.array(z.uuid()).min(1) })`) and `POST /notifications/read-batch` and `POST /notifications/dismiss-batch` routes to `NotificationSchemas`.
- **Main service & handler (`NotificationRecordService.ts`, `notifications.ts`)**: `markManyRead(ids)` and `dismissMany(ids)` deduplicate IDs, run inside a single synchronous `DbService.withWriteTx(...)` transaction in 500-ID chunks, preserve `visible()` filtering and `dismissedAt` tombstones (matching single-row `dismiss`), never archive or delete read rows, and emit `notifyChanged()` once after commit only when rows actually change.
- **Client-side unread-only filter (`NotificationCenter.tsx`)**: filter loaded pages (`unreadOnly ? allItems.filter((item) => item.readAt === null || expandedUnreadIds.has(item.id)) : allItems`) without adding query parameters to `GET /notifications` or altering cursor pagination or 30-day retention. Expanding an unread announcement or release notification while the filter is on adds its ID to `expandedUnreadIds`. Collapsing it, a failed mark-read, or a row remount when `requestedId` changes clears the ID. While the filter is on, each render prunes IDs from `selectedIds` when their rows are no longer visible, so those rows return unchecked when the filter is turned off. Opening a specific notification via `notification.open` resets `unreadOnly` to `false` so the requested item is visible.
- **Drawer UI (`NotificationCenter.tsx`)**: add a pinned toolbar (`Select all` `Checkbox` + `Unread only` `Switch` from `@cherrystudio/ui`), a row selection `Checkbox` as a sibling of each row `<Button>`, a contextual bulk action bar (`Mark as read` + `Clear`), and a destructive `ConfirmDialog` for bulk clear. Protect the non-modal `DrawerContent` from closing on `ConfirmDialog` interactions or focus fallback when cleared buttons unmount. The optional `onCloseAutoFocus` prop on `ConfirmDialog` explicitly returns focus to the `Clear` button when the confirmation dialog closes. If the button has unmounted, focus goes to the drawer title. The confirmation copy uses locale-specific plural forms of `clear_confirm_description`, including `_few` in Czech and Romanian to avoid falling back to English for counts such as 2.

Cross-reference: [Notification center drawer and task result presentation](../../proposed/feature/2026-10-29-notification-center-redesign.md) continues to own the drawer's overall layout and task-result presentation; its proposed sections and AC1–AC14 remain untouched here.

## Alternatives considered

- **Fan-out N per-id `PATCH` / `DELETE` requests from the renderer**: rejected because N separate DataApi calls emit N change broadcasts and cannot guarantee all-or-nothing persistence in SQLite.
- **Server-side `unreadOnly` query parameter on `GET /notifications`**: rejected because changing query keys and cursor pagination semantics falls outside the scoped drawer UX change.

## Consequences

- Marking notifications read (single, bulk, or mark-all) updates `readAt` only and never hides or removes records from the full list.
- Bulk clear reuses `dismissedAt` soft-dismissal and keeps `eventKey` consumption tombstones intact.
- Client-side filtering operates over currently loaded pages (`limit: 50` per page, with `Load more` unchanged). If all loaded items are read and no expanded notification remains visible, `Unread only` shows an empty-unread prompt. An unread notification expanded under `Unread only` stays in the list after being marked read, with its details visible until it is collapsed.

## Verification

- Regression — `src/main/data/services/__tests__/NotificationRecordService.test.ts`: verifies `markManyRead`, `dismissMany` (including `eventKey` tombstones and >500-ID chunking), `markAllRead` non-archiving behavior, and `/notifications/read-batch` + `/notifications/dismiss-batch` handlers against real SQLite.
- Regression — `src/renderer/components/__tests__/NotificationCenter.test.tsx`: 23 cases. The 20 existing cases cover select-all, partial multi-select, bulk mark-read, bulk clear cancel/confirm, persistent mark-all-read across drawer reopen, client-side unread-only filtering, and reading and layout. One case verifies that a selected row hidden by `Mark all as read` under `Unread only` returns unchecked when the filter is turned off. Another verifies that under `Unread only`, an expanded release notification and its details stay visible after it is marked read and disappear when it is collapsed. The keyboard focus case verifies that closing the confirmation dialog with Escape or Cancel returns focus to `Clear`. After confirming the clear, focus stays inside the drawer, including after one more Tab press.

# Agent Note: Phone Remote as a standalone app

Status: proposed

English | [中文](2026-12-14-phone-remote-app.zh.md)

## Problem

Remote control from a phone is only reachable as Settings › Device Connections (`/settings/device-connections`). Users who never open that Settings group do not learn that the desktop can be controlled from the mobile app, and its cross-network Cherry Remote Control relay is a subscription feature whose conversion depends on that discovery. The name "Device Connections" also describes plumbing rather than the outcome users want.

The feature owner decided on 2026-12-14, after the CherryIN product meeting, to make the feature a standalone app in the sidebar and the Launchpad, renamed to an outcome-oriented name, while keeping the Settings entry.

## Proposal

### Name

- One translation key, `deviceConnections.title`, names the feature everywhere: sidebar and Launchpad label, Settings menu item, page title and tab title.
- Its values become 手机遥控电脑 (zh-CN), 手機遙控電腦 (zh-TW) and "Phone Remote" (en-US), with equivalent short translations in all 18 renderer locales.
- Strings that name the mobile app's own screen, such as `deviceConnections.pairing.hint`, keep the mobile label because the mobile app still uses it.
- The Settings route, the `deviceConnections.*` key namespace and the `settings.device_connections.step` cache key keep their names so links, translations and onboarding progress stay valid.

### App entry and shared panel

- Add the built-in app `phone_remote` with route `/app/phone-remote`, registered like the unified gateway app: sidebar app definition, sidebar favorites, label key, `MonitorSmartphone` sidebar and tab glyphs (with a filled active glyph), route title, known navigation route, navigation tool label, generated route tree and generated Cherry Assistant product manifest.
- The Launchpad shows a Phone Remote tile with its own `launchpad-phone-remote.svg` asset built on the `MonitorSmartphone` shape; it opens the app and can be pinned or unpinned like other app tiles.
- Move the current Settings page implementation into a shared component directory, `src/renderer/components/DeviceConnectionsPanel/`. The new page `src/renderer/pages/phoneRemote/PhoneRemotePage.tsx` and the existing `DeviceConnectionsSettings` page both render that panel. No page imports another page, and no UI is duplicated.
- Both entries read and write the same persisted `settings.device_connections.step`, so onboarding progress is shared.
- Each mounted panel instance uses its own DOM ids (`useId()`), so a Save button in one instance never submits another instance's form or its unsaved relay or endpoint draft.

### Single pairing slot

Main keeps one invitation and at most one pending claim, and creating an invitation replaces both. Because the app tab, a Settings tab and detached windows can each mount the panel, and the shell keeps hidden tabs mounted with React Activity, the panel makes that slot explicit:

- A panel creates an invitation only when the user starts a scan or clicks Refresh QR code. Hiding a panel ends its scan, so showing it again returns to the idle state without creating an invitation.
- Every invitation creation broadcasts `api_gateway.remote.invitation_created` with the new invitation id. Every visible panel refreshes its pending claims; a panel that shows a different invitation drops its QR code and shows "QR code was replaced in another tab or window" with the Refresh QR code button.
- The Settings menu entry remains in the group labelled Efficiency (效率, key `settings.menuGroups.automation`) at `/settings/device-connections` with the `MonitorSmartphone` icon and the new name.

### Default pin and upgrade

- New installs: `phone_remote` is appended to the default `ui.sidebar_shortcut` through the data-classify source definitions and `pnpm data:generate`.
- Existing users: a run-on-change seeder `phone-remote-shortcut` with manual version `1`, registered after `ScheduledTasksShortcutSeeder`, appends the shortcut to the end of the stored `ui.sidebar_shortcut` once. It leaves all other items and their order untouched, does nothing when the entry is already present or the preference row does not exist yet (the default then applies), and the seed journal prevents it from running again, so an unpinned entry stays unpinned.

## Alternatives considered

| Alternative | Reason not selected |
| --- | --- |
| A top pill on the Work home (Qoder-style) | Dropped by the feature owner: visible on one page only, competes with the composer, and cannot be pinned or reordered like other apps |
| Rename the Settings page only | Keeps the feature two levels deep in Settings and does not improve discovery |
| Pin by default only for new installs (bootstrap-only seeder or defaults alone) | Existing users, the main audience with paired phones and relay prospects, would never see the entry; changing the default alone does nothing for them because the preference seeder only inserts missing keys |
| Re-add the shortcut on every launch | Overrides the user's decision to unpin it |
| Insert the shortcut at a fixed position | Shifts the user's existing items; appending keeps their order intact |
| Duplicate the panel or import the Settings page from the app page | Duplication diverges; a cross-page import breaks the renderer boundary |
| Rename the Settings route, key namespace and cache key | Breaks existing links and resets onboarding progress for no user-visible benefit |

## Acceptance criteria

- AC1 — `/app/phone-remote` renders the shared device-connection panel with the Phone Remote title in an app view, and `/settings/device-connections` renders the same panel; both entries share the `settings.device_connections.step` onboarding step. (verification: renderer)
- AC2 — The Launchpad shows a Phone Remote tile with its dedicated icon asset that opens `/app/phone-remote`; the `core.app` sidebar shortcut resolves `phone_remote` to that route with the shared label, and the sidebar and tab use the `MonitorSmartphone` glyph. (verification: renderer)
- AC3 — The sidebar and Launchpad label, Settings menu item, page title and tab title use the single `deviceConnections.title` key, which reads 手机遥控电脑, 手機遙控電腦 and Phone Remote and is translated in all 18 renderer locales; the mobile-screen pairing hint is unchanged. (verification: renderer + i18n gate)
- AC4 — A new install's default `ui.sidebar_shortcut` includes the Phone Remote shortcut after the existing defaults. (verification: unit)
- AC5 — On upgrade the seeder appends the Phone Remote shortcut once without reordering other items, keeps an already pinned entry where it is, and does not re-add it after the user unpins it. (verification: unit with the setupTestDatabase helper)
- AC6 — The Settings menu keeps the Phone Remote entry at `/settings/device-connections` in the group labelled Efficiency, and `/app/phone-remote` is a known navigation route for assistant links and the generated Cherry Assistant manifest. (verification: renderer + unit + generator check)
- AC7 — Creating an invitation broadcasts `api_gateway.remote.invitation_created` with its id; another mounted panel that shows a different invitation drops its QR code and shows the replaced state; a panel shown again after being hidden creates no invitation; saving a self-hosted relay address in one panel instance persists that instance's draft only. (verification: unit + renderer)

## Risks

- Pinning a new item for existing users is a visible change; it is appended at the end, applied once, and removable.
- Long translations can truncate on the Launchpad tile; translations stay short and noun-like.
- The desktop name differs from the mobile app's "Device Connections" screen until the mobile app adopts the new name; the desktop pairing hint keeps the mobile label so instructions stay accurate.
- The mobile app (`CherryHQ/cherry-studio-app`) still tells users to open "Device Connections" on the computer. Until a follow-up there renames that copy to Phone Remote, those users find the entry by its unchanged Settings position and `MonitorSmartphone` icon, or in the sidebar. This repository cannot change the mobile copy.
- Starting a scan in one panel invalidates the QR code in every other panel because main has one pairing slot; AC7 makes the replacement visible instead of silent.

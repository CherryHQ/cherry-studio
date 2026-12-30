# Agent Note: Phone Remote as a standalone app

Status: implemented

English | [中文](2026-12-14-phone-remote-app.zh.md)

## Problem

Remote control from a phone was only reachable as Settings › Device Connections (`/settings/device-connections`). Users who never opened that Settings group did not learn that the desktop can be controlled from the mobile app, and its cross-network Cherry Remote Control relay is a subscription feature whose conversion depends on that discovery. The name "Device Connections" also described plumbing rather than the outcome users want.

The feature owner decided on 2026-12-14, after the CherryIN product meeting, to make the feature a standalone app in the sidebar and the Launchpad, renamed to an outcome-oriented name, while keeping the Settings entry.

## Decision

### Name

- One translation key, `deviceConnections.title`, names the feature everywhere: sidebar and Launchpad label, Settings menu item, page title and tab title.
- Its values are 手机遥控电脑 (zh-CN), 手機遙控電腦 (zh-TW) and "Phone Remote" (en-US), with short translations in all 18 renderer locales.
- Strings that name the mobile app's own screen, such as `deviceConnections.pairing.hint`, keep the mobile label because the mobile app still uses it.
- The Settings route, the `deviceConnections.*` key namespace and the `settings.device_connections.step` cache key keep their names, so links, translations and onboarding progress stay valid.

### App entry and shared panel

- The built-in app `phone_remote` opens `/app/phone-remote`. It is registered like the unified gateway app: sidebar app definition, sidebar favorites, label key, `MonitorSmartphone` sidebar and tab glyphs with a filled active glyph, route title, known navigation route, navigation tool label, generated route tree and generated Cherry Assistant product manifest.
- The Launchpad shows a Phone Remote tile with its own `launchpad-phone-remote.svg` asset built on the `MonitorSmartphone` shape; it opens the app and can be pinned or unpinned like other app tiles.
- The panel lives in `src/renderer/components/DeviceConnectionsPanel/`. The app page `src/renderer/pages/phoneRemote/PhoneRemotePage.tsx` and the Settings route `src/renderer/routes/settings/device-connections.tsx` both render it; the former Settings page directory is removed, no page imports another page and no UI is duplicated. The panel's shared style constant `settingsSelectContentClassName` moved to `components/settingsLayoutStyles.ts` and is re-exported from the Settings styles.
- Both entries read and write the same persisted `settings.device_connections.step`, so onboarding progress is shared.
- Each mounted panel instance uses its own DOM ids (`useId()`), so a Save button in one instance never submits another instance's form or its unsaved relay or endpoint draft.

### Single pairing slot

Main keeps one invitation and at most one pending claim, and creating an invitation replaces both. Because the app tab, a Settings tab and detached windows can each mount the panel, and the shell keeps hidden tabs mounted with React Activity, the panel makes that slot explicit:

- A panel creates an invitation only when the user starts a scan or clicks Refresh QR code. Hiding a panel ends its scan, so showing it again returns to the idle state without creating an invitation.
- `RemoteAccessService.createInvitation()` broadcasts `api_gateway.remote.invitation_created` with the new invitation id. Every visible panel refreshes its pending claims; a panel that shows a different invitation drops its QR code and shows `deviceConnections.pairing.replaced` ("QR code replaced in another tab or window") with the Refresh QR code button.
- The Settings menu entry remains in the group labelled Efficiency (效率, key `settings.menuGroups.automation`) at `/settings/device-connections` with the `MonitorSmartphone` icon and the new name.

### Default pin and upgrade

[Sidebar pins only core entries by default](2026-12-22-sidebar-default-core-entries.md) superseded this subsection on 2026-12-22: new installs no longer pin `phone_remote`, `PhoneRemoteShortcutSeeder` is removed, and `PhoneRemoteShortcutRemovalSeeder` removes the entry once from existing sidebars. The bullets below record the behavior as first shipped.

- New installs: `phone_remote` is the last item of the default `ui.sidebar_shortcut`, defined in the data-classify source definitions and generated with `pnpm data:generate`.
- Existing users: the run-on-change seeder `phone-remote-shortcut` (`PhoneRemoteShortcutSeeder`, manual version `1`), registered after `ScheduledTasksShortcutSeeder`, appends the shortcut to the end of the stored `ui.sidebar_shortcut` once. It leaves all other items and their order untouched, does nothing when a `core.app` `phone_remote` shortcut is already present or the preference row does not exist yet (the default then applies), and the seed journal prevents it from running again, so an unpinned entry stays unpinned.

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

## Consequences

- Existing users who ran the `phone-remote-shortcut` seeder before its removal saw Phone Remote appended once at the end of their sidebar; the 2026-12-22 removal seeder then removes it once.
- The desktop name differs from the mobile app's "Device Connections" screen until the mobile app adopts the new name; the desktop pairing hint keeps the mobile label so instructions stay accurate.
- The mobile app (`CherryHQ/cherry-studio-app`) still tells users to open "Device Connections" on the computer. Until a follow-up there renames that copy, those users find the entry by its unchanged Settings position and `MonitorSmartphone` icon, or in the sidebar.
- Starting a scan in one panel invalidates the QR code in every other panel; the other panels show the replaced state instead of a silently dead QR code. Switching away from a tab that shows a QR code and back requires starting the scan again.
- The developer reference `docs/dev/references/api-gateway/README.md` and the public guides under `docs/website/content/` describe the new name and entry points; screenshots in the public guides still show the previous title.
- The same change removes `.agents/notes/implemented/feature/2026-12-14-phone-remote-app.{md,zh.md,i18n.yaml}`.

## Verification

- AC1 — `pnpm test:renderer src/renderer/pages/phoneRemote/__tests__/PhoneRemotePage.test.tsx src/renderer/routes/settings/__tests__/device-connections.test.tsx src/renderer/components/DeviceConnectionsPanel/__tests__/DeviceConnectionsPanel.test.tsx`: catches an app page without the shared panel and an onboarding step that is not shared through `settings.device_connections.step`.
- AC2 — `pnpm test:renderer src/renderer/pages/launchpad/__tests__/LaunchpadPage.test.tsx src/renderer/components/app/sidebarShortcuts/__tests__/providers.test.tsx src/renderer/components/layout/__tests__/TabIcon.test.tsx`: catches a missing or reused tile asset, a wrong destination, an unresolved shortcut, a wedge-filled active glyph and a mismatched tab glyph.
- AC3 — `pnpm test:renderer src/renderer/utils/__tests__/routeTitle.test.ts src/renderer/pages/settings/__tests__/SettingsPage.test.tsx` plus `pnpm i18n:check`, `pnpm i18n:unused:check` and `pnpm i18n:hardcoded:strict`: catches an unregistered tab title, a Settings item that does not read 手机遥控电脑 and incomplete locales.
- AC4 — `pnpm test:shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`: caught a new-install default without the Phone Remote shortcut until [Sidebar pins only core entries by default](2026-12-22-sidebar-default-core-entries.md) removed that default.
- AC5 — `phoneRemoteShortcutSeeder.test.ts` caught reordering, duplicating an existing pin, creating a missing preference row and re-adding after unpin until [Sidebar pins only core entries by default](2026-12-22-sidebar-default-core-entries.md) removed the seeder and its test.
- AC6 — `pnpm test:renderer src/renderer/components/chat/messages/markdown/__tests__/Link.test.tsx src/renderer/pages/settings/__tests__/SettingsPage.test.tsx` plus `pnpm build:builtin-knowledge:check`: catches an assistant link that opens `/app/phone-remote` as a file, a missing Settings entry and a stale Cherry Assistant manifest.
- AC7 — `pnpm test:main src/main/services/remoteAccess/__tests__/RemoteAccessService.test.ts` and `pnpm test:renderer src/renderer/components/DeviceConnectionsPanel/__tests__/DeviceConnectionsPanel.test.tsx`: catches a missing `invitation_created` broadcast, a panel that keeps a replaced QR code, a panel that creates an invitation when shown again, and a relay Save that submits another instance's draft.

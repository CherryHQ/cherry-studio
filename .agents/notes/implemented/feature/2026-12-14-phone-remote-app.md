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
- The Settings menu entry remains in the Automation group at `/settings/device-connections` with the `MonitorSmartphone` icon and the new name.

### Default pin and upgrade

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

- Existing users see Phone Remote appended once at the end of their sidebar after upgrading; removing it is permanent.
- The desktop name differs from the mobile app's "Device Connections" screen until the mobile app adopts the new name; the pairing hint keeps the mobile label so instructions stay accurate.
- The app tab and the Settings tab can mount the panel at the same time; each instance keeps its own in-memory pairing state while sharing persisted preferences and the onboarding step.
- The developer reference `docs/dev/references/api-gateway/README.md` and the public guides under `docs/website/content/` describe the new name and entry points; screenshots in the public guides still show the previous title.
- The same change removes `.agents/notes/proposed/feature/2026-12-14-phone-remote-app.{md,zh.md,i18n.yaml}`.

## Verification

- AC1 — `pnpm test:renderer src/renderer/pages/phoneRemote/__tests__/PhoneRemotePage.test.tsx src/renderer/routes/settings/__tests__/device-connections.test.tsx src/renderer/components/DeviceConnectionsPanel/__tests__/DeviceConnectionsPanel.test.tsx`: catches an app page without the shared panel and an onboarding step that is not shared through `settings.device_connections.step`.
- AC2 — `pnpm test:renderer src/renderer/pages/launchpad/__tests__/LaunchpadPage.test.tsx src/renderer/components/app/sidebarShortcuts/__tests__/providers.test.tsx src/renderer/components/layout/__tests__/TabIcon.test.tsx`: catches a missing or reused tile asset, a wrong destination, an unresolved shortcut, a wedge-filled active glyph and a mismatched tab glyph.
- AC3 — `pnpm test:renderer src/renderer/utils/__tests__/routeTitle.test.ts src/renderer/pages/settings/__tests__/SettingsPage.test.tsx` plus `pnpm i18n:check`, `pnpm i18n:unused:check` and `pnpm i18n:hardcoded:strict`: catches an unregistered tab title, a Settings item that does not read 手机遥控电脑 and incomplete locales.
- AC4 — `pnpm test:shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`: catches a new-install default without the Phone Remote shortcut.
- AC5 — `pnpm test:main src/main/data/db/seeding/seeders/__tests__/phoneRemoteShortcutSeeder.test.ts`: catches reordering, duplicating an existing pin, creating a missing preference row and re-adding after unpin.
- AC6 — `pnpm test:renderer src/renderer/components/chat/messages/markdown/__tests__/Link.test.tsx src/renderer/pages/settings/__tests__/SettingsPage.test.tsx` plus `pnpm build:builtin-knowledge:check`: catches an assistant link that opens `/app/phone-remote` as a file, a missing Settings entry and a stale Cherry Assistant manifest.

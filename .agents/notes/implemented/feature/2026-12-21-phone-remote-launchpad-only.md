# Agent Note: Phone Remote: Launchpad-only entry

Status: implemented

English | [中文](2026-12-21-phone-remote-launchpad-only.zh.md)

## Problem

[Phone Remote as a standalone app](2026-12-14-phone-remote-app.md) pinned Phone Remote (手机遥控电脑) to the default sidebar, appended it once to existing users' sidebars in v2.2.10, and kept a second entry under Settings › Efficiency. On 2026-12-21 the feature owner decided that the sidebar should not carry Phone Remote by default and that the Settings entry duplicates the app. The Launchpad tile is the single entry point.

This note partially supersedes the 2026-12-14 note: its "Default pin and upgrade" section and its Settings menu entry. The name, the shared panel and the single pairing slot are unchanged.

## Decision

- New installs: the default `ui.sidebar_shortcut` no longer includes `phone_remote`. The data-classify source definitions drop it and `pnpm data:generate` regenerates the schema.
- Existing users: `PhoneRemoteShortcutSeeder` is deleted. The run-on-change seeder `phone-remote-shortcut-removal` (`PhoneRemoteShortcutRemovalSeeder`, manual version `1`) takes its slot in the registry. It removes every top-level `core.app`/`phone_remote` shortcut from the stored `ui.sidebar_shortcut`, keeps the remaining items in order, writes only when it removed something and does nothing when the row does not exist. The seed journal runs it once, so a later manual pin stays.
- The Launchpad tile stays. Users who want the sidebar entry pin it from the tile's context menu.
- The Settings menu item is removed. `/settings/device-connections` stays as a route that redirects to `/app/phone-remote`, like the other retired Settings routes such as `/settings/plugins`. It stays in the navigation allow-list, the navigate tool labels and the generated Cherry Assistant manifest, so older links still land on the app.
- The `deviceConnections.*` translation namespace and the `settings.device_connections.step` cache key keep their names.

## Alternatives considered

| Alternative | Reason not selected |
| --- | --- |
| Keep the pin that v2.2.10 added and only stop appending it | The feature owner chose a one-time removal: the pin was added without a user choice |
| Remove only the shortcut the old seeder appended | Stored shortcuts carry no provenance, so a seeder-added pin and a manual pin look the same |
| Delete the Settings route | Breaks links in assistant answers, documentation and older instructions |
| Hide sidebar-pinned apps from the Launchpad | Out of scope; the feature owner declined it |

## Consequences

- Users who upgraded to v2.2.10 lose the sidebar Phone Remote once after this release, including anyone who pinned it by hand in between. Pinning it again from the Launchpad persists.
- Users who upgrade from v2.2.9 or earlier and new installs never see it pinned.
- Phone Remote is less discoverable than under the 2026-12-14 decision; the Launchpad tile is its only visible entry.
- The mobile app still tells users to open "Device Connections" on the computer. That Settings entry no longer exists, so those users have to find the Launchpad tile.

## Verification

- AC1 — `pnpm test:shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`: catches a default that still pins `phone_remote`.
- AC2 — `pnpm test:main src/main/data/db/seeding/seeders/__tests__/phoneRemoteShortcutRemovalSeeder.test.ts`: catches a removal that reorders other items, creates a missing preference row or removes a pin added after the first run.
- AC3 — `pnpm test:renderer src/renderer/routes/settings/__tests__/device-connections.test.tsx src/renderer/pages/settings/__tests__/SettingsPage.test.tsx`: catches a remaining Settings menu item and a legacy link that does not land on `/app/phone-remote`.
- AC4 — `pnpm build:builtin-knowledge:check`: catches a stale Cherry Assistant manifest.
- AC5 — `tests/e2e/regression/phases/system.test.ts` (MP-141) opens Phone Remote from the Launchpad, and `tests/e2e/smoke/phoneRemoteDownloadQrMinWindow.test.ts` no longer depends on the Settings entry.

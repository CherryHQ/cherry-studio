# Agent Note: Usage: Settings entry instead of a Launchpad tile

Status: implemented

English | [中文](2026-12-21-usage-settings-entry.zh.md)

## Problem

[Launchpad access to usage analytics](2026-12-09-launchpad-usage-entry.md) added a Usage tile to the Launchpad. A later shell change removed Settings › Usage from the Settings menu as a duplicate, which left the Launchpad tile as the only visible entry. On 2026-12-21 the feature owner decided that the Launchpad should not show Usage and that Usage belongs in Settings.

This note partially supersedes the 2026-12-09 note: the Launchpad tile and the unchanged Settings menu. The shared `UsageSettings` component, `/app/usage` and its sidebar shortcut resolution are unchanged.

## Decision

- `getOrderedLaunchpadApps` skips `usage` through the `LaunchpadAppId` type (`SidebarAppId` without `usage`), so the tile is gone even when a saved `ui.launchpad.app_order` still lists it. `reorderLaunchpadApps` drops it from the next saved order. The tile asset `launchpad-usage.svg` is deleted.
- `usage` stays in the sidebar app registry, so `/app/usage`, its tab title and any sidebar pin a user already made keep working. The Launchpad no longer offers a way to add a new pin.
- Settings › Usage returns to the Settings menu in the personal group after Archive, with the `Activity` icon it had before. `/settings/usage` leaves the list of non-menu section titles.

## Alternatives considered

| Alternative | Reason not selected |
| --- | --- |
| Remove `/app/usage` and existing sidebar pins | Breaks pins and links users already rely on, for no user-visible gain |
| Remove the Launchpad tile without a Settings entry | Leaves Usage without a visible entry |
| Hide sidebar-pinned apps from the Launchpad | Out of scope; the feature owner declined it |

## Consequences

- New users reach Usage only from Settings › Usage.
- Users who pinned Usage keep the sidebar entry. After they unpin it they cannot pin it again, because the Launchpad tile was the only pin control.
- Saved Launchpad orders that list `usage` lose it on the next reorder; nothing else moves.

## Verification

- AC1 — `pnpm test:renderer src/renderer/pages/launchpad/__tests__/LaunchpadPage.test.tsx`: catches a usage tile that reappears when a saved order still lists it.
- AC2 — `pnpm test:renderer src/renderer/pages/settings/__tests__/SettingsPage.test.tsx src/renderer/pages/settings/settingsSearch/__tests__/settingsMenuEdition.test.ts`: catches a Settings menu without Usage or a Usage item that opens the wrong route.
- AC3 — `tests/e2e/smoke/settingsUsage.test.ts`: exercises the Settings entry, the missing Launchpad tile, an existing sidebar pin and light and dark screenshots.

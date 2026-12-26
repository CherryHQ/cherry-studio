# Agent Note: Sidebar pins only core entries by default

Status: implemented

English | [中文](2026-12-22-sidebar-default-core-entries.zh.md)

## Problem

The default `ui.sidebar_shortcut` had grown to eight built-in apps: Work, Chat, Scheduled Tasks, Translation, Paintings, Knowledge Base, Extensions, and Phone Remote. Three of them also had run-on-change append seeders (`scheduled-tasks-shortcut`, `extensions-shortcut`, `phone-remote-shortcut`) that pinned them once into stored sidebars. The 2.2.10 UI review asked for a minimal sidebar. On 2026-12-22 the product owner decided that new installs pin only the core entries plus Extensions, and that Phone Remote is also removed once from existing sidebars.

## Decision

- A new installation's default `ui.sidebar_shortcut` is `agents`, `assistants`, `translate`, `paintings`, `marketplace`, in that order. The source is the data-classify target definition, and `pnpm data:generate` produces `preferenceSchemas.ts`.
- `scheduled_tasks`, `knowledge`, and `phone_remote` remain built-in apps in `SIDEBAR_APP_DEFINITIONS`. They open from the Launchpad and can be pinned through its context menu.
- `ScheduledTasksShortcutSeeder` and `PhoneRemoteShortcutSeeder` are removed from the registry together with their files and tests. On a fresh database they were already no-ops, because they run before `PreferenceSeeder` creates the row. Their only remaining effect was appending entries to stored sidebars.
- `ExtensionsShortcutSeeder` (`extensions-shortcut`, version `1`) is unchanged, so Extensions behaves for existing users as before: appended once to a stored sidebar that has not run it, and an unpin is kept.
- Existing sidebars lose Phone Remote once. The run-on-change seeder `phone-remote-shortcut-removal` (`PhoneRemoteShortcutRemovalSeeder`, manual version `1`), registered after `PreferenceSeeder`, filters every `core.app` `phone_remote` item out of the stored `ui.sidebar_shortcut`. It writes only when something was removed and leaves all other items and their order untouched. The seed journal prevents it from running again, so a later re-pin stays.
- Scheduled Tasks and Knowledge Base change only for new installs. Existing sidebars keep them.

This partially supersedes the default-pin and upgrade decisions in [Phone Remote as a standalone app](2026-12-14-phone-remote-app.md) and [Scheduled tasks page](../../implemented/feature/2026-10-31-scheduled-tasks-page.md). Their other decisions are unchanged.

## Alternatives considered

| Alternative | Reason not selected |
| --- | --- |
| Change only the default and keep the Scheduled Tasks and Phone Remote append seeders | They are no-ops for new installs but would still append the entries to sidebars that have not run them yet, which contradicts the decision |
| Also remove Scheduled Tasks and Knowledge Base from existing sidebars | Only Phone Remote was auto-pinned to all existing users in the latest release; the product owner kept the other entries for existing users |
| Drop Extensions from the default as well | The product owner kept Extensions pinned so the Extensions Center stays discoverable |
| Remove only the Phone Remote entry the 2.2.10 seeder appended, keeping manual pins | The stored item does not record who added it; the product owner accepted that a manual pin is removed too, since the app stays in the Launchpad and can be re-pinned |
| Remove the apps from `SIDEBAR_APP_DEFINITIONS` | The apps stay available and pinnable; only the pins change |

## Consequences

- New installs show Work, Chat, Translation, Paintings, and Extensions plus the Launchpad. Scheduled Tasks, Knowledge Base, and Phone Remote open from the Launchpad.
- Existing users lose the Phone Remote sidebar entry once, including one they pinned by hand. Re-pinning it from the Launchpad is kept across restarts.
- Existing sidebars otherwise keep their stored order and entries, including Scheduled Tasks entries added by the removed seeder. The removed seeders' `seed:*` journal rows stay in `app_state` and are no longer read.
- A profile upgrading from a version that predates the removed Scheduled Tasks or Phone Remote append seeder does not get that entry appended. This matches the decision.
- The first visible app remains `agents`, so the default landing route does not change.

## Verification

- Regression — `pnpm test:main src/main/data/db/seeding/__tests__/SeedRunner.test.ts`: running all production seeders twice on a fresh database must yield exactly the five default shortcuts; it fails when the generated default differs. An upgraded sidebar must lose only Phone Remote and keep a later re-pin; it fails when the removal seeder is unregistered, removes other apps, or re-runs on every start. An upgraded sidebar without Extensions must gain only Extensions, once; it fails when `ExtensionsShortcutSeeder` is unregistered or the Scheduled Tasks append seeder is registered again.
- Regression — `pnpm test:main src/main/data/db/seeding/seeders/__tests__/phoneRemoteShortcutRemovalSeeder.test.ts src/main/data/db/seeding/seeders/__tests__/extensionsShortcutSeeder.test.ts`: catches reordering other items, removing a later re-pin, re-adding an unpinned Extensions entry, and creating a missing preference row.
- Regression — `pnpm exec vitest run --project shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`: catches a generated default that differs from the five default shortcuts.

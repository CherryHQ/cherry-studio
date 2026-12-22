# Agent Note: Sidebar pins only core entries by default

Status: implemented

English | [中文](2026-12-22-sidebar-default-core-entries.zh.md)

## Problem

The default `ui.sidebar_shortcut` had grown to eight built-in apps: Work, Chat, Scheduled Tasks, Translation, Paintings, Knowledge Base, Extensions, and Phone Remote. Three of them also had run-on-change append seeders (`scheduled-tasks-shortcut`, `extensions-shortcut`, `phone-remote-shortcut`) that pinned them once into stored sidebars. The 2.2.10 UI review asked for a minimal sidebar, and the product owner decided on 2026-12-22 that new installs pin only the core entries.

## Decision

- A new installation's default `ui.sidebar_shortcut` is `agents`, `assistants`, `translate`, `paintings`, in that order. The source is the data-classify target definition, and `pnpm data:generate` produces `preferenceSchemas.ts`.
- `scheduled_tasks`, `knowledge`, `marketplace`, and `phone_remote` remain built-in apps in `SIDEBAR_APP_DEFINITIONS`. They open from the Launchpad and can be pinned through its context menu.
- `ScheduledTasksShortcutSeeder`, `ExtensionsShortcutSeeder`, and `PhoneRemoteShortcutSeeder` are removed from the registry together with their files and tests. On a fresh database they were already no-ops, because they run before `PreferenceSeeder` creates the row. Their only remaining effect was appending entries to stored sidebars.
- No seeder removes entries. A stored `ui.sidebar_shortcut` is never rewritten by this change, whether or not it contains the four apps.

This partially supersedes the default-pin and upgrade decisions in [Phone Remote as a standalone app](2026-12-14-phone-remote-app.md), [Unified Extensions Center](../../proposed/feature/2026-12-13-extensions-center.md), and [Scheduled tasks page](../../proposed/feature/2026-10-31-scheduled-tasks-page.md). Their other decisions are unchanged.

## Alternatives considered

| Alternative | Reason not selected |
| --- | --- |
| Change only the default and keep the append seeders | They are no-ops for new installs but would still append the entries to sidebars that have not run them yet, which contradicts the decision |
| A removal seeder for all users | The decision targets new installs; existing users chose or kept their pins, and rewriting stored sidebars overrides that choice |
| Remove the apps from `SIDEBAR_APP_DEFINITIONS` | The apps stay available and pinnable; only the default pin changes |

## Consequences

- New installs show four core entries plus the Launchpad. Scheduled Tasks, Knowledge Base, Extensions, and Phone Remote open from the Launchpad.
- Existing sidebars keep their stored order and entries, including entries added by the removed seeders. Their `seed:*` journal rows stay in `app_state` and are no longer read.
- A profile upgrading from a version that predates one of these seeders does not get that entry appended. This matches the decision.
- The Extensions Spotlight guide targets `[data-ui~="sidebar.extensions"]`. It stays hidden while Extensions is unpinned and can appear once the user pins it.
- The first visible app remains `agents`, so the default landing route does not change.

## Verification

- Regression — `pnpm test:main src/main/data/db/seeding/__tests__/SeedRunner.test.ts`: running all production seeders twice on a fresh database must yield exactly the four core shortcuts; it fails when the generated default still pins the removed apps. A stored sidebar must stay unchanged after an upgrade pass; it fails when an append seeder is registered again.
- Regression — `pnpm exec vitest run --project shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`: catches a generated default that differs from the four core shortcuts.

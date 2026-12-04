# Agent Note: Main window during a database upgrade

Status: proposed

English | [中文](2026-12-04-database-upgrade-startup-window.zh.md)

## Problem

The main window opens only after all pending database migrations finish. On a profile with a large history, the user can wait for a long time without seeing that an upgrade is underway.

## Proposal

After starting Background services, bootstrap checks the existing database journal on a short-lived read-only connection. For a foreground launch with pending migrations, it waits for Electron and shows the main window's startup logo and localized status before starting BeforeReady. Fresh databases, current databases and tray launches proceed directly to BeforeReady.

`DbService` checks the journal on its own connection and runs pending upgrades on a worker. In WhenReady, `MainWindowService` opens Main through `WindowManager`. The manager adopts the painted native window, registers it once and loads the regular application entry. A plain relaunch during migration focuses the startup window or queues an activation until services are ready.

## Alternatives considered

Adding text after bootstrap misses the migration. A separate splash window introduces a second native window and a focus transition.

## Acceptance criteria

- AC1 — A foreground launch of an existing database with outstanding journal entries shows the localized message beneath the logo in the saved interface font before migration begins. (verification: Electron)
- AC2 — The same native window opens the application after the migration commits. (verification: Electron)
- AC3 — Fresh and up-to-date databases start normally, and launching to the tray stays hidden. (verification: database fixture and Electron)
- AC4 — A failed migration reaches the startup error dialog. Restart resumes from the committed journal. (verification: database fixture and Electron)
- AC5 — Relaunching during migration restores the same visible window. A relaunch while starting to the tray surfaces Main once the services are ready. (verification: Electron)

## Risks

Window creation needs preferences before normal database-backed services are ready. The upgrade path must avoid business RPCs and restrict reads to bootstrap settings. A worker startup or migration failure must reach the existing database failure handler.

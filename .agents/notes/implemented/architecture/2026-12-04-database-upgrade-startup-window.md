# Agent Note: Main window during a database upgrade

Status: implemented

English | [中文](2026-12-04-database-upgrade-startup-window.zh.md)

## Problem

Opening a profile with a large history could leave the user waiting without a window while SQLite applied pending migrations on the main thread.

## Decision

After starting Background services, bootstrap reads the existing migration journal and a small set of display preferences on a read-only connection. For a foreground upgrade, it waits for Electron and paints the localized status beneath the logo in the saved interface font before starting BeforeReady. Fresh databases, current databases and tray launches proceed directly to BeforeReady.

`DbService` checks the journal on its own connection and runs pending upgrades in a worker. Once services are ready, `MainWindowService` opens Main through `WindowManager`, which adopts the visible window and loads the regular application entry.

## Alternatives considered

Rendering the status after bootstrap would miss the migration. A separate splash would introduce a second window and a focus change.

## Consequences

The early window can use saved display settings before the preference service starts. During an upgrade a plain relaunch focuses that window. If the user relaunches while starting to the tray, the request is fulfilled when services are ready. Worker failures reach the existing startup error dialog.

## Verification

- AC1 — macOS Electron showed the localized status below the logo while a populated 0041 journal was still at 42 entries. With a saved font, the Chinese glyphs used Songti SC. With the default font, the English glyphs used bundled Ubuntu.
- AC2 — The same native window and renderer target loaded the application after the journal reached 48 entries. All 256 synthetic tool outputs were present.
- AC3 — Fresh and current profiles opened normally. A tray launch with a pending upgrade completed with Main hidden.
- AC4 — A held SQLite writer produced `SQLITE_BUSY` and closed the startup window before the fatal-error dialog. Releasing the lock and relaunching advanced the journal from 47 to 48. The file-backed database test also verifies rollback on a constraint failure.
- AC5 — A second launch restored the minimized upgrade window. A second launch during a tray upgrade opened Main after migration.

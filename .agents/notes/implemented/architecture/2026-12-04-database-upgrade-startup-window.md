# Agent Note: Startup panel during a database upgrade

Status: implemented

English | [中文](2026-12-04-database-upgrade-startup-window.zh.md)

## Problem

Opening a profile with a large history could leave the user waiting without a window while SQLite applied pending migrations on the main thread.

## Decision

Bootstrap reads the pending migration journal, occupied byte count and display preferences on a short-lived read-only connection. A foreground upgrade paints a compact frameless panel before BeforeReady starts. The panel uses the saved language, font and accent. Fresh databases, current databases and tray launches proceed directly to BeforeReady.

`DbService` runs pending upgrades in a worker. Elapsed time and occupied SQLite pages pace a visual estimate. A successful BeforeReady signals 100% through the panel's isolated preload. Once the regular Main renderer mounts, MainWindowService shows it with its saved geometry and dismisses the panel.

## Alternatives considered

The initial implementation reused the main window for the upgrade. Electron sets native framing at construction. A dedicated panel allows a control-free upgrade and the user's normal main-window chrome. A SQL query plan describes the access path but does not measure the throughput of JSON transformations or disk writes.

## Consequences

Bootstrap protects the panel from native close and application quit requests during the database work. The panel contributes to macOS Dock visibility through handoff. A plain relaunch or a Finder or Dock reopen focuses the current surface. A tray launch queues an early activation until services are ready. A startup failure dismisses the panel before the existing error dialog.

## Verification

- AC1 — While an existing 0041 database still had 42 journal entries, macOS Electron displayed the frameless panel. It used Songti SC in Chinese and the saved accent in light and dark modes. The dot-matrix percentage stayed above the right edge of the track. Reduced motion disabled the hop and digit transitions.
- AC2 — The database reached 50 journal entries before the panel displayed 100%. Main became visible in its own native window and the panel closed. A 432 × 212 panel handed off to the saved 1080 × 710 Main window.
- AC3 — Fresh and current profiles opened normally. A tray launch completed its pending migration with Main hidden.
- AC4 — A held writer produced `SQLITE_BUSY` with 42 journal entries. The panel had closed when the native error dialog opened. Releasing the lock and retrying advanced the same database to 50 entries. The file-backed retry test verifies rollback on a constraint failure and successful completion after the constraint is resolved.
- AC5 — A second Electron launch during migration raised the surviving panel after native close and Quit requests. Tray launches queue activation until services are ready. The bootstrap tests verify quit protection while the database is in use and restoration of normal quit guards afterwards.

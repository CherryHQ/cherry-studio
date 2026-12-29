# Agent Note: Startup panel during a database upgrade

Status: implemented

English | [中文](2026-12-04-database-upgrade-startup-window.zh.md)

## Problem

Opening a profile with a large history could leave the user waiting without a window while SQLite applied pending migrations on the main thread.

## Decision

During BeforeReady, `DbService` checks the journal on its open connection and immediately starts a worker for a pending upgrade. The upgrade event exposes worker completion and a lazy snapshot of occupied bytes and requested preferences. After one second of ongoing work, the panel reads the preferences it needs for display, including language, font and accent, regardless of tray-on-launch preference. A worker that finishes during panel load or paint cancels the hidden window. Only fresh and already-current databases skip it.

Elapsed time and occupied SQLite pages pace the visual estimate. Worker success signals 100% through the panel’s isolated preload. Main opens at its saved geometry. A fast first screen appears directly. A slow screen can show the main window’s Logo one second after bootstrap starts. A visible upgrade panel hands off directly to the first committed screen.

## Alternatives considered

The initial implementation reused the main window for the upgrade. Electron sets native framing at construction. A dedicated panel allows a control-free upgrade and the user's normal main-window chrome. A SQL query plan describes the access path but does not measure the throughput of JSON transformations or disk writes.

## Consequences

Bootstrap protects the panel from native close and application quit requests during the database work. The panel contributes to macOS Dock visibility through handoff. MainWindowService owns the first presentation, including dismissing a completed upgrade panel when launching hidden into the tray and honoring requests from the tray, Finder, Dock and a second instance (which also queue pre-ready activations while a panel is visible so a tray launch opens Main once ready). A navigation link can rebuild a closed Main with its destination in init data. A database failure or a failure loading the first screen dismisses the panel before showing recovery actions.

## Verification

- AC1 — While an existing 0041 database still had 42 journal entries, macOS Electron displayed the frameless panel. It used Songti SC in Chinese and the saved accent in light and dark modes. The dot-matrix percentage stayed above the right edge of the track. Reduced motion disabled the hop and digit transitions.
- AC2 — The database reached 50 journal entries before the panel displayed 100%. Main became visible in its own native window and the panel closed. A 432 × 212 panel handed off to the saved 1080 × 710 Main window. A tray activation during a delayed Main entry kept the panel visible until the first screen painted.
- AC3 — A 0.50 s upgrade skipped the upgrade panel. A 1.51 s upgrade finished during panel preparation and the hidden panel closed without being shown. A warm current profile presented application content in its first native frame. A delayed main entry displayed the Logo, and a 35.01 s upgrade handed off directly to the main screen. Fresh and current profiles opened normally. A tray launch also shows the upgrade panel while a pending migration runs past 1 s, then dismisses it with Main kept hidden in tray once done (or opens Main if activated during the upgrade).
- AC4 — A held writer produced `SQLITE_BUSY` with 42 journal entries. The panel had closed when the native error dialog opened. Releasing the lock and retrying advanced the same database to 50 entries. The file-backed retry test verifies rollback on a constraint failure and successful completion after the constraint is resolved. Rejecting the Main entry asset closed the panel and invoked the native Restart or Quit dialog.
- AC5 — A second Electron launch during migration raised the surviving panel after native close and Quit requests. Tray launches queue activation until services are ready. The bootstrap tests verify quit protection while the database is in use and restoration of normal quit guards afterwards. With Main closed and another window alive, a second Electron process opened a new Main at the About settings page.

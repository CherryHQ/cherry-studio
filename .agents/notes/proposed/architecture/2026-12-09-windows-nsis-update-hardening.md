# Agent Note: Harden Windows NSIS in-app updates and startup migration resource loading

Status: proposed

English | [中文](2026-12-09-windows-nsis-update-hardening.zh.md)

## Problem

Windows in-app updates through `electron-updater` and the NSIS installer currently have three coupled failure modes:

1. **Silent update blackout and premature relaunch**: `AppUpdaterService.quitAndInstall()` passes `isSilent = true`, running the NSIS installer completely hidden (`/S`) with no visual progress for several seconds to minutes (#21846, #23078). Users frequently assume the application is dead and double-click the shortcut mid-extraction.
2. **Process-lock races and shortcut retargeting**: Upstream `electron-builder`'s default `CHECK_APP_RUNNING` spawns Windows PowerShell up to six times and misses single lingering processes under PowerShell 5.1 (`electron-builder#10454`). If Cherry Studio exits slowly during `quitAndInstall()` or the uninstaller moves `Cherry Studio.exe` into `$PLUGINSDIR\old-install`, Windows Distributed Link Tracking can silently retarget existing `.lnk` files into that temporary `$PLUGINSDIR` tree, causing later launches to resolve `process.resourcesPath` from an expired `%TEMP%` extraction directory or lose files mid-swap (#23165, #19990, #25026, #26971).
3. **Unrecoverable crash when migration files are briefly absent**: If a relaunched Windows process starts before `resources/migrations/sqlite-drizzle/meta/_journal.json` or its SQL files finish flushing to disk (or from an incomplete tree), `DbService.migrateDb()` fails immediately with `ENOENT` and `Application.handleFatalServiceError()` displays a generic fatal error that exits with code 1 until the user launches manually again (#26971). Meanwhile, `electron-builder.yml` bundles 8.9 MB of design-time Drizzle `meta/*_snapshot.json` files that runtime migrations never read alongside the 304 KB of runtime SQL and journal files.

## Proposal

Harden both the Windows NSIS installer and the Electron main-process updater/migration lifecycle in three cohesive parts:

1. **In-process NSIS process detection and shutdown coordination**:
   - Define `!macro customCheckAppRunning` in `build/nsis-installer.nsh` using Win32 `CreateToolhelp32Snapshot`, `OpenProcess`, and `QueryFullProcessImageNameW` to find every running process whose image path resides under `$INSTDIR\`.
   - Enforce `!if ${NSIS_PTR_SIZE} != 4` at compile time (`PROCESSENTRY32W` layout assumption) and reserve a 22 s grace period (`CHERRY_UPDATE_EXIT_GRACE_MS`) during `${isUpdated}` before terminating remaining `$INSTDIR\` processes. On manual interactive installs, ask the user before closing running processes.
   - Add a lightweight main-process `updateInstallExitWatchdog` armed by `AppUpdaterService.quitAndInstall()`. The watchdog forces a clean `app.exit(0)` after `8,000 ms` on Windows (`20,000 ms` on macOS/Linux) if teardown stalls, exiting safely ahead of the 22 s NSIS force-kill deadline, and disarms on `error` or service destruction.
2. **Visible in-app update progress, unattended relaunch, and `\old-install\` shortcut repair**:
   - Call `autoUpdater.quitAndInstall(false, true)` for non-portable Windows builds in `AppUpdaterService.quitAndInstall()`, keeping `/S` silent mode only for non-Windows or portable updates (and preserving explicit `/S` CLI compatibility in NSIS via `${Silent}`).
   - In `build/nsis-installer.nsh`, implement `customInstallMode` so `--updated` skips the per-user/per-machine selection page while preserving the installed scope, alongside `skipPageIfUpdated` on directory/license pages, exposing `MUI_PAGE_INSTFILES` directly during in-app updates.
   - Implement `customFinishPage` (`Function StartApp` and `cherryFinishPagePre`) so `--updated --force-run` launches the updated app via `${StdUtils.ExecShellAsUser}` and closes the installer automatically, while manual installs retain the normal finish page.
   - During `customInstall`, inspect Start Menu, Desktop, and Taskbar-pinned `.lnk` targets via COM `IShellLinkW` and rewrite any link ending in `\old-install\${APP_EXECUTABLE_FILENAME}` back to `$appExe` with `${APP_ID}` AUMI, leaving healthy links intact.
3. **Migration resource packaging filter and startup readiness resilience**:
   - Narrow the `migrations/sqlite-drizzle` `extraResources` entry in `electron-builder.yml` with `filter: ["*.sql", "meta/_journal.json"]` so runtime-unused Drizzle snapshots stay out of the installer.
   - Introduce `waitForMigrationResources(migrationsFolder)` in `DbService.migrateDb()` to verify `meta/_journal.json` and every listed `<tag>.sql` file are readable, retrying transient filesystem availability errors (`ENOENT`, `ENOTDIR`, `EACCES`, `EPERM`, `EBUSY`, or partial JSON reads) with bounded backoff.
   - Surface persistent missing resources via `MissingMigrationResourcesError` so `Application.handleFatalServiceError()` shows a localized restart/reinstall guidance dialog without touching or deleting `cherrystudio.sqlite`, while immediate SQL migration errors still fail fast without retries.

## Alternatives considered

- **Custom C++ installer UI DLL (`window-frame.dll`)**: Replacing NSIS standard UI controls with a compiled C++ plugin gives full custom framing, but requires maintaining native C++ build toolchains, PDB/signing assets, and DPI rendering in-repo. Keeping pure NSIS progress pages (`oneClick: false` + `customInstallMode` + `customFinishPage`) achieves visible progress and unattended relaunch with zero native build overhead.
- **Inline SQL migrations directly inside `app.asar` / JS bundle**: Eliminates external `extraResources` reads altogether, similar to the bundled `provider-registry` fallback (PR #25464). However, `drizzle-orm`'s migrator, `databaseUpgradeWorker`, `LegacyBackupManager`, and `restorePromotion` all consume `migrationsFolder` paths via `app.database.migrations`. Waiting with bounded backoff and surfacing actionable diagnostics fixes transient post-update races and incomplete-install visibility across that entire contract without duplicating 52 SQL files into JS chunks.
- **Keep PowerShell-based `CHECK_APP_RUNNING` and increase fixed sleeps**: PowerShell startup takes ~1–1.5 s per invocation and misses single instances under PowerShell 5.1 (`electron-builder#10454`), so fixed sleeps cannot prevent file-lock races or uninstaller failures.

## Acceptance criteria

- AC1 — `build/nsis-installer.nsh` defines `customCheckAppRunning` using Win32 `CreateToolhelp32Snapshot` and `QueryFullProcessImageNameW` scoped to `$INSTDIR\`, enforces 32-bit `NSIS_PTR_SIZE`, waits 22 s during `--updated`, and invokes no PowerShell commands. (verification: unit contract test and Windows installer verification — implementation owner)
- AC2 — Non-portable Windows `AppUpdaterService.quitAndInstall()` calls `autoUpdater.quitAndInstall(false, true)` and arms `updateInstallExitWatchdog` with an 8,000 ms timeout (`20,000 ms` on other platforms), calling `app.exit(0)` on expiry and disarming on updater errors or destroy. (verification: unit — implementation owner)
- AC3 — In `build/nsis-installer.nsh`, `customInstallMode` preserves installed scope on `--updated`, `MUI_PAGE_INSTFILES` renders update progress visibly, and `customFinishPage` auto-launches the app via `StartApp` and quits only when `--updated --force-run` is set. (verification: unit contract test and Windows installer verification — implementation owner)
- AC4 — `customInstall` in `build/nsis-installer.nsh` inspects Start Menu, Desktop, and Taskbar-pinned `.lnk` files via `IShellLinkW` and rewrites only targets ending in `\old-install\${APP_EXECUTABLE_FILENAME}` to `$appExe` with `${APP_ID}` AUMI. (verification: unit contract test and Windows installer verification — implementation owner)
- AC5 — `DbService.migrateDb()` waits through `waitForMigrationResources` for `meta/_journal.json` and referenced `.sql` files to become readable, succeeds on transient recovery, throws `MissingMigrationResourcesError` after retry exhaustion for localized restart/reinstall guidance in `Application.handleFatalServiceError()` without modifying the database, and fails immediately on genuine SQL errors. (verification: unit and integration — implementation owner)
- AC6 — `electron-builder.yml` filters the `migrations/sqlite-drizzle` `extraResources` entry to `*.sql` and `meta/_journal.json`, excluding `*_snapshot.json` while keeping every journaled migration file present. (verification: packaging contract test and `pnpm db:migrations:check` — implementation owner)

## Risks

- Changing `quitAndInstall` from silent (`/S`) to visible progress assumes NSIS `customInstallMode` and `customFinishPage` suppress all interactive prompts when `--updated --force-run` is passed on both per-user and per-machine Windows installations; missed interactive pages would block automatic relaunch and must be verified on Windows CI or a Windows VM before final sign-off.
- Filtering `meta/*_snapshot.json` out of packaged `extraResources` assumes no runtime production code reads Drizzle schema snapshots; `pnpm db:migrations:check` and source inspection confirm only `meta/_journal.json` and `*.sql` are read at runtime.
- Bounded retry backoff in `waitForMigrationResources` adds up to ~5 s before failing when a packaged install is genuinely broken; genuine SQL failures bypass this retry completely once resources are readable.

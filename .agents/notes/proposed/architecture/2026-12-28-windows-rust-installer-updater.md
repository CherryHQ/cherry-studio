# Agent Note: Windows Rust installer and incremental updater

Status: proposed

English | [中文](2026-12-28-windows-rust-installer-updater.zh.md)

## Problem

Windows distribution currently hits three mutually conflicting constraints across existing packaging technologies:

1. **NSIS (`electron-builder` + `electron-updater`)** supports user-chosen installation directories, but blocks custom branded update UI, performs full post-exit 7z extraction and in-place file replacement (often 20–60s under Windows Defender real-time scanning even when blockmap differential download reduces transfer size), and relies on `build/nsis-installer.nsh` downloading and silently installing `vc_redist.*.exe` from `aka.ms`, which fails offline, behind proxies, or without elevation.
2. **MSIX / App Installer** provides block-level OS updates, but forces installation under `WindowsApps`, disallowing custom installation directories and preventing Cherry Studio from owning the installation and update dialog experience.
3. **Windows shell consistency** across upgrades requires Desktop shortcuts, Start Menu entries, Taskbar pinned icons (`RelaunchCommand` + AUMID), System Tray visibility (`TrayService` GUID), launch-on-boot entries, `cherrystudio://` protocol handlers, and `boot-config.json` `app.user_data_path` mappings to remain stable across version replacements.

## Current behavior and evidence

- `electron-builder.yml` builds Windows NSIS (`oneClick: false`, `allowToChangeInstallationDirectory: true`, `differentialPackage: true`) and standalone portable executables.
- `docs/dev/contrib/app-upgrade.md` documents that NSIS blockmap differential downloads reduce transfer volume only and do not eliminate full extraction and file replacement after application exit.
- `build/nsis-installer.nsh` checks `HKLM\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\*`, downloads `vc_redist.*.exe` over `inetc::get`, and runs `/install /quiet /norestart`, aborting installation on download or non-elevated failure.
- `src/main/core/preboot/userDataLocation.ts` keys `app.user_data_path` by `getNormalizedExecutablePath()`, and `src/main/services/TrayService.ts` derives the Windows notification-area GUID from `uuidv5("${getApplicationId()}:${executablePath}", uuidv5.URL)`.
- `src/main/services/AppService.ts`, `src/main/services/protocol/ProtocolService.ts`, and `src/main/core/application/Application.ts` register launch-on-boot, `cherrystudio://`, and `app.relaunch()` against `process.execPath` unless redirected to a stable launcher path.
- `scripts/packaging/win-sign.js` signs Windows PE binaries (`.exe`, `.dll`, `.node`) with Authenticode SHA-256 and supports a content-addressed signed binary cache.

## Bounded context and domain model

The Windows distribution domain lives in `native/win-installer/` as a dedicated Rust Cargo workspace separated into engine, launcher, updater, setup, packager, and UI crates:

- **InstallRoot**: User-selected installation directory (default `%LOCALAPPDATA%\Programs\Cherry Studio`, or any user-selected path such as `D:\Cherry Studio` or `C:\Program Files\Cherry Studio`). Contains stable root binaries (`Cherry Studio.exe` stub launcher, `updater.exe`), `state.json`, `versions/<version>/`, and `staging/<version>/`.
- **LauncherStub (`Cherry Studio.exe`)**: Compact (~450 KB with embedded official `build/icon.ico` resource), zero-UI, statically linked (`+crt-static`) native executable at `<InstallRoot>\Cherry Studio.exe`. It is the single permanent OS-facing identity for shortcuts, Taskbar pins, protocol URLs, login items, and `app.user_data_path`.
- **ReleaseManifest (`manifest.json`)**: Ed25519-signed release descriptor containing `schemaVersion`, `version`, `arch`, `channel`, bundle digest, `launcher`/`updater` ranges, and per-file `{ path, size, sha256, range: [offset, compressedSize] }` entries.
- **IndexedBundle (`.csbundle`)**: Single release archive concatenating independently zstd-compressed file payloads so any subset of changed files can be fetched via coalesced single-range HTTP `Range` requests (compatible with GitHub Releases and GitCode Releases).
- **InstallState (`state.json`)**: Authoritative atomic JSON state recording `activeVersion`, `previousVersion`, `pendingVerification`, and `bootFailures`.
- **UiHost (`installer-ui`)**: Thin Cherry-branded native UI adapter written in pure Rust on stable `longbridge/nsh` (`0.11.1`) + `nsh-shadcn` (`0.1.8`, Win32/Direct2D/DirectWrite, Apache-2.0 / MIT, zero QuickJS/TSX runtime) communicating with `installer-core` strictly through a trait + `HostChannel` boundary.

## Ownership and boundaries

- `native/win-installer/crates/installer-core`: Pure Rust installation, bundle, verification, hardlink staging, atomic state switching, process-lock inspection, elevation, and Windows Shell registration logic. Has zero UI dependencies and runs unit tests on macOS, Linux, and Windows.
- `native/win-installer/crates/installer-ui`: Cherry-branded native UI written in pure Rust on stable `longbridge/nsh` (`0.11.1`) + `nsh-shadcn` (`0.1.8`, Win32 + Direct2D) rendering the one-click/custom setup wizard, progress window, blocking-process prompt, and uninstall confirmation without QuickJS or dynamic full-registry linking.
- `native/win-installer/crates/cherry-launcher`: Minimal Windows stub launcher depending only on `installer-core` (state reading + Win32 process launch + compile-time `CHERRY_WIN_UPDATER_PUBLIC_KEY` / `CHERRY_WIN_STATE_FILE` forwarding + embedded `build/icon.ico`). Never depends on `installer-ui`.
- `native/win-installer/crates/cherry-updater`: Unified multi-mode installer/updater binary (~7–8 MB standalone) combining `installer-core` and `installer-ui`. Serves both as first-time `Cherry-Studio-<ver>-<arch>-setup.exe` (offline mode with appended `.csbundle` trailer or thin online mode when launched without a subcommand) and as `<InstallRoot>\updater.exe` (`stage`, `apply`, `migrate-nsis`, `uninstall`, `gc`).
- `native/win-installer/crates/cherry-packager`: Build-time CLI producing `manifest.json`, `.csbundle`, and offline `setup.exe` (wrapping `cherry-updater.exe` + trailer) from `win-unpacked`, plus PE import verification for runtime DLL hygiene.
- Electron main process (`src/main/`): Consumes `CHERRY_LAUNCHER_EXE` and `CHERRY_INSTALL_DIR` in `userDataLocation.ts`, `pathRegistry.ts`, `AppService.ts`, `ProtocolService.ts`, `WindowManager` (`win.setAppDetails`), `Application.ts`, and `AppUpdaterService.ts`.

## Invariants

- **INV-WININST-01 (Stable OS identity)**: Desktop shortcuts, Start Menu shortcuts, Taskbar `RelaunchCommand`, `cherrystudio://` protocol registration, launch-on-boot entries, Uninstall `DisplayIcon`, `TrayService` GUID derivation, and `boot-config.json` `app.user_data_path` keys MUST all reference `<InstallRoot>\Cherry Studio.exe` (the stub) and AUMID `com.kangfenmao.CherryStudio`, never a versioned subdirectory.
- **INV-WININST-02 (Cryptographic integrity before activation)**: No staged version may be promoted into `versions/<version>/` or written to `state.json` until the manifest passes Ed25519 signature verification and every target file passes SHA-256 verification (with Authenticode `WinVerifyTrust` verification on production PE binaries).
- **INV-WININST-03 (Atomic version switch and crash rollback)**: `state.json` updates use write-temp + fsync + atomic replace. Writable per-user installs store `state.json` at `<InstallRoot>\state.json`; elevated per-machine installs in admin-protected roots (`Program Files`) mirror mutable boot state to a dedicated user-writable `%ProgramData%\Cherry Studio\state\<hash>\state.json` (forwarded to Electron via `CHERRY_WIN_STATE_FILE`) while `<InstallRoot>\versions\` remains admin-only. A newly activated version starts with `pendingVerification = true`; if it exits non-zero within 10s twice before Electron confirms `WhenReady`, `cherry-launcher` automatically rolls back to `previousVersion`.
- **INV-WININST-04 (Zero external VC++ runtime dependency)**: All Rust binaries compile with `+crt-static`. Electron and native addons ship App-local MSVC 14.x runtime DLLs (`vcruntime140.dll`, `vcruntime140_1.dll`, `msvcp140.dll`, `concrt140.dll`) inside `versions/<version>/`; installation never downloads `vc_redist.*.exe`.
- **INV-WININST-05 (Respect user shortcut preferences)**: First-time installation creates Desktop (opt-in/default checked) and Start Menu shortcuts with `System.AppUserModel.ID`. In-place updates MUST NOT recreate a Desktop shortcut the user deleted, and only update existing links if `<InstallRoot>` moved.
- **INV-WININST-06 (Minimal UAC elevation)**: Per-user writable directories install and update without elevation. UAC (`ShellExecuteW("runas")`) is requested only when the target `<InstallRoot>` lacks write permission or per-machine registry scope is selected.

## Lifecycle, failure, and recovery

1. **Background staging (`updater.exe --stage`)**: Runs while Electron is open. Downloads and verifies `manifest.json`, reuses unchanged files from `versions/<active>/` via same-volume NTFS `CreateHardLinkW` (falling back to copy if cross-volume or non-NTFS), downloads only changed file ranges from `.csbundle` via coalesced single-range HTTP `Range` GETs, verifies every SHA-256 digest, and atomically writes `staging/<target>/.ready`. Any network or hash failure cleans up partial temp files and leaves the running installation untouched.
2. **Apply switch (`updater.exe --apply`)**: Shows the custom `nsh` update progress dialog, waits for the Electron PID and process tree to exit (using Windows Restart Manager to display blocking processes with retry/force-close controls if handles remain open), moves `staging/<target>` to `versions/<target>`, updates `state.json` atomically (`pendingVerification = true`), updates Uninstall `DisplayVersion`, and launches `<InstallRoot>\Cherry Studio.exe`.
3. **Post-boot confirmation & GC**: On reaching `WhenReady`, Electron marks `state.json` `pendingVerification = false`. Stale versions older than `previousVersion` are removed asynchronously on subsequent launches so antivirus locks on an old directory never block activation.
4. **Rollback**: Repeated early crashes revert `state.json` to `previousVersion` and relaunch the known-good build without touching user data or SQLite databases.

## Falsifiable assumptions and revisit conditions

- **Assumption 1**: GitHub Releases and GitCode Releases continue to support single-range HTTP `Range: bytes=start-end` requests on `.csbundle` assets. If a mirror drops `Range` support, `bundle.rs` automatically falls back to full `.csbundle` download.
- **Assumption 2**: Stable pure-Rust `nsh-platform-windows` (`0.11.1`, Win32 + Direct2D, `default-features = false`) + `nsh-shadcn` (`0.1.8`, zero `nsh-js`/QuickJS) compiles cleanly with `+crt-static` and `lto = "fat"` on `x86_64-pc-windows-msvc` and `aarch64-pc-windows-msvc`, keeping the single unified `cherry-updater` / thin `setup.exe` UI binary around ~7–8 MB (~360–465 KB for zero-UI `cherry-launcher.exe` with embedded `.ico`). If binary size needs further reduction or Direct2D compatibility regresses on target Windows 10/11 builds, swap `installer-ui` behind the `UiHost` trait without modifying `installer-core` or `cherry-launcher`.
- **Assumption 3**: Keeping the same production Authenticode certificate and `TrayService` GUID across versioned subdirectories preserves Windows Explorer notification-area pinning. Revalidate on real Windows 10 and Windows 11 before retiring NSIS.

## Alternatives considered

- **MSIX / App Installer** (`2026-12-11-windows-msix-distribution.md`): Rejected as the default Windows installer because MSIX prohibits user-selected installation directories and removes control over the update UI. MSIX may remain an optional Microsoft Store / enterprise distribution channel.
- **Continue hardening NSIS**: Rejected because NSIS still requires full post-exit 7z extraction and in-place replacement, lacks modern custom UI without fragile plugins, and carries legacy VC++ runtime installer failure modes.
- **Velopack**: Rejected because its default model pins `%LOCALAPPDATA%` without first-class custom install directories or per-machine UAC workflows.
- **WinUI 3**: Rejected for installer/updater binaries due to Windows App SDK runtime dependency or ~40–60 MB multi-DLL self-contained footprint.
- **WebView2 (`wry`) / `anomalyco/rune`**: Deferred in favor of stable `longbridge/nsh` (`0.11.1`, Apache-2.0) to avoid external WebView2 runtime fallback paths and GPU (`wgpu`) driver surface while retaining native Win32/Direct2D rendering.

## Proposal

1. Introduce the `native/win-installer/` Cargo workspace containing `installer-core`, `installer-ui` (pure-Rust `nsh` `0.11.1` + `nsh-shadcn` `0.1.8`), `cherry-launcher`, unified `cherry-updater` (setup + updater + uninstaller), and `cherry-packager`.
2. Ship offline full installers (unified `cherry-updater.exe` with appended `.csbundle`) and support thin online installers (~7–8 MB standalone UI executable) from the exact same binary.
3. Deliver updates via Ed25519-signed `manifest.json` + Indexed Zstd `.csbundle` assets through the existing `https://releases.cherry-ai.com` channel/region/rollout gateway, with NTFS hardlink background staging and atomic `state.json` switching.
4. Bundle App-local MSVC 14.x DLLs inside each version directory and enforce PE import hygiene in CI so no external VC++ Redistributable download or VC++ 8.0 dependency can block installation.
5. Align Electron main process (`userDataLocation.ts`, `pathRegistry.ts`, `TrayService.ts`, `AppService.ts`, `ProtocolService.ts`, `WindowManager`, `Application.ts`) with `CHERRY_LAUNCHER_EXE` / `CHERRY_INSTALL_DIR` and `win.setAppDetails` so shortcuts, Start Menu, Taskbar pins, System Tray, launch-on-boot, protocol links, and custom `userData` paths stay consistent across updates.

## Compatibility and migration

- Existing NSIS installations remain supported during transition. An in-place migration mode (`updater.exe --migrate-nsis`) converts a flat NSIS directory (`<InstallRoot>\Cherry Studio.exe`) into the versioned stub layout at the **exact same `<InstallRoot>`**, preserving Desktop/Start Menu/Taskbar shortcuts, `boot-config.json` `app.user_data_path`, Tray GUID, and Uninstall registry identity while removing `Uninstall Cherry Studio.exe`.
- Standalone Windows portable builds remain separate and unaffected.
- `2026-12-11-windows-msix-distribution.md` remains an independent optional distribution proposal rather than the default Windows installer path.

## Acceptance criteria

- AC1 — `cherry-packager` builds a signed `manifest.json`, an Indexed Zstd `.csbundle`, and both offline and thin online `cherry-setup.exe` binaries compiled with `+crt-static` and App-local MSVC 14.x DLLs, with zero `vc_redist` download calls and zero unintended legacy CRT imports. (verification: unit and packaged artifact)
- AC2 — Running `cherry-setup.exe` on clean Windows 10 and Windows 11 machines installs into a user-selected custom directory (both non-elevated user path and UAC-elevated `Program Files` path), renders the native `nsh` wizard, creates Desktop and Start Menu shortcuts with `com.kangfenmao.CherryStudio` AUMID, registers `cherrystudio://` and Add/Remove Programs uninstall entries pointing to the stub/updater, and launches Cherry Studio without VC++ Redistributable prompts. (verification: packaged artifact on Windows)
- AC3 — Incremental update from version `N` to `N+1` stages in the background while Cherry Studio runs, hardlinks unchanged files from `versions/<N>/`, downloads only changed ranges with Ed25519 + SHA-256 verification, shows the custom `nsh` update window after exit, completes atomic activation in under 5 seconds on a typical patch release, and automatically rolls back to version `N` if `N+1` crashes twice during startup. (verification: unit and packaged artifact on Windows)
- AC4 — Across an `N -> N+1` update and old-version cleanup, Desktop shortcuts (including respecting user deletion), Start Menu shortcuts, Taskbar pinned icons (`win.setAppDetails` / `RelaunchCommand`), System Tray visibility (`TrayService` GUID), launch-on-boot (`AppService`), `cherrystudio://` deep links (`ProtocolService`), and custom `userData` mappings (`boot-config.json`) remain intact without duplicate icons or broken links. (verification: unit and packaged artifact on Windows)
- AC5 — Running `--migrate-nsis` on an existing NSIS installation with a custom install directory, custom `userData` profile, pinned Taskbar icon, and configured Tray visibility converts the install in place to the Rust launcher/versioned layout without losing data, shortcuts, or shell settings, and clean uninstall removes application files while honoring the user's choice to keep or remove user data. (verification: packaged artifact on Windows)

## Risks

- **SmartScreen and antivirus reputation**: Newly signed native executables (`cherry-setup.exe`, `updater.exe`, `Cherry Studio.exe` stub) can trigger SmartScreen or AV heuristics initially; mitigate by signing every binary with the existing production Authenticode certificate, avoiding UPX/packers, and rolling out via beta/RC channels first.
- **Upstream `nsh` evolution**: `longbridge/nsh` (`0.11.1`) is actively evolving; mitigate by pinning the stable crate version and isolating all `nsh` imports inside `installer-ui`.
- **Cross-volume or FAT32/exFAT install directories**: `CreateHardLinkW` only works within the same NTFS volume; mitigate by keeping `staging/` inside `<InstallRoot>` and falling back transparently to verified file copy when hardlinking returns `ERROR_NOT_SAME_DEVICE` or unsupported filesystem errors.
- **Process lock contention**: Residual MCP servers or agent CLIs may hold handles in old version directories; mitigate by launching new versions from an isolated `versions/<new>/` directory and deferring old-directory GC to subsequent launches.

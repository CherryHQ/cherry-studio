# Agent Note: Tiered PATH layering and managed Windows PowerShell 7 runtime

Status: implemented

English | [中文](2026-12-03-tiered-path-and-managed-powershell.zh.md)

## Problem

Cherry Studio previously assembled child process `PATH` entries through separate prefix (`mergePathPrefixes`), suffix (`mergePathSuffixes`), and ad-hoc tail-append helpers spread across `binaryEnv.ts`, `shellEnv.ts`, and `piShell.ts`. That flat model left two gaps on Windows:

1. No tier existed between the user's own `PATH` entries and `%LOCALAPPDATA%\Microsoft\WindowsApps`. Putting Cherry-managed tools in `override` (`prefixes`) preempted a user-installed `pwsh.exe` or toolchain binary, whereas putting them in `fallback` (`suffixes`) placed them *behind* Microsoft Store stub aliases (`WindowsApps\pwsh.exe`) that launch the Store instead of a working shell.
2. Windows hosts without a real PowerShell 7 installation fell back to legacy `powershell.exe` (PowerShell 5.1 on Windows 10/11, or PowerShell 2.0 on clean Windows 7 SP1), where UTF-8 console handling, `&&`/`||` chaining, stderr exit codes, and modern cmdlets behave inconsistently or fail outright.

This architecture extends [Expose native PowerShell tools on Windows](../../implemented/bug-fix/2026-11-10-pi-windows-powershell.md) without altering its Windows-only tool exposure, environment preservation, or command approval semantics.

## Decision

### 1. Tiered `PATH` layering & Store-alias-safe discovery

`mergeTieredPath(env, tiers)` and `isWindowsAppsPathSegment(segment)` in `src/main/utils/binaryEnv.ts` unify `PATH` merging with strict precedence (deduplicated first-occurrence-wins, case-insensitively on Windows, collapsing multiple `Path`/`PATH` key casings into one canonical key):

1. `override` — prepended first (`MISE_SHIMS_DIR` when Cherry owns the mise environment).
2. User `PATH` entries ahead of `WindowsApps` — preserves user-installed binaries ahead of Cherry-managed ones.
3. `beforeWindowsApps` — inserted on Windows immediately before the first `...\Microsoft\WindowsApps` entry in user `PATH` (or after user `PATH` when no `WindowsApps` entry is present).
4. Remaining user `PATH` entries starting at `WindowsApps`.
5. `fallback` — appended last (`cherry.bin`, bundled MinGit `cmd`).
6. `exclude` — removed across all tiers after canonical normalization.

`shellEnv.ts` (`getShellEnv` / `refreshShellEnv`) and `piShell.ts` (`mergePiShellExecutionEnv`) both build child `PATH` through `mergeTieredPath` while keeping caller-owned `mise` preservation and bundled MinGit tail-fallback precedence intact.

`src/main/utils/windowsPowerShell.ts` exports `findSystemPowerShell7(options?)` and `resolveWindowsPowerShellExecutable(options?)`, which skip `...\Microsoft\WindowsApps` alias directories (without misclassifying custom folders such as `C:\Tools\WindowsApps`) and search `PATH` plus standard `PowerShell\{7,7-preview,6}` directories under `ProgramFiles`, `ProgramW6432`, and `ProgramFiles(x86)`. In addition, `PiRuntimeConnection.ts` supplies `createPiPowerShellOperations()` (from `piShell.ts`) to `pi.createPowerShellToolDefinition` so Pi resolves its PowerShell executable from the effective child `PATH` rather than Electron's host `process.env.PATH`.

### 2. Silent startup download of managed PowerShell 7

`PowerShellRuntimeService` (`@Injectable`, `Phase.WhenReady`, registered in `serviceRegistry.ts`) manages silent background acquisition under `feature.binary.powershell` (`{userData}/Toolchain/powershell`, listed in `NO_ENSURE` in `pathRegistry.ts`):

- Runs silently from `onAllReady()` on supported Windows (`win32`) builds only; skips immediately on non-Windows hosts or when `findSystemPowerShell7()` locates a real non-`WindowsApps` `pwsh.exe`.
- Selects pinned official portable ZIP archives with exact byte-size and SHA-256 verification: PowerShell `7.5.13` (`x64`/`arm64`) for Windows >= 10.0 (target of mainline Electron `45.2.2` builds), and retains `7.2.24` (`x64`) in `resolvePowerShellRuntimePackage` for compatible Windows < 10.0 legacy builds (mainline Electron `45.2.2` requires Windows 10+).
- Builds candidate URLs via `resolvePowerShellDownloadUrls`: user `githubMirror` (`feature.binary.install_settings`, rejecting credential-bearing URLs), optional `chinaMirrorUrl` when `regionService.isInChina()` holds (gating lookup on `chinaMirrorUrl` presence), then the official GitHub Release URL; streams via `electron.net.fetch` with a 30s stall timeout and logs only sanitized source origins on fallback.
- Extracts via `node-stream-zip` into temporary staging under `feature.binary.powershell`, rejects symlinks and zip-slip traversal entries, verifies `pwsh.exe` startup via `execFile`, writes `installed.json`, and atomically commits to version-scoped `<root>/<version>/<arch>/` while moving/restoring any preexisting directory via a backup path if commit rename fails.
- Cleans up old semver directories, stale `.download-*` staging dirs, and stale `.backup-*` dirs on a best-effort basis (tolerating Windows `EPERM`/`EBUSY` file locks), and aborts in-flight transfers in `onStop()`.
- Exposes verified directories via `getManagedPowerShellDirs()` into the `beforeWindowsApps` tier of `shellEnv.ts` and `piShell.ts`, without blocking startup or offline fallback to `powershell.exe`.

## Alternatives considered

- Bundle PowerShell 7 inside the Windows installer (~108–118 MB zipped, ~250 MB unpacked, 300+ DLL/EXE files requiring code signing): rejected for installer bloat, signing latency, and delta-update amplification.
- Place managed `pwsh` in `override` (`prefixes`) or `fallback` (`suffixes`): `override` would shadow user-installed `pwsh`, while `fallback` would lose to `WindowsApps\pwsh.exe` Store stubs.
- Install into an unversioned `current/` directory and overwrite in place: vulnerable to Windows `EPERM` lock failures when background `pwsh.exe` processes keep DLLs mapped.
- Require manual download UI on first use: leaves clean Windows 10/11 (and compatible legacy Windows) machines failing until manually configured; silent startup acquisition keeps zero-config readiness while degrading gracefully until ready.

## Consequences

- Clean supported Windows hosts automatically upgrade from legacy `powershell.exe` to PowerShell 7 in child agent runtimes without inflating installer size or overriding a user's own `pwsh.exe`.
- Main-process binary acquisition adds one `WhenReady` lifecycle service and one registered `NO_ENSURE` toolchain path key; failures stay isolated as non-fatal warnings and never block app startup.
- Updating pinned PowerShell releases in the future only requires updating `POWERSHELL_RUNTIME_MANIFEST` in `src/main/utils/windowsPowerShell.ts`.

## Verification

- AC1 — `pnpm test:main src/main/utils/__tests__/binaryEnv.test.ts src/main/utils/__tests__/binaryEnv.windows.test.ts src/main/utils/__tests__/binaryEnv.macos.test.ts`: verifies `override` → user before `WindowsApps` → `beforeWindowsApps` → `WindowsApps`+ → `fallback` tier order, `Microsoft\WindowsApps` boundary matching (leaving `C:\Tools\WindowsApps` unmatched), `Path`/`PATH` key collapse, case-insensitive deduplication, and `exclude` filtering.
- AC2 — `pnpm test:main src/main/utils/__tests__/shellEnv.test.ts src/main/ai/runtime/pi/piShell.test.ts`: verifies shared tiered `PATH` assembly in `getShellEnv`, `refreshShellEnv`, and `mergePiShellExecutionEnv`, caller-owned `mise` preservation, and bundled MinGit tail-fallback precedence.
- AC3 — `pnpm test:main src/main/utils/__tests__/windowsPowerShell.test.ts`: verifies `findSystemPowerShell7` ignores `Microsoft\WindowsApps` stubs (without skipping custom `C:\Tools\WindowsApps` dirs) and resolves real `pwsh.exe` from `PATH` and `PowerShell\{7,7-preview,6}` roots on Windows only.
- AC4 — `pnpm test:main src/main/utils/__tests__/windowsPowerShell.test.ts src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts`: verifies Windows-only silent `onAllReady` startup, skipping when non-`WindowsApps` `pwsh.exe` exists, and selecting pinned `7.5.13` (`x64`/`arm64`) vs `7.2.24` (`x64` < 10.0) archives.
- AC5 — `pnpm test:main src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts src/main/utils/__tests__/windowsPowerShell.test.ts src/main/core/paths/__tests__/pathRegistry.test.ts src/main/core/application/__tests__/Application.getPath.test.ts`: verifies `githubMirror` (rejecting credential-bearing URLs, logging sanitized origins) and gated `chinaMirrorUrl` fallback order, exact byte-size and SHA-256 checks, zip-slip rejection, `pwsh.exe` probe, backup-preserving repair rename on failure, and atomic commit under `feature.binary.powershell/<version>/<arch>`.
- AC6 — `pnpm test:main src/main/utils/__tests__/shellEnv.test.ts src/main/ai/runtime/pi/piShell.test.ts src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts`: verifies managed PowerShell dirs inject into the `beforeWindowsApps` tier behind user-installed `pwsh.exe`, ahead of Store stubs and `cherry.bin`, and that `createPiPowerShellOperations` + `createPowerShellToolDefinition` select user, managed, Store-bypass, and offline `powershell.exe` executables from effective child `PATH`.
- AC7 — `pnpm test:main src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts`: verifies stale/old-version cleanup succeeds across Windows `EPERM` locks and `onStop` aborts in-flight downloads and cleans staging directories.

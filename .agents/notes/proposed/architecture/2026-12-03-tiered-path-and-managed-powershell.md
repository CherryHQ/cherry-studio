# Agent Note: Tiered PATH layering and managed Windows PowerShell 7 runtime

Status: proposed

English | [中文](2026-12-03-tiered-path-and-managed-powershell.zh.md)

## Problem

Cherry Studio currently merges child process `PATH` entries using separate prefix (`mergePathPrefixes`), suffix (`mergePathSuffixes`), and ad-hoc tail-append helpers spread across `binaryEnv.ts`, `shellEnv.ts`, and `piShell.ts`. That flat model has two gaps on Windows:

1. No intermediate tier exists between the user's own `PATH` entries and `%LOCALAPPDATA%\Microsoft\WindowsApps`. Putting Cherry-managed tools in `override` (`prefixes`) preempts a user-installed `pwsh.exe` or toolchain binary, whereas putting them in `fallback` (`suffixes`) falls *behind* Microsoft Store stub aliases (`WindowsApps\pwsh.exe`) that launch the Store instead of a working shell.
2. Windows systems without a real PowerShell 7 installation fall back to legacy `powershell.exe` (PowerShell 5.1 on Windows 10/11, or PowerShell 2.0 on clean Windows 7 SP1), where UTF-8 console handling, `&&`/`||` chaining, stderr exit codes, and modern cmdlets behave inconsistently or fail outright.

This proposal extends [Expose native PowerShell tools on Windows](../../implemented/bug-fix/2026-11-10-pi-windows-powershell.md) without altering its Windows-only tool exposure, environment preservation, or command approval semantics.

## Proposal

Deliver the architecture across two focused implementation layers stacked on this Spec:

### 1. Tiered `PATH` layering & Store-alias-safe discovery

Replace scattered `PATH` merging with a single pure helper `mergeTieredPath(env, tiers)` in `src/main/utils/binaryEnv.ts` supporting deterministic tier ordering (deduplicated with first occurrence winning, case-insensitively on Windows, collapsing multiple `Path`/`PATH` key casings into one canonical key):

1. `override` — prepended ahead of everything (e.g., Cherry `MISE_SHIMS_DIR` when Cherry owns the mise environment).
2. User `PATH` before `WindowsApps` — preserves all user-configured directories ahead of Store stubs.
3. `beforeWindowsApps` (Windows only; behaves as tail before `fallback` on POSIX) — inserted immediately before the first `...\Microsoft\WindowsApps` segment in user `PATH` (or after `override` + user `PATH` if no `WindowsApps` entry is present). Because deduplication keeps first occurrence, user-installed binaries ahead of `WindowsApps` still win, while Cherry-managed binaries here still beat Store stubs.
4. Remaining user `PATH` entries starting from `WindowsApps`.
5. `fallback` — appended last (`cherry.bin`, bundled MinGit `cmd` directory).
6. `exclude` — removed across all tiers after canonical normalization.

Both `shellEnv.ts` (`getShellEnv` / `refreshShellEnv`) and `piShell.ts` (`mergePiShellExecutionEnv`) must delegate `PATH` assembly to this shared tiered primitive while keeping existing caller-owned `mise` preservation intact.

Alongside `mergeTieredPath`, `src/main/utils/windowsPowerShell.ts` provides `findSystemPowerShell7(options?)` and `resolveWindowsPowerShellExecutable(options?)` to locate real `pwsh.exe` binaries on Windows while explicitly skipping `...\Microsoft\WindowsApps` alias directories and probing standard `PowerShell\{7,7-preview,6}` install roots under `ProgramFiles`, `ProgramW6432`, and `ProgramFiles(x86)`. In addition, `PiRuntimeConnection.ts` supplies `createPiPowerShellOperations()` (backed by `resolveWindowsPowerShellExecutable`) to `pi.createPowerShellToolDefinition` so Pi selects its PowerShell executable from the effective child `PATH` rather than Electron's host `process.env.PATH`.

### 2. Silent startup download of managed PowerShell 7

Add `PowerShellRuntimeService` (`@Injectable`, `Phase.WhenReady`) in `src/main/services/binaryManager/`, registered in `serviceRegistry.ts`, storing installations under registered path key `feature.binary.powershell` (`{userData}/Toolchain/powershell`, added to `NO_ENSURE`):

- Runs silently in the background from `onAllReady()` on supported Windows (`win32`) builds only; no-ops on macOS/Linux.
- Skips downloading when `findSystemPowerShell7()` already finds a non-`WindowsApps` `pwsh.exe` on the machine.
- Selects pinned official portable ZIP archives with exact byte-size and SHA-256 verification:
  - Windows >= 10.0 (`x64` / `arm64`): PowerShell `7.5.13` (target of mainline Electron `45.2.2` builds)
  - Windows < 10.0 (`x64`): PowerShell `7.2.24` (retained in `resolvePowerShellRuntimePackage` so compatible pre-Windows 10 legacy builds reuse the same manifest/selector; mainline Electron `45.2.2` requires Windows 10+)
- Download sources prefer user-configured `githubMirror` (from `feature.binary.install_settings`, rejecting credential-bearing URLs) and optional `chinaMirrorUrl` when in China (skipping geolocation lookup when absent) before falling back to the official GitHub Release URL, streaming via `electron.net.fetch` with stall timeout (`30s`).
- Extracts into a temporary staging directory under `feature.binary.powershell`, rejects any zip-slip or traversal entry paths, probes `pwsh.exe` execution, writes `installed.json`, and atomically commits to version-scoped `<root>/<version>/<arch>/` while preserving/restoring any preexisting install directory if the commit rename fails.
- Cleans up old semver directories and stale `.download-*` directories on a best-effort basis, ignoring Windows `EPERM`/`EBUSY` locks so background downloads never fail due to an active child shell.
- Exposes verified directories via `getManagedPowerShellDirs()` directly into the `beforeWindowsApps` tier of `shellEnv.ts` and `piShell.ts` so Pi (via `createPiPowerShellOperations`) and child CLIs automatically adopt managed `pwsh.exe` when ready without blocking startup or offline execution.

## Alternatives considered

- Bundle PowerShell 7 inside the Windows installer (~108–118 MB zipped, ~250 MB unpacked, 300+ DLL/EXE files requiring code-signing rules): rejected due to installer bloat, slow portable extraction, signing latency, and delta-update amplification.
- Put managed `pwsh` in `override` (`prefixes`) or `fallback` (`suffixes`): `override` would shadow a user's own newer `pwsh`, while `fallback` would lose to `WindowsApps\pwsh.exe` Store aliases.
- Install into a single unversioned `current/` directory and overwrite in place: prone to Windows `EPERM` update failures when background `pwsh.exe` processes hold open DLL handles.
- Require on-demand interactive download UI first: delays readiness for agent sessions on clean Windows 10/11 (and compatible legacy Windows) machines; silent background acquisition preserves zero-config startup while degrading gracefully to existing shells until ready.

## Acceptance criteria

- AC1 — `mergeTieredPath` orders segments as `override`, user entries before `WindowsApps`, `beforeWindowsApps`, remaining user entries from `WindowsApps`, and `fallback`, collapses Windows PATH key casings into one canonical key, deduplicates case-insensitively on Windows, and applies `exclude` filters, with `isWindowsAppsPathSegment` matching only the `Microsoft\WindowsApps` boundary (verification: unit; owner: binaryEnv)
- AC2 — `getShellEnv`, `refreshShellEnv`, and `mergePiShellExecutionEnv` construct child `PATH` through the shared tiered primitive without overriding a caller-owned `mise` environment or breaking bundled MinGit tail-fallback precedence (verification: unit; owner: shellEnv and piShell)
- AC3 — `findSystemPowerShell7` ignores `Microsoft\WindowsApps` alias directories (without misclassifying custom directories such as `C:\Tools\WindowsApps`) and resolves real `pwsh.exe` executables from user `PATH` and standard `PowerShell\{7,7-preview,6}` installation roots on Windows only (verification: unit; owner: windowsPowerShell)
- AC4 — `PowerShellRuntimeService` starts silently on `Phase.WhenReady` `onAllReady` on supported Windows hosts only, skips downloading when `findSystemPowerShell7` detects a real `pwsh.exe`, and selects pinned archives (`7.5.13` for Windows >= 10 `x64`/`arm64` in mainline Electron `45.2.2` builds, `7.2.24` retained in the selector for compatible pre-Windows 10 `x64` builds) (verification: unit; owner: PowerShellRuntimeService)
- AC5 — Managed PowerShell acquisition tries validated `githubMirror` (rejecting credential-bearing URLs) and optional `chinaMirrorUrl` (gating `regionService` lookup on mirror presence) before the official GitHub URL, verifies exact byte length and SHA-256 checksum before extraction, rejects zip-slip entry paths, verifies `pwsh.exe` startup, preserves preexisting installs across failed commit renames, and commits atomically under `feature.binary.powershell/<version>/<arch>` (verification: unit; owner: PowerShellRuntimeService)
- AC6 — Verified managed PowerShell directories enter the `beforeWindowsApps` tier in `shellEnv` and `piShell`, and Pi's `powershell` tool resolves its executable against the effective child `PATH` via `createPiPowerShellOperations` so user-installed `pwsh.exe` wins ahead of `WindowsApps`, managed `pwsh.exe` is actually launched ahead of Store stubs and legacy `powershell.exe`, and absent or offline installs fall back cleanly to `powershell.exe` without blocking execution (verification: unit; owner: shellEnv, piShell, and PiRuntimeConnection)
- AC7 — Version-scoped cleanup removes old versions best-effort without failing install or startup on Windows `EPERM`/`EBUSY` file locks, and `onStop` aborts any in-flight download and cleans staging directories (verification: unit; owner: PowerShellRuntimeService)

## Risks

- GitHub Release downloads without a populated `chinaMirrorUrl` or user `githubMirror` may be throttled in mainland China; silent background execution with mirror fallback hooks prevents startup impact and allows adding a first-party mirror URL cleanly later.
- Silent download consumes ~108–118 MB once per version when `pwsh.exe` is absent on Windows; pinning stable versions (`7.5.13` / `7.2.24`) and caching via `installed.json` prevents repeated transfers.
- Real Windows installer/NSIS environments and Store `WindowsApps` junctions cannot be executed directly on a macOS host runner; real Windows CI verification remains complementary to host-mocked unit tests.

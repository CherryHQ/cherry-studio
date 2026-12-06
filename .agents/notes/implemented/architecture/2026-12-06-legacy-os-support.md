# Agent Note: Dedicated legacy OS builds and runtime degradation for Windows 7 and macOS 12

Status: implemented

English | [中文](2026-12-06-legacy-os-support.zh.md)

## Problem

Mainline Electron builds (`45.x`) require Windows 10+ and macOS 12+, while upstream Node native addons, bundled CLI tools (`rg`, MinGit, `pwsh`), and main-process shell assumptions increasingly target Windows 8/10+ APIs (`bcryptprimitives.dll`, `Get-CimInstance`, PowerShell `ConvertTo-Json`) or macOS 13/14+ deployment targets. Dropping legacy support silently breaks startup or updater discovery, whereas downgrading the mainline installer for legacy hosts hurts security, binary performance, and bundle size for modern users.

## Decision

Keep mainline builds (`win32`, `darwin`) untouched on Electron `45.2.2` and isolate Windows 7 SP1 (`x64`) and macOS 12 (`x64`, `arm64`) behind dedicated Electron packaging targets, declarative native overrides, sidecar update channels, and runtime capability degradation:

1. **OS detection and runtime capability gating**:
   - `src/main/core/platform.ts` (`isWindowsLegacy`) and `src/main/core/osCapabilities.ts` (`getOsCapabilities`, `assertCapability`) classify Windows `< 10.0` (while guarding against Windows 10/11 compatibility-mode spoofing via major/minor version checks) and macOS `< 13.0`, gating incompatible subsystems (such as Win7 PowerShell `Get-CimInstance` vs `Get-WmiObject` selection, skipping `systeminformation.networkInterfaces()` on legacy Windows in `src/main/features/apiGateway/remoteAddresses.ts`, and disabling local ORT embedding/OCR below `minimumMacOS: '14.0'` in `src/main/ai/localModel/catalog/catalog.ts`).
   - Main-process PowerShell callers avoid PowerShell 2.0 incompatibilities (`ConvertTo-Json`) in `src/main/services/OvmsManager.ts` via `ForEach-Object` plain-text formatting, while `PowerShellRuntimeService` and `windowsPowerShell.ts` (implemented in [Tiered PATH layering and managed Windows PowerShell 7 runtime](2026-12-03-tiered-path-and-managed-powershell.md)) select pinned PowerShell `7.2.24` (`win32 < 10.0`) on legacy Windows.
   - Auto-updater channel resolution routes legacy Windows/macOS builds to sidecar manifests (`-win7`, `-mac12-x64`, `-mac12-arm64`) instead of mainline manifests so legacy installs stay on legacy binaries.

2. **Declarative native overrides & packaging configs**:
   - Dedicated `electron-builder.win7.config.cjs` (Electron `44.11.6` from `electron-legacy`, `BCJ` 7z filter on Windows 7) and `electron-builder.mac12.config.cjs` (`minimumSystemVersion: 12.0`) produce `-win7` and `-mac12` artifacts.
   - `scripts/packaging/legacy-overrides.json`, `scripts/packaging/legacy-overrides.js`, and `scripts/packaging/before-pack.js` (`prepareLegacyNativeAddons`) declaratively replace incompatible prebuilts (`win7-x64` native deps, `mac12-x64` `sqlite-vec-darwin-x64@0.1.6`), compile `sqlite-vec` `0.1.6` amalgamation (`-mmacosx-version-min=12.0 -DSQLITE_VEC_ENABLE_NEON`) for `mac12-arm64` with package-`exports`-safe resolution, strip unavailable optional SDK binaries, and back up/restore `node_modules` in `afterPack` `finally` and CI `if: always()` cleanup so shared runners stay clean.
   - `scripts/packaging/verify-legacy-abi.js` inspects shipped PE headers/imports (rejecting Windows 8+ DLLs/APIs and unpatched Go binaries) and Mach-O `minos` metadata.
   - `scripts/download-binaries.js` (`resolveToolsForTarget`) selects Windows 7-compatible `rg` and MinGit overrides during legacy tool preparation.

3. **Non-blocking release workflow integration**:
   - `.github/workflows/release.yml`, `.github/workflows/release-legacy-target.yml`, `scripts/release/legacy-artifacts.js`, and `scripts/release/release-cos.py` build legacy targets in parallel with `fail-fast: false` and publish available legacy installers/sidecar YAML files after `finalize-build` without blocking mainline releases on partial legacy failures.

## Alternatives considered

- **Maintain separate legacy branches or forks**: rejected due to continuous cherry-pick drift across IPC, database, and UI changes.
- **Downgrade mainline dependencies (`sharp`, `@napi-rs/canvas`, `electron-legacy`) globally**: rejected because mainline Windows 10/11 and macOS 13+ users would lose modern Electron/Chromium security updates, WebGPU/native performance, and upstream bug fixes.
- **Check in precompiled `.dylib`/`.node` binaries into Git**: rejected for repository bloat and supply-chain auditability; pinning verified npm tarballs or SHA-256-checked source amalgamations compiled with Xcode `clang` keeps overrides reproducible.

## Consequences

- Mainline installer size, dependency versions, and release critical paths remain unchanged.
- Shared self-hosted Windows signing runners rely on `backupAddonBeforeReplace` / `restoreLegacyNativeAddons` (and healing at the start of modern `prepareLegacyNativeAddons` runs) to revert legacy `node_modules` mutations cleanly.
- Future native dependency upgrades that raise minimum OS ABI requirements or fail `verify-legacy-abi.js` can be addressed declaratively in `scripts/packaging/legacy-overrides.json` without modifying packaging hooks or mainline builds.

## Verification

- AC1 — `pnpm test:scripts scripts/__tests__/legacy-overrides.test.ts scripts/__tests__/before-pack.test.ts scripts/__tests__/verify-legacy-abi.test.ts scripts/__tests__/legacy-release.test.ts scripts/__tests__/download-binaries.test.ts scripts/__tests__/release-workflow.test.ts`: validates declarative override schemas, `mac12-arm64` amalgamation compile + `exports` resolution, `node_modules` backup/restore and `afterPack` cleanup, PE/Mach-O ABI verification, Win7 tool manifest overrides, and non-blocking legacy release/sidecar manifest selection.
- AC2 — `python3 scripts/__tests__/release-cos.test.py`: verifies legacy COS upload and sidecar inventory assembly.
- AC3 — `pnpm test:main src/main/services/__tests__/OvmsManager.test.ts src/main/features/apiGateway/__tests__/remoteAddresses.test.ts src/main/core/__tests__/osCapabilities.test.ts src/main/ai/runtime/piDurable/piShell.test.ts`: validates OS capability detection, `OvmsManager` PS 2.0-safe querying, `remoteAddresses` legacy Windows skip, and Windows POSIX shell discovery.
- AC4 — `pnpm docs:check`, `pnpm exec oxlint --deny-warnings`, and `pnpm typecheck:node`: validate documentation governance, lint cleanliness, and main-process TypeScript types.

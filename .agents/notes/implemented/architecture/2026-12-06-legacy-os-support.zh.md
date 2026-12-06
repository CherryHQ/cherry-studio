# Agent Note: 面向 Windows 7 与 macOS 12 的独立旧系统构建及运行时降级方案

Status: implemented

[English](2026-12-06-legacy-os-support.md) | 中文

## Problem

主线 Electron 构建（`45.x`）已要求 Windows 10+ 和 macOS 12+，且上游 Node 原生插件、内置 CLI 工具（`rg`、MinGit、`pwsh`）与主进程脚本假设也越来越依赖 Windows 8/10+ API（`bcryptprimitives.dll`、`Get-CimInstance`、PowerShell `ConvertTo-Json`）或 macOS 13/14+ 部署目标。直接放弃旧系统会导致启动或更新检查静默崩溃；而为旧系统全局降级主线安装包又会损害现代用户系统的安全性、原生性能与安装包体积。

## Decision

保持主线构建（`win32`、`darwin`）继续基于 Electron `45.2.2`，通过独立的 Electron 打包目标、声明式原生依赖覆盖、旁路（sidecar）更新通道以及运行时能力降级来隔离支持 Windows 7 SP1（`x64`）与 macOS 12（`x64`、`arm64`）：

1. **系统检测与运行时能力门控**：
   - `src/main/core/platform.ts`（`isWindowsLegacy`）和 `src/main/core/osCapabilities.ts`（`getOsCapabilities`、`assertCapability`）负责识别 Windows `< 10.0`（同时防范 Windows 10/11 兼容模式伪装版本号）和 macOS `< 13.0`，并对不兼容子系统进行门控（如在 Win7 下选择 `Get-WmiObject` 而非 `Get-CimInstance`、在 `src/main/features/apiGateway/remoteAddresses.ts` 中对旧版 Windows 跳过 `systeminformation.networkInterfaces()` 调用，以及在 `src/main/ai/localModel/catalog/catalog.ts` 中依据 `minimumMacOS: '14.0'` 禁用不兼容的本地 ORT 模型能力）。
   - 主进程 PowerShell 调用在 `src/main/services/OvmsManager.ts` 中改用 `ForEach-Object` 纯文本输出，消除 PowerShell 2.0 缺少 `ConvertTo-Json` 的问题；同时由 `PowerShellRuntimeService` 与 `windowsPowerShell.ts`（见[分层 PATH 管理与托管 Windows PowerShell 7 运行时](2026-12-03-tiered-path-and-managed-powershell.md)）在旧版 Windows 上自动选择固定版本的 PowerShell `7.2.24`（`win32 < 10.0`）。
   - 自动更新通道将旧版 Windows/macOS 构建路由到独立旁路清单（`-win7`、`-mac12-x64`、`-mac12-arm64`），确保旧系统不会错误更新到仅支持新系统的主线包。

2. **声明式原生插件覆盖与打包配置**：
   - 独立的 `electron-builder.win7.config.cjs`（使用来自 `electron-legacy` 的 Electron `44.11.6`，并在 Windows 7 上启用 `BCJ` 7z 过滤器）与 `electron-builder.mac12.config.cjs`（`minimumSystemVersion: 12.0`）产出 `-win7` 与 `-mac12` 安装包。
   - `scripts/packaging/legacy-overrides.json`、`scripts/packaging/legacy-overrides.js` 与 `scripts/packaging/before-pack.js`（`prepareLegacyNativeAddons`）声明式替换不兼容预编译二进制（`win7-x64` 原生依赖、`mac12-x64` 的 `sqlite-vec-darwin-x64@0.1.6`），在 `mac12-arm64` 上基于 SHA-256 校验的 `sqlite-vec` `0.1.6` 源码合并包现场编译生成 `vec0.dylib`（`-mmacosx-version-min=12.0 -DSQLITE_VEC_ENABLE_NEON`，并兼容仅导出二进制的 `exports` 包解析），裁剪不可用的可选 SDK 二进制，并通过 `afterPack` `finally` 与 CI `if: always()` 自动备份和恢复 `node_modules`，防止污染共享自托管 Runner。
   - `scripts/packaging/verify-legacy-abi.js` 检查产物的 PE 导入表（拦截 Windows 8+ DLL/API 与未打补丁的 Go 二进制）以及 Mach-O `minos` 元数据。
   - `scripts/download-binaries.js`（`resolveToolsForTarget`）在准备旧系统捆绑工具时选择兼容 Windows 7 的 `rg` 与 MinGit。

3. **非阻塞发布工作流集成**：
   - `.github/workflows/release.yml`、`.github/workflows/release-legacy-target.yml`、`scripts/release/legacy-artifacts.js` 与 `scripts/release/release-cos.py` 以 `fail-fast: false` 并行构建旧系统目标，并在 `finalize-build` 完成后上传已成功构建的旧系统安装包及重写的旁路更新清单，避免局部旧系统构建失败阻塞主线版本发布。

## Alternatives considered

- **单独维护长期分支或 Fork**：会在 IPC、数据库及 UI 演进中产生持续的 cherry-pick 漂移，维护成本过高。
- **全局降级主线依赖（`sharp`、`@napi-rs/canvas`、`electron-legacy`）**：会使占绝大多数的 Windows 10/11 与 macOS 13+ 用户失去现代 Electron/Chromium 安全更新、原生性能与上游修复。
- **将预编译的 `.dylib` / `.node` 二进制直接提交到 Git**：会导致仓库膨胀并削弱供应链可审计性；采用锁定 SHA-256 的 npm 压缩包或源码合并包并在构建期由 Xcode `clang` 编译可保持完全可复现。

## Consequences

- 主线安装包体积、依赖版本与发布关键路径保持不变。
- 共享自托管 Windows 签名机依赖 `backupAddonBeforeReplace` / `restoreLegacyNativeAddons`（并在现代构建开始前的 `prepareLegacyNativeAddons` 阶段自动自愈还原）来清理旧系统覆盖留下的 `node_modules` 改动。
- 后续若升级的原生依赖提高了最低系统 ABI 要求或在 `verify-legacy-abi.js` 中报错，只需声明式更新 `scripts/packaging/legacy-overrides.json`，无需改动打包钩子或影响主线构建。

## Verification

- AC1 — `pnpm test:scripts scripts/__tests__/legacy-overrides.test.ts scripts/__tests__/before-pack.test.ts scripts/__tests__/verify-legacy-abi.test.ts scripts/__tests__/legacy-release.test.ts scripts/__tests__/download-binaries.test.ts scripts/__tests__/release-workflow.test.ts`：验证声明式覆盖校验、`mac12-arm64` 源码合并编译与 `exports` 兼容解析、`node_modules` 备份恢复与 `afterPack` 异常清理、PE/Mach-O ABI 检查、Win7 工具清单覆盖以及非阻塞旁路清单生成。
- AC2 — `python3 scripts/__tests__/release-cos.test.py`：验证旧系统 COS 上传与旁路清单组装逻辑。
- AC3 — `pnpm test:main src/main/services/__tests__/OvmsManager.test.ts src/main/features/apiGateway/__tests__/remoteAddresses.test.ts src/main/core/__tests__/osCapabilities.test.ts src/main/ai/runtime/piDurable/piShell.test.ts`：验证系统能力识别、`OvmsManager` 对 PowerShell 2.0 的兼容性、`remoteAddresses` 对旧版 Windows 的跳过保护以及 Windows POSIX Shell 查找。
- AC4 — `pnpm docs:check`、`pnpm exec oxlint --deny-warnings` 与 `pnpm typecheck:node`：验证文档配对规范、Lint 零告警以及主进程 TypeScript 类型检查。

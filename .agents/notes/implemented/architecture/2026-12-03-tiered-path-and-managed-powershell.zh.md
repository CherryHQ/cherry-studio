# Agent Note: 多级 PATH 分层与 Windows 托管 PowerShell 7 运行时

Status: implemented

[English](2026-12-03-tiered-path-and-managed-powershell.md) | 中文

## 问题

Cherry Studio 此前通过分散在 `binaryEnv.ts`、`shellEnv.ts` 和 `piShell.ts` 中的前缀拼接（`mergePathPrefixes`）、后缀追加（`mergePathSuffixes`）以及独立尾部追加逻辑构造子进程 `PATH`。这种扁平模型在 Windows 上存在两个缺陷：

1. 用户自配置 `PATH` 与 `%LOCALAPPDATA%\Microsoft\WindowsApps` 之间缺少独立层级。把 Cherry 托管工具放进 `override`（前缀）会抢占用户自己安装的 `pwsh.exe` 或工具链；放到 `fallback`（后缀）则会排在 Microsoft Store 占位别名（`WindowsApps\pwsh.exe`）*之后*，导致拉起应用商店弹窗而非可用 Shell。
2. 未安装真实 PowerShell 7 的 Windows 设备只能回退到旧版 `powershell.exe`（Windows 10/11 为 5.1，干净的 Windows 7 SP1 仅为 2.0），在 UTF-8 输出编码、`&&`/`||` 链式执行、stderr 退出码和现代 cmdlet 上表现不一致或直接报错。

本架构延续[在 Windows 上暴露原生 PowerShell 工具](../../implemented/bug-fix/2026-11-10-pi-windows-powershell.md)，不改变其仅限 Windows 暴露工具、环境变量保留以及命令审批语义。

## 决策

### 1. 多级 `PATH` 分层与绕过 Store 别名的系统探测

`src/main/utils/binaryEnv.ts` 提供统一纯函数 `mergeTieredPath(env, tiers)` 与 `isWindowsAppsPathSegment(segment)`，按严格优先级构造子进程 `PATH`（按首次出现去重、Windows 下大小写不敏感，并将多种 `Path`/`PATH` 键折叠为单一规范键）：

1. `override` —— 最前优先级（Cherry 接管 mise 环境时的 `MISE_SHIMS_DIR`）。
2. `WindowsApps` 之前的用户 `PATH` —— 保留用户提前安装的二进制，避免被 Cherry 托管版本覆盖。
3. `beforeWindowsApps` —— Windows 上精确插入用户 `PATH` 中首个 `...\Microsoft\WindowsApps` 之前（无 `WindowsApps` 时位于用户 `PATH` 之后）。
4. 从 `WindowsApps` 开始的剩余用户 `PATH`。
5. `fallback` —— 严格尾置（`cherry.bin`、内置 MinGit `cmd` 目录）。
6. `exclude` —— 规范化后从所有层级剔除。

`shellEnv.ts`（`getShellEnv` / `refreshShellEnv`）与 `piShell.ts`（`mergePiShellExecutionEnv`）统一改为通过 `mergeTieredPath` 生成子进程 `PATH`，同时保留调用方自管 `mise` 环境和内置 MinGit 的尾部回退优先级。

`src/main/utils/windowsPowerShell.ts` 提供 `findSystemPowerShell7(options?)` 与 `resolveWindowsPowerShellExecutable(options?)`，仅显式跳过 `...\Microsoft\WindowsApps` 占位目录（不误伤 `C:\Tools\WindowsApps` 等普通目录），并从用户 `PATH` 与 `ProgramFiles`、`ProgramW6432`、`ProgramFiles(x86)` 下的 `PowerShell\{7,7-preview,6}` 目录查找真实 `pwsh.exe`。同时 `PiRuntimeConnection.ts` 为 `pi.createPowerShellToolDefinition` 传入 `createPiPowerShellOperations()`（来自 `piShell.ts`），使 Pi 从有效子进程 `PATH` 而非宿主 `process.env.PATH` 解析可执行文件。

### 2. 启动静默后台下载托管 PowerShell 7

在 `src/main/services/binaryManager/` 新增 `PowerShellRuntimeService`（`@Injectable`、`Phase.WhenReady`，注册于 `serviceRegistry.ts`），安装目录绑定 `pathRegistry.ts` 中的 `feature.binary.powershell`（`{userData}/Toolchain/powershell`，并列入 `NO_ENSURE`）：

- 仅在受支持的 Windows（`win32`）构建的 `onAllReady()` 后台静默运行；非 Windows 平台或 `findSystemPowerShell7()` 已找到非 `WindowsApps` 的真实 `pwsh.exe` 时直接跳过。
- 按固定官方便携 ZIP 清单校验精确字节数与 SHA-256：Windows >= 10.0（`x64`/`arm64`）使用 PowerShell `7.5.13`（主流 Electron `45.2.2` 构建目标），并在 `resolvePowerShellRuntimePackage` 中为兼容旧版 Windows < 10.0（`x64`）构建保留 `7.2.24`（主流 Electron `45.2.2` 需 Windows 10 及以上系统）。
- 通过 `resolvePowerShellDownloadUrls` 按顺序拼接候选源：用户配置的 `githubMirror`（`feature.binary.install_settings`，拒绝包含凭据 userinfo 的 URL）、可选 `chinaMirrorUrl`（仅在存在 `chinaMirrorUrl` 时查询 `regionService.isInChina()`），最后回退官方 GitHub Release 地址；经 `electron.net.fetch` 流式下载，带 30 秒卡死超时，并在回退警告中仅记录脱敏后的来源域名。
- 通过 `node-stream-zip` 在 `feature.binary.powershell` 下的临时目录校验解压，拒绝符号链接和 zip-slip 越界条目，经 `execFile` 探针验证 `pwsh.exe` 可运行并写入 `installed.json`，原子 rename 提交至 `<root>/<version>/<arch>/`；若提交 rename 失败则通过备份重命名机制保留/恢复既有目录。
- 尽最大努力清理旧版本目录、残留 `.download-*` 临时目录及残留 `.backup-*` 目录，忽略 Windows `EPERM`/`EBUSY` 文件锁；`onStop()` 中止进行中的下载并清理临时目录。
- 通过 `getManagedPowerShellDirs()` 自动注入 `shellEnv.ts` 与 `piShell.ts` 的 `beforeWindowsApps` 层，未安装或离线时不阻塞启动与默认 `powershell.exe` 回退。

## 考虑过的替代方案

- 将 PowerShell 7 直接打进 Windows 安装包（压缩约 108–118 MB、解压约 250 MB、含 300+ 个待签名 DLL/EXE）：因安装包体积膨胀、签名耗时与增量更新放大而放弃。
- 将托管 `pwsh` 放入 `override` 或 `fallback`：`override` 会抢占用户自装版本，`fallback` 会被 `WindowsApps\pwsh.exe` 占位别名拦截。
- 原地覆盖单个固定 `current/` 目录：后台残留 `pwsh.exe` 进程锁住 DLL 时极易触发 Windows `EPERM` 更新失败。
- 必须由用户手动点选下载：干净 Win10/Win11（及兼容旧版 Windows）环境首次运行 Agent 会话即报错；静默启动下载兼顾开箱即用与未就绪时的平滑回退。

## 影响

- 无系统 `pwsh.exe` 的受支持 Windows 设备在子进程智能体运行时可自动升级使用 PowerShell 7，同时不增加安装包体积且不覆盖用户自装版本。
- 主进程新增一个 `WhenReady` 生命周期服务和一条 `NO_ENSURE` 工具链路径键；下载或校验异常仅记为非致命日志，不阻塞应用启动。
- 后续升级内置 PowerShell 版本只需更新 `src/main/utils/windowsPowerShell.ts` 中的 `POWERSHELL_RUNTIME_MANIFEST`。

## 验证

- AC1 — `pnpm test:main src/main/utils/__tests__/binaryEnv.test.ts src/main/utils/__tests__/binaryEnv.windows.test.ts src/main/utils/__tests__/binaryEnv.macos.test.ts`: 覆盖 `override` → `WindowsApps` 前用户路径 → `beforeWindowsApps` → `WindowsApps` 及之后用户路径 → `fallback` 顺序、`Microsoft\WindowsApps` 边界匹配（排除 `C:\Tools\WindowsApps`）、`Path`/`PATH` 键折叠、大小写不敏感去重和 `exclude` 过滤。
- AC2 — `pnpm test:main src/main/utils/__tests__/shellEnv.test.ts src/main/ai/runtime/pi/piShell.test.ts`: 覆盖 `getShellEnv`、`refreshShellEnv` 与 `mergePiShellExecutionEnv` 对共享分层 `PATH` 原语的接入、调用方自管 `mise` 保留及内置 MinGit 尾部回退优先级。
- AC3 — `pnpm test:main src/main/utils/__tests__/windowsPowerShell.test.ts`: 覆盖 `findSystemPowerShell7` 仅在 Windows 运行、跳过 `Microsoft\WindowsApps` 占位目录而不误伤 `C:\Tools\WindowsApps`，并从 `PATH` 与 `PowerShell\{7,7-preview,6}` 根目录解析真实 `pwsh.exe`。
- AC4 — `pnpm test:main src/main/utils/__tests__/windowsPowerShell.test.ts src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts`: 覆盖仅 Windows `onAllReady` 静默启动、检测到非 `WindowsApps` `pwsh.exe` 时跳过下载，以及按系统版本选择 `7.5.13`（`x64`/`arm64`）或 `7.2.24`（`x64` < 10.0）。
- AC5 — `pnpm test:main src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts src/main/utils/__tests__/windowsPowerShell.test.ts src/main/core/paths/__tests__/pathRegistry.test.ts src/main/core/application/__tests__/Application.getPath.test.ts`: 覆盖经校验的 `githubMirror`（拒绝含凭据 URL 并脱敏日志来源）与按需触发的 `chinaMirrorUrl` 回退、精确字节数和 SHA-256 校验、zip-slip 拒绝、`pwsh.exe` 探针验证、提交 rename 失败时恢复既有目录及原子提交至 `feature.binary.powershell/<version>/<arch>`。
- AC6 — `pnpm test:main src/main/utils/__tests__/shellEnv.test.ts src/main/ai/runtime/pi/piShell.test.ts src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts`: 覆盖托管 PowerShell 目录进入 `beforeWindowsApps` 层、位于用户 `pwsh.exe` 之后且在商店别名与 `cherry.bin` 之前，并验证 `createPiPowerShellOperations` 与 `createPowerShellToolDefinition` 依据有效子进程 `PATH` 正确选取用户自装、托管、`ProgramFiles` 及离线 `powershell.exe`。
- AC7 — `pnpm test:main src/main/services/binaryManager/__tests__/PowerShellRuntimeService.test.ts`: 覆盖旧版本清理遇到 Windows `EPERM` 文件锁时不失败，以及 `onStop` 中止进行中的下载并清理临时目录。

# Agent Note: 多级 PATH 分层与 Windows 托管 PowerShell 7 运行时

Status: proposed

[English](2026-12-03-tiered-path-and-managed-powershell.md) | 中文

## 问题

Cherry Studio 目前通过分散在 `binaryEnv.ts`、`shellEnv.ts` 和 `piShell.ts` 中的前缀拼接（`mergePathPrefixes`）、后缀追加（`mergePathSuffixes`）以及独立尾部追加逻辑构造子进程 `PATH`。这种扁平模型在 Windows 上存在两个缺陷：

1. 用户自配置 `PATH` 与 `%LOCALAPPDATA%\Microsoft\WindowsApps` 之间缺少独立层级。把 Cherry 托管工具放进 `override`（前缀）会抢占用户自己安装的 `pwsh.exe` 或工具链；放到 `fallback`（后缀）则会排在 Microsoft Store 占位别名（`WindowsApps\pwsh.exe`）*之后*，导致拉起应用商店弹窗而非可用 Shell。
2. 未安装真实 PowerShell 7 的 Windows 设备只能回退到旧版 `powershell.exe`（Windows 10/11 为 5.1，干净的 Windows 7 SP1 仅为 2.0），在 UTF-8 输出编码、`&&`/`||` 链式执行、stderr 退出码和现代 cmdlet 上表现不一致或直接报错。

本提案扩展[在 Windows 上暴露原生 PowerShell 工具](../../implemented/bug-fix/2026-11-10-pi-windows-powershell.md)，且不改变其仅限 Windows 暴露工具、环境变量保留以及命令审批语义。

## 提案

在本 Spec 之上通过两个聚焦的实现 PR 堆叠交付完整架构：

### 1. 多级 `PATH` 分层与绕过 Store 别名的系统探测

在 `src/main/utils/binaryEnv.ts` 中用统一的纯函数 `mergeTieredPath(env, tiers)` 取代分散拼接，确保确定的层级顺序（按首次出现去重、Windows 下大小写不敏感，并将多种大小写的 `Path`/`PATH` 键折叠为单一规范键）：

1. `override` —— 最前优先级（如 Cherry 接管 mise 环境时的 `MISE_SHIMS_DIR`）。
2. `WindowsApps` 之前的用户 `PATH` —— 完整保留用户排在商店占位别名之前的路径。
3. `beforeWindowsApps`（仅 Windows 分层定位；POSIX 下位于用户 `PATH` 与 `fallback` 之间）—— 精确插入用户 `PATH` 中首个 `...\Microsoft\WindowsApps` 目录之前（若无 `WindowsApps`，则位于 `override` + 用户 `PATH` 之后）。由于去重保留首次出现，用户提前安装的二进制继续优先，而 Cherry 托管二进制仍挡在商店占位别名之前。
4. 从 `WindowsApps` 开始的剩余用户 `PATH`。
5. `fallback` —— 严格尾置（`cherry.bin`、内置 MinGit `cmd` 目录）。
6. `exclude` —— 规范化后从所有层级剔除。

`shellEnv.ts`（`getShellEnv` / `refreshShellEnv`）与 `piShell.ts`（`mergePiShellExecutionEnv`）统一改为通过此多级原语生成子进程 `PATH`，同时保留调用方自管 `mise` 环境的既有行为。

配套在 `src/main/utils/windowsPowerShell.ts` 提供 `findSystemPowerShell7(options?)` 与 `resolveWindowsPowerShellExecutable(options?)`，在 Windows 上从用户 `PATH`（仅显式跳过 `...\Microsoft\WindowsApps` 边界目录）与标准 `PowerShell\{7,7-preview,6}` 安装目录（`ProgramFiles`、`ProgramW6432`、`ProgramFiles(x86)`）中解析真实存在的 `pwsh.exe`。同时 `PiRuntimeConnection.ts` 为 `pi.createPowerShellToolDefinition` 传入基于子进程有效 `PATH` 解析的 `createPiPowerShellOperations()`，确保 Pi 依据子进程环境而非宿主 `process.env.PATH` 选择实际启动的可执行文件。

### 2. 启动静默后台下载托管 PowerShell 7

在 `src/main/services/binaryManager/` 新增 `PowerShellRuntimeService`（`@Injectable`、`Phase.WhenReady`），注册到 `serviceRegistry.ts`，安装目录使用路径键 `feature.binary.powershell`（`{userData}/Toolchain/powershell`，加入 `NO_ENSURE`）：

- 仅在受支持的 Windows（`win32`）构建就绪阶段 `onAllReady()` 后台静默启动，macOS/Linux 不执行任何动作。
- 若 `findSystemPowerShell7()` 已找到非 `WindowsApps` 的真实 `pwsh.exe`，直接跳过下载。
- 按固定官方便携 ZIP 清单精确校验文件大小与 SHA-256：
  - Windows >= 10.0（`x64` / `arm64`）：PowerShell `7.5.13`（主流 Electron `45.2.2` 构建目标版本）
  - Windows < 10.0（`x64`）：PowerShell `7.2.24`（保留于 `resolvePowerShellRuntimePackage` 选择器中供兼容的 Win7/旧版 Windows 构建复用；主流 Electron `45.2.2` 需 Windows 10 及以上系统）
- 下载顺序优先尝试用户配置的 `githubMirror`（`feature.binary.install_settings`，拒绝包含凭据 userinfo 的 URL）及可选 `chinaMirrorUrl`（仅在配置了 `chinaMirrorUrl` 时查询 `regionService.isInChina()`），再回退官方 GitHub Release 直链；主进程通过 `electron.net.fetch` 流式下载，附带 30 秒卡死超时。
- 解压到 `feature.binary.powershell` 下的临时目录，校验并拒绝 zip-slip / 越界条目路径，执行 `pwsh.exe` 探针验证可运行，写入 `installed.json` 后原子 rename 至版本隔离目录 `<root>/<version>/<arch>/`，若提交 rename 失败则保护/恢复既有目录。
- 尽最大努力清理旧版本目录与残留 `.download-*` 临时目录，遇到 Windows `EPERM`/`EBUSY` 文件锁时安全忽略不失败。
- 通过 `getManagedPowerShellDirs()` 自动注入 `shellEnv.ts` 与 `piShell.ts` 的 `beforeWindowsApps` 层，并由 `createPiPowerShellOperations` 选用；未就绪或离线时无感回退 `powershell.exe`，不阻塞启动和会话运行。

## 考虑过的替代方案

- 将 PowerShell 7 直接打进 Windows 安装包（压缩约 108–118 MB、解压约 250 MB、含 300+ 个待签名 DLL/EXE）：因安装包体积暴涨、便携版解压慢、签名耗时与增量更新膨胀而放弃。
- 将托管 `pwsh` 放入 `override` 或 `fallback`：`override` 会抢占用户自装版本，`fallback` 会被 `WindowsApps\pwsh.exe` 占位别名拦截。
- 原地覆盖单个固定 `current/` 目录：后台残留 `pwsh.exe` 进程锁住 DLL 时极易触发 Windows `EPERM` 更新失败。
- 必须由用户手动点选安装：在干净 Win10/Win11（及兼容旧版 Windows）环境下会导致首次 Agent 会话直接踩坑；后台静默下载兼顾零配置可用与未就绪时的平滑回退。

## 验收标准

- AC1 — `mergeTieredPath` 按 `override`、位于 `WindowsApps` 之前的用户目录、`beforeWindowsApps`、从 `WindowsApps` 起的剩余用户目录及 `fallback` 的顺序合并 `PATH`，在 Windows 上折叠多种大小写键、执行大小写不敏感去重并应用 `exclude` 过滤，且 `isWindowsAppsPathSegment` 仅匹配 `Microsoft\WindowsApps` 边界 (verification: unit; owner: binaryEnv)
- AC2 — `getShellEnv`、`refreshShellEnv` 与 `mergePiShellExecutionEnv` 统一通过共享多级 `PATH` 原语生成子进程 `PATH`，且不破坏调用方自管 `mise` 环境或内置 MinGit 的尾部回退优先级 (verification: unit; owner: shellEnv and piShell)
- AC3 — `findSystemPowerShell7` 仅在 Windows 上执行，显式忽略 `Microsoft\WindowsApps` 占位目录（且不误伤 `C:\Tools\WindowsApps` 等普通目录），并从用户 `PATH` 与标准 `PowerShell\{7,7-preview,6}` 根目录解析真实 `pwsh.exe` (verification: unit; owner: windowsPowerShell)
- AC4 — `PowerShellRuntimeService` 仅在受支持 Windows 主机的 `Phase.WhenReady` `onAllReady` 时后台静默运行，本机已存在非 `WindowsApps` 的真实 `pwsh.exe` 时跳过下载，并按系统选择固定清单版本（主流 Electron `45.2.2` 的 Windows >= 10 `x64`/`arm64` 为 `7.5.13`，选择器同时为兼容旧版 Windows < 10 `x64` 构建保留 `7.2.24`） (verification: unit; owner: PowerShellRuntimeService)
- AC5 — 托管 PowerShell 下载按顺序尝试经校验的 `githubMirror`（拒绝含凭据 URL）、可选 `chinaMirrorUrl`（仅在存在镜像时触发地域查询）与 GitHub 官方地址，解压前强制校验精确字节数与 SHA-256，拒绝 zip-slip 越界路径，验证 `pwsh.exe` 可运行，并在提交 rename 失败时保留恢复既有目录、原子提交至 `feature.binary.powershell/<version>/<arch>` (verification: unit; owner: PowerShellRuntimeService)
- AC6 — 已校验的托管 PowerShell 目录通过 `beforeWindowsApps` 层进入 `shellEnv` 与 `piShell`，且 Pi 的 `powershell` 工具通过 `createPiPowerShellOperations` 基于有效子进程 `PATH` 选择可执行文件，保证用户自装 `pwsh.exe` 优先、托管 `pwsh.exe` 实际挡在商店占位别名与旧版 `powershell.exe` 之前被启动，未安装或离线时平滑回退 `powershell.exe` 而不阻塞执行 (verification: unit; owner: shellEnv, piShell, and PiRuntimeConnection)
- AC7 — 旧版本清理遇到 Windows `EPERM`/`EBUSY` 文件锁时不导致安装或启动失败，`onStop` 能够中止进行中的下载并清理临时目录 (verification: unit; owner: PowerShellRuntimeService)

## 风险

- 在未配置 `chinaMirrorUrl` 或用户 `githubMirror` 时，中国大陆直连 GitHub Release 可能存在限速或断流；静默后台运行加后续可配置镜像位可在不阻塞启动的前提下平滑升级下载体验。
- 本机无 `pwsh.exe` 的 Windows 设备会在首次启动后一次性下载约 108–118 MB 运行时压缩包；固定稳定版本并依托 `installed.json` 校验可避免重复传输。
- macOS 构建机无法直接运行真实 Windows `pwsh.exe` 或 Store `WindowsApps` junction；真实 Windows 端回归验证需在 CI 或真机补充覆盖。

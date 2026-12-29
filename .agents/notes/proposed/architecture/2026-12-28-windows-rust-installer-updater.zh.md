# Agent Note: Windows Rust 安装器与增量更新器

Status: proposed

[English](2026-12-28-windows-rust-installer-updater.md) | 中文

## 问题

当前 Windows 分发在现有打包方案下面临三个相互冲突的约束：

1. **NSIS（`electron-builder` + `electron-updater`）** 支持安装时自定义路径，但无法提供品牌化的自定义更新弹窗，退出应用后仍需全量 7z 解压与原地覆盖替换（即使 blockmap 差量下载减少了传输体积，在 Windows Defender 实时扫描下仍常耗时 20–60 秒），且 `build/nsis-installer.nsh` 依赖联网静默下载并安装 `aka.ms` 上的 `vc_redist.*.exe`，在离线、代理或非管理员权限环境下极易报错中断安装。
2. **MSIX / App Installer** 提供系统级块差量更新，但强制安装到 `WindowsApps`，无法满足用户自定义安装路径的需求，也无法由应用掌控安装与更新交互界面。
3. **Windows 系统外壳一致性** 要求跨版本升级后，桌面快捷方式、开始菜单、任务栏固定图标（`RelaunchCommand` + AUMID）、系统托盘可见性（`TrayService` GUID）、开机自启项、`cherrystudio://` 协议注册以及 `boot-config.json` 中的 `app.user_data_path` 映射全部保持稳定一致。

## 现状与证据

- `electron-builder.yml` 当前产出 Windows NSIS 安装包（`oneClick: false`、`allowToChangeInstallationDirectory: true`、`differentialPackage: true`）与独立便携版可执行文件。
- `docs/dev/contrib/app-upgrade.md` 已记录：NSIS blockmap 差量下载只降低下载流量，无法省去应用退出后的全量解压与文件替换。
- `build/nsis-installer.nsh` 通过注册表检查 `HKLM\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\*`，缺失时使用 `inetc::get` 下载 `vc_redist.*.exe` 并执行 `/install /quiet /norestart`，下载或静默提权失败会直接中止安装。
- `src/main/core/preboot/userDataLocation.ts` 使用 `getNormalizedExecutablePath()` 作为 `app.user_data_path` 的键，`src/main/services/TrayService.ts` 使用 `uuidv5("${getApplicationId()}:${executablePath}", uuidv5.URL)` 派生 Windows 托盘 GUID。
- `src/main/services/AppService.ts`、`src/main/services/protocol/ProtocolService.ts` 与 `src/main/core/application/Application.ts` 在未重定向到稳定启动器路径时，默认将开机自启、`cherrystudio://` 协议与 `app.relaunch()` 绑定到 `process.execPath`。
- `scripts/packaging/win-sign.js` 已具备 Windows PE 二进制（`.exe`、`.dll`、`.node`）的 Authenticode SHA-256 签名与按内容寻址的签名缓存机制。

## 限界上下文与领域模型

Windows 分发域位于独立 Rust Cargo workspace `native/win-installer/` 中，按引擎、启动器、更新器、安装器、打包器与 UI 拆分为独立 crate：

- **InstallRoot（安装根目录）**：用户选择的安装目录（默认 `%LOCALAPPDATA%\Programs\Cherry Studio`，或任意自定义路径如 `D:\Cherry Studio`、`C:\Program Files\Cherry Studio`）。根目录包含稳定入口（`Cherry Studio.exe` 轻量 Stub、`updater.exe`）、`state.json`、`versions/<version>/` 与 `staging/<version>/`。
- **LauncherStub（`Cherry Studio.exe`）**：位于 `<InstallRoot>\Cherry Studio.exe` 的精简原生启动器（嵌入官方 `build/icon.ico` 图标资源后约 450 KB、无 UI、静态链接 `+crt-static`），作为快捷方式、任务栏固定、协议深链、开机自启与 `app.user_data_path` 的唯一永久系统入口标识。
- **ReleaseManifest（`manifest.json`）**：经 Ed25519 签名的版本清单，记录 `schemaVersion`、`version`、`arch`、`channel`、归档摘要、`launcher`/`updater` 字节区间以及每个文件的 `{ path, size, sha256, range: [offset, compressedSize] }`。
- **IndexedBundle（`.csbundle`）**：将每个文件独立 zstd 压缩并顺序拼接的单文件归档，支持通过合并单段 HTTP `Range` 请求仅拉取变更文件（兼容 GitHub Releases 与 GitCode Releases）。
- **InstallState（`state.json`）**：原子写入的权威状态文件，记录 `activeVersion`、`previousVersion`、`pendingVerification` 与 `bootFailures`。
- **UiHost（`installer-ui`）**：基于稳定版 `longbridge/nsh`（`0.11.1`）+ `nsh-shadcn`（`0.1.8`，Win32/Direct2D/DirectWrite，Apache-2.0 / MIT，纯 Rust 零 QuickJS/TSX 运行时）构建的 Cherry Studio 品牌化薄 UI 适配层，与 `installer-core` 严格通过 trait 与 `HostChannel` 边界通信。

## 所有权与边界

- `native/win-installer/crates/installer-core`：纯 Rust 核心逻辑（安装、归档读写、验签与哈希校验、硬链接后台 staging、原子状态切换、进程占用检测、UAC 提权及 Windows Shell 注册），零 UI 依赖，可在 macOS、Linux 与 Windows 运行单元测试。
- `native/win-installer/crates/installer-ui`：基于稳定版 `longbridge/nsh`（`0.11.1`）+ `nsh-shadcn`（`0.1.8`，Win32 + Direct2D）的纯 Rust Cherry 品牌原生 UI，不引入 QuickJS 与全量动态组件注册，承载一键/自定义安装向导、更新进度窗、占用进程提示与卸载确认四个薄视图。
- `native/win-installer/crates/cherry-launcher`：极简 Windows Stub 启动器，仅依赖 `installer-core`（状态读取 + Win32 进程拉起 + 编译期注入 `CHERRY_WIN_UPDATER_PUBLIC_KEY` / `CHERRY_WIN_STATE_FILE` + 嵌入 `build/icon.ico`），绝不依赖 `installer-ui`。
- `native/win-installer/crates/cherry-updater`：统一多模式安装器/更新器单二进制（独立体积约 7–8 MB），组合 `installer-core` 与 `installer-ui`；无子命令或传入 NSIS 参数时作为首次安装器 `Cherry-Studio-<ver>-<arch>-setup.exe`（支持尾部拼接 `.csbundle` 离线包与在线安装），传入子命令时作为 `<InstallRoot>\updater.exe`（`stage`、`apply`、`migrate-nsis`、`uninstall`、`gc`）。
- `native/win-installer/crates/cherry-packager`：构建期 CLI，从 `win-unpacked` 生成 `manifest.json`、`.csbundle` 和离线 `setup.exe`（复用 `cherry-updater.exe` 作为壳体拼接归档尾部），并在打包期执行 PE 导入表依赖检查。
- Electron 主进程（`src/main/`）：在 `userDataLocation.ts`、`pathRegistry.ts`、`AppService.ts`、`ProtocolService.ts`、`WindowManager`（`win.setAppDetails`）、`Application.ts` 与 `AppUpdaterService.ts` 中消费 `CHERRY_LAUNCHER_EXE` 与 `CHERRY_INSTALL_DIR`。

## 不变量

- **INV-WININST-01（稳定的系统标识）**：桌面快捷方式、开始菜单快捷方式、任务栏 `RelaunchCommand`、`cherrystudio://` 协议注册、开机自启项、卸载项 `DisplayIcon`、`TrayService` GUID 派生以及 `boot-config.json` 的 `app.user_data_path` 键，必须全部指向 `<InstallRoot>\Cherry Studio.exe`（Stub）并使用统一 AUMID `com.kangfenmao.CherryStudio`，绝不指向带版本号的子目录。
- **INV-WININST-02（激活前的密码学完整性）**：在清单通过 Ed25519 验签且每个目标文件通过 SHA-256 校验之前（正式发布通道同时对关键 PE 二进制执行 Authenticode `WinVerifyTrust` 校验），严禁将预备目录转正到 `versions/<version>/` 或写入 `state.json`。
- **INV-WININST-03（原子版本切换与启动崩溃回滚）**：`state.json` 更新必须采用写临时文件 + fsync + 原子替换。用户可写的单用户安装将 `state.json` 置于 `<InstallRoot>\state.json`；受管理员保护的全机安装（`Program Files`）在提权安装/激活时将可变启动状态同步到专用用户可写目录 `%ProgramData%\Cherry Studio\state\<hash>\state.json`（并通过 `CHERRY_WIN_STATE_FILE` 传递给 Electron），同时保持 `<InstallRoot>\versions\` 仅管理员可写。新版本激活时标记 `pendingVerification = true`；若在 Electron 确认 `WhenReady` 前 10 秒内连续非零退出 2 次，`cherry-launcher` 自动回滚至 `previousVersion`。
- **INV-WININST-04（零外部 VC++ 运行库依赖）**：所有 Rust 二进制启用 `+crt-static` 静态链接。Electron 与原生插件所需的 MSVC 14.x 运行库 DLL（`vcruntime140.dll`、`vcruntime140_1.dll`、`msvcp140.dll`、`concrt140.dll`）以 App-local 方式随 `versions/<version>/` 内置分发，安装期不再下载 `vc_redist.*.exe`。
- **INV-WININST-05（尊重用户快捷方式偏好）**：首次安装创建带 `System.AppUserModel.ID` 的桌面（默认勾选、可取消）与开始菜单快捷方式；就地更新不得重建用户主动删除的桌面快捷方式，仅在 `<InstallRoot>` 路径变更时刷新既有链接。
- **INV-WININST-06（最小化 UAC 提权）**：用户可写目录的安装与更新全程免提权；仅当目标 `<InstallRoot>` 无写权限或选择全机安装（per-machine）时，才通过 `ShellExecuteW("runas")` 请求一次 UAC 提权。

## 生命周期、故障与恢复

1. **后台预准备（`updater.exe --stage`）**：在 Electron 运行期间静默执行。拉取并验签 `manifest.json`，对 `versions/<active>/` 中未变更文件使用同卷 NTFS `CreateHardLinkW` 零拷贝复用（跨卷或非 NTFS 时自动降级为文件拷贝），仅对变更文件合并邻近区间发起单段 HTTP `Range` 请求拉取并解压，全量校验 SHA-256 后原子写入 `staging/<target>/.ready`。任意网络或哈希失败仅清理临时文件，不影响正在运行的旧版本。
2. **前台切换（`updater.exe --apply`）**：展示基于 `nsh` 的品牌化更新进度窗，等待 Electron 主进程及子进程退出（超时时通过 Windows Restart Manager 列出占用进程并提供重试/一键关闭），原子移动 `staging/<target>` 至 `versions/<target>`，原子更新 `state.json`（`pendingVerification = true`），刷新卸载注册表 `DisplayVersion`，随后启动 `<InstallRoot>\Cherry Studio.exe`。
3. **启动确认与延迟清理**：Electron 进入 `WhenReady` 后将 `state.json` 标记为 `pendingVerification = false`。早于 `previousVersion` 的旧版本目录延后至后续启动异步清理，避免杀软短暂锁住旧目录导致更新失败。
4. **自动回滚**：新版本连续启动崩溃时，`cherry-launcher` 将 `state.json` 切回 `previousVersion` 并拉起可用旧版本，不触碰用户数据目录与 SQLite 数据库。

## 可证伪假设与重审条件

- **假设 1**：GitHub Releases 与 GitCode Releases 持续支持对 `.csbundle` 资产的单段 HTTP `Range: bytes=start-end` 请求。若镜像不支持 `Range`，`bundle.rs` 自动回退为整包下载 `.csbundle`。
- **假设 2**：稳定版纯 Rust `nsh-platform-windows`（`0.11.1`，Win32 + Direct2D，`default-features = false`）+ `nsh-shadcn`（`0.1.8`，不含 `nsh-js`/QuickJS）在 `x86_64-pc-windows-msvc` 与 `aarch64-pc-windows-msvc` 上可配合 `+crt-static` 与 `lto = "fat"` 正常编译，使统一单二进制 `cherry-updater` / 在线版 `setup.exe` 体积控制在约 7–8 MB（零 UI 且嵌入 `.ico` 的 `cherry-launcher.exe` 约 360–465 KB）。若后续需要进一步瘦身或遇到 Direct2D 兼容性回退，可在保持 `UiHost` trait 不变的前提下替换 `installer-ui`，不影响 `installer-core` 与 `cherry-launcher`。
- **假设 3**：在版本化子目录间保持同一生产 Authenticode 证书与稳定 `TrayService` GUID 可维持 Windows Explorer 系统托盘常驻设置。需在正式下线 NSIS 前通过真实 Windows 10/11 升级实测验证。

## 考虑过的替代方案

- **MSIX / App Installer**（`2026-12-11-windows-msix-distribution.md`）：不作为默认 Windows 安装方案，因 MSIX 禁止用户自定义安装路径且由系统接管更新 UI；MSIX 可继续保留为可选的 Microsoft Store / 企业分发渠道。
- **继续加固 NSIS**：放弃作为长期主力，因 NSIS 无法避免退出后全量 7z 解压与原地覆盖，缺乏现代自定义 UI 能力，且历史遗留 VC++ 运行库在线安装失败问题频发。
- **Velopack**：放弃，因其默认强绑定 `%LOCALAPPDATA%`，不以自定义安装路径与全机 UAC 工作流为一等公民。
- **WinUI 3**：放弃作为安装器/更新器框架，因其依赖 Windows App SDK 运行时或带来约 40–60 MB 散落 DLL 的自包含体积。
- **WebView2（`wry`）/ `anomalyco/rune`**：暂缓，优先采用稳定版 `longbridge/nsh`（`0.11.1`，Apache-2.0），避开 WebView2 运行时缺失兜底与 `wgpu` 显卡驱动面，同时获得原生 Win32/Direct2D 渲染。

## 方案

1. 新增 `native/win-installer/` Cargo workspace，包含 `installer-core`、`installer-ui`（纯 Rust `nsh` `0.11.1` + `nsh-shadcn` `0.1.8`）、`cherry-launcher`、统一多模式 `cherry-updater`（安装 + 更新 + 卸载）与 `cherry-packager`。
2. 以离线完整安装包为主（统一 `cherry-updater.exe` 尾部拼接 `.csbundle`），同一套二进制同时支持在线极速安装包（独立 UI 二进制约 7–8 MB）。
3. 通过现有 `https://releases.cherry-ai.com` 渠道/区域/灰度网关分发经 Ed25519 签名的 `manifest.json` 与 Indexed Zstd `.csbundle`，结合后台 NTFS 硬链接 staging 与 `state.json` 原子切换实现极速更新。
4. 在每个版本目录内置 App-local MSVC 14.x DLL，并在 CI 中增加 PE 导入表检查，彻底消除在线安装 VC++ Redistributable 及意外 VC++ 8.0 依赖。
5. 对齐 Electron 主进程（`userDataLocation.ts`、`pathRegistry.ts`、`TrayService.ts`、`AppService.ts`、`ProtocolService.ts`、`WindowManager`、`Application.ts`）对 `CHERRY_LAUNCHER_EXE`、`CHERRY_INSTALL_DIR` 与 `win.setAppDetails` 的支持，保证快捷方式、开始菜单、任务栏固定、托盘、开机自启、协议链接与自定义 `userData` 路径跨版本一致。

## 兼容性与迁移

- 过渡期继续兼容存量 NSIS 安装。通过就地迁移模式（`updater.exe --migrate-nsis`）将平铺的 NSIS 目录（`<InstallRoot>\Cherry Studio.exe`）在**完全相同的 `<InstallRoot>`** 原地转换为版本化 Stub 结构，完整保留桌面/开始菜单/任务栏快捷方式、`boot-config.json` 中的 `app.user_data_path`、托盘 GUID 与卸载注册表标识，同时移除旧的 `Uninstall Cherry Studio.exe`。
- 独立 Windows 便携版保持不变，不受影响。
- `2026-12-11-windows-msix-distribution.md` 继续作为独立的可选分发提案保留，而非默认 Windows 安装主路线。

## 验收标准

- AC1 — `cherry-packager` 生成经 Ed25519 签名的 `manifest.json`、Indexed Zstd `.csbundle` 以及启用 `+crt-static` 且内置 App-local MSVC 14.x DLL 的离线与在线 `cherry-setup.exe`，不包含任何 `vc_redist` 下载逻辑且无意外旧版 CRT 导入依赖。（验证方式：unit and packaged artifact）
- AC2 — 在干净的 Windows 10 与 Windows 11 环境中运行 `cherry-setup.exe`，支持安装到用户自定义目录（包含免提权用户目录与 UAC 提权的 `Program Files` 目录），渲染 `nsh` 原生安装向导，创建带 `com.kangfenmao.CherryStudio` AUMID 的桌面与开始菜单快捷方式，注册指向 Stub/Updater 的 `cherrystudio://` 与“应用和功能”卸载项，且全程无 VC++ Redistributable 报错。（验证方式：packaged artifact on Windows）
- AC3 — 版本 `N` 到 `N+1` 的增量更新在 Cherry Studio 运行期间完成后台 staging，通过硬链接复用 `versions/<N>/` 中未变更文件，仅拉取变更区间并完成 Ed25519 与 SHA-256 校验，退出后展示 `nsh` 自定义更新弹窗并在常规小版本下 5 秒内完成原子切换；若 `N+1` 启动阶段连续崩溃 2 次，自动回滚至版本 `N`。（验证方式：unit and packaged artifact on Windows）
- AC4 — 经历 `N -> N+1` 更新与旧版本清理后，桌面快捷方式（含尊重用户主动删除）、开始菜单快捷方式、任务栏固定图标（`win.setAppDetails` / `RelaunchCommand`）、系统托盘可见性（`TrayService` GUID）、开机自启（`AppService`）、`cherrystudio://` 深链（`ProtocolService`）以及自定义 `userData` 映射（`boot-config.json`）均保持完好，无重复图标或失效链接。（验证方式：unit and packaged artifact on Windows）
- AC5 — 在具备自定义安装路径、自定义 `userData` 目录、任务栏固定图标与托盘常驻设置的存量 NSIS 安装上执行 `--migrate-nsis`，可原地迁移至 Rust 启动器与版本化布局且不丢失数据、快捷方式或系统设置；执行卸载时按用户选择保留或删除用户数据并干净移除程序文件。（验证方式：packaged artifact on Windows）

## 风险

- **SmartScreen 与杀软信誉**：新编译的原生可执行文件（`cherry-setup.exe`、`updater.exe`、`Cherry Studio.exe` Stub）初期可能触发 SmartScreen 或杀软启发式告警；通过沿用现有生产 Authenticode 证书签名、不使用 UPX 加壳并先在 Beta/RC 渠道灰度来缓解。
- **上游 `nsh` 演进**：`longbridge/nsh`（`0.11.1`）处于活跃演进期；通过锁定稳定版本并将全部 `nsh` 依赖隔离在 `installer-ui` crate 内部来控制影响面。
- **跨卷或 FAT32/exFAT 安装目录**：`CreateHardLinkW` 仅支持同卷 NTFS；将 `staging/` 放在 `<InstallRoot>` 内，并在遇到 `ERROR_NOT_SAME_DEVICE` 或不支持硬链接的文件系统时自动透明降级为带校验的文件拷贝。
- **进程文件锁竞争**：残留的 MCP Server 或 Agent CLI 可能占用旧版本目录句柄；通过让新版本在独立的 `versions/<new>/` 目录启动并将旧目录清理延后到后续启动来隔离影响。

# Agent Note: 加固 Windows NSIS 应用内更新与启动迁移资源加载

Status: proposed

[English](2026-12-09-windows-nsis-update-hardening.md) | 中文

## 问题

当前通过 `electron-updater` 与 NSIS 安装器执行 Windows 应用内更新时存在三类耦合故障：

1. **静默更新黑屏与提前误启动**：`AppUpdaterService.quitAndInstall()` 传入 `isSilent = true`，使 NSIS 安装器完全静默运行（`/S`），用户在数秒至数分钟内看不到任何进度反馈（#21846、#23078），容易误判程序卡死并在解压中途手动双击图标抢跑启动。
2. **进程占用竞态与快捷方式劫持**：`electron-builder` 默认的 `CHECK_APP_RUNNING` 最多会拉起六次 Windows PowerShell，且在 PowerShell 5.1 下只有单个残留进程时会漏判（`electron-builder#10454`）。如果主进程在 `quitAndInstall()` 时退出较慢，或旧版卸载器将 `Cherry Studio.exe` 移入 `$PLUGINSDIR\old-install`，Windows 分布式链接追踪可能将 `.lnk` 快捷方式悄悄改指向临时目录，导致后续启动从过期 `%TEMP%` 目录解析 `process.resourcesPath` 或在文件替换中途失败（#23165、#19990、#25026、#26971）。
3. **迁移文件短暂未就绪时直接致命退出**：若更新后首次重启在 `resources/migrations/sqlite-drizzle/meta/_journal.json` 或相关 SQL 文件落盘前开始（或资源目录不完整），`DbService.migrateDb()` 会直接抛 `ENOENT`，`Application.handleFatalServiceError()` 弹出通用英文错误并在用户点击退出后以状态码 1 终止，直到再次手动打开才成功（#26971）。同时，`electron-builder.yml` 目前将 8.9 MB 运行时从不读取的 Drizzle `meta/*_snapshot.json` 与 304 KB 的运行时 SQL 及日志索引一并打入 `extraResources`。

## 提案

从三个相互配合的层面加固 Windows NSIS 安装包与主进程更新/迁移生命周期：

1. **NSIS 进程内精确查杀与主进程退出看门狗**：
   - 在 `build/nsis-installer.nsh` 中使用 Win32 `CreateToolhelp32Snapshot`、`OpenProcess` 与 `QueryFullProcessImageNameW` 实现 `!macro customCheckAppRunning`，精确匹配镜像路径位于 `$INSTDIR\` 下的所有进程。
   - 在编译期加入 `!if ${NSIS_PTR_SIZE} != 4` 校验（对应 32 位 NSIS 的 `PROCESSENTRY32W` 结构尺寸），并在 `${isUpdated}` 更新路径给予 22 秒退出宽限（`CHERRY_UPDATE_EXIT_GRACE_MS`）后再强杀残留进程；手动交互安装则在关闭进程前弹窗确认。
   - 新增主进程 `updateInstallExitWatchdog`，由 `AppUpdaterService.quitAndInstall()` 启用。若收尾流程阻塞，看门狗在 Windows 上满 `8,000 ms`（macOS/Linux 为 `20,000 ms`）时记录告警日志并通过 `app.exit(0)` 主动退出，抢在 NSIS 的 22 秒强杀阈值之前结束进程，并在收到更新错误或服务销毁时解除。
2. **应用内更新可见进度、无人值守重启与 `\old-install\` 快捷方式修复**：
   - 对非便携版 Windows，`AppUpdaterService.quitAndInstall()` 改为调用 `autoUpdater.quitAndInstall(false, true)`，仅在非 Windows 或便携版更新保持静默模式（NSIS 仍兼容命令行 `/S` 静默参数）。
   - 在 `build/nsis-installer.nsh` 中实现 `customInstallMode`，使 `--updated` 更新在保留既有 per-user / per-machine 安装范围的前提下跳过安装范围选择页，并配合 `skipPageIfUpdated` 直接展示 `MUI_PAGE_INSTFILES` 安装进度。
   - 实现 `customFinishPage`（`Function StartApp` 与 `cherryFinishPagePre`）：当同时存在 `--updated` 与 `--force-run` 时，在安装完成后通过 `${StdUtils.ExecShellAsUser}` 自动拉起新版本并退出安装器；普通手动安装保留原完成页。
   - 在 `customInstall` 阶段通过 COM `IShellLinkW` 检查开始菜单、桌面及任务栏固定快捷方式的目标路径，一旦发现结尾为 `\old-install\${APP_EXECUTABLE_FILENAME}` 则原地重写回 `$appExe` 并重设 `${APP_ID}` AUMID，健康的快捷方式保持原样。
3. **迁移资源打包过滤与启动就绪容错**：
   - 在 `electron-builder.yml` 中为 `migrations/sqlite-drizzle` 的 `extraResources` 增加 `filter: ["*.sql", "meta/_journal.json"]`，排除运行时无用的快照 JSON。
   - 在 `DbService.migrateDb()` 中接入 `waitForMigrationResources(migrationsFolder)`，校验 `meta/_journal.json` 与其中登记的每个 `<tag>.sql` 均可读，遇到瞬态可用性错误（`ENOENT`、`ENOTDIR`、`EACCES`、`EPERM`、`EBUSY` 或半写入的 JSON 解析异常）时按有界退避重试。
   - 重试耗尽仍不可读时抛出 `MissingMigrationResourcesError`，使 `Application.handleFatalServiceError()` 展示本地化可操作的“重启或重装”引导弹窗，全程不删除也不覆盖 `cherrystudio.sqlite`；真正的 SQL 执行错误在资源可读后立即快速失败，不经重试吞错。

## 备选方案

- **自研原生 C++ 安装界面插件（`window-frame.dll`）**：虽然可以做出完全自定义的进度条外观，但需要长期维护原生 C++ 编译工具链、签名与高 DPI 适配。使用纯 NSIS 标准进度页配合 `customInstallMode` 与 `customFinishPage`，即可零原生编译负担实现可见更新进度与自动重启。
- **把 SQL 迁移内联打包进 `app.asar` / JS 产物**：虽然能像内置 `provider-registry` 兜底（PR #25464）一样完全绕开磁盘目录读取，但 `drizzle-orm` 迁移器、`databaseUpgradeWorker`、`LegacyBackupManager` 与 `restorePromotion` 均围绕 `app.database.migrations` 目录路径工作。在读取入口统一等待就绪并给出明确错误，可在不向 JS 包体复制 52 份 SQL 的情况下覆盖整条契约链的瞬态竞态与残缺安装场景。
- **保留基于 PowerShell 的 `CHECK_APP_RUNNING` 并加长固定等待**：PowerShell 启动每次耗时约 1～1.5 秒且在 5.1 下存在单进程漏杀缺陷（`electron-builder#10454`），单纯加长延时无法根除文件锁死与卸载报错。

## 验收标准

- AC1 — `build/nsis-installer.nsh` 使用 Win32 `CreateToolhelp32Snapshot` 与 `QueryFullProcessImageNameW` 定义限定 `$INSTDIR\` 路径的 `customCheckAppRunning`，校验 32 位 `NSIS_PTR_SIZE` 并在 `--updated` 时等待 22 秒宽限期，不调用 PowerShell。（verification: unit contract test and Windows installer verification — implementation owner）
- AC2 — 非便携版 Windows 的 `AppUpdaterService.quitAndInstall()` 调用 `autoUpdater.quitAndInstall(false, true)`，并启用 Windows 8,000 ms（其余平台 20,000 ms）的 `updateInstallExitWatchdog`，超时后执行 `app.exit(0)`，在更新器报错或销毁时解除看门狗。（verification: unit — implementation owner）
- AC3 — 在 `build/nsis-installer.nsh` 中，`customInstallMode` 在 `--updated` 时保留原安装范围并跳过交互向导，`MUI_PAGE_INSTFILES` 可见展示更新进度，`customFinishPage` 仅在同时带有 `--updated --force-run` 时通过 `StartApp` 自动拉起应用并退出。（verification: unit contract test and Windows installer verification — implementation owner）
- AC4 — `build/nsis-installer.nsh` 的 `customInstall` 通过 `IShellLinkW` 检查开始菜单、桌面与任务栏固定 `.lnk`，仅将目标末尾为 `\old-install\${APP_EXECUTABLE_FILENAME}` 的快捷方式改写为 `$appExe` 与 `${APP_ID}` AUMID。（verification: unit contract test and Windows installer verification — implementation owner）
- AC5 — `DbService.migrateDb()` 通过 `waitForMigrationResources` 等待 `meta/_journal.json` 及引用到的 `.sql` 文件可读：瞬态恢复时正常完成迁移，重试耗尽后抛出 `MissingMigrationResourcesError` 由 `Application.handleFatalServiceError()` 给出不改动数据库的本地化重启/重装提示，而真正的 SQL 迁移失败会立即报错不重试。（verification: unit and integration — implementation owner）
- AC6 — `electron-builder.yml` 将 `migrations/sqlite-drizzle` 的 `extraResources` 条目过滤为 `*.sql` 与 `meta/_journal.json`，排除 `*_snapshot.json` 且保证所有登记的迁移脚本完整存在。（verification: packaging contract test and `pnpm db:migrations:check` — implementation owner）

## 风险

- 将 `quitAndInstall` 从 `/S` 静默改为可见进度后，需保证 `customInstallMode` 与 `customFinishPage` 在 per-user 与 per-machine 两种安装方式下携带 `--updated --force-run` 时均不弹出阻断自动重启的交互页；最终定稿前需要在 Windows runner 或 Windows VM 上实测真实打包安装器。
- 从打包 `extraResources` 中排除 `meta/*_snapshot.json` 基于“生产运行时不读取 Drizzle 快照文件”这一前提；`pnpm db:migrations:check` 与源码检索确认运行时只读取 `meta/_journal.json` 与 `*.sql`。
- `waitForMigrationResources` 在遇到真正残缺的目录时会最多等待约 5 秒再弹出错误提示；一旦迁移文件存在，后续 SQL 执行失败不会触发任何等待重试。

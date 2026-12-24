# Agent Note: 存储空间概览、托管 Worktree 清理与定期自动释放

Status: implemented

[English](2026-12-21-local-storage-and-worktree-management.md) | 中文

## Problem

用户此前缺少统一的设置视图来查看 Cherry Studio 本机资产的磁盘占用、检查或清理托管的 Git worktree 与未使用的克隆仓库，也无法在同一页面管理 worktree 存储路径与清理策略。未关联会话的 worktree 只有在会话被彻底清理时才会触发释放，而 Git 插件的 worktree 设置（`worktree.rootDir`、`worktree.branchPrefix`、`worktree.deleteBranchDefault`）分散在插件详情页中。

## Decision

在数据设置顶部新增**数据管理**分组标题，并在其下添加**存储空间**面板（`/settings/data?panel=local_storage`），由宿主侧 `LocalStorageService`、`WorkspaceEnvironmentRetentionService` 以及插件设置槽位共同支撑。

1. **插件归属的 VCS 存储与严格互斥概览**：在 `@cherrystudio/plugin-sdk/server/agent` 新增 `agentWorkspaceStorageProviderToken`，并在 `AgentWorkspaceProvisioner` 增加可选的 `reserveDirectory`（供普通创建路径使用，经 `AbsoluteFilePathSchema` 校验）与 `describeState`。`LocalStorageService.inspectOverview()` 通过 `pathRegistry.ts` 解析静态根目录（`app.userdata.runtime`、`app.userdata.runtime.models`、`app.userdata.toolchain`、`feature.ovms.models`），聚合所有活跃存储 provider 的根目录、克隆仓库与孤立目录（为仓库与孤立目录标记所属 `pluginId` 并按归属 provider 派发删除），宿主不再硬编码 `builtin.vcs` 或解析不透明的 `provisioner_state_json`；以规范化路径及 `isSameOrInside` 祖先包含判断从 `repos`、`app_data`、`local_models`、`dependencies` 与缓存统计（`cacheCleanupService.inspectWithOverlap(..., { excludedPaths })`）中统一排除活跃/默认 worktree 路径，并返回 `cacheGroups` 避免概览界面重复计入重叠子目录；同时扣除位于 `app.userdata.data` 内的 `orphaned_data` 与 `legacy_v1` 字节。在 `plugins/vcs` 内，`storageProvider.ts` 支持无限深度命名空间克隆发现，通过共享祖先/后代 `activeCloneDirs` 预占与 `.cherry-clone.lock` 文件锁协调 `removeRepo`、`preflightGitClone` 与 `cloneGitRepository`，通过 `git rev-parse --git-common-dir` 解析真实公共 Git 目录后再读取 `worktrees/` 以避免无 linked worktree 的已初始化 submodule 被误判占用，并将孤立目录扫描严格限定在默认根目录内。普通创建与 Fork 创建均在获取宿主目录预占锁之后才创建 `bucketDir`，`AgentWorkspaceStorageService.assertWorkspacePathRegistrable` 执行双向预占重叠校验，宿主将插件错误映射为 `src/shared/ipc/errors/localStorage.ts` 错误码并广播 `app.local_storage.changed`（含 `workspaceId === null` 的分离环境释放）。`src/shared/types/localStorage.ts` 仅保留纯 `OutputFor<...>` 类型，运行时 Zod schema 统一收口于 `src/shared/ipc/schemas/app.ts`。
2. **托管 Worktree 生命周期界面**：`AgentWorkspaceEnvironmentService.listAllActiveWithDetails()` 返回未释放环境及其所属工作区信息与关联会话（含回收站会话），保持 `provisioner_state_json` 不透明；展示标签通过 `provisioner.describeState()` 获取，`LocalStorageService.listEnvironments()` 一次性预计算工作区路径变体并将 `EACCES` 目录归类为 `'inaccessible'`（保留仅解绑记录的 `keepFiles: true` 能力）。「存储空间」首页将 `cache_logs` 直接就地拆分为单行子项（`#setting-data-local-storage-clear-cache`），通过 `useOverviewCacheCleanup` 以 `overview.cacheGroups` + 渲染端单次 `inspectLegacyV1BrowserData()` 为唯一数据源（`legacy_v1` 在主进程与浏览器扫描均完成后才退出加载态，浏览器扫描异常时保留 `partial` 状态，清理期间失效行体积直至概览刷新落定，手动刷新与 `agent.workspace.environment.changed`、`app.local_storage.changed`、`plugin.storage_cleared` 同步刷新概览与环境列表）。点击活跃关联会话标签通过 `navigation.focus_or_open_conversation` 聚焦或打开会话标签页，不劫持设置页路由。点击「托管 Worktree」进入二级子页面（`/settings/data?panel=local_storage&view=worktrees`），集中承载自动释放策略、环境与孤立目录列表、安全批量清理、缺失目录严格仅清记录（`keepFiles: true`）、带请求序号防竞态的 `WorkspaceEnvironmentReleaseModal`（统一处理 `src/shared/ipc/errors/workspaceEnvironment.ts` 错误码）以及插件贡献的 schema 设置。
3. **聚合插件归属的 Worktree 设置**：`@cherrystudio/plugin-sdk/ui` 的 `localStorageSettingsSlot` 接收必填 `schema` 定义，由 `PluginSchemaFieldRow`、`PluginSchemaSettingsSection` 与共享 Hook `usePluginSchemaSettings`（合并 KeepAlive `<Activity>` `settingsReady` 守卫、代次与单键写入修订号回滚保护、并发保存未落定前延后回读、`field.sectionKey` 分组及 `onStorageCleared` 父级失效回调）承载，并在 `LocalStorageSettings` 与 `PluginSettingsDetail` 间复用。`plugins/vcs` 将 `worktree.rootDir`、`worktree.branchPrefix`、`worktree.deleteBranchDefault` 注册到 `localStorageSettingsSlot`；`PluginSettingsDetail` 自动为注册了 `localStorageSettingsSlot` 的插件渲染宿主归属的存储空间跳转入口（`openRoute('/settings/data', { panel: 'local_storage', view: 'worktrees' })`）。
4. **定期自动释放空闲 Worktree**：新增偏好设置 `data.local_storage.worktree_auto_release_days`（`0 | 7 | 14 | 30 | 90`，默认 `0` 关闭）以及生命周期管理的 `WorkspaceEnvironmentRetentionService`（`Phase.WhenReady`，`@DependsOn(['JobManager', 'PluginManagerService'])`）。定期扫描统一接入 `JobManager`（`local-storage.worktree-retention`，12 小时周期 + `after-startup` 补跑，偏好设为正数时立即入队），天然遵守 `BackupManager` 写静默锁与启动静默窗口，并在 `onStop()` 中作废扫描代次且等待在途扫描排空后再停止插件与数据库。准入条件要求目录真实存在且非符号链接、无关联会话、未被工作区占用、先通过 `inspectRelease(..., { unattended: true })` 确认零风险（保守保留任何含未提交、未推送、未跟踪或被忽略文件的目录，报 `worktree.risk.ignored_files`），再校验数据库时间戳、关联 gitdir 元数据（`HEAD`/`index`/`logs/HEAD`）及两阶段递归目录快照均早于阈值，且不对超过 25,000 个跟踪文件的干净仓库做误跳过。
5. **侧边栏分组、搜索与多语言**：在「本地数据」与「存储空间」上方添加 `settings.data.divider.data_management` 分组标题并局部使用 `first:pt-2` 与左侧「设置」标题对齐，将清除缓存行与搜索锚点从 `BasicDataSettings` 迁移至 `LocalStorageSettings`（`#setting-data-local-storage-clear-cache`）并移除废弃的 `ClearCachePopup` / `useClearCacheAction` 弹窗链路，通过 `SettingsSearchEntry.view` 直达二级子视图（`local-storage-worktrees`、`local-storage-auto-release`），并在渲染进程及 `plugins/vcs` 的全部 18 个语言文件中同步完成翻译。

## Alternatives considered

- **扫描自定义 `worktree.rootDir` 中的孤立目录**：已否决。用户指定的目录可能包含无关文件夹，孤立目录扫描必须限定在 Cherry Studio 默认托管根目录内。
- **自动释放未登记孤立目录或含被忽略/未保存文件的 worktree**：已否决。未提交、未推送、未跟踪或被忽略文件（如 `.env` 密钥）无法在无人值守情况下确认安全。
- **将自动释放天数仅存放在 `plugins/vcs` 设置中**：已否决。宿主偏好设置（`data.local_storage.worktree_auto_release_days`）可统一适用于所有 `AgentWorkspaceProvisioner` 插件，并直接接入 `PreferenceService.subscribeChange`。
- **将 Git worktree 设置继续留在插件详情页**：已否决。用户期望在同一存储空间视图中集中管理目录、分支前缀、默认删分支策略与清理规则。

## Consequences

- `data.local_storage.worktree_auto_release_days` 默认为 `0`，既有用户在主动开启前不会触发后台自动删除。
- 批量安全清理、定时保留期清理及孤立目录/克隆仓库删除通过 `LocalStorageService.cleanupMutex` 串行执行；单个环境释放通过环境级预占锁（`acquireReleaseReservation` + `reserveEnvironmentPath`）及 VCS 克隆锁互斥。
- `LocalStorageSettings` 基于单一数据源 `overview.cacheGroups` + `inspectLegacyV1BrowserData()`（`useOverviewCacheCleanup`）内联渲染单行缓存清理，消除了主进程重复扫描并退役 `ClearCachePopup`。
- 环境释放后广播 `app.local_storage.changed`（关联工作区时同步广播 `agent.workspace.environment.changed`），确保手动操作与后台清理后存储空间界面自动刷新。

## Verification

- AC1 — `plugins/vcs/src/server/__tests__/storageProvider.test.ts`、`CacheCleanupService.test.ts` 与 `LocalStorageService.test.ts` 验证「保留文件」释放并删工作区后的真实 Git linked worktree 保护、`removeRepo` 与 `preflightGitClone` 并发锁竞争、无限深度克隆发现、真实 `orphaned_data`/`legacy_v1` `appDataOverlapBytes` 计算、预枚举缓存目标的 `isSameOrInside` worktree 排除、多 provider 路由、真实 `ENOENT` -> `TARGET_NOT_FOUND` 映射及 `EACCES` `'inaccessible'` 状态归类。
- AC2 — `AgentWorkspaceEnvironmentService.listDetails.test.ts`、`WorkspaceEnvironmentService.test.ts`、`app.test.ts` 与 `LocalStorageSettings.test.tsx` 验证不透明状态下的环境详情、`AbsoluteFilePathSchema` 校验的 `reserveDirectory`、分离环境释放广播 `app.local_storage.changed`、单一数据源 `overview.cacheGroups` + `legacy_v1` 浏览器合并与加载态、`navigation.focus_or_open_conversation` 会话标签跳转及 `WorkspaceEnvironmentReleaseModal` 错误码与竞态防护。
- AC3 — `PluginSchemaFieldRow.test.tsx`、`LocalStorageSettings.test.tsx`、`PluginsSettings.test.tsx` 与 `packages/plugin-sdk/tests/boundary/dependencies.test.ts` 验证 `localStorageSettingsSlot`、共享 `usePluginSchemaSettings`（`<Activity>` 就绪守卫、`plugin.storage_cleared`、并发保存回滚）、宿主归属的 `openRoute` 存储空间跳转入口及插件 SDK 无领域泄漏边界。
- AC4 — `LocalStorageService.test.ts` 与 `WorkspaceEnvironmentRetentionService.test.ts` 验证 `JobManager` 处理器与调度注册、`onStop()` 在途扫描排空、`inspectRelease(..., { unattended: true })` 先于活跃度扫描执行、>25,000 跟踪文件干净仓库释放准入、被忽略文件保留保护及体积统计期间关闭策略取消释放。
- AC5 — `dataPanels.test.ts`、`BasicDataSettings.test.tsx`、`LocalStorageSettings.test.tsx`、`settingsSearchIndex.test.ts`、`pnpm docs:check` 与 `pnpm i18n:check` 验证「数据管理」侧边栏分组标题、`SettingsSearchEntry.view` 子视图搜索跳转、搜索锚点、文档同步及 18 语言翻译。

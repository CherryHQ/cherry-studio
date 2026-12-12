# Agent Note: 将 Skill 与 MCP 包分发迁移至统一插件体系

Status: proposed

[English](2026-12-12-skill-mcp-plugin-migration.md) | 中文

## Problem

PR #26477 在 [PluginManagerService.ts](../../../../src/main/features/plugins/PluginManagerService.ts) 下建立了外部插件包管线，将安装包记录写入 `plugin_installation`，并把内置 Skill 与 MCP Server 通过 `sourcePluginId` 溯源投影到 `agent_global_skill` 与 `mcp_server`。但现有的 Skill 与 MCP 包分发链路仍独立停留在 `src/main/ai/` 下：

1. **压缩包、Git 拉取与暂存逻辑重复实现**：[skillArchive.ts](../../../../src/main/ai/skills/skillArchive.ts)、[skillRemoteSource.ts](../../../../src/main/ai/skills/skillRemoteSource.ts)、[cherrySkillMarketplace.ts](../../../../src/main/ai/skills/cherrySkillMarketplace.ts) 与 [McpPackageService.ts](../../../../src/main/ai/mcp/McpPackageService.ts) 和 `src/main/features/plugins/package/` 重复实现了 ZIP 安全解压、目录大小/文件数预算、浅克隆稀疏检出与原子替换逻辑。
2. **遗留 `.dxt` / `.mcpb` 上传路径绕过插件生命周期且易残留**：`mcp.package.upload_dxt` 与 `mcp.package.upload_mcpb` 将包解压缩到未受 `plugin_installation` 托管的 `feature.mcp/server-<name>` 目录；当 `display_name !== manifest.name` 时 `cleanupPackageServer(server.name)` 无法清理目录，同时裸 `ArrayBuffer` 上传重复维护了校验逻辑。
3. **Skills 与 MCP 设置页缺少插件所有权护栏**：主进程删除/目录解析处理器和渲染层设置页目前均未识别 `sourcePluginId`。用户可在 Skill 详情页以 `read_write` 方式修改插件托管 Skill 文件导致与 `Data/PluginsPackages` 失步，也可以在不卸载所属插件的情况下直接删除投影出的单个 Skill 或 MCP Server，或把插件 MCP Server 导出为 JSON；且用户在 [McpSettings.tsx](../../../../src/renderer/pages/settings/McpSettings/McpSettings.tsx) 保存修改时会因 [mcpServerDraft.ts](../../../../src/renderer/utils/mcpServerDraft.ts) 未剥离 `sourcePluginId` 而触发 DataApi 严格 Zod 报错。
4. **独立 Skill 安装入口尚未纳管为 `plugin_installation`**：商店、自定义订阅、ZIP/目录导入、系统导入以及 Agent 的 `install_skill` 工具目前仍直接写 `agent_global_skill`，未经过 `PluginManagerService`，导致安装状态、更新检查与卸载清理处于分裂状态。

## Proposal

基于本 Spec 拆分为两层叠栈 PR，将 Skill 与 MCP 的包分发、拉取、安装与生命周期管理收口至 `src/main/features/plugins/`，同时将纯运行期原语稳固保留在 `src/main/ai/`。

### 1. `src/main/ai/`（运行期）与 `src/main/features/plugins/`（包分发）边界

- **保留在 `src/main/ai/`**：
  - Skills 运行期库查询、Agent 绑定与会话注入（`piSessionSkills.ts`、`mcpSkillContent.ts`、`automationSkills.ts`、`skillExportPolicy.ts`）、文件系统对账、Claude SDK / `~/.agents/skills` 镜像同步、用户本地自建 Skill、归档导出（`exportSkillArchive`）、基于包的目录解析（`getInstalledSkillDirectory`），以及零拷贝元数据/镜像插件投影桥接（`preparePluginSkillsSync`、`SkillInstaller.ts`）。
  - MCP 运行期执行、连接池生命周期、工具目录缓存、OAuth 流程、手动自定义 MCP 配置，以及 [mcpStdioLaunch.ts](../../../../src/main/ai/mcp/mcpStdioLaunch.ts) 与 [McpPackageService.ts](../../../../src/main/ai/mcp/McpPackageService.ts) 对存量 `dxtPath` 的运行期兼容。
- **收口至 `src/main/features/plugins/`**：
  - `.dxt` / `.mcpb` 压缩包解析、上传载荷校验（`package/archive.ts` 中的 `validateArchiveUploadPayload`）、安全加固、上传暂存及向 `mcp_server` 投影完整元数据。
  - 无 `plugin.json` 的多 Skill 目录/仓库解析、独立 `mcp.json` / `.mcp.json` / `mcp_config.json` 包（单独存在或与 `SKILL.md` 搭配，在 `parseMode === 'auto'` 下发现）、安装期归档/临时工作区工具（`skills/skillInstallArchive.ts`）、远程源拉取、CherryIN 商店、Skill 订阅（`SkillSubscriptionService`）、`install_skill` 工具安装入口与 `plugin.install.preview_archive`，并通过统一的 `plugin_component` 锚点关联投影出的 Skill 与 MCP Server（不再向 `mcp_server.reference` 拼接写入 `plugin:<pluginId>:<serverKey>`）。仅投影与分发适配层（`projection/`、`skills/PluginSkillDistribution.ts`）接触运行期服务，`src/main/features/plugins/package/` 对 `src/main/ai/` 保持零导入。
- **公共工具下沉至 `src/main/utils/`（零逆向边）**：将共用安全 ZIP 解压/上限校验（[zipSafety.ts](../../../../src/main/utils/zipSafety.ts)）、无状态 `.dxt`/`.mcpb` manifest 校验与占位符替换（`src/main/utils/mcpPackageManifest.ts`）、纯 Skill 目录命名工具（`src/main/utils/skillNaming.ts`）与共享 Skill 错误类（`src/main/utils/skillErrors.ts`）抽入 `src/main/utils/`，使 `features/plugins/` 与 `src/main/ai/` 共同向下依赖，消除 `ai/ -> features/` 与 `features/plugins/package/ -> ai/` 导入。

### 2. 插件所有权护栏与双向设置跳转

- **主进程失败关闭（Fail-closed）护栏**：
  - `SkillService.uninstall` 拒绝直接卸载带有 `sourcePluginId` 的 Skill；`skill.folder.resolve` 对插件托管 Skill 返回 `read_only`（`readOnlyReason: 'plugin'`）。
  - `McpRuntimeService.removeServer` 拒绝直接删除带有 `sourcePluginId` 的 MCP Server，仅当插件卸载/同步显式传入 `{ allowPluginManaged: true }` 时放行。
- **渲染层护栏与双向链接**：
  - 在 [mcpServerDraft.ts](../../../../src/renderer/utils/mcpServerDraft.ts) 剥离 `sourcePluginId`，并在 [mcpTransfer.ts](../../../../src/renderer/utils/mcpTransfer.ts) 中排除插件托管 MCP Server 的 JSON 导出。
  - 在 Skills / MCP 列表与详情页展示本地化“插件”来源标识及“前往插件管理”跳转入口；锁定插件托管 MCP 的包管理连接字段，同时保留运行期参数（`timeout`、`longRunning`）、工具开关/权限及 Agent Skill 绑定可用；支持从 `PluginSettingsDetail` 的 Skill / MCP 条目一键跳转至 `/settings/skills/$skillId` 与 `/settings/mcp/settings/$serverId`。

### 3. 存量兼容与两步叠栈交付节奏

- 存量非插件 `agent_global_skill` 行（`sourcePluginId == null`）、迁移前遗留插件行（`component == null`，回退使用原有 `sourcePluginId` / `reference`）以及携带 `dxtPath` 的历史 `mcp_server` 行保持可读、可用、可清理，不在启动期执行破坏性数据迁移。
- **第 1 层（PR 1 — AC1–AC5）**：共享 `zipSafety` 工具、主/渲染层插件托管护栏、详情页双向跳转，以及 `.dxt` / `.mcpb` 迁入 `PluginManagerService` + `parser.ts`（替代 `mcp.package.upload_dxt` / `mcp.package.upload_mcpb`）。
- **第 2 层（PR 2 — AC6–AC11）**：无 `plugin.json` 多 Skill 包以及独立 `mcp.json` / `.mcp.json` / `mcp_config.json` 包（在 `parseMode === 'auto'` 下支持混合或纯 MCP 包，仅 Skill 通道保持 `skills-only`）解析、`PluginManagerService` 免交互直装接口（供订阅/商店/`install_skill` 使用）、远程拉取与订阅服务迁入 `features/plugins/`、`SkillService` 瘦身，建立统一组件锚点表 `plugin_component`（`migrations/sqlite-drizzle/0055_plugin_component.sql`：含 `id`、`plugin_id REFERENCES plugin_installation(id) ON DELETE CASCADE`、`kind CHECK(kind IN ('skill', 'mcp', 'mini_app'))`、`component_key`、`target_id`、可空 `relative_path` 与时间戳，以及 `UNIQUE(plugin_id, kind, component_key)`、`UNIQUE(kind, target_id)`、`INDEX(plugin_id)`）：不在 `agent_global_skill` 上新增列，`AgentGlobalSkillService` 与 `McpServerService` 通过 `LEFT JOIN plugin_component` 派生 `sourcePluginId`（以及 Skill 的 `sourcePluginSkillPath`）并对迁移前行（`component == null`）兼容回退，`mcpProjector.ts` 与 `PluginManagerService.hydrateProjectedIds` 以 `plugin_component` 为锚点不再把 `plugin:<pluginId>:<serverKey>` 写入 `mcp_server.reference`，实现插件 Skill 直接从不可变 `Data/PluginsPackages/<pluginId>/<relativeDir>` 加载至 Pi Durable、Claude 镜像/导出、`SkillService` 与 `skill.folder.resolve` 而不再拷贝到 `Data/Skills/`（并在插件升级提交时清理旧拷贝），以及 `Settings > Plugins` 按组件类型过滤。

## Alternatives considered

- **把 `SkillService` 与 `McpRuntimeService` 整体搬入 `features/plugins/`**：不采用，因为运行期会话绑定、stdio/SSE/HTTP 传输监管、OAuth 与状态对账属于 [Main Process Architecture](../../../../docs/dev/references/architecture/main-process.md) 定义的核心 AI 领域能力。
- **允许在 Skills / MCP 设置页直接编辑或删除插件投影行**：不采用，这会使投影子表记录与 `plugin_installation` 及 `Data/PluginsPackages` 脱离同步，并在插件升级或对账时悄然覆盖用户改动。
- **在一个大 PR 中一次性完成 `.dxt`/`.mcpb`、所有权护栏与全部 Skill 安装入口迁移**：不采用，拆分两层可在全量切换 Skill 分发入口前先收敛审查范围并验证护栏与 MCP 包迁移。
- **永久保留独立的 `McpPackageService` 安装链路**：不采用，`.dxt` / `.mcpb` 与插件包同属 ZIP 安全解压、隔离暂存、`plugin_installation` 追踪和 MCP 投影模型。

## Acceptance criteria

- AC1 — 插件托管 Skill（`sourcePluginId != null`）在目录解析中返回 `read_only`（`readOnlyReason: 'plugin'`），拒绝直接调用 `SkillService.uninstall`，在 `SkillSourceBadge` 显示本地化插件标识，并在 `ResourceCardMenu` 与 `SkillDetails` 中将破坏性卸载替换为跳转至插件管理 (verification: unit, renderer)
- AC2 — 插件托管 MCP Server（`sourcePluginId != null`）除非来自插件卸载否则拒绝直接调用 `McpRuntimeService.removeServer`，在 `toUpdateMcpServerDto` 中剥离 `sourcePluginId`，在 `isExportableMcpServer` 中排除导出，在 `McpServerCard` 与 `McpSettings` 中展示插件归属并锁定包管理字段同时保留工具/权限/运行参数可用且可跳转至 `/settings/plugins/$pluginId` (verification: unit, renderer)
- AC3 — `PluginSettingsDetail` 支持点击已投影的 Skill 与 MCP Server 条目并分别跳转至 `/settings/skills/$skillId` 与 `/settings/mcp/settings/$serverId` (verification: unit, renderer)
- AC4 — `.dxt` 与 `.mcpb` 压缩包（含 `dxt_version` 或 `manifest_version` 的 `manifest.json`）由 `parsePluginPackage` 解析并应用 `platform_overrides`、占位符展开、环境变量黑名单（`NODE_OPTIONS`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_*`）、命令/参数遍历拦截与元数据投影，通过 `PluginManagerService` 从 `InstallPluginDialog` 与 `AddMcpServerModal` 安装写入 `plugin_installation`，同时保留历史 `dxtPath` 行可启动与可清理 (verification: unit, renderer)
- AC5 — 安全 ZIP 解压/目录上限校验（`src/main/utils/zipSafety.ts`）与无状态 `.dxt`/`.mcpb` manifest 校验/替换（`src/main/utils/mcpPackageManifest.ts`）位于 `src/main/utils/`，上传载荷校验归入 `src/main/features/plugins/package/archive.ts`，实现 `src/main/features/plugins/package/` 对 `src/main/ai/` 零导入且 `src/main/ai/` 对 `src/main/features/` 零导入 (verification: unit)
- AC6 — `parsePluginPackage` 支持解析不含 `plugin.json` 的多 Skill 目录与仓库并经由 `PluginManagerService` 安装，涵盖已审批 Agent 工具调用与商店/订阅一键安装的免二次弹窗路径 (verification: unit)
- AC7 — 独立 Skill 安装入口（`skill.install`、`skill.install_from_zip`、`skill.install_from_directory`、`skill.marketplace.install`、`skill.subscription.install`、`skill.import_system` 与 `mcp__skills__install_skill`）的新安装统一经 `PluginManagerService` 写入 `plugin_installation` 与投影 `agent_global_skill` 行，存量非插件行保持可读可改可卸载 (verification: unit, renderer)
- AC8 — Skill 订阅、CherryIN 商店与远程 Skill 拉取迁入 `src/main/features/plugins/` 并复用统一的包拉取与归档原语，将 `src/main/ai/skills/SkillService.ts` 瘦身为纯运行期库查询、发现、投影、镜像导出与对账服务 (verification: unit)
- AC9 — `Settings > Plugins` 提供组件筛选器（全部 / 插件 / Skills / MCP），使纳管后的独立 Skill 与 MCP 包在多组件插件旁仍清晰可查 (verification: renderer)
- AC10 — 全部迁移通过主进程、渲染进程、Electron UI 验证、国际化、Lint 与类型检查门禁，并将本双语 Agent Note 连同 AC1–AC11 证据切换为 `implemented/` (verification: unit, renderer, Electron, docs gate)
- AC11 — 统一组件锚点表 `plugin_component`（`0055_plugin_component.sql`，不在 `agent_global_skill` 上新增列）为插件投影出的 Skill 与 MCP Server 持久化 `(plugin_id, kind, component_key, target_id, relative_path)`，不再把 `plugin:<pluginId>:<serverKey>` 编码写入 `mcp_server.reference`；`AgentGlobalSkillService` 与 `McpServerService` 通过 `LEFT JOIN plugin_component` 派生 `sourcePluginId`（以及 `sourcePluginSkillPath`），同时对迁移前行（`component == null`）兼容回退；Pi Durable、Claude 镜像/导出、`SkillService` 与 `skill.folder.resolve` 直接解析至 `Data/PluginsPackages/<pluginId>/<relativeDir>` 而不向 `Data/Skills/` 拷贝文件，排除出 Claude 可写 `skillRoots` 并在插件升级提交时清理失效的 `Data/Skills/` 拷贝；同时在 `parseMode === 'auto'` 下支持发现独立 `mcp.json` / `.mcp.json` / `mcp_config.json` 包（单独或与 `SKILL.md` 共存） (verification: unit)

## Risks

- **从历史 DXT/MCPB 或多 Skill 源派生包 ID 时的命名冲突**：将任意名称规范化为 Agent Plugins v1.0.0 ID 时可能跨无关包发生撞名；第 1 层依靠预览阶段的升级标识（`isUpgrade`）显式提示，第 2 层需要为独立 Skill 制定确定性且避免无意覆盖的 ID 派生规则。
- **DXT/MCPB 中的 `${user_config.*}` 占位符暂未绑定 UI 表单**：现有 [AddMcpServerModal.tsx](../../../../src/renderer/components/mcp/AddMcpServerModal.tsx) 会直接剔除 `--key=${user_config.*}` 参数；第 1 层沿用同一剔除规则保证迁移行为等价，后续按需补充 `user_config` 到 `settingsSchema` 的映射。
- **两层 PR 之间的中间态**：在第 1 层与第 2 层之间，独立 Skill 仍直接写入 `agent_global_skill`（`sourcePluginId == null`），因此该阶段 Skill 插件护栏仅作用于插件投影来源的 Skill，待第 2 层统一切换全部安装入口。

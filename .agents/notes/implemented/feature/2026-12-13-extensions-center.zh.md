# Agent Note: 统一扩展中心、多源发现与本机工具扫描

Status: implemented

[English](2026-12-13-extensions-center.md) | 中文

## Problem

[Skill 与 MCP 插件迁移](../../implemented/architecture/2026-12-12-skill-mcp-plugin-migration.md)（`PluginManagerService`、[0055_plugin_component.sql](../../../../migrations/sqlite-drizzle/0055_plugin_component.sql) 中的统一 `plugin_component` 表、包内直读零拷贝 Skill 加载以及所有权护栏）已经收口了底层生命周期与存储模型，但前端界面与来源生态仍在两个维度保持割裂：

1. **一级入口与空间割裂**：市场发现在 `/app/marketplace`（[MarketplacePage.tsx](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx)），而已安装管理分散在 [settingsMenu.ts](../../../../src/renderer/components/settingsMenu.ts) 中 `Capabilities` 分组下的三个平级设置菜单（`MCP`、`Skills`、`Plugins`）；同时 `core.app:marketplace`（`/app/marketplace`）未纳入默认 `ui.sidebar_shortcut` 列表及存量升级用户的已保存 `ui.sidebar_shortcut`，除非用户手动固定，否则藏在 Launchpad 内并以 `Marketplace` 名称和 `Store` 图标展示。
2. **添加入口碎片化、归属混淆与历史 `openSettingsTab` 耦合**：包/Skill/MCP 添加能力曾分散在 `InstallPluginDialog.tsx`、[AddMcpServerModal.tsx](../../../../src/renderer/components/mcp/AddMcpServerModal.tsx)、[QuickCreateMcpServerDialog.tsx](../../../../src/renderer/components/mcp/QuickCreateMcpServerDialog.tsx)、`ImportSkillDialog`、[SkillMarketplaceDialog.tsx](../../../../src/renderer/components/resourceCatalog/dialogs/skill/SkillMarketplaceDialog.tsx)（包含 `MarketplacePage` 尚未提供的 `clawhub.ai` 与 GitHub URL 直装能力）与 `SystemSkillDialog`。另一方面，若所有页面统一平铺同一组 5 项菜单会造成跨类型冗余，发现页保留「全部」与不统一高亮标签会割裂筛选，从市场安装的独立技能在插件包装下会以 `v0.0.0` 落入 `插件` 页并缺少技能页的「市场」分类与行图标，本机扫描在 `来源与同步` 下弹模态窗而非独立页，且 MCP 被动连接/详情查询会自动拉起 OAuth 浏览器授权而非由用户点击触发。此外，多处主进程与渲染进程调用方仍通过 `openSettingsTab` / `openSettingsInMainWindow` 跳转 `/settings/mcp*`，而 `normalizeSettingsPath()` 对非 `/settings/*` 路径会静默回退至 `/settings/profile`。
3. **远端市场源与本机扫描覆盖不全**：自定义 Skill 订阅目前仅支持 RSS/JSON Feed 与 GitHub 原始 `SKILL.md`，尚未兼容 Claude Code Marketplace（通过 `owner/repo`、GitHub 链接或 HTTP JSON 接入 `.claude-plugin/marketplace.json`）与无清单多 Skill Git 仓库；[systemSkillSources.ts](../../../../src/main/ai/skills/systemSkillSources.ts) 的本机扫描仅支持单条导入外部工具的 Skills 目录，尚未纳入 `~/.claude.json`、`~/.cursor/mcp.json`、Claude Desktop、VS Code 的本机 MCP 配置与用户自选目录。

## Decision

基于 [PluginManagerService.ts](../../../../src/main/features/plugins/PluginManagerService.ts) 与 [pluginComponent.ts](../../../../src/main/data/db/schemas/pluginComponent.ts) 分两层推进统一 **扩展中心（Extensions Center）**，将 UI 布局收编（**第 1 层**）与多源 Git 市场/本机多工具批量扫描（**第 2 层**）解耦：

### 1. Qoder 风格统一扩展中心与主侧边栏入口（第 1 层）

- **原地升级 `/app/marketplace` 与单标签复用**：直接将 `/app/marketplace` 升级为统一 **扩展** 空间（保留 Launchpad 的 `'marketplace'` 应用 ID 与路由前缀）。在 [useMainWindowNavigation.ts](../../../../src/renderer/hooks/tab/useMainWindowNavigation.ts) 与 [providers.tsx](../../../../src/renderer/components/app/sidebarShortcuts/providers.tsx)（`appProvider` 为 `marketplace` 设置 `matchesTab: (tabUrl) => isExtensionsPath(tabUrl)`）中为 `/app/marketplace*` 增加标签页复用逻辑，点击主侧边栏快捷方式、切换子视图或跳转详情时复用现有扩展中心标签，避免重复开新标签。
- **主侧边栏快捷入口（`core.app:marketplace`）与一次性升级播种**：复用并升级 [SidebarList.tsx](../../../../src/renderer/components/Sidebar/SidebarList.tsx) 中的内置 `core.app:marketplace` 列表项（保持 [SidebarFooter.tsx](../../../../src/renderer/components/Sidebar/SidebarFooter.tsx) 不变），采用 `Blocks` 图标（[sidebarIcons.tsx](../../../../src/renderer/components/app/sidebarIcons.tsx)）、`extensions.title` 文案（[label.ts](../../../../src/renderer/i18n/label.ts)）、`data-ui="sidebar.extensions"` 锚点（[types.ts](../../../../src/renderer/components/Sidebar/types.ts)、[Sidebar.tsx](../../../../src/renderer/components/app/Sidebar.tsx)），支持拖拽排序、右键菜单及 `/app/marketplace*` 标签页复用（[providers.tsx](../../../../src/renderer/components/app/sidebarShortcuts/providers.tsx)）。针对新安装用户，在 [target-key-definitions.json](../../../../scripts/data-classify/data/target-key-definitions.json) 的 `ui.sidebar_shortcut.defaultValue` 末尾（`knowledge` 之后）追加 `sidebar-shortcut:core.app:marketplace` 并重新生成 [preferenceSchemas.ts](../../../../src/shared/data/preference/preferenceSchemas.ts)；针对已存在 `ui.sidebar_shortcut` 记录的升级老用户，通过一次性幂等 `ExtensionsShortcutSeeder`（参照 `scheduledTasksShortcutSeeder.ts` 实现）在缺失时将 `core.app:marketplace` 追加到已有列表末尾，不重排现有快捷方式，且尊重用户后续取消固定。
- **Qoder 风格双区子侧栏与归属分层**：
  - **发现（Discover）**：承接现有 [MarketplacePage.tsx](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx) 市场目录（默认进入「技能」页签，移除冗余的「全部」概览页签，与「智能体」「MCP」并列；统一采用中性来源筛选胶囊样式，移除硬编码 `var(--primary)` 内联背景与刺眼 `variant="default"`；支持通过 `?type=skill&source=<id>` 与 URL 状态联动进入指定来源）。
  - **我的扩展（保留 `插件 / 技能 / MCP` 实时计数，智能体继续保留在主侧栏智能体空间）**：
    - **插件**（[PluginsSettings.tsx](../../../../src/renderer/pages/extensions/plugins/PluginsSettings.tsx) + [PluginSettingsDetail.tsx](../../../../src/renderer/pages/extensions/plugins/PluginSettingsDetail.tsx)）：移除令人困惑的 `全部 | 插件 | 技能 | MCP` 子标签页，并通过共享 `pluginClassification` 规则剔除单独包装的单技能壳子，仅展示真正插件并统计插件数量与「最近安装」条目；`PluginSettingsDetail` 对长描述提供 `line-clamp-3` 折叠展开，隐藏占位 `v0.0.0` 版本标签，并将「清除缓存 / 清除数据 / 卸载」收进开关旁的 `MoreHorizontal` 更多菜单。
    - **技能**（[SkillsSettings.tsx](../../../../src/renderer/pages/extensions/skills/SkillsSettings.tsx) + [SkillDetails.tsx](../../../../src/renderer/pages/extensions/skills/SkillDetails.tsx)，并在扩展中心根挂载 `SkillLauncherProvider`）：新增「市场」标签（`全部 | 市场 | 系统 | 内置`），恢复列表行左侧紧凑图标，将单技能市场包装项标注为「市场」（并带出对应源名称）且支持在技能详情与卡片菜单中通过 `plugin.uninstall` 直接卸载，同时在列表底部渲染独立的 **「来自插件」** 分组承接真正插件投射出的技能。
    - **MCP**（[McpServersList.tsx](../../../../src/renderer/pages/extensions/mcp/McpServersList.tsx) + [McpSettings.tsx](../../../../src/renderer/pages/extensions/mcp/McpSettings.tsx)）：保持非插件服务器的拖拽排序、筛选与 [McpProtocolInstallDialog.tsx](../../../../src/renderer/pages/extensions/mcp/McpProtocolInstallDialog.tsx) 队列处理，在列表下方增加 **「来自插件」** 独立分组；并且禁止被动连接/刷新（`get_version` 传 `connect: false`、`refresh_tools`、`restart`、插件投射及后台预热）自动拉起 OAuth 浏览器，未授权服务展示「待授权」状态，仅由用户显式点击「去授权」调用 `mcp.server.authorize` 触发授权。
  - **来源与同步** 及 **最近安装**：`ExtensionsSourcesPage.tsx` 为 4 个内置源展示对应品牌图标并将「去浏览 ↗」改为应用内 `ChevronRight` 跳转至 `/app/marketplace?type=skill&source=<id>`；在 `来源与同步` 下提供独立的 `/app/marketplace/scan` 本机扫描页面（`ExtensionsScanPage`，原 `SystemSkillDialog` 仅保留给新建智能体使用），且「最近安装」避免同一扩展在插件和技能间重复出现。
- **子侧栏齿轮全局设置浮层**：将 `EnvironmentDependencies.tsx` 检测（`uv` / `bun` / `npx`）、`~/.agents/skills` 外部目录同步开关（`agent.skills.external_export.enabled`）与非插件自定义 MCP 导出 JSON（`serializeMcpServersForExport`）收口至子侧栏顶部齿轮浮层。

### 2. 按页面收敛的 `添加` 入口与两弹窗收口（第 1 层）

- 将顶部共享 **`添加 / 添加 ▾`** 控件（`ExtensionsAddMenu`）按页面上下文收敛展示，避免跨类型平铺冗余项（`插件`：直接安装插件按钮；`来源`：直接添加订阅源按钮；`技能`：创建技能 / 从链接或文件安装 / 扫描本机 AI 工具；`MCP`：添加自定义 MCP / JSON 导入 / 安装 `.dxt` 或 `.mcpb` 安装包；无上下文时保留完整 5 项下拉菜单）：
  1. **从链接或文件安装（弹窗 A）**：支持 Git URL / `owner/repo`、本地目录及 `.zip` / `.dxt` / `.mcpb` / `mcp.json`，通过 `PluginManagerService` 完成预览校验、包身份冲突检查与确认/升级安装。
  2. **添加自定义 MCP 服务器（弹窗 B）**：合并 [QuickCreateMcpServerDialog.tsx](../../../../src/renderer/components/mcp/QuickCreateMcpServerDialog.tsx)（HTTP/SSE 与 STDIO 表单及整行命令行解析）与 [AddMcpServerModal.tsx](../../../../src/renderer/components/mcp/AddMcpServerModal.tsx)（JSON 导入标签页）；若用户向弹窗 B 拖入 `.zip` / `.dxt` / `.mcpb` 包，自动切换并移交至弹窗 A。
  3. **创建技能**：通过 `SkillLauncherProvider` 触发 Agent 生成或新建本地可编辑 `SKILL.md`。
  4. **扫描本机 AI 工具**：导航至 `/app/marketplace/scan` 独立本机扫描页（第 1 层保留系统 Skill 发现，第 2 层扩展为多工具 MCP/Skills 批量扫描）。
  5. **添加市场 / 订阅源**：兼容 Claude Code Marketplace（`.claude-plugin/marketplace.json` / `marketplace.json`，支持 `owner/repo` 短写、GitHub 仓库 URL 或直接 JSON 链接），并向下兼容 GitHub `SKILL.md` 仓库及 JSON Feed / RSS 2.0，支持按需通过 `PluginManagerService` 安装其中插件/合集条目。
- 完整保留 [SkillMarketplaceDialog.tsx](../../../../src/renderer/components/resourceCatalog/dialogs/skill/SkillMarketplaceDialog.tsx) 当前提供的 `clawhub.ai` 与 GitHub URL 直装能力，确保整合无功能回退。

### 3. 移除 Settings 重复入口、路由兼容重定向、搜索适配与一次性 Spotlight 引导（第 1 层）

- **移除 Settings 中 `MCP / Skills / Plugins` 入口**：从 [settingsMenu.ts](../../../../src/renderer/components/settingsMenu.ts) 彻底移除整个 `Capabilities` 分组。
- **保持设置搜索与旧路由跳转兼容**：
  - 移除或更新 `McpSettings/mcp.search.ts`，使 [settingsSearchIndex.test.ts](../../../../src/renderer/pages/settings/settingsSearch/__tests__/settingsSearchIndex.test.ts) 保持通过，并扩展 [SearchResultsPage.tsx](../../../../src/renderer/pages/settings/settingsSearch/SearchResultsPage.tsx)（或索引分发）使搜索 MCP / Skills / 插件直接跳转至扩展中心。
  - 将 `/settings/mcp*`、`/settings/skills*` 与 `/settings/plugins*` 路由保留为透明重定向至 `/app/marketplace/...`，完整保留查询参数（`?protocolInstallRequestId`、`?autoEnable`、`?scope`）与实体 ID（`$serverId`、`$skillId`、`$pluginId`）。
  - 将内部与主进程跳转调用方（[toast.ts](../../../../src/renderer/services/toast.ts)、[mcpStatusTool.tsx](../../../../src/renderer/components/composer/tools/definitions/mcpStatusTool.tsx)、[errorClassifier.ts](../../../../src/renderer/utils/errorClassifier.ts)、[doctorContent.ts](../../../../src/renderer/utils/doctor/doctorContent.ts)、[ProtocolService.ts](../../../../src/main/services/protocol/ProtocolService.ts)、[NavigateTool.tsx](../../../../src/renderer/components/chat/messages/tools/NavigateTool.tsx) 与 [navigationPath.ts](../../../../src/shared/utils/navigationPath.ts)）从 `openSettingsTab` / `openSettingsInMainWindow` 迁移为支持 `/app` 的 `openRoute` / `openRouteInMainWindow`。
- **一次性 Spotlight 迁徙引导（遵循 [product-guide](../../../../.agents/skills/product-guide/SKILL.md)）**：
  - 将带 4px `ResizeObserver` 动态挖空的聚光灯遮罩（`fixed z-[79]`、`rounded-full`）与单卡 Popover（`304px` / `w-76`，`side="bottom" align="start" alignOffset={-4} sideOffset={12}`）锚定至主侧边栏 `SidebarList` 中的 `[data-ui~="sidebar.extensions"]`。
  - 严格限定**仅对升级老用户触发**，基于已有持久化状态判定（存在任意非内置 MCP 服务器、非内置 Skill、已安装外部插件或自定义订阅源）并结合渲染层持久化标志 `ui.extensions.nav_guide_seen`，且仅在该快捷方式仍显示在侧边栏（`[data-ui~="sidebar.extensions"]` 已挂载）时展示；新安装用户绝不触发，任一关闭方式（主按钮点击、遮罩外点击、目标按钮透传点击、Escape）后不再重复弹出。
  - 在 `useMandatoryGateOpen()` 或其他弹窗打开期间自动延后展示，并在编码实现前先在 `.context/` 下生成并确认亮/暗双色视觉预览图。

### 4. 多源 Git 市场与本机多工具批量扫描（第 2 层，零 SQLite DDL 迁移）

- **零 SQLite DDL / 存量行迁移策略**：
  - 保持现有 SQLite 表结构（`plugin_installation`、`plugin_component`、`agent_global_skill`、`mcp_server`）不变。存量用户自建 Skill（`sourcePluginId == null`）保持 `read_write` 可编辑语义；从外部工具扫描导入的自定义 MCP 服务器写入 `installSource = 'manual'` 并以 `provider`（如 `'Cursor'`、`'Claude Code'`）与 `reference`（源配置位置）记录溯源，避免修改 `mcp_server` 的 SQLite `install_source` `CHECK` 约束重建表或将可调参数的 MCP 锁死在插件中。
  - 向后兼容扩展 `ui.marketplace.skill_sources` 偏好结构（旧条目默认按 `kind: 'feed'` 读取），支持 `kind: 'feed' | 'git-marketplace' | 'git-skills' | 'local-dir'`，新增用户自选本机扫描目录偏好，并将拉取索引缓存在 `CacheService` 中（可随时清理重建）。
- **无大文件传输的 Git 仓库四形态统一探测**：
  - 复用 [skillRemoteSource.ts](../../../../src/main/features/plugins/skills/skillRemoteSource.ts) 的 `git clone --filter=blob:none --no-checkout` + `checkoutSparse` 机制与 [parser.ts](../../../../src/main/features/plugins/package/parser.ts) 边界校验，按优先级探测仓库结构：
    1. 存在 `.claude-plugin/marketplace.json` 或根 `marketplace.json` → **标准 Git 市场源（`git-marketplace`）**。
    2. 存在根 `plugin.json` 或 `manifest.json` → **单个插件包**（进入安装预览）。
    3. 无上述清单但扫描到多个 `SKILL.md` → **合成 Skill 市场源（`git-skills`）**：解析各目录 frontmatter（`name`、`description`、`version`、`author`、`tags`）、`relativePath` 与 `commitSha` 生成标准市场索引；用户在「发现」页点击单张卡片时仅按 `relativePath` 稀疏检出并通过 `PluginManagerService`（`parseMode: 'skills-only'`）按需单装，同时在弹窗 A 提供次选项将整仓作为技能集合包全量安装。
    4. 仅存在单个根级 `SKILL.md` → **单个 Skill 包**（进入安装预览）。
  - 刷新市场源时先比对远端 `commitSha`，未变更则直接命中缓存短路。
- **本机多工具批量扫描与差异同步**：
  - 扩展 [systemSkillSources.ts](../../../../src/main/ai/skills/systemSkillSources.ts)，除既有工具 Skills 目录外，纳入本机 MCP 配置文件（`~/.claude.json`、`~/.cursor/mcp.json`、Claude Desktop `claude_desktop_config.json`、VS Code `mcp.json` 与用户自选目录）。
  - 按工具来源分组展示并支持批量多选导入与状态标注（`未导入` / `已导入` / `本机源有更新` / `存在同名冲突`）。导入的 Skill 交由 `PluginManagerService` 记录来源路径与 `contentHash` 以支持一键同步更新；导入的 MCP 写入独立 `manual` 配置，绝不回写修改外部工具配置文件。

## Alternatives considered

- **采用 Claude Desktop 式极简单页列表（`Your plugins` + `Discover`）**：未采用。Cherry Studio 已具备百级 Skill 列表、带拖拽排序与环境检测的 STDIO MCP、自建可编辑 Skill 以及后续即将接入的 `mini_app` / 钩子 / 渠道扩展，Qoder 式左侧双区分类计数更有利于承载高信息密度并平滑复用既有详情页。
- **在 Settings 保留 `MCP / Skills / Plugins` 入口，或在 `SidebarFooter` 放置固定不可排序的扩展按钮**：未采用。Settings 保留旧入口会延续概念分裂；而在 `SidebarFooter` 放置固定按钮会破坏与主侧边栏应用列表的视觉一致性和可拖拽/可取消固定能力，且与 Launchpad 中的 `core.app:marketplace` 形成重复入口。通过复用 `SidebarList` 中的 `core.app:marketplace`、追加至默认值末尾并配合不重排已有快捷方式的一次性 `ExtensionsShortcutSeeder`，既保证入口触达又尊重用户排序与取消固定。
- **新增 SQLite DDL 迁移重建 `mcp_server` 的 `CHECK` 约束或强迁存量本地 Skill 为只读插件**：未采用。强制把本地自写 Skill 迁入插件体系会使其变成 `read_only` 破坏编辑流；把扫描导入的自定义 MCP 塞入插件也会锁死参数；采用 Preference 向后兼容扩展与 `CacheService` 索引可在零表结构风险下满足溯源与更新检测需求。

## Consequences

- **残留 `openSettingsTab` 调用方回归**：若存在尚未迁移的调用方继续向 `openSettingsTab` 传入 `/settings/mcp*`，在缺少兼容性处理时可能因 `normalizeSettingsPath` 回退 `/settings/profile`；通过保留 `/settings/{mcp,skills,plugins}*` 重定向及全量审计 `DoctorNavigateTarget` / IPC 路由调用方来缓解（`AC4`）。
- **大仓库索引耗时与越界风险**：恶意或体量较大的 Git 仓库可能拖慢索引；通过 `--filter=blob:none --no-checkout`、仅稀疏检出清单与 `SKILL.md`、文件数/体积上限、`parser.ts` 路径 Containment 校验以及 `commitSha` 缓存短路来缓解（`AC6`、`AC7`）。
- **Spotlight 引导误触发、用户取消固定或不同侧栏形态下的对齐偏移**：若仅凭缺少 `seen` 标志判断会导致新装误弹，用户取消固定 `core.app:marketplace` 后将不存在目标节点，且 `icon` / `full` / 悬浮侧栏宽度变化会改变目标坐标；通过依据持久化业务状态判定老用户资格、在 `[data-ui~="sidebar.extensions"]` 未挂载时跳过渲染（且 `ExtensionsShortcutSeeder` 仅运行一次以尊重取消固定）、使用 `ResizeObserver` 跟踪挖空位置并按 [product-guide](../../../../.agents/skills/product-guide/SKILL.md) 在 Electron 亮/暗模式下实测全部形态来缓解（`AC1`、`AC5`、`AC10`）。

## Verification

- AC1 — `src/main/data/db/seeding/seeders/extensionsShortcutSeeder.ts`、`src/main/data/db/seeding/seeders/__tests__/extensionsShortcutSeeder.test.ts`、`src/renderer/pages/extensions/ExtensionsLayout.tsx`、`src/renderer/pages/extensions/__tests__/ExtensionsCenter.test.tsx`、`src/renderer/pages/extensions/ExtensionsSourcesPage.tsx`、`src/renderer/pages/extensions/__tests__/ExtensionsSourcesPage.test.tsx`、`src/renderer/pages/extensions/ExtensionsScanPage.tsx`、`src/renderer/pages/marketplace/MarketplacePage.tsx` 与 `src/renderer/pages/marketplace/__tests__/MarketplacePage.test.tsx` 实现并验证了主侧边栏 `core.app:marketplace` 入口、一次性升级播种、标签复用与双区扩展中心导航。
- AC2 — `src/renderer/pages/extensions/plugins/PluginsSettings.tsx`、`src/renderer/pages/extensions/plugins/PluginSettingsDetail.tsx`、`src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx`、`src/renderer/pages/extensions/skills/SkillsSettings.tsx`、`src/renderer/pages/extensions/skills/__tests__/SkillsSettings.test.tsx`、`src/renderer/pages/extensions/mcp/McpServersList.tsx`、`src/renderer/pages/extensions/mcp/McpSettings.tsx`、`src/renderer/pages/extensions/mcp/__tests__/McpServersList.test.tsx`、`src/renderer/pages/extensions/mcp/__tests__/McpSettings.test.tsx`、`src/renderer/pages/extensions/ExtensionsSettingsPopover.tsx`、`src/main/ai/mcp/McpRuntimeService.ts` 与 `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts` 验证了插件、技能、MCP、子侧栏齿轮设置浮层以及显式 `mcp.server.authorize` 授权。
- AC3 — `src/renderer/components/extensions/ExtensionsAddMenu.tsx`、`src/renderer/components/extensions/InstallExtensionDialog.tsx`、`src/renderer/components/extensions/AddCustomMcpDialog.tsx`、`src/renderer/components/extensions/AddSubscriptionDialog.tsx` 与 `src/renderer/components/extensions/__tests__/AddSubscriptionDialog.test.tsx` 覆盖了按上下文收敛的添加菜单、两弹窗收口、Claude Code Marketplace 源以及 `clawhub.ai`/GitHub URL 直装。
- AC4 — `src/renderer/components/settingsMenu.ts`、`src/renderer/pages/settings/settingsSearch/extensionsSearch.ts`、`src/renderer/pages/settings/settingsSearch/__tests__/settingsSearchIndex.test.ts` 与 `src/renderer/pages/extensions/__tests__/ExtensionsCenter.test.tsx` 覆盖了设置菜单移除、设置搜索跳转扩展中心、旧 `/settings/{mcp,skills,plugins}*` 路由重定向及 `/app` 路由辅助函数迁移。
- AC5 — `src/renderer/components/extensions/extensionsNavGuide.ts`、`src/renderer/components/extensions/__tests__/extensionsNavGuide.test.tsx` 与 `src/renderer/components/onboarding/__tests__/OnboardingGuideHost.test.tsx` 验证了仅限升级老用户的资格判定、侧边栏锚点检查、门控/弹窗延后及关闭后持久化 `ui.extensions.nav_guide_seen`。
- AC6 — `src/main/features/plugins/package/sourceFetcher.ts`、`src/main/features/plugins/__tests__/sourceFetcher.test.ts`、`src/main/features/plugins/skills/claudeMarketplaceParser.ts` 与 `src/main/features/plugins/skills/__tests__/claudeMarketplaceParser.test.ts` 验证了无 blob 稀疏检出对 `git-marketplace`、`git-skills`、单插件包与单 `SKILL.md` 包的四形态探测。
- AC7 — `src/main/features/plugins/skills/skillSubscriptionCatalog.ts`、`src/main/features/plugins/skills/__tests__/skillSubscriptionCatalog.test.ts`、`src/main/features/plugins/PluginManagerService.ts` 与 `src/main/features/plugins/__tests__/PluginManagerService.test.ts` 验证了零 SQLite DDL 迁移的偏好源存储、`CacheService` 的 `commitSha` 快速刷新以及按需单装与整仓安装路径。
- AC8 — `src/main/ai/mcp/localMcpDiscovery.ts`、`src/main/ai/mcp/__tests__/localMcpDiscovery.test.ts`、`src/main/features/plugins/discovery/localPluginDiscovery.ts`、`src/main/features/plugins/discovery/__tests__/localPluginDiscovery.test.ts` 与 `src/renderer/pages/extensions/ExtensionsScanPage.tsx` 验证了多工具 Skill 与 MCP 配置发现、差异状态标注及不改写外部配置的批量导入。
- AC9 — `src/renderer/i18n/locales/en-us.json`、`src/renderer/i18n/locales/zh-cn.json`、`src/renderer/pages/extensions/__tests__/ExtensionsCenter.test.tsx` 与 `src/main/features/plugins/__tests__/PluginManagerService.test.ts` 覆盖了扩展中心多语言文案同步与主/渲染进程单测。
- AC10 — `src/renderer/components/extensions/__tests__/extensionsNavGuide.test.tsx`、`src/renderer/pages/extensions/__tests__/ExtensionsCenter.test.tsx`、`scripts/docsGovernance/verify-agent-note-format.ts` 与 `scripts/docsGovernance/verify-agent-note-transitions.ts` 覆盖了扩展中心流程、Spotlight 引导行为与笔记迁移门禁校验。

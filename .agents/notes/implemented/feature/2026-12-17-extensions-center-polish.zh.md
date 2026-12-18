# Agent Note: 扩展中心布局、导航与列表打磨

Status: implemented

[English](2026-12-17-extensions-center-polish.md) | 中文

## Problem

[统一扩展中心](../../proposed/feature/2026-12-13-extensions-center.md)把「发现」「我的扩展」「来源与同步」放进了同一个侧栏，但里面的页面看起来仍像几个独立产品：

1. **同一个选择有两套导航。** 发现页用页内胶囊在技能、智能体、MCP 之间切换，其他页面都从左侧子导航进入。发现页没有页面标题，容器比「我的扩展」更宽，技能目录叠了四层导航（类型、来源、分类、分组标题）。
2. **列表结构不一致。** 插件、技能、MCP、来源和扫描都是整行单列、带分割线。各页的图标尺寸、行内边距、圆角、标题到列表的距离（8–26 px）和搜索形态（发现页是完整搜索框，其他页是收起的图标）都不同。MCP 的类型标签和版本放在独立列；插件列表每行重复「配置」；技能在开关旁边用文字显示「立即试用」。
3. **信号被误读。** 「最近安装」的绿点像未读提醒；MCP 导航图标比 lucide 图标更亮；技能导航图标与资源目录里技能用的 `ToolCase` 不一致；已安装的勾悬停时变红。
4. **信息缺口。** 智能体目录加载前数量显示 `—`；39 个智能体分类和长尾技能分类挤满筛选行；技能详情弹窗的分类信息重复且互相矛盾；发现页的智能体不能就地新建或导入；用户创建的智能体只能在智能体工作区管理。
5. **来源与扫描。** 内置来源和自定义来源上下堆叠，没有自定义来源时放一张大插图；扫描页默认打开「全部」，它只是把同样的分组叠在一起，并且每组只显示两行。

2026-12-17 与需求方评审了一个静态原型，逐页对比现状和提案，每项改动都有独立开关。

## Decision

扩展中心界面在原有结构上打磨。数据模型、IPC 和偏好设置都没有变化；改动只在渲染进程，复用 `@cherrystudio/ui` 组件和现有 token。

### 导航与页面框架

- 左侧子导航列出 `发现 → 技能 / 智能体 / MCP` 和 `我的扩展 → 插件 / 技能 / 智能体 / MCP`，数量来自 `useMarketplaceCounts`；发现页显示页面标题，不再有页内类型胶囊。
- `我的扩展 → 智能体` 在 `/app/marketplace/agents` 渲染设置形态的智能体目录，带说明提示和与发现页相同的「添加」菜单（新建或导入智能体），智能体工作区的「管理智能体」跳转到这里。
- 所有扩展页面使用不滚动的 `SettingsContentBody width="wide"`（`max-w-5xl`），只有列表区域滚动，标题到第一行标签或列表 12 px，标签到列表 12 px，行间距 8 px。
- 技能使用 `ToolCase`，MCP 图标使用 `--muted-foreground`，最近安装显示来源仓库头像（`getSkillSourceAvatarUrl`）或类型图标，不再用圆点。

### 列表

- `src/renderer/components/extensions/ExtensionsList.tsx` 统一提供行、网格、胶囊标签和圆形操作的样式以及 `ExtensionsRowAction`。插件、技能、智能体、MCP、内置来源、自定义来源和扫描候选都渲染为无边框两列行（圆角 14 px、内边距 10 px × 12 px、外扩 12 px、悬停用 `--accent`、无分割线），容器宽度达到 640 px 时切成两列，并保留原有虚拟列表。
- 列表和发现卡片使用同一种 40 px、圆角 14 px 的前导图标；技能行显示来源仓库头像（内置技能用 Cherry 图标）；MCP 行对内置服务使用发现页的图标（否则依次用 logo、仓库所有者的 GitHub 头像或首字母），名称后显示类型标签，名称下方显示版本。
- 只有图标的行尾操作统一为带提示的 28 px 圆形按钮（「立即试用」和智能体「去对话」用对话图标，插件「配置」用箭头，删除自定义来源用垃圾桶）；「更多」在行悬停或获得焦点时出现。
- 「我的扩展」各页使用与发现页相同的 `ResourceCatalogSearchInput` 搜索框。

### 发现页

- 技能：来源选择器是分类行开头的下拉菜单（`SkillSourceMenu`）；分类按数量排序，少于五个技能的领域归入「其他」；分组标题显示数量；没有图标的技能使用首字母方块；精选卡片显示作者和下载量。
- 技能详情：推荐理由、Stars 和来源解析为独立字段，分类改为标题旁的徽标，不再重复。
- 智能体：39 个上游分组映射为 14 个分类；目录加载前也显示数量；「添加」菜单可以新建或导入智能体；卡片只保留一个添加操作（复制描述只在详情弹窗里）。
- 卡片操作是 28 px 圆形图标按钮，用提示显示名称；已安装的对勾悬停时变成中性色 ×。MCP 来源标签和分类筛选一样是胶囊，「添加」按钮保持实心。

### 来源与扫描

- 来源：`内置市场源` 和 `自定义来源` 是带数量的胶囊标签，默认打开内置市场源；没有自定义来源时使用共享 `EmptyState` 并提供添加操作。
- 扫描：标签依次为 `技能`、`MCP`、`插件` 并显示数量，没有「全部」；默认打开 `技能`，所选标签下列出全部候选，不再折叠。

## Alternatives considered

- **保留发现页的页内类型胶囊，只调整样式。** 否决：用户仍要在两套导航之间做同一个选择；原型显示带数量的侧栏行更容易浏览。
- **把发现页搜索框收成图标，与「我的扩展」一致。** 需求方在评审中否决：完整搜索框更容易找到，因此改为「我的扩展」采用完整搜索框。
- **智能体只留在智能体工作区。** 否决：用户创建的智能体和技能、MCP 一样是已安装资源，「管理智能体」原本就打开同一个目录。
- **把可选视觉方案放到偏好设置里。** 否决：样式不需要按用户开关，需求方选择直接采用。
- **发现页卡片使用圆形图标操作。** 实现时被采用的可选视觉方案取代，卡片改用文字「安装」/「配置」按钮。

## Consequences

- [扩展中心 Spec](../../proposed/feature/2026-12-13-extensions-center.md) 仍处于 proposed 状态，由另一位贡献者负责；本笔记取代了其中的发现页标签、智能体位置和列表样式，相互重叠的在途改动可能需要变基。
- 分类合并和 39→14 的智能体映射是作用于远端目录的展示规则；上游新增分类在映射更新前归入「其他」。
- 两列布局让每行宽度减半，名称、描述和扫描路径会更早截断；完整文本仍可在提示、详情或导入弹窗中查看。
- 智能体管理从页内视图移到了扩展路由。
- `AgentImportPopup` 移到 `src/renderer/components/popups/`，发现页和数据设置可以共用，不再跨页面导入。

## Verification

- AC1 — #28629 的扩展侧栏和 `useMarketplaceCounts` 渲染测试，以及侧栏行、数量、页面标题和头像的浅色/深色 Electron 截图。
- AC2 — #28629 的 `AgentPage` 测试 "opens agent management in Extensions from the entity rail when sessions are on the right" 和 #28641 的 `ResourceGrid` 测试 "starts a chat from a settings Agent row without opening the editor"，以及「我的扩展 → 智能体」的 Electron 截图。
- AC3 — #28638 和 #28641 中发现页、插件、技能、智能体、MCP 的 Electron 截图，以及本层来源和扫描页在统一框架和两列行下的截图。
- AC4 — #28641 中插件、技能、MCP 搜索框、行操作和 MCP 版本行的渲染测试，以及「更多」和提示的 Electron 悬停检查。
- AC5 — #28638 的 `MarketplacePage`、`RegistrySkillsCatalog` 和 `MarketplaceSkillDialog` 测试，其中分类排序测试在注入故障（忽略最小数量）时会多出 `Legal` 胶囊而失败。
- AC6 — #28638 的 `marketplaceTemplateCatalog` 和 `MarketplaceTemplates` 测试（包括 "keeps the card to a single add action"），以及发现页智能体的 Electron 截图。
- AC7 — #28638 中作者/下载量行、圆形图标卡片操作、胶囊 MCP 标签和实心「添加」按钮的浅色/深色 Electron 截图。
- AC8 — `ExtensionsSourcesPage.test.tsx` 的 "opens on built-in registries and shows counted Built-in / Custom tabs"，以及 `ExtensionsCenter.test.tsx` 中覆盖标签顺序、默认 `技能` 和 "lists every candidate in the selected tab without collapsing" 的扫描测试；注入故障（扫描默认 `插件`、插件只取两项、来源默认 `自定义`）时这些测试会失败。
- AC9 — 每一层都运行了 `pnpm i18n:check`、`pnpm typecheck:web`、`oxlint` 和受影响的渲染进程 Vitest 文件。
- AC10 — 浅色和深色 Electron 截图作为验证产物发布在 #28638、#28641 和本层 PR 上，本次迁移通过 `pnpm agent-notes:check-transition` 和 `pnpm docs:check`。

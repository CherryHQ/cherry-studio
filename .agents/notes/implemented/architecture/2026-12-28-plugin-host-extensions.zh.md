# Agent Note: 内置插件和打包插件共用的宿主扩展协议

Status: implemented

[English](2026-12-28-plugin-host-extensions.md) | 中文

[插件发现决策](../feature/2026-12-30-official-plugin-discovery.md)将浏览入口移到「发现」，在下载前提供版本资料。本文继续规定确认和激活边界。

[首发简化决策](../simplification/2026-12-29-plugin-contribution-declarations.md)移除闲置的 GitHub UI 入口，统一 Worker ID 的来源。[单入口决策](../simplification/2026-12-30-official-plugin-page-entry.md)将视图选择交给插件。显式展示位置、已验证的图标和用户偏好仍须保留。

[在线更新决策](2026-12-29-official-plugin-online-updates.md)为已安装的插件提供更新，保留首次安装流程、显式展示位置和用户偏好。

[首发契约](../simplification/2026-12-28-official-plugin-contract-v1.md)移除隐式面板与启动项。宿主仍负责展示位置和用户偏好覆盖。

[Git 官方包决策](2026-12-28-git-official-package.md)取消 Git 的内置例外。Git 与 GitHub 独立安装，现有仓库操作和工作树安全规则继续适用。

[退役内置插件迁移决策](2026-12-31-retired-builtin-official-migration.md)会为从 `v2.2.12` 升级且曾启用 `builtin.vcs` 或 `builtin.github` 的配置在启动时自动下载、验签、安装并启用对应官方包。全新配置以及此前未启用的配置仍须在「发现」页手动安装。

## 问题

在最初的独立包中，用户安装并启用 GitHub 后打开“创建项目”，看到 GitHub 排在 Git 前面，图标变成了拼图。用户尚未选择显示 PR 徽标，侧栏就已经显示了它。独立包应能还原预期布局，无需桌面端再随附一套 GitHub 实现。

## 现状与证据

以下记录对应变更前的 `bf2119fcb98f`。[内置注册入口](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/index.ts)和[打包版提供方](../../../../plugins/github/src/server/surfaces.tsx)最终进入同一注册表。开关摘要 Worker 得到的注册声明完全相同。内置 UI 导入了三份 SVG，打包时移除了这条导入路径，却没迁移图标。[归档读取器](../../../../packages/agent-plugin-format/src/archive.ts)已经接受 `assets/*.svg`，但[清单解析结果](../../../../packages/agent-plugin-format/src/manifest.ts)只保留 ID、版本和扩展字段。`v2.2.10` 至 `v2.2.12` 标签都包含静态注册。当时仅[试跑入口](../../../../scripts/official-plugins/trialMain.ts)接入了签名包安装流程。

| 验证方式 | 结果 |
| --- | --- |
| 把原有的工作区来源 `order`、徽标 `defaultVisible`、设置 `descriptionKey` 或独立面板交给[发布声明校验](../../../../src/shared/utils/pluginSurfaces.ts)。 | 四项均被拒绝。[适配器](../../../../src/renderer/components/plugins/surfaceModule.tsx)默认开启徽标，还根据 `summary ?? header` 推导面板。面板丢失独立标题、工作区条件和概览快捷入口。 |
| 比较 Git（10）和 GitHub（20）在打包丢失 GitHub 顺序后的排列。 | [注册时](../../../../src/renderer/services/plugins/pluginActivation.ts)缺省值为 100。[向导](../../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceCreateDialog.tsx)又按缺省值 0 排了一次。 |
| 检查普通包和 Worker 包，再试着用 `routes: []` 注册徽标。 | 两种[构建](../../../../plugins/github/vite.config.ts)都没打入 SVG。翻译过滤规则还丢掉了 `plugin.description` 和 `setup.*`。空路由无法通过校验。临时凑一条路由，[SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts) 又会要求对应的 HTML 文件。 |
| 分别在未安装 CLI 和未登录时打开选择器。 | 两者都返回同一种失败。[WorkspaceSource](../../../../src/renderer/components/plugins/WorkspaceSource.tsx) 只提供“重试”。打包版设置表单也丢失了[状态卡](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/GitHubSettingsCard.tsx)。 |
| 对照[内置选择器](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx)和[徽标](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/GitHubPrSidebarBadge.tsx)，查看私有仓库和 PR 状态。 | 打包版仓库选项丢失了所有者头像、私有标识和建议项目图标。徽标只剩状态文本和色调。 |

## 限界上下文与领域模型

**插槽**是宿主提供的位置。**贡献**是插件在该处注册的具名入口。插件、插槽和局部贡献 ID 共同确定持久身份。**发布**是宿主在某次激活代次接纳的一组贡献。**挂载**是视图的一次展示。固定入口和显隐偏好的寿命都长于发布和挂载。

**路由**标识包内的目的地。多个入口可以打开同一目的地。变更路由、标题、语言、渲染方式或行顺序，都不能改变贡献身份。工作区来源、来源提供的仓库选项、已受理的克隆任务各有自己的身份。

## 所有权与边界

| 所有者 | 负责写入 | 消费方 |
| --- | --- | --- |
| 插件作者和构建工具 | 包身份和图标资源、类型化插槽声明、本地化默认值、包内入口引用 | 包读取与激活流程 |
| 插件服务端 | 限定范围的业务事实、配置引导、选项和动作目标 | 宿主发布流程与工作区向导 |
| 宿主领域与注册表 | 插槽允许的形态、唯一归属、可用条件、顺序和用户覆盖值 | 启动台、设置、侧栏、概览、面板和向导 |
| [GenUI 内容表达协议](2026-12-28-gen-ui-content-protocol.md) | 展示树和手势的含义 | 已选定插槽中的宿主控件 |
| WebView | 页面布局、CSS 和临时选区 | 隔离页面，产生外部效果须经宿主批准 |

## 不变量

1. 每项贡献同一时间只有一个生效的所有者。只有宿主能向窗口挂载控件。声明不能授予执行权。
2. 优先使用用户保存的选择，其次是贡献明确指定的默认值，最后是插槽默认值。注册表只排序一次。是否加入概览由插件显式声明，与面板顺序无关。
3. 徽标、摘要、设置分区或工作区来源均可脱离页面独立存在。面板或启动项需要已验证的 `apps/index.html`。单独声明摘要不会生成启动入口或面板。
4. 包图标、仓库头像和文档内语义图标各有来源。任何图片或已存偏好都不能标识当前业务操作的目标。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Resume[Authorized installed release] -->|Offline restart| Server
  Browse[Open official catalog] --> Check[Host verifies and selects compatible offers]
  Check -->|Unavailable or invalid| Retry[No new offer]
  Retry -->|Retry| Check
  Check -->|User confirms download| Package[Verify archive and preview permissions]
  Package -->|Cancelled or expired| Discard[Discard preview]
  Package -->|User confirms installation| Catalog[Installed disabled with identity and artwork]
  Catalog -->|User enables| Server[Active server publication]
  Server -->|Validated contributions| Registry[Host slot registry]
  Registry -->|Availability and preferences| Entry[Visible entry]
  Catalog -->|Default artwork| Entry
  Entry -->|Compact content| View[Host control or GenUI]
  Entry -->|Repository choice| Wizard[Workspace wizard]
  View -->|Bound selection| Gate[Host checks current target]
  Entry -->|Explicit page| Gate
  Gate -->|Authorized destination| Page[Isolated WebView with apps/index.html]
  Gate -->|Stale| Refresh[Refresh and wait for a new gesture]
```

替换所有者之前先校验整组候选贡献。贡献冲突或缺少必需文档时拒绝候选版本。只有旧代次仍获授权时才保留它。可选图标缺失时仅该处降级。停用或替换时，一并撤销视图、绑定、选项句柄和页面调用身份。保留目录展示信息和偏好。已受理的克隆或智能体回合继续由所属领域管理。

## 可证伪假设与重审条件

第二个插件应当能单独发布构建状态徽标，无需 HTML、Worker、GitHub 字段或修改宿主。若其中任何一项成为必要条件，先找到隐含依赖，再考虑扩展 SDK。若切换筛选会重新注册插槽或丢失固定入口，就说明生命周期划分有误。

## 考虑过的替代方案

给 GenUI 增加 GitHub 图标仍会留下排序和设置问题。把内置版偏好映射给另一个所有者，会为一次布局调整长期保留特例。随包保留一份休眠的实现仍然绑定桌面端发版。在窗口内加载外部 React 会恢复[已退役的渲染进程依赖](2026-12-18-official-plugin-distribution-and-server.md)。

## 决策

### 复用现有插槽契约

内置插件沿用 `defineSlot`、[领域插槽令牌](../../../../src/renderer/utils/agentPluginSlots.ts) 和 `ctx.slots.register`。[服务端声明](../../../../packages/plugin-sdk/src/server/surfaces.ts)与内置插件共用[可序列化的插槽字段](../../../../packages/protocol/src/domain/pluginSlots.ts)，遵循 [SDK 归属规则](../../../../packages/plugin-sdk/README.md)。[注册表](../../../../src/renderer/services/plugins/uiContributions.ts)应用用户偏好。React 组件、解析函数和服务回调留在各自的执行端。

服务端一次注册一组贡献，窗口把宿主组件接到已有插槽令牌。只有数据跨 IPC 传递。以下示例节选默认使用包内图标。

```ts
ctx.registerSurfaces({
  declaration: {
    badge: { id: 'pr-status', labelKey: 'sidebar.badge.pr_status.label', order: 20, defaultVisible: false },
    summary: { id: 'github-pr-summary', labelKey: 'details.pr.list_title', icon: 'pull-request' },
    panel: { id: 'github-pr', titleKey: 'panel.title', order: 40, overview: { order: 40 }, requiresWorkspace: true },
    i18n
  },
  identity, read, readPage
})
```

服务端提供仓库选项。徽标、顶部操作和摘要共享同一次限定范围的读取，其中包括[已声明的 Worker](2026-12-27-plugin-slot-web-worker.md) 所需的降级视图。刷新只更新内容。宿主根据 `scope.workspacePath` 判断面板及其概览快捷入口是否可用。没有有效选择时，概览快捷入口打开摘要。只有已绑定的选择才能打开 PR 详情页。

### 插槽默认值与包内资源

- 向导沿用注册表的顺序。插件分别按需声明面板和启动项。宿主校验文档和动作绑定，插件解析目的地。
- 保留已验证的 `plugin.json` 中的 `displayName` 和可选的 `description`，缺少显示名称时使用插件 ID。无需激活服务端，目录就能显示这些信息和默认图标。
- GitHub 将默认图标 `icon.svg` 和各入口的 `pr-review.svg`、`issues.svg` 打入 `com.cherryai.studio/assets/`。只解析包内已验证的图片。[适配器](../../../../src/renderer/components/plugins/surfaceModule.tsx)依次选用入口图标、插件图标、宿主默认图标。控件保留语义图标。禁止任意文件路径、远程品牌图标地址和 HTML 注入。
- 设置与向导共用已翻译的账号级引导，分别说明如何处理缺少 CLI、未登录和暂时失败。宿主可在没有会话时重新检查状态，且不会执行展示的命令。
- 每个选项可携带头像、私有标识和建议的项目图标。保留用户手动选择的图标。预检、重试和克隆仍通过[不透明的选项句柄](../../../../src/main/services/plugins/WorkspaceChoices.ts)解析。即使另一站点提供同名选项，也拒绝已失效的选择。

## 兼容性与迁移

[发布协议](2026-12-27-plugin-ui-surfaces.md)继续负责激活、限定范围读取、页面审批和已受理任务。桌面端不注册或打包这两个插件的实现。激活的插件包发布各自的入口。宿主拒绝旧式插槽标签和路由表。面板和启动入口分别由 `panel` 和 `launchpad` 显式声明。新增字段必须声明兼容的宿主范围。

固定入口、徽标开关和概览布局按原插件与贡献 ID 保存。新地址使用自己的默认值。保留原有数据，不复制偏好、凭据、授权或存储。用户仓库留在宿主管理的原路径。本次收窄[分发迁移方案](2026-12-18-official-plugin-distribution-and-server.md)，并仅替换 [Git 集成决策](../feature/2026-12-03-git-github-plugins.md)中的 GitHub 启动方式。

### 用户主动安装

打开[官方目录](../../../../src/renderer/pages/marketplace/MarketplacePlugins.tsx)时，主进程使用宿主内置公钥校验签名索引。列表只显示未撤销且兼容桌面端、SDK、平台和渠道的版本。索引不可用时无法新安装。已启用的包通过本地校验后可以离线恢复。启动应用或浏览常规设置都不会下载插件包。

下载前展示「官方」标签、版本和下载大小。安装确认和成功通知优先显示已校验包中的名称，缺失时使用目录名称，最后才回退到插件 ID。无论显示哪个名称，宿主始终将授权绑定到已核验的插件身份。主进程选择来源、验证包内容，返回绑定当前窗口且有时限的权限预览。取消即释放预览。用户再次确认同一版本和权限后才安装，安装后保持停用。只有用户打开启用开关后才首次执行服务端，随后复用正常启动恢复流程。启用已验签的插件后，宿主即可运行它声明的 Worker。渲染进程不能指定公钥、任意下载地址或可执行代码。

## 后果

发布桌面版前，公开目录必须提供两个插件各自的兼容签名版本。用户分别安装、启用，再选择快捷入口和徽标。各插件包维护自己的图标和翻译。

## 验证

[桌面回放](https://github.com/CherryHQ/cherry-studio/pull/30637/artifacts/1)使用临时签名密钥、本地目录、模拟 CLI 和全新用户目录。验证范围是安装和激活流程，公共目录的可用性另行确认。

- AC1 — `SurfacePublication.test.ts` 分别发布不带 HTML 的徽标、摘要、设置区和工作区来源，拒绝页面跳转。缺少必需文档时整组发布失败。
- AC2 — `build.test.ts` 和 `PluginSurfaceSlots.test.tsx` 验证包内图标与各入口的回退行为。[桌面对照](https://github.com/CherryHQ/cherry-studio/pull/30636/artifacts/1)中 Git 排在前，GitHub 显示自己的图标，停用后仍能辨认。服务端版和Worker 版使用同一组插槽 ID。
- AC3 — `PluginSurfaceSlots.test.tsx` 验证徽标的默认值、面板标题、工作区条件和独立的概览排序。补充测试中未选中目标时面板显示摘要，页面打开次数为零。用户打开徽标后，同一次读取显示 PR 42 和两项失败的检查。
- AC4 — 试跑构建阻止桌面端导入 GitHub。`PluginRegistryService.test.ts` 验证注册的服务端、仓库和工作树的独立目录。新用户目录只有 Git，没有 GitHub。偏好仍归原所有者。
- AC5 — GitHub 的 `surfaces.test.ts` 区分缺少 CLI、未登录和暂时失败。登录后重新检查可见私有仓库和头像。`WorkspaceSelector.test.tsx` 验证手选图标不会被覆盖，`PluginSurfaceSlots.test.tsx` 验证账号重置后清除选择。
- AC6 — 宿主只通过显式入口打开页面，拒绝隐式展示声明。`officialManifest.test.ts`、`officialDownload.test.ts` 和 `PluginManagerService.test.ts` 覆盖引擎范围、可用版本和Worker 激活。GitHub 包的 Worker 和静态降级视图使用同一组[插槽 ID](../../../../plugins/github/src/slots.ts)。
- AC7 — `PluginManagerService.test.ts` 拒绝已取消、过期和来自其他窗口的预览。[安装记录](https://github.com/CherryHQ/cherry-studio/pull/30635/artifacts/1)显示，点击下载前只有目录请求。确认安装后开关保持关闭，直到用户主动启用。
- AC8 — 下载前过滤不兼容版本。目录缺失或无效时没有可下载的包。恢复已签名的测试目录后重试成功。停用后重启没有恢复 GitHub。

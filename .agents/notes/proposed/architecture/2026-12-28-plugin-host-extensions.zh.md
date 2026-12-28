# Agent Note: 内置插件和打包插件共用的宿主扩展协议

Status: proposed

[English](2026-12-28-plugin-host-extensions.md) | 中文

## 问题

用户安装并启用 GitHub 后打开“创建项目”，看到 GitHub 排在 Git 前面，图标变成了拼图。用户尚未选择显示 PR 徽标，侧栏就已经显示了它。独立包应能还原预期布局，无需桌面端再随附一套 GitHub 实现。

## 现状与证据

在 `bf2119fcb98f`，[内置注册入口](../../../../plugins/github/src/ui/index.ts)和[打包版提供方](../../../../plugins/github/src/server/surfaces.tsx)最终进入同一注册表。开关摘要 Worker 得到的注册声明完全相同。内置 UI 导入了三份 SVG，打包时移除了这条导入路径，却没迁移图标。[归档读取器](../../../../src/main/features/plugins/package/official/archive.ts)已经接受 `assets/*.svg`，但[清单解析结果](../../../../src/main/features/plugins/package/official/manifest.ts)只保留 ID、版本和扩展字段。 `v2.2.10` 至 `v2.2.12` 标签都包含静态注册。目前仅[试跑入口](../../../../scripts/official-plugins/trialMain.ts)接入了签名包安装流程。

| 验证方式 | 结果 |
| --- | --- |
| 把原有的工作区来源 `order`、徽标 `defaultVisible`、设置 `descriptionKey` 或独立面板交给[发布声明校验](../../../../src/shared/utils/pluginSurfaces.ts)。 | 四项均被拒绝。[适配器](../../../../src/renderer/components/plugins/surfaceModule.tsx)默认开启徽标，还根据 `summary ?? header` 推导面板。面板丢失独立标题、工作区条件和概览快捷入口。 |
| 比较 Git（10）和 GitHub（20）在打包丢失 GitHub 顺序后的排列。 | [注册时](../../../../src/renderer/services/plugins/pluginActivation.ts)缺省值为 100。[向导](../../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceCreateDialog.tsx)又按缺省值 0 排了一次。 |
| 检查普通包和 Worker 包，再试着用 `routes: []` 注册徽标。 | 两种[构建](../../../../plugins/github/vite.config.ts)都没打入 SVG。翻译过滤规则还丢掉了 `plugin.description` 和 `setup.*`。空路由无法通过校验。临时凑一条路由，[SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts) 又会要求对应的 HTML 文件。 |
| 分别在未安装 CLI 和未登录时打开选择器。 | 两者都返回同一种失败。[WorkspaceSource](../../../../src/renderer/components/plugins/WorkspaceSource.tsx) 只提供“重试”。打包版设置表单也丢失了[状态卡](../../../../plugins/github/src/ui/GitHubSettingsCard.tsx)。 |
| 对照[内置选择器](../../../../plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx)和[徽标](../../../../plugins/github/src/ui/GitHubPrSidebarBadge.tsx)，查看私有仓库和 PR 状态。 | 打包版仓库选项丢失了所有者头像、私有标识和建议项目图标。徽标只剩状态文本和色调。 |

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
3. 徽标、摘要、设置分区或工作区来源均可脱离页面独立存在。页面需要已声明的路由和已验证的 HTML。单独声明摘要不会生成启动入口或面板。
4. 包图标、仓库头像和文档内语义图标各有来源。任何图片或已存偏好都不能标识当前业务操作的目标。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Builtin[Built-in Git] --> Registry[Host slot registry]
  Browse[Open official catalog] --> Check[Host verifies and selects compatible offers]
  Check -->|User confirms download| Package[Verify archive and preview permissions]
  Package -->|User confirms installation| Catalog[Installed disabled with identity and artwork]
  Catalog -->|User enables| Server[Active server publication]
  Server -->|Validated contributions| Registry
  Registry -->|Availability and preferences| Entry[Visible entry]
  Catalog -->|Default artwork| Entry
  Entry -->|Compact content| View[Host control or GenUI]
  Entry -->|Repository choice| Wizard[Workspace wizard]
  View -->|Bound selection| Gate[Host checks current target]
  Entry -->|Explicit page| Gate
  Gate -->|Valid route| Page[Isolated WebView]
  Gate -->|Stale| Refresh[Refresh and wait for a new gesture]
```

替换所有者之前先校验整组候选贡献。贡献冲突或声明的页面缺失时拒绝候选版本。只有旧代次仍获授权时才保留它。可选图标缺失时仅该处降级。停用或替换时，一并撤销视图、绑定、选项句柄和页面调用身份。保留目录展示信息和偏好。已受理的克隆或智能体回合继续由所属领域管理。

## 可证伪假设与重审条件

第二个插件应当能单独发布构建状态徽标，无需 HTML、Worker、GitHub 字段或修改宿主。若其中任何一项成为必要条件，先找到隐含依赖，再考虑扩展 SDK。若切换筛选会重新注册插槽或丢失固定入口，就说明生命周期划分有误。

## 考虑过的替代方案

给 GenUI 增加 GitHub 图标仍会留下排序和设置问题。把内置版偏好映射给另一个所有者，会为一次布局调整长期保留特例。随包保留一份休眠的实现仍然绑定桌面端发版。在窗口内加载外部 React 会恢复[已退役的渲染进程依赖](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)。

## 提案

### 复用现有插槽契约

保留 `defineSlot`、[各领域的插槽令牌](../../../../packages/plugin-sdk/src/ui/agent/index.ts)、`ctx.slots.register` 和[注册表](../../../../src/renderer/services/plugins/uiContributions.ts)。每个插槽的可序列化字段只定义一次，两条注册路径共同使用。[服务端声明](../../../../packages/plugin-sdk/src/server/surfaces.ts)只传递这些值，不再重写插槽及其默认值。按 [SDK 归属规则](../../../../packages/plugin-sdk/README.md)，通过 `@cherrystudio/protocol` 共享公共值类型。React 组件、解析函数和服务回调留在执行它们的一侧。

服务端一次注册一组贡献，窗口把宿主组件接到已有插槽令牌。只有数据跨 IPC 传递。以下示例节选默认使用包内图标。

```ts
ctx.registerSurfaces({
  declaration: {
    routes: [{ id: 'detail' }],
    badge: { id: 'pr-status', labelKey: 'sidebar.badge.pr_status.label', order: 20, defaultVisible: false },
    summary: { id: 'github-pr-summary', labelKey: 'details.pr.list_title', icon: 'pull-request' },
    panel: { id: 'github-pr', titleKey: 'panel.title', order: 40, overview: { order: 40 }, requiresWorkspace: true },
    i18n
  },
  identity, read, readPage
})
```

服务端提供仓库选项。徽标、顶部操作和摘要共享同一次限定范围的读取，其中包括[单独获准的 Worker](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) 所需的降级视图。刷新只更新内容。宿主根据 `scope.workspacePath` 判断面板及其概览快捷入口是否可用。没有有效选择时，概览快捷入口打开摘要。只有已绑定的选择才能打开 PR 详情页。

### 去掉相互冲突的默认行为

- 删除向导二次排序、强制显示徽标、隐式生成面板和路由数量下限。保留对已声明页面和动作的路由校验。
- 保留已验证的 `plugin.json` 中的 `displayName` 和可选的 `description`，缺少显示名称时使用插件 ID。无需激活服务端，目录就能显示这些信息和默认图标。
- 将默认图标 `icon.svg` 和各入口的 `pr-review.svg`、`issues.svg` 打入 `com.cherryai.studio/assets/`。只解析包内已验证的图片。[PluginIcon](../../../../src/renderer/components/plugins/PluginIcon.tsx) 依次选用入口图标、插件图标、宿主默认图标。控件保留语义图标。禁止任意文件路径、远程品牌图标地址和 HTML 注入。
- 打包说明和配置引导的翻译。设置与向导共享账号级状态，无需打开会话。在原有设置表单上方展示该状态，区分未安装 CLI、未登录和暂时失败。宿主提供重新检查入口。界面展示的配置命令不得自动执行。
- 每个选项可携带头像、私有标识和建议的项目图标。保留用户手动选择的图标。预检、重试和克隆仍通过[不透明的选项句柄](../../../../src/main/services/plugins/WorkspaceChoices.ts)解析。即使另一站点提供同名选项，也拒绝已失效的选择。

## 兼容性与迁移

[发布协议](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)继续负责激活、限定范围读取、页面审批和已受理任务。Git 保留内置。桌面端移除 GitHub 的服务端和界面注册、宿主别名与样式扫描。只有安装的 `cherry.github` 包能提供 GitHub 功能。旧包声明仅在入口转换一次，新增字段要求兼容的宿主版本范围。

固定入口、徽标开关和概览布局按原插件与贡献 ID 保存。新地址使用自己的默认值。保留原有数据，不复制偏好、凭据、授权或存储。用户仓库留在宿主管理的原路径。本次收窄[分发迁移方案](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)，并仅替换 [Git 集成决策](../../implemented/feature/2026-12-03-git-github-plugins.md)中的 GitHub 启动方式。

### 用户主动安装

用户在插件设置中打开官方目录时，主进程使用宿主固定的公钥验证签名索引。只展示与桌面端、SDK、平台、渠道兼容且未撤销的版本。目录为空或不可用时 Git 仍可使用。启动应用和普通设置浏览均不下载插件包。

用户确认下载前展示 ID、版本和下载大小。主进程选择来源、验证包内容，返回绑定当前窗口且有时限的权限预览。取消即释放预览。用户再次确认同一版本和权限后才安装，安装后保持停用。只有用户打开启用开关后才首次执行服务端，随后复用正常启动恢复流程。Worker 仍需单独批准。渲染进程不能指定公钥、任意下载地址或可执行代码。

## 验收标准

- AC1 — 仅提供徽标的包不带 HTML 也能激活，全程不打开页面。仅提供只读摘要、设置分区或工作区来源时同样成立。已声明的页面缺失时，整组贡献仍不能部分发布。 (verification: SDK 样例和主进程发布测试)
- AC2 — 服务端降级版和 Worker 版均按 Git 在前、GitHub 在后排列，正确展示 Logo、不同的收件箱与 Issues 图标和可辨认的停用目录条目。移除一个可选图标只影响该处。 (verification: 检查包内容并在两种主题下对照相同场景的 Electron 截图)
- AC3 — 无用户偏好时 PR 徽标初始隐藏。开启后从与摘要相同的读取结果中展示 PR 编号和检查状态。面板使用独立标题，需要工作区，并有独立概览快捷入口。没有有效选择时，点击该入口显示摘要。 (verification: 渲染进程插槽测试和显式开启徽标的 Electron 试跑)
- AC4 — 全新桌面端在这两项集成中只注册 Git，宿主产物不导入 GitHub。旧固定入口和徽标开关不能指向其他插件。用户仓库留在原处。 (verification: 桌面构建、注册表和偏好测试)
- AC5 — 未安装 CLI、未登录和暂时失败分别提供对应的恢复路径。登录后重新检查即可加载仓库。私有仓库显示所有者头像和私有标识。头像可作为建议项目图标，不覆盖手动选择。切换账号使仓库选择失效。 (verification: 提供方与工作区测试及 Electron 试跑)
- AC6 — 旧包仍能打开已声明的页面。超出支持范围的宿主保留兼容版本。无论是否批准 Worker，替换版本都产生相同的插槽地址。 (verification: 包兼容性与激活测试)
- AC7 — 浏览时只展示验证通过的兼容版本，确认下载前不获取插件包。取消、预览过期或换窗口均不能安装。确认安装后目录条目可辨认且保持停用，直到用户主动启用。 (verification: IPC 与设置测试、签名包 Electron 试跑)
- AC8 — 目录缺失、无效或不兼容时不提供安装，可重试恢复。停用和重启不会恢复内置 GitHub 或自动启用独立包。 (verification: 信任校验测试与桌面回放)

## 风险

用户需要主动安装 GitHub 并重新选择所需的快捷入口。上线前必须发布兼容的签名版本，否则安装入口无法提供 GitHub。测量归档体积，并在各次挂载间复用已验证的图标。

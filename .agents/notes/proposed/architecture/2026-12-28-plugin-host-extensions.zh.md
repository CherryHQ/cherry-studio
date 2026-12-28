# Agent Note: 内置插件和打包插件共用的宿主扩展协议

Status: proposed

[English](2026-12-28-plugin-host-extensions.md) | 中文

## 问题

用户固定了 GitHub 收件箱，隐藏了 PR 徽标，又在“创建项目”里选了仓库。换成打包插件后，GitHub 排到了 Git 前面，图标变成了拼图。原来的固定入口和显隐偏好也无法再定位到同一项。改变视图的运行位置时，用户应当仍能按原来的方式找到和配置它。

## 现状与证据

在 `bf2119fcb98f`，[内置注册入口](../../../../plugins/github/src/ui/index.ts)和[打包版提供方](../../../../plugins/github/src/server/surfaces.tsx)最终进入同一注册表。开关摘要 Worker 得到的注册声明完全相同。内置 UI 导入了三份 SVG，打包时移除了这条导入路径，却没迁移图标。[归档读取器](../../../../src/main/features/plugins/package/official/archive.ts)已经接受 `assets/*.svg`，但[清单解析结果](../../../../src/main/features/plugins/package/official/manifest.ts)只保留 ID、版本和扩展字段。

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
  Builtin[Built-in slot registration] --> Registry[Host slot registry]
  Package[Verified package] --> Catalog[Catalog identity and artwork]
  Package --> Server[Active server publication]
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

给 GenUI 增加 GitHub 图标只能修复一张截图，设置、排序和固定入口问题仍然存在。分别维护内置版和打包版的默认值会再次造成偏移。在窗口内加载外部 React 会恢复[已退役的渲染进程依赖](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)。每个徽标都用 WebView 会让每个可见会话多出一个页面实例。

## 提案

### 复用现有插槽契约

保留 `defineSlot`、[各领域的插槽令牌](../../../../packages/plugin-sdk/src/ui/agent/index.ts)、`ctx.slots.register` 和[注册表](../../../../src/renderer/services/plugins/uiContributions.ts)。每个插槽的可序列化字段只定义一次，两条注册路径共同使用。[服务端声明](../../../../packages/plugin-sdk/src/server/surfaces.ts)只传递这些值，不再重写插槽及其默认值。按 [SDK 归属规则](../../../../packages/plugin-sdk/README.md)，通过 `@cherrystudio/protocol` 共享公共值类型。React 组件、解析函数和服务回调留在执行它们的一侧。

下面是目标写法示意。构建工具解析资源、Worker 和页面引用。服务端通过现有激活流程发布数据。函数不跨 IPC 传递，服务端也不导入渲染进程 SDK。窗口将宿主自己的渲染组件接到已有令牌。

```ts
ctx.slots.register(agentWorkspaceSourceSlot, {
  id: 'github-repo', labelKey: 'workspace.source.github_repo.label', order: 20,
  icon: asset('icon.svg'), source: githubRepositories
})
ctx.slots.register(agentSessionSidebarBadgeSlot, {
  id: 'pr-status', labelKey: 'sidebar.badge.pr_status.label', order: 20,
  defaultVisible: false, view: genui(PrBadge)
})
ctx.slots.register(agentSessionDetailsSlot, {
  id: 'github-pr-summary', labelKey: 'details.pr.list_title',
  view: worker(ReviewSummary, { fallback: reviewList })
})
ctx.slots.register(agentRightPanelSlot, {
  id: 'github-pr', titleKey: 'panel.title', order: 40, overview: { order: 40 },
  requiresWorkspace: true, view: webview('detail')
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

[现有发布决策](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)继续负责激活、限定范围的读取、页面审批和已受理任务。本次只替换丢失信息的映射。宿主先支持新声明，插件再发布。旧读取器会拒绝未知字段，因此包需声明兼容的宿主版本范围。旧声明只在入口转换一次，保留旧包的导航行为。试跑期间继续默认使用内置 GitHub。

仅对宿主认可的 GitHub 替换关系，将先前的内置版和打包版展示键映射到同一逻辑入口。例如 `builtin.github` / `pr-review` 和 `cherry.github` / `plugin.cherry.github.inbox` 指向同一个收件箱。这一规则适用于[固定入口](../../../../src/renderer/components/app/sidebarShortcuts/providers.tsx)、[徽标偏好](../../../../src/renderer/utils/chat/sessionShowHelpers.ts)和概览布局。目标端已有的用户选择优先。保留原键以便回滚。不得借此转移授权、账号、存储或令牌，也不得按同名匹配任意插件。

先统一插槽字段，删除重复默认值。随后恢复入口图标、位置和已保存的偏好，再补齐配置引导与工作区选项。每一步都用相同的账号、仓库、语言、主题和偏好对照内置版。

## 验收标准

- AC1 — 仅提供徽标的包不带 HTML 也能激活，全程不打开页面。仅提供只读摘要、设置分区或工作区来源时同样成立。已声明的页面缺失时，整组贡献仍不能部分发布。 (verification: SDK 样例和主进程发布测试)
- AC2 — 内置版、打包降级版和 Worker 版均按 Git 在前、GitHub 在后排列，正确展示 Logo、不同的收件箱与 Issues 图标以及可辨认的停用目录条目。移除一个可选图标只影响该处。 (verification: 检查包内容并在两种主题下对照相同场景的 Electron 截图)
- AC3 — 无用户偏好时 PR 徽标初始隐藏。开启后从与摘要相同的读取结果中展示 PR 编号和检查状态。面板使用独立标题，需要工作区，并有独立概览快捷入口。没有有效选择时，点击该入口显示摘要。 (verification: 渲染进程插槽测试和显式开启徽标的 Electron 试跑)
- AC4 — 固定入口、显式徽标选择和自定义概览布局在切换所有者、重启及回滚后仍然生效，没有重复入口。旧代次无法再分发动作。 (verification: 渲染进程偏好样例和打包版 Electron 回放)
- AC5 — 未安装 CLI、未登录和暂时失败分别提供对应的恢复路径。登录后重新检查即可加载仓库。私有仓库显示所有者头像和私有标识。头像可作为建议项目图标，不覆盖手动选择。切换账号使仓库选择失效。 (verification: 提供方与工作区测试及 Electron 试跑)
- AC6 — 旧包仍能打开已声明的页面。超出支持范围的宿主保留兼容版本。无论是否批准 Worker，替换版本都产生相同的插槽地址。 (verification: 包兼容性与激活测试)

## 风险

去掉默认行为可能暴露依赖意外可见性的测试，需要实际操作用户开关。错误的身份映射可能让固定入口指向别处，因此无法匹配的偏好应保留但不生效。新图标会增大包体积，应测量归档大小，并在多次挂载之间复用已验证的资源。

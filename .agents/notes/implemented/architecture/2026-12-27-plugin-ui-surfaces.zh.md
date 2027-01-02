# Agent Note: 宿主插槽与 WebView 中的外部插件界面

Status: implemented

[English](2026-12-27-plugin-ui-surfaces.md) | 中文

## 问题

用户看到 PR 42 的检查失败，打开差异，选中几行向智能体提问。点击时列表可能重排，提交前分支可能前进，智能体工作时页面可能关闭。每一步都要保留原目标，只释放自己拥有的资源。

## 现状与证据

原内置 [GitHub 注册入口](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/index.ts) 包含启动台页面、顶栏操作、会话详情、徽标、面板与工作区选择。旧版[抽屉](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubPrAgentDrawer.tsx) 内嵌宿主对话。[工作区选择器](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx) 提供预检和准备回调。两种依赖都无法直接经 JSON 传递。

旧版[徽标](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubPrSidebarBadge.tsx)和[摘要](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubPrSummarySection.tsx)使用相同的会话与工作区缓存键，但各自管理刷新。两者都要在页面打开之前更新，因此外部页面不能独占这份数据。

## 限界上下文与领域模型

### 发布、展示与任务

插件领域决定当前哪个扩展可以向某个位置提供内容。视图领域决定用户在该位置看到什么。业务领域决定一行对应哪个 PR。智能体和工作区领域决定接收任务后如何执行。

| 领域概念 | 身份与寿命 |
| --- | --- |
| 生效中的发布 | 一个插件 ID 和一次激活代次拥有一组已注册贡献。该代次退役时整组失效。 |
| 插槽与贡献 | 宿主定义位置、容量和可用形态。一次发布内的贡献 ID 标识向该插槽提供的一项内容。 |
| 展示实例 | 同一窗口内范围相同的订阅者共用数据源实例、已接纳快照和绑定。每次挂载各自管理局部视图状态。最后一个订阅者退出时释放数据源。 |
| 动作绑定 | 宿主将实例当前版本中的动作引用关联到已校验业务目标。所属发布、实例或版本失效时，绑定随之失效。 |
| 页面 | 插件定义的路由在[共用入口](../simplification/2026-12-30-official-plugin-page-entry.md)中选择视图。打开的页面拥有临时选区和订阅。重开路由产生新的调用方。 |
| 已受理任务 | 智能体回合或克隆操作有独立 ID。所属领域独立于发起页面决定完成与取消。 |

发布和展示实例是两个聚合。宿主先校验整组贡献再对外展示。每个实例同时替换文档与绑定。即使某窗口尚未重绘，撤销也要在动作分发时生效。

## 所有权与边界

沿用[模块边界](2026-12-02-plugin-module-boundaries.md)。每次交接都明确由谁作决定。

| 所有者 | 接收 | 结果与限制 |
| --- | --- | --- |
| GitHub 服务 | 账号、工作区和会话范围 | 提供一版 PR 事实。徽标与摘要是该版本的两种投影。 |
| [GenUI](2026-12-27-gen-ui-composition.md) | 展示文档和本地编辑 | 返回可读树或操作意图，无权批准路由。 |
| 插件宿主 | 已识别调用方的注册或手势 | 管理顺序、可见性、焦点、无障碍和降级。解析有效绑定或拒绝请求。 |
| 插件页面 | 已批准路由与限定上下文 | 管理页面样式与选区。仅在用户明确操作时请求插入草稿。 |
| 智能体会话 | 带版本的代码片段，以及后续独立的发送命令 | 保留已有草稿。负责提交、审批、停止与回放。 |
| 工作区向导 | 仓库选择结果 | 按操作 ID 管理预检、准备、进度和取消。 |

## 不变量

1. 同一插槽中的一项贡献同一时间只有一个所有者。停用的代次不能再次发布。
2. 宿主确定调用方、窗口、账号和适用范围。按有效代次、展示实例、版本和动作查找绑定。行号和复制的引用均不能证明身份。
3. PR 目标包含 Git 站点、仓库和编号。代码片段还要固定提交、文件、差异侧和行范围。不得静默指向新提交。
4. 关闭页面释放其订阅。关闭行为不能提交草稿、取消已受理回合或重放写操作。
5. 只有内置插件可直接在窗口的 React 树中注册 React 视图。视图声明不能授予服务端执行权。外部视图不能向宿主传入可执行回调。

## 生命周期、故障与恢复

```mermaid
sequenceDiagram
  participant D as GitHub
  participant H as Host
  participant V as GenUI
  participant P as Page
  participant A as Agent
  D->>H: Snapshot 7 with PR 42
  H->>V: Present revision 7
  D->>H: Snapshot 8 reorders rows
  V->>H: Open from revision 7
  H-->>V: Reject stale intent and present 8
  V->>H: Open PR 42 from revision 8
  H->>P: Open validated target
  P->>H: Add excerpt at commit A
  H->>A: Append to draft
  A->>A: User sends
  P->>H: Close page
  H-->>A: Session remains active
```

| 事件 | 所有者处理 | 恢复 |
| --- | --- | --- |
| 贡献无效或冲突 | 发布前拒绝候选集合。 | 原所有者仍获授权时保留，否则显示插槽降级内容。 |
| 迟到点击或来源断连 | 拒绝旧操作，断连期间暂停外部操作。 | 获取当前快照并重建绑定，等待用户重新操作。 |
| 切换账号或工作区 | 切换前清除旧投影并撤销相关绑定。 | 旧请求即使版本更高也丢弃，按新范围重新获取。 |
| 页面崩溃 | 释放调用身份和订阅。 | 允许重新校验并打开路由，不自动重试写入。 |
| 停用、卸载或升级 | 退役发布，撤销绑定，关闭所属页面并释放订阅。 | 新代次重新注册。已受理任务遵循所属领域的现有策略。 |

## 可证伪假设与重审条件

固定会话列表，对照迁移前后的数据请求数、挂载页面数与残留订阅数。未打开详情就需挂载页面才能更新徽标，或释放后仍有订阅，都说明归属划分有误。若第二个插件需要传 GitHub 字段，重审导航契约。

## 考虑过的替代方案

[官方插件平台](2026-12-18-official-plugin-distribution-and-server.md) 已退役外部 React 链接方案，因为它让独立发布依赖渲染进程的模块导出。每行嵌入 WebView 会增加大量页面实例。用通用文档表达差异编辑器又会迫使宿主承担选区与虚拟滚动。[MiniMax 扩展](https://code.minimax.cn/docs/extension/overview) 和[轻应用](https://code.minimax.cn/docs/miniapp/overview) 展示了两种职责。Cherry 可以复用既有服务，无需每个插件启动本地 HTTP 服务。

## 决策

按交互归属选择展示方式。宿主在插槽中渲染紧凑值和 GenUI 文档。隔离 WebView 承载完整页面。两者使用相同范围内的业务事实。

已验签且启用的官方插件还可以通过 [Web Worker](2026-12-27-plugin-slot-web-worker.md) 根据局部手势更新动态顶部操作或摘要。宿主仍负责插槽注册、渲染和动作校验。宿主只加载签名包中声明的 Worker 入口。

```mermaid
flowchart TD
  Service[Plugin data] --> Snapshot[Scoped snapshot]
  Snapshot --> Badge[Host badge]
  Snapshot --> Header[GenUI header]
  Snapshot --> Summary[GenUI summary]
  Header --> Gate[Host action check]
  Badge -->|page only| Gate
  Summary --> Gate
  Gate -->|page| Page[WebView detail]
  Snapshot -->|selected action tab| Tab[Host panel tab]
  Gate -->|command| Operation[Bound Server operation]
  Gate -->|host| Diff[Native diff]
  Gate -->|stale| Refresh[Refresh snapshot]
  Page -->|gesture-gated action| PageGate[Host gesture and model revalidation]
  PageGate -->|validated excerpt| Draft[Host draft]
  PageGate -->|validated command| Create[Revalidate and run once]
  Draft -->|user sends| Agent[Agent session]
```

**发布。** [GitHub 提供方](../../../../plugins/github/src/server/surfaces.tsx)在服务端初始化时注册展示位置，生成快照时绑定动作目的地。[SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts) 校验完整声明，把动作绑定到窗口、激活代次、实例和版本。同一窗口内，[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) 让会话、工作区、环境和语言相同的徽标、GenUI 顶部操作和摘要共用一次读取。有订阅时每分钟刷新一次。切换语言会刷新显示内容，同时保留该会话和工作区中的最新选择。先前点击的结果不能覆盖后来的选择和已保存的评审记录。插件只为原账号恢复已保存的评审目标。检测到账号或 CLI 凭据变化时，宿主会撤销旧选择、页面和动作绑定。如果两次检查之间退出后又以同一账号和同一凭据登录，宿主无法察觉这次退出。

**页面。** [PluginPageService](../../../../src/main/services/plugins/PluginPageService.ts) 让每个打开的页面独占一个内存分区，每次打开都分配新的源。Electron 会保留分区直到进程退出。宿主等上个页面关闭并清空分区数据后再复用分区，使分区数量随并发峰值增长。页面不加载预处理脚本，禁止直连外网。页面从自己的源读取模型，自行管理样式和选区。收件箱、议题、差异与创建表单由 WebView 承载。设置、顶栏命令和对话由宿主渲染。启动台页面把搜索词交给提供方，提供方先搜索再限制结果数。刷新与重试会重新读取模型，页面无需跳转。

**手势门控的页面动作。** [PageActions](../../../../src/main/services/plugins/PageActions.ts) 将每次操作绑定到当前显示的页面模型；当 [PluginPageService](../../../../src/main/services/plugins/PluginPageService.ts) 消费该来宾页一次新鲜的单次用户手势（鼠标左键抬起、`Enter` 按下或 `Space` 抬起）后即直接执行，不再弹出宿主底部二次确认条。服务端在执行前仍校验账号、路由、目标和参数，宿主在转发窗口动作前仍复核身份与权限。经校验的 `https:` 外链直接在主进程通过 `MainWindowService.openWebsite(url, true)` 打开。创建 PR 仍要求本地分支与目标仓库同名上游同步、沿用精确目标分支名，并在已有匹配 PR 时拒绝创建。引用仅包含完整源码行且受宿主长度上限约束，保留所选差异侧的原始路径；宿主仅在在线且原输入框存活时直接追加到草稿，发送草稿仍是独立的用户操作。高风险页内操作（如合并 PR、关闭、回滚、删除分支）由页面自带的确认控件负责，目录选择与永久删除会话等宿主对话框仍在来宾页外部执行。页面挂起或关闭时会取消进行中的宿主动作。

**工作区。** [WorkspaceChoices](../../../../src/main/services/plugins/WorkspaceChoices.ts) 在同一窗口、同一次登录期间为每个仓库选项保留一个不透明令牌。编辑失败任务时，加载到后续页就能恢复原选择。更换主机或登录身份会让旧令牌失效，即使仓库名称相同也需要重新选择。提供方在预检和克隆时都使用已核实的主机。宿主按窗口和操作 ID 分发进度和取消请求。页面关闭后，已接收的任务仍由原所有者管理。

**面板标签。** 插件可以在 `read` 返回的页面 `SurfaceAction` 上附带可选的 `tab` 标签文字和图标。宿主校验后会在选中时立即展示，并在后续表面刷新时同步更新（即使面板处于后台非激活状态）。在同一作用域和身份下重复激活相同已授权目标时，宿主复用原有选择令牌，保留页面内未提交草稿；发生全量重置时，同步清空激活与后台标签的元数据。GitHub 在标签中显示 PR 编号和状态，检查结果独立展示。

**徽标导航。** [徽标契约](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge)允许插件为会话徽标绑定一个页面或面板摘要列表（`opensSummary`）。仅关联一个评审时，GitHub 直接打开该编号的 PR 详情；关联多个评审时，打开右侧面板的 PR 摘要列表（在不支持 `supportsBadgeSummary` 的旧宿主上回退为打开编号 PR）。激活徽标会选中它所属的会话。如果用户随后切换会话，迟到的响应不能在新会话中打开面板。

**作者入口。** 徽标和固定入口使用声明的属性。插件用 [GenUI TSX](2026-12-27-gen-ui-composition.md) 编排动态顶部操作和摘要，宿主将可序列化节点映射到当前主题的 Cherry 组件。GitHub 插件根据当前分支选择查看或创建入口，独立列出会话关联的 PR。页面单独打包自己的脚本和 CSS。页面脚本不能成为插槽回调。

## 兼容性与迁移

[插槽交互](2026-12-31-plugin-slot-interactions.md)把操作绑定到当前快照及显示它的插槽。服务端按已挂载插槽的需求并集读取。只有页面操作需要面板和选择令牌。命令和原生差异查看无需创建 WebView。

首次交付时 GitHub 为内置插件。[隔离试跑](../../../../docs/dev/references/plugin/README.md#run-the-packaged-github-trial)省去内置注册，安装校验过的独立包。包校验和服务端信任规则继续生效。不支持的入口不能回退到宿主执行。

[宿主扩展协议](2026-12-28-plugin-host-extensions.md)将 GitHub 从静态注册改为手动安装，并调整打包声明到插槽的映射。本决策继续约束激活、限定范围的读取、动作校验、页面隔离和已受理的任务。

## 后果

没有挂载页面时，紧凑插槽也能更新。页面崩溃后重新打开会读取当前模型，尚未保存的页面状态可能丢失。宿主保留原草稿及其提交版本。页面隔离不覆盖服务端，也不授予额外的服务端权限。

## 验证

打包试跑在 macOS arm64 上使用本地 GitHub CLI 样例与回环模型。宿主、页面、确认、会话和重启均在 Electron 中执行。没有创建远程 PR。

- AC1 — `bash scripts/official-plugins/trial.sh --verify` 观察到页面挂载数为零时，徽标与摘要从两项失败同步变为通过。顶部操作打开 PR 42，当前分支没有开放的 PR 时切换为创建入口，列表仍保留会话关联的 PR。重排后 43 位于 42 之前，点击 42 仍显示 PR 42。
- AC2 — `src/main/services/plugins/__tests__/SurfacePublication.test.ts`、`PluginPageService.test.ts` 与 `src/renderer/components/plugins/__tests__/PluginSurface.test.tsx` 覆盖错误调用方、复制的引用、退役代次及资源释放。Electron 中禁用插件后，页面和动作均消失。
- AC3 — `scripts/official-plugins/trialCheck.mjs` 验证页面样式隔离、原草稿文字保留，以及请求中的提交、文件、差异侧与行号。选区超长时引用按钮禁用。确认过程中断网，草稿保持原样。按下回车才开始对话回合。关闭面板后，回放会检查已保存的助手回复，确认它包含最后一段文本，且状态为 `success`。`plugins/github/tests/reviewPage.test.ts` 校验文件重命名前后两侧的预览长度上限，并区分字节数和行数限制。`surfaces.test.ts` 覆盖截断的行、路径末尾空格和仅元数据发生变化的文件。`PluginPage.test.tsx` 覆盖输入框替换、页面挂起和结果乱序返回。
- AC4 — `PluginPageService.test.ts` 验证并发进度和取消其中一项后另一项能完成。[打包试跑](../../../../scripts/official-plugins/trialCheck.mjs)使用本地模拟的 CLI。收到 7,000 个字符的 Git 日志后，宿主仍能上报下一条进度。取消第二个任务的身份验证后，第一个克隆仍在进行，直到登录状态变化。`PluginSurfaceSlots.test.tsx` 与 Electron 向导回放验证了编辑失败任务时能恢复第二页的原仓库，切换主机后不会自动选中同名仓库。
- AC5 — `bash scripts/official-plugins/trial.sh --verify` 覆盖设置、两个启动台页面、顶栏创建、一次确认命令及会话恢复。回放确认收件箱会提示部分加载失败，搜索能找到首批结果以外的议题，检查列表只加载一部分时仍能看到总体失败状态，创建页会显示已有的 PR。`githubAdapter.test.ts` 验证执行时的上游仓库和分支、已确认的目标分支名及已有 PR 冲突。两个同时打开的页面使用不同分区。关闭再打开其中一个页面时，宿主复用分区并分配新源，旧页面的 Cookie 已清除。`plugins/github/tests/build.test.ts` 校验独立服务端和唯一的 HTML 入口，不链接外部 React。
- AC6 — `src/main/services/plugins/__tests__/SurfacePublication.test.ts` 和 `src/renderer/components/plugins/__tests__/PluginSurfaceSlots.test.tsx` 验证账号切换、替换插件时订阅方看到的整组贡献，以及切换会话后迟到的选择结果。`PluginSurface.test.tsx` 忽略已退役范围迟到的更高版本。测试延迟第一次点击的响应，验证只保存并打开第二次点击的目标。`plugins/github/tests/build.test.ts` 用两个不同账号读取同一条存储记录。
- AC7 — `scripts/official-plugins/trialCheck.mjs` 让页面崩溃并重新打开。页面读取最新提交，草稿仍引用旧提交。试跑宿主在检查仓库前记录命令启动，在执行成功后记录完成。回放覆盖崩溃恢复和应用重启，确认命令只启动一次、完成一次，`gh pr create` 只调用一次。

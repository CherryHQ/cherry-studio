# Agent Note: 宿主插槽与 WebView 中的外部插件界面

Status: implemented

[English](2026-12-27-plugin-ui-surfaces.md) | 中文

## 问题

用户看到 PR 42 的检查失败，打开差异，选中几行向智能体提问。点击时列表可能重排，提交前分支可能前进，智能体工作时页面可能关闭。每一步都要保留原目标，只释放自己拥有的资源。

## 现状与证据

[GitHub 注册入口](../../../../plugins/github/src/ui/index.ts) 包含启动台页面、顶栏操作、会话详情、徽标、面板与工作区选择。[抽屉](../../../../plugins/github/src/ui/GitHubPrAgentDrawer.tsx) 内嵌宿主对话。[工作区选择器](../../../../plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx) 提供预检和准备回调。两种依赖都无法直接经 JSON 传递。

[徽标](../../../../plugins/github/src/ui/GitHubPrSidebarBadge.tsx)和[摘要](../../../../plugins/github/src/ui/GitHubPrSummarySection.tsx)使用相同的会话与工作区缓存键，但各自管理刷新。两者都要在页面打开之前更新，因此外部页面不能独占这份数据。

## 限界上下文与领域模型

### 发布、展示与任务

插件领域决定当前哪个扩展可以向某个位置提供内容。视图领域决定用户在该位置看到什么。业务领域决定一行对应哪个 PR。智能体和工作区领域决定接收任务后如何执行。

| 领域概念 | 身份与寿命 |
| --- | --- |
| 生效中的发布 | 一个插件 ID 和一次激活代次拥有一组已注册贡献。该代次退役时整组失效。 |
| 插槽与贡献 | 宿主定义位置、容量和可用形态。一次发布内的贡献 ID 标识向该插槽提供的一项内容。 |
| 展示实例 | 窗口及适用的会话或工作区内的一次挂载拥有已接纳快照与绑定。重新挂载产生新实例。 |
| 动作绑定 | 宿主将实例当前版本中的动作引用关联到已校验业务目标。所属发布、实例或版本失效时，绑定随之失效。 |
| 页面 | 声明的路由标识目的地。打开的页面拥有临时选区和订阅。重开路由产生新的调用方。 |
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
5. 只有内置插件可注册进程内 React 视图。视图声明不能授予服务端执行权。外部视图不能向宿主传入可执行回调。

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

```mermaid
flowchart TD
  Service[Plugin data] --> Snapshot[Scoped snapshot]
  Snapshot --> Badge[Host badge]
  Snapshot --> Summary[GenUI summary]
  Badge --> Gate[Host action check]
  Summary --> Gate
  Gate -->|valid| Page[WebView detail]
  Gate -->|stale| Refresh[Refresh snapshot]
  Page -->|proposed action| Confirm[Host preview and confirmation]
  Confirm -->|approved excerpt| Draft[Host draft]
  Confirm -->|approved creation| Create[Revalidate and create once]
  Draft -->|user sends| Agent[Agent session]
```

**发布。** [GitHub 提供方](../../../../plugins/github/src/server/surfaces.tsx)在服务端初始化时注册路由与贡献。[SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts) 校验完整声明，把动作绑定到窗口、激活代次、实例和版本。同一窗口内，[SurfaceViews](../../../../src/renderer/services/plugins/surfaceViews.ts) 让会话、工作区、环境和语言相同的徽标与 GenUI 摘要共用一次读取。有订阅时每分钟刷新一次。账号切换会撤销旧选择、页面和动作绑定。

**页面。** [PluginPageService](../../../../src/main/services/plugins/PluginPageService.ts) 为每个包内页面分配临时分区，不加载预处理脚本，禁止直连外网。页面从自己的源读取模型，自行管理样式和选区。收件箱、议题、差异与创建表单由 WebView 承载。设置、顶栏命令和对话由宿主渲染。[PageActions](../../../../src/main/services/plugins/PageActions.ts) 将操作请求绑定到当前显示的页面模型。用户在宿主确认后，宿主向原草稿追加带版本的选段，或批准一次创建命令。发送草稿需要另行操作。

**工作区。** 向导收到带令牌的仓库选项。[WorkspaceChoices](../../../../src/main/services/plugins/WorkspaceChoices.ts) 在宿主解析选中项对应的提供方回调，按窗口与操作 ID 传递进度与取消请求。页面关闭后，已接收的任务仍由原所有者管理。

**作者入口。** 微型插槽使用声明的属性。复杂摘要通过 [GenUI TSX](2026-12-27-gen-ui-composition.md) 生成可序列化节点，宿主按注册表映射到 Cherry 组件。页面单独打包自己的脚本和 CSS。页面脚本不能成为插槽回调。

## 兼容性与迁移

GitHub 仍以内置插件交付。[隔离试跑](../../../../docs/dev/references/plugin/README.md#run-the-packaged-github-trial) 省去内置注册，安装校验过的独立包，验证每项贡献只有一个所有者。包校验和服务端信任规则继续生效。不支持的入口不能回退到宿主执行。切换默认路径前仍需验证试跑范围之外的行为一致性。

## 后果

没有挂载页面时，紧凑插槽也能更新。页面崩溃后重新打开会读取当前模型，尚未保存的页面状态可能丢失。宿主保留原草稿及其提交版本。页面隔离不覆盖服务端，也不授予额外的服务端权限。

## 验证

打包试跑在 macOS arm64 上使用本地 GitHub CLI 样例与回环模型。宿主、页面、确认、会话和重启均在 Electron 中执行。没有创建远程 PR。

- AC1 — `bash scripts/official-plugins/trial.sh --verify` 观察到页面挂载数为零时，徽标与摘要从两项失败同步变为通过。重排后 43 位于 42 之前，点击 42 仍显示 PR 42。
- AC2 — `src/main/services/plugins/__tests__/SurfacePublication.test.ts`、`PluginPageService.test.ts` 与 `src/renderer/components/plugins/__tests__/PluginSurface.test.tsx` 覆盖错误调用方、复制的引用、退役代次及资源释放。Electron 中禁用插件后，页面和动作均消失。
- AC3 — `scripts/official-plugins/trialCheck.mjs` 验证页面样式隔离、原草稿文字保留，以及请求中的提交、文件、差异侧与行号。按下回车才开始对话回合，关闭面板后回合仍能完成。
- AC4 — `src/main/services/plugins/__tests__/PluginPageService.test.ts` 通过测试提供方驱动两个并发准备任务。各自独立报告进度，取消操作 0 后操作 1 仍能完成。`src/renderer/components/plugins/__tests__/PluginSurfaceSlots.test.tsx` 验证向导交接。
- AC5 — `bash scripts/official-plugins/trial.sh --verify` 覆盖设置、两个启动台页面、顶栏创建、一次确认命令及会话恢复。`plugins/github/tests/build.test.ts` 校验独立服务端与四个 HTML 路由，不链接外部 React。
- AC6 — `src/main/services/plugins/__tests__/SurfacePublication.test.ts` 和 `src/renderer/components/plugins/__tests__/PluginSurfaceSlots.test.tsx` 拒绝旧账号数据和部分注册。`PluginSurface.test.tsx` 忽略已退役范围迟到的更高版本。
- AC7 — `scripts/official-plugins/trialCheck.mjs` 让页面崩溃并重新打开。页面读取最新提交，草稿仍引用旧提交，创建日志中仍只有一条命令。

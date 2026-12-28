# Agent Note: 宿主插槽与 WebView 中的外部插件界面

Status: proposed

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

沿用[模块边界](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)。每次交接都明确由谁作决定。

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

[官方插件平台](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) 已退役外部 React 链接方案，因为它让独立发布依赖渲染进程的模块导出。每行嵌入 WebView 会增加大量页面实例。用通用文档表达差异编辑器又会迫使宿主承担选区与虚拟滚动。[MiniMax 扩展](https://code.minimax.cn/docs/extension/overview) 和[轻应用](https://code.minimax.cn/docs/miniapp/overview) 展示了两种职责。Cherry 可以复用既有服务，无需每个插件启动本地 HTTP 服务。

## 提案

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
  Page -->|selection| Draft[Host draft]
  Draft -->|user sends| Agent[Agent session]
```

**首个闭环。** 同一账号、工作区和会话共用一份数据源。每次更新同时派生轻量徽标与 GenUI 摘要。点击时携带选中仓库和 PR 编号打开声明过的详情路由。通过隔离视图桥只加载包内页面，传入主题、语言和限定范围的上下文。页面可以自带框架与 CSS。

**完整工作流。** 顶栏命令和简单设置由宿主渲染。收件箱、议题、差异与复杂创建表单使用 WebView。宿主对话与差异并排。用户明确要求时将仓库、提交、文件与行范围加入可编辑草稿。分支前进后保留原版本。仅将仓库选择结果交给工作区向导，由向导调用提供者，按操作 ID 关联进度与取消。

**作者入口。** 微型插槽只需静态属性。复杂摘要可按 [GenUI 编译路径](2026-12-27-gen-ui-composition.md) 用 TSX 生成可序列化节点，宿主按注册表映射到 Cherry 组件。页面内部的 JSX 由页面自己的框架处理。两种构建目标独立，页面脚本不能成为插槽回调。

## 兼容性与迁移

本提案承接原外部 UI 加载方案退役后留下的界面需求。保留包校验、服务信任和内置路径。隔离验证外部 GitHub 路径，每项贡献只有一个所有者。行为一致后再移除内置路径。无法识别的入口保持不可用并显示诊断，不回退到宿主执行。

## 验收标准

- AC1 — 插件页面挂载数为零时，检查变化同步到徽标与摘要。重排后点击 PR 42 只会打开 42 或刷新，不会打开其他 PR。 (verification: Electron)
- AC2 — 其他窗口、聊天中复制的引用和已退役代次均无法复用绑定。禁用后释放订阅并关闭页面。 (verification: 宿主集成测试)
- AC3 — 页面样式仅影响详情视图。选中代码保留草稿和提交版本，不自动发送。关闭视图后已提交的智能体回合继续运行。 (verification: 打包 Electron)
- AC4 — 两个并发克隆操作分别报告进度，取消其中一个不影响另一个。 (verification: 工作区集成测试)
- AC5 — GitHub 打包试跑覆盖设置、顶栏、两个启动台页面、PR 创建和会话恢复，无重复注册或外部 React 链接。 (verification: 打包 Electron)
- AC6 — 切换账号后，旧账号更高版本的响应也不能恢复旧行或动作。替换失败不暴露部分贡献。 (verification: 宿主集成测试)
- AC7 — 断连或页面崩溃后重新打开会读取当前目标，不重放写操作。提交 B 到达后，基于提交 A 的草稿仍引用 A。 (verification: Electron)

## 风险

页面崩溃可能丢失未保存状态。保留最后路由并允许重新打开，不自动重试写入。页面隔离不覆盖服务端。不得为弥补桥接能力缺口而扩大服务端权限。

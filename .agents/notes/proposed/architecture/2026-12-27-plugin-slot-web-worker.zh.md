# Agent Note: 用 Web Worker 编排插件插槽中的交互

Status: proposed

[English](2026-12-27-plugin-slot-web-worker.md) | 中文

## 问题

用户在会话概览中选择只看检查失败的 PR。刷新后，PR 17 取代了 PR 42。筛选条件应该保留，新点击应打开 17，迟到的旧点击不能再打开 42。另一个窗口仍应显示全部评审。插件作者希望用 React 编排这段交互，按钮、主题和焦点仍由 Cherry 管理。

## 现状与证据

根据[插槽与 WebView 的现有决策](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)，[GitHub 服务端](../../../../plugins/github/src/server/official.ts)发布一份数据快照，[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) 让多个订阅者共用它。[宿主适配器](../../../../src/renderer/components/plugins/surfaceModule.tsx)在 `agentSessionDetailsSlot` 中注册组件。[SurfaceContent](../../../../src/renderer/components/plugins/PluginSurface.tsx) 绘制收到的文档并绑定点击。这条路径不会在插槽里运行插件的 React 组件。

基于 `e23832e` 的两次本地实验分别验证了这条路径的不同环节。

- 在 Chromium 中，同一个 React 筛选器在专用 Web Worker 里分别直接运行和通过 QuickJS 运行。两种方式都在更新 props 后保留了筛选条件，也都拒绝了过期事件。测试替身记录业务回调。
- 另一次实验在 Node 工作线程中运行 QuickJS，使用真实的插槽注册逻辑和 `SurfacePublication`，用进程内调用模拟 IPC。刷新时重建 React 根会丢失筛选条件，改为每次挂载保留同一个根后问题消失。两次实验都未验证打包版 Electron 的准入和资源释放。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 |
| --- | --- |
| 发布 | 插件 ID 与激活代次共同确定一组声明和获准执行的代码字节。停用该代次会撤销整组贡献。 |
| 数据快照 | 同一次发布下，窗口内会话、工作区、路径、环境和语言相同的视图共用一个数据源实例。主进程为业务事实和路由绑定分配同一个 `revision`。 |
| 挂载实例 | 一项贡献每次呈现时，宿主都为它分配独立的 `mountId` 和 React 根。两处视图可以共用快照，各自保留编辑状态。 |
| 用户手势 | 本地手势对应当前显示的一帧。业务手势还需要这帧所依据的快照中仍然有效的绑定。 |

一个视图卸载后，数据源仍可能有其他订阅者。选中的页面、已受理的克隆操作和智能体回合各有自己的生命周期。

## 所有权与边界

| 所有者 | 决策 |
| --- | --- |
| 插件服务端 | 通过现有的限定上下文读取业务数据。在同一次读取中提供用于降级的普通 GenUI 文档、可选的展示属性和已绑定动作。 |
| 主进程 | 检查包准入与激活状态。[SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts) 保管账号身份与路由目标，解析用户选择的引用，重置时撤销绑定。 |
| 渲染进程宿主 | 选择插槽，管理 Worker，校验输出，绘制 Cherry 组件并分发用户手势。 |
| 插件 Web Worker | 运行 React 和[实时 GenUI 适配器](2026-12-27-gen-ui-live-views.md)，维护局部状态并计算展示树。宿主桥接对象和服务端上下文都不传入。 |
| 插件页面 | 在现有 WebView 内管理自定义 CSS、差异选区和编辑器。命令与引用片段仍须经过宿主确认。 |

## 不变量

1. 包校验、服务端激活和 UI 代码执行许可分别判定。只有宿主明确批准的可信代码包可以启动 Worker。模型输出、社区包和页面脚本都不能自行取得资格。
2. 只有 Cherry 注册插槽组件并管理其 DOM。窗口的 React 树不导入外部模块。Worker 消息本身不能打开页面或执行命令。
3. 宿主根据当前通道和挂载实例判定调用方。Worker 不能指定窗口、插件身份、业务目标或授权。使用当前贡献中完全匹配的 `actionRef`，不能按行号查找。
4. 宿主在替换快照或挂载实例前撤销旧回调。更改筛选不能推进业务版本、发起第二次读取或改变侧栏计数。

## 生命周期、故障与恢复

```mermaid
sequenceDiagram
  participant S as Plugin server
  participant H as Cherry host
  participant W as Web Worker
  participant V as Overview slot
  S->>H: Reading 7 with fallback and bindings
  H->>V: Show approved fallback
  H->>W: Mount with display props for 7
  W->>H: Frame 1 for 7
  H->>V: Validate and render
  V->>H: Failed only
  H->>W: Local event for frame 1
  W->>H: Filtered frame 2 for 7
  H->>V: Render with existing bindings
  S->>H: Reading 8 replaces 42 with 17
  H->>W: Update props on same root
  V->>H: Late click on 42 from 7
  H-->>V: Ignore expired gesture
  W->>H: Filtered frame for 8
  H->>V: Render current controls
  V->>H: Click 17
  H->>H: Validate selection and open page
  V->>H: Unmount
  H->>W: Retire channel and terminate
```

等待新数据期间，当前快照保持可交互。接纳新版快照后，先展示该版本已校验的降级文档，直到收到匹配的新帧。共享读取失败时仅保留可读内容并禁用其动作。旧树不得配用新目标。

当前帧不合法、启动失败、崩溃或超过宿主时限时，宿主关闭通道，终止 Worker，展示当前仍获授权的降级文档。重试会创建新挂载实例，不重放点击。账号重置、范围切换、停用或窗口消失时，先撤销相关内容与回调，再接纳新所有者的消息。[终止 Worker](https://developer.mozilla.org/en-US/docs/Web/API/Worker/terminate) 时不能依赖内部清理代码运行。宿主自行释放监听器、URL 和未完成请求。最后一个订阅者离开后才释放共享数据源。

## 可证伪假设与重审条件

同一会话同时打开两处视图，筛选一处不应改变另一处的内容或提供方的读取次数。若展开长侧栏会为每个徽标启动一个 Worker，或关闭概览后仍有对应的 Worker 存活，应先重审挂载策略，再扩展到更多插槽。

## 考虑过的替代方案

QuickJS 引入第二套引擎，支持显式注入 API 和控制资源。这些限制适用于另一种信任模型。原型中的筛选逻辑已能直接在浏览器 Worker 中运行。让 Cherry 直接加载外部 React 会重新引入[已退役的渲染进程导出依赖](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)。为每份摘要挂载 WebView 则会把焦点、布局和样式移到另一份文档中。

## 提案

### 单独批准可执行代码

可信插件可为摘要或动态顶部操作声明一个预先构建、依赖齐全的 Worker 入口。入口与贡献、获准的软件包摘要、激活代次和支持的协议版本绑定。宿主负责取得已校验的字节。拒绝远程脚本 URL、运行时导入和未声明入口。保持 [Electron Worker 的 Node 集成](https://www.electronjs.org/docs/latest/tutorial/multithreading)关闭，不放宽窗口内容安全策略，不暴露 preload API。

浏览器 Worker 将执行调度与宿主 DOM 操作分开。[Worker API](https://developer.mozilla.org/en-US/docs/Web/API/WorkerGlobalScope) 仍包含网络与按源划分的存储能力。[Blob Worker 继承创建者的策略](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers#content_security_policy)，而[主窗口策略](../../../../src/renderer/windows/main/index.html)允许广泛的网络连接。准入时必须明确认可代码在该环境下运行。若无法落实所需限制，保留声明式路径。[社区评审](../../implemented/architecture/2026-12-26-community-plugin-distribution.md)不授予此类信任。

### 接入现有插槽

保留 `createSurfaceModule` 在 `agentSessionDetailsSlot` 和 `agentSessionHeaderSlot` 注册的宿主组件。在 `SurfaceContent` 中，每项交互贡献实际挂载时才启动一个专用 Web Worker。分区标题、计数和折叠控件仍由宿主管理。徽标、固定入口和普通文档沿用现有路径。

服务端从同一组事实生成降级文档和展示属性。只发送有大小限制、可序列化的视图数据与该插槽可用的引用。稳定的对象 ID 与会过期的动作引用分别管理。业务数据和导航沿用 `plugin.surface.read` 和 `plugin.surface.select`，不新增任意 RPC 方法分发器、本地 HTTP 服务或每个会话常驻的后台 Worker。

## 兼容性与迁移

[当前加载器](../../../../src/main/features/plugins/package/official/runtime.ts)拒绝 `native.ui`，保留该规则。通过带版本的包契约引入 Worker 入口，明确引擎兼容范围，审查新增访问需求并征得同意。分发前同步更新打包、清单校验、归档检查和准入。旧宿主继续使用兼容版本。宿主若已接纳软件包但不允许可选 Worker，则使用经过校验的降级文档。无效包在准入阶段被拒绝。

现有服务端 TSX 和 WebView 页面无需改动。先在隔离试跑中接入打包版 GitHub 摘要。独立包路径通过自身验收前，发行版默认保留内置注册。

## 验收标准

- AC1 — 只有兼容且明确获准的代码包能启动。摘要不符、未经批准的入口、社区包或粘贴的文档都不能在 Worker 或窗口内启动代码。 (verification: 插件 CLI 和主进程)
- AC2 — 打包版 GitHub 摘要出现在真实概览中，沿用 Cherry 主题和键盘焦点。徽标不需要 Worker 或页面。两处挂载独立筛选，每次刷新共用一次提供方读取。 (verification: 打包版 Electron)
- AC3 — 刷新用 17 替换 42 后，筛选条件保留，旧点击无效，新点击经现有选择校验只打开 17。 (verification: 渲染进程和主进程)
- AC4 — Worker 崩溃、超时或输出无效时，显示当前仍获授权的摘要。数据刷新失败后业务动作全部失效。恢复时不重复执行命令。 (verification: 打包版 Electron)
- AC5 — 切换会话或账号、停用插件、关闭窗口时，相关 Worker 退役，迟到的消息被忽略。其余订阅者仍能正常工作，已受理的智能体回合继续运行。 (verification: Electron 和主进程)
- AC6 — 不含 Worker 的包仍能显示服务端 TSX 并打开隔离的详情页。不兼容新契约的宿主不会加载可执行入口。 (verification: 打包产物)

## 风险

空闲 Worker 仍占用内存。由宿主限制并发挂载数、消息大小和渲染时间，在打包版本上验证限制。需要运行非可信代码时，须先单独评审源、存储、网络与资源隔离，再扩大准入范围。

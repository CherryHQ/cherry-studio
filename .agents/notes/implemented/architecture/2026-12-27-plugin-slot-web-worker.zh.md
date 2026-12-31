# Agent Note: 用 Web Worker 编排插件插槽中的交互

Status: implemented

[English](2026-12-27-plugin-slot-web-worker.md) | 中文

[在线更新决策](2026-12-29-official-plugin-online-updates.md)要求核验签名目录和归档摘要。单独的 `live` 资格只用于替换正在运行的版本。

[更新交付](../../proposed/architecture/2026-12-31-official-plugin-update-delivery.md)中的 Worker 规则取消了用户开关和发布方对每个归档的单独审批。插槽校验和故障回退仍然适用。

[首发契约](../simplification/2026-12-28-official-plugin-contract-v1.md)将 Worker 声明并入官方扩展。

[结构化插件概览行与解耦槽位的命名 Worker 视图](2027-01-01-plugin-surface-rows-and-named-workers.md)进一步引入 `workers.protocol = 2` 命名视图、`contributionId` 隔离与宿主 `PLACEMENT_POLICIES`，同时保持 v1 签名包兼容、官方验签准入与既有资源上限不变。

## 问题

用户在会话概览中选择只看检查失败的 PR。刷新后，PR 17 取代了 PR 42。筛选条件应该保留，新点击应打开 17，迟到的旧点击不能再打开 42。另一个窗口仍应显示全部评审。插件作者希望用 React 编排这段交互，按钮、主题和焦点仍由 Cherry 管理。

## 现状与证据

根据[插槽与 WebView 的现有决策](2026-12-27-plugin-ui-surfaces.md)，[GitHub 服务端](../../../../plugins/github/src/server/official.ts)发布一份数据快照，[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) 让多个订阅者共用它。[宿主适配器](../../../../src/renderer/components/plugins/surfaceModule.tsx)在 `agentSessionDetailsSlot` 中注册组件。[SurfaceContent](../../../../src/renderer/components/plugins/PluginSurface.tsx) 绘制收到的文档并绑定点击。窗口不导入插件 React 代码。已启用插件包中的组件通过 [Worker 通道](../../../../src/renderer/services/SurfaceWorker.ts)更新插槽。

基于 `e23832e` 的两次本地实验分别验证了这条路径的不同环节。

- 在 Chromium 中，同一个 React 筛选器在专用 Web Worker 里分别直接运行和通过 QuickJS 运行。两种方式都在更新 props 后保留了筛选条件，也都拒绝了过期事件。测试替身记录业务回调。
- 另一次实验在 Node 工作线程中运行 QuickJS，使用真实的插槽注册逻辑和 `SurfacePublication`，用进程内调用模拟 IPC。刷新时重建 React 根会丢失筛选条件，改为每次挂载保留同一个根后问题消失。两次实验都未验证打包版 Electron 的准入和资源释放。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 |
| --- | --- |
| 发布 | 插件 ID 与激活代次共同确定一组声明和已校验的代码字节。停用该代次会撤销整组贡献。 |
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

1. 只有通过验签且已启用的官方包才能提供插槽 Worker。模块与服务端属于同一激活代次。模型输出、社区包和页面脚本都不能自行取得资格。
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
  H->>V: Show validated fallback
  H->>H: Match verified entry to the active generation and slot
  H->>W: Mount with display props for 7
  W->>H: Frame 1 for 7
  H->>V: Validate and render
  V->>H: Failed only
  H->>W: Local event for frame 1
  W->>H: Filtered frame 2 for 7
  H->>V: Render with existing bindings
  S->>H: Reading 8 replaces 42 with 17
  H->>V: Retire old bindings and show fallback for 8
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

QuickJS 引入第二套引擎，支持显式注入 API 和控制资源。这些限制适用于另一种信任模型。原型中的筛选逻辑已能直接在浏览器 Worker 中运行。让 Cherry 直接加载外部 React 会重新引入[已退役的渲染进程导出依赖](2026-12-18-official-plugin-distribution-and-server.md)。为每份摘要挂载 WebView 则会把焦点、布局和样式移到另一份文档中。

## 决策

### 单独批准可执行代码

[官方扩展](../../../../packages/agent-plugin-format/src/extension.ts)要求声明服务端入口。v1 签名清单在 `hostAccess` 中用 `ui.worker` 标记 Worker。用户授权列表省略这个标记。`workers` 声明协议版本 1，以及摘要或动态顶部操作的贡献 ID 和固定模块路径。[归档校验](../../../../packages/agent-plugin-format/src/archive.ts)拒绝缺失、超限、未声明或仍需导入依赖的入口。每个模块最多 512 KiB。宿主保持关闭 [Electron Worker 的 Node 集成](https://www.electronjs.org/docs/latest/tutorial/multithreading)，沿用现有 CSP 和 preload。

清单、归档、权限摘要和窗口消息共用[协议 1 的插槽定义](../../../../packages/agent-plugin-format/src/workerSlots.ts)。权限摘要按协议规定的顺序编码贡献 ID，与清单字段顺序无关。离线校验不执行插件，实际贡献由服务端在 `setup(ctx)` 中注册。

[加载器](../../../../src/main/features/plugins/package/official/runtime.ts)从已验签归档中读取 Worker 模块。宿主在内部准备阶段将每个入口与服务端注册的插槽和贡献 ID 匹配，激活成功后才发布模块。发布实例按插槽筛选展示属性，并要求同时提供对应的降级文档。固定的 `header.route` 不能使用 Worker。

浏览器 Worker 将执行调度与宿主 DOM 操作分开。[Worker API](https://developer.mozilla.org/en-US/docs/Web/API/WorkerGlobalScope) 仍包含网络与按源划分的存储能力。[Blob Worker 继承创建者的策略](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers#content_security_policy)，而[主窗口策略](../../../../src/renderer/windows/main/index.html)允许广泛的网络连接。准入时必须明确认可代码在该环境下运行。若无法落实所需限制，保留声明式路径。[社区评审](2026-12-26-community-plugin-distribution.md)不授予此类信任。

### 接入现有插槽

`createSurfaceModule` 在 `agentSessionDetailsSlot` 和 `agentSessionHeaderSlot` 注册宿主组件。每项交互贡献实际挂载时，`SurfaceContent` 才启动一个专用 Web Worker。分区标题、计数和折叠控件仍由宿主管理。徽标、固定入口和普通文档不启动 Worker。

服务端从同一组事实生成降级文档和展示属性。只发送有大小限制、可序列化的视图数据与该插槽可用的引用。稳定的对象 ID 与会过期的动作引用分别管理。读取和绑定操作使用 `plugin.surface.read` 和 `plugin.surface.invoke`，不新增任意 RPC 方法分发器、本地 HTTP 服务或每个会话常驻的后台 Worker。

## 兼容性与迁移

[插件插槽交互](2026-12-31-plugin-slot-interactions.md)保留每个字段的最后一次编辑，交给下一帧中匹配的回调。点击随帧失效。宿主分别校验命令、原生操作和页面绑定，Worker 本身不授予任何操作权限。

`pnpm plugin:schemas <directory>` 为静态包和交互包生成同一份扩展 schema。两者都使用宿主 SDK 1.0.0。无效包（包括声明 `native.ui` 的包）在准入阶段被拒绝。仍要求独立审批的旧宿主可继续展示已校验的降级文档。

[GitHub 构建配置](../../../../plugins/github/vite.config.ts)始终打包 [plugin.json](../../../../plugins/github/plugin.json) 中声明的摘要 Worker。[隔离试跑](../../../../scripts/official-plugins/trial.sh)使用空审批列表验证交互。`--static` 单独构建不含 Worker 的测试包。失去热更新资格时，当前 Worker 继续运行。停用或撤销插件包会撤下整个代次。

## 后果

每次挂载都要占用内存。每个渲染进程最多同时挂载八个实例，每次请求最多等待三秒，每个实例每秒最多接收 60 帧。达到容量上限后仍可使用服务端文档。接纳不受信任的代码前，须重新评估源、存储、网络和资源隔离。

## 验证

打包版验证在 macOS arm64 上使用临时配置、GitHub CLI 测试替身和本地模型服务。附加试跑在同一区块中挂载两个实例并注入故障。试跑未改动远端数据。

- AC1 — `officialArchive.test.ts`、`schemas.test.ts` 和 `PluginManagerService.test.ts` 验证兼容性、拒绝社区包、安装授权、确切摘要与激活。空审批列表下启用插件会发布已声明的 Worker。`MessageGenUi.test.tsx` 回放粘贴的帧不会启动 Worker。
- AC2 — `trialCheck.mjs` 用鼠标和键盘操作沿用宿主主题的概览。只有徽标时没有启动 Worker 或页面。两个摘要独立筛选，每次刷新共用一次读取。
- AC3 — 用 PR 17 替换 42 后筛选条件保留。旧点击无效，新点击只触发一次选择并打开 17。`PluginSurfaceWorker.test.tsx` 和 `SurfacePublication.test.ts` 分别验证边界两端。
- AC4 — 点击超时、异常和非法消息均恢复到可用的降级控件。读取失败后控件变为禁用。恢复时没有重放选择或命令。
- AC5 — 切换会话、重新登录、关闭窗口和停用插件都终止了对应的 Worker。另一窗口仍可操作。试跑确认页面关闭后已接纳的智能体回合正常完成。
- AC6 — 不含 Worker 的 `--static` 测试包可以通过静态摘要打开 PR 42。归档测试确认 SDK 1.0 接受已声明的 Worker，并拒绝缺少 v1 标记或协议不受支持的包。

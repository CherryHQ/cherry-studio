# Agent Note: 宿主如何约束插件插槽中的 GenUI 布局

Status: proposed

[English](2026-12-31-gen-ui-slot-layout.md) | 中文

## 问题

用户收窄会话侧栏，打开概览查看变更。分支名要放得进徽标。比较基准可以缩短，但用户仍要看得见增删统计、点得到菜单。打开菜单后，操作名称要能完整显示。插件作者用 TSX 组合这些视图时，无需知道侧栏有多宽，也无需了解用户设备上的字体度量。

## 现状与证据

[徽标校验器](../../../../src/shared/utils/pluginSurfaces.ts)限制文档规模，每个文本节点最多允许 48 个字符。在[工作树回归案例](https://github.com/CherryHQ/cherry-studio/pull/31379/artifacts/1)中，两个通过校验的名称在 16 px 高的徽标里分别占了 32 px 和 64 px。[徽标适配器](../../../../src/renderer/components/plugins/PluginSurface.tsx)目前通过 `singleLine` 修复了文字被裁切的问题，即使插件省略 `truncate` 也能正常显示。

[会话行](../../../../src/renderer/pages/agents/components/sessions/SessionItem.tsx)里的项目、时间、模型和[插件徽标](../../../../src/renderer/components/plugins/AgentSessionSidebarBadgeSlots.tsx)共用一行。案例中文字可用的 88 px 取决于这些相邻元素。即使单个徽标内的文字排得下，外层容器仍可能裁掉下一个徽标。

[概览](../../../../src/renderer/components/plugins/AgentOverviewSlots.tsx)同时挂载头部和摘要。Git 的[行内摘要](../../../../plugins/vcs/src/server/changesSummary.tsx)有两个独立的点击区域。GitHub 把创建 PR 的入口放在[动态头部](../../../../plugins/github/src/server/surfaces.tsx)，列表则放在摘要中。两类文档都经过 [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx)，并启用 `embedded`。该属性控制表单的呈现方式，无法决定控件是否应该换行。

[服务端 SDK](../../../../packages/plugin-sdk/tests/genUi.test.tsx)、[Worker SDK](../../../../packages/plugin-sdk/tests/boundary/worker.consumer.tsx) 和[文档校验](../../../../packages/gen-ui-protocol/tests/layout.test.ts)已经拒绝原始 `className` 和 `style`。宿主却仍直接给徽标渲染器传入 `w-auto`，给提示框渲染器传入 `w-44`。开发者不改插件代码，也能在多处调整同一个视图的宽度。

## 限界上下文与领域模型

| 概念 | 标识与生命周期 | 职责 |
| --- | --- | --- |
| 插槽 | 在宿主中注册的展示位置 | 决定插件内容显示在哪里，以及与相邻元素共用空间时能分到多大区域。 |
| 文档 | 一次读取中获准使用的回退文档，或当前 Worker 帧通过校验后的投影 | 用[现有布局能力](../../implemented/architecture/2026-12-30-gen-ui-layout-composition.md)描述内容、层次和布局偏好。 |
| 布局 | 宿主为单个挂载视图选择的模式 | 决定视图如何适应容器。同一次读取的两个挂载实例可以受不同约束。 |
| 徽标动作 | 当前会话和插件贡献对应的可选绑定 | 宿主可以让整个徽标响应操作，徽标内容仍然只读。 |

## 所有权与边界

宿主插槽适配器根据当前挂载的展示形式选择布局。[渲染器](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx)统一解析约束，通过已有的 [GenUiContext](../../../../packages/ui/src/components/composites/gen-ui/context.ts) 传递给共享控件。控件在实际容器中应用这些约束。插件决定内容顺序、分组、强调方式和哪些文字优先让出空间。

[内容协议](../../implemented/architecture/2026-12-28-gen-ui-content-protocol.md)负责文档合法性。[插槽交互](../../implemented/architecture/2026-12-31-plugin-slot-interactions.md)负责按需读取、字段和动作绑定。隔离的 WebView 自行决定页面布局，宿主分配视口大小。面板在导航前展示的 GenUI 摘要仍遵循宿主布局规则。

## 不变式

1. 宿主约束优先，其次是插件提供的合法布局偏好，最后才是组件默认值。保留所有能满足约束的偏好，不改变原始值、阅读顺序和无障碍名称。
2. 同一挂载实例的静态文档与每个获准展示的帧遵循相同约束。布局不能授予权限、改变动作引用或将只读节点变成可操作控件。
3. 重排保留挂载实例、焦点、草稿、本地筛选和进行中的操作。仅改变宽度不会触发读取、Worker 消息、请求新帧、命令或导航。
4. 每个操作区域都能点到，焦点指示始终可见。提示框只跟随自己的触发控件。操作相邻菜单不会触发主动作。
5. 同一套徽标布局既能展示静态标签，也能作为单个宿主控件的内容。文字省略和纯文字回退都不能创建、替换或恢复动作绑定。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  S[Host placement] --> L[Choose layout for this mount]
  R[Server reading] --> F[Validated fallback]
  F -->|Dynamic header only| L
  R -->|Display props| W[Approved Worker]
  W --> V{Current mount and revision?}
  V -->|No| X[Ignore late frame]
  V -->|Yes| A{Valid frame?}
  A -->|Yes| D[Displayed document]
  A -->|No| B[Retire Worker handlers]
  B --> F
  F -->|Initial, static or recovering| D
  L --> P[Plugin GenUI entry]
  D --> P
  P -->|Document and host layout| H[GenUI renderer]
  H --> U[Resolve constraints in layout.ts]
  U -->|GenUiContext| N[Shared controls]
  C[Container size and theme] --> N
  N -->|Reflow on resize| N
  N -->|Read-only badge content| E[Host badge]
  K[Current slot binding] -->|Optional host action| E
  N -->|Open overlay| O[Overlay body uses flow]
  O -->|Dismiss| T[Restore focus to a current control]
```

布局前丢弃迟到的帧。当前帧校验失败时，撤销该帧的事件处理器，恢复当前已获准的回退文档。可选的徽标内容无效时，宿主改用文字标签。合法视图遇到空间不足时在本地重排。校验错误和命令反馈放在受限行之外，确保内容可读。

## 可证伪假设与重审条件

仅靠容器尺寸和现有布局提示应当就能完成排版，无需与 Worker 往返通信。如果具体任务在窄屏和宽屏下需要不同内容，而且本地重排无法保证用户完成任务，就重新评估这一假设。菜单被裁切、调整宽度触发额外查询或草稿重置，都说明设计未达标。

## 考虑过的替代方案

依赖每个插件作者记得写 `truncate` 会重现工作树徽标的问题。每个插槽只配一条布局规则会把 Git 变更行和 GitHub 列表混为一谈。另建布局树或持续向 Worker 发送宽度，会重复浏览器的布局工作，还会在调整尺寸时引入同步成本。

## 提案

用宿主侧的可选属性 `layout?: 'badge' | 'inline' | 'flow'` 取代渲染器的 `singleLine` 开关，默认使用 `flow`。`embedded` 和 `interactive` 各自独立。宿主的展示形式变化时，在挂载边界决定布局模式。[组件注册表](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx)无需知道插件 ID 和插槽名称。

| 布局 | 宿主选择条件 | 行为 |
| --- | --- | --- |
| `badge` | 会话侧栏中的徽标内容，包括纯文字回退 | 严格保持单行。为图标和紧凑间距预留空间，文字在剩余空间内超宽省略。使用完整的 `badge.label` 作为无障碍名称和悬浮标题。 |
| `inline` | `summaryInline` 行，或概览中用作快捷入口、获准文档以单个 `Button` 为根节点的头部 | 空间足够时保持一行。为控件和图标预留空间，弹性文字先于固定值收缩。主动作和菜单各自独立。 |
| `flow` | 普通摘要、其他动态头部、表单、列表和浮层正文的默认模式 | 在可用宽度内换行，高度随内容变化。遵守显式文本行数限制和滚动区域的尺寸上限。 |

### 插件文档只走一个渲染入口

徽标、设置状态、摘要、头部和提示内容都通过 [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) 模块中的同一个无状态入口渲染。订阅和 Worker 启动留在入口之外。入口只逐项传递文档、布局、状态和交互所需的参数，提示内容以数据传入。禁止任意 JSX 覆盖、`className`、`style` 和直接将整个属性对象展开传给底层渲染器。即使通过变量带入了额外属性，也不能生效。

布局规则集中在 [layout.ts](../../../../packages/ui/src/components/composites/gen-ui/layout.ts)，统一解析换行、收缩顺序、文字省略和图标尺寸。组件注册表只应用结果，无需按模式、插槽或插件写分支。宿主可以控制外层行和浮层的尺寸，不能用 CSS 选择器覆盖 GenUI 内部节点。徽标的内容宽度由布局模式决定，提示框的宽度上限归共享浮层容器管理。WebView 保留自己的页面 CSS。

扩展已有的[导入规则](../../../../scripts/lint/import-boundaries.mjs)和[边界测试](../../../../scripts/lint/__tests__/plugin-isolation-boundary.test.ts)。在生产渲染进程代码中，仅允许插件统一入口及已有的[聊天](../../../../src/renderer/components/chat/messages/tools/genUi/MessageGenUi.tsx)和[设置](../../../../src/renderer/pages/settings/GenUiSettings.tsx)直接使用 `GenUiRenderer`。报错时提示插件应该使用的入口。允许单独使用 `GenUiIcon`。导入规则无法发现父级样式表对内部节点的覆盖，因此还要用不同插件身份渲染同一文档，核对布局结果。

### 侧栏徽标

宿主先为同一行的元素分配宽度，GenUI 再让各自的标签适应可用空间。为图标和控件预留空间后，优先收缩长标签。这样工作树名称再长，相邻的短 PR 编号也能保持可见，无需按插件 ID 设置优先级。焦点指示应完整显示在行内。插件可以只显示 PR 图标和编号，把检查状态保留在完整标签里。渲染器不额外添加状态装饰。

如果插槽提供了当前有效的动作，宿主让整个徽标共用一个点击区域和一个键盘焦点。没有绑定时，徽标只展示信息。两种情况下，`badge.content` 内部都不含操作。禁止从 PR 编号、图标、颜色或标签推断目标。目标校验和导航由交互契约负责，本提案不新增徽标动作 API。

### 概览和浮层

固定的 `header.route` 继续使用原生快捷入口。普通摘要即使筛选后只剩一项，也仍使用 `flow`。动态头部是否作为快捷入口，以获准的回退文档为准，不能由某个临时 Worker 帧决定。现有 `summaryInline` 继续决定是否显示分区外框及可选提示。

例如，Git 为比较基准设置 `grow`、`basis="fill"` 和 `truncate`，为增删统计设置 `shrink={false}`。渲染器无需理解数字的业务含义，就能把剩余宽度分给比较基准。在合法的 `inline` 行中，只要控件放得下，单行约束就优先于插件的 `wrap` 偏好。非法的徽标树仍在布局前由校验器拒绝。

如果 `inline` 会裁掉控件或遮住必要的数值，就让受影响的最小分组按 `flow` 排版。保持控件完整、顺序和标识稳定，必要时允许长按钮标签换行。宿主不自行生成菜单来收纳操作。菜单和弹出框的触发控件沿用父级约束。它们的正文和悬浮预览在宿主分配的浮层范围内从 `flow` 开始排版。关闭后，焦点回到仍然存在的触发控件，或同一视图中的安全控件。

## 兼容性与迁移

1. 将现有徽标行为归入 `layout="badge"`，在同一次改动中迁移宿主调用点。保留已有的徽标节点白名单和文字回退。省略布局模式时保持常规渲染行为，包括对话、流式输出和历史回放。
2. 在宿主适配器和渲染器中应用行内规则。现有服务端 TSX、Worker TSX 和已安装插件包无需重新构建。插件边界不传递布局模式字段、CSS、像素尺寸或新事件。保持 SDK、清单、IPC 和权限契约不变。
3. 在宿主变更前后用同一批打包好的 Git 和 GitHub 视图做验证。[插槽位置](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)、文档组合和交互校验的职责归属不变。

## 验收标准

- AC1 — 在两个挂载实例中显示同一段未指定 `truncate` 的文字。在 `badge` 中超宽省略，在 `flow` 中换行。调整一处的宽度不会改变另一处或源文档。 (verification: renderer)
- AC2 — 同时显示项目标签、长工作树名称和 PR 徽标，收窄会话侧栏。工作树名称省略，PR 图标和编号仍可见，整行高度保持不变。完整标签仍可访问，可选内容无效时回退到文字。 (verification: Electron)
- AC3 — 在 280 px 宽的中英文概览中，过长的 Git 比较基准优先省略，增删统计和菜单保持完整。只有悬停或键盘聚焦主动作时才显示分类统计。点击主动作只打开一次原生差异视图，菜单可独立操作。 (verification: Electron)
- AC4 — 渲染启用了 `wrap` 的 `inline` 行，缩窄到放不下固定内容，再拉宽。只要空间足够就保持单行。每个动作始终可见，键盘可依序访问。菜单、弹出框和提示框正文可以换行，焦点安全返回，调整宽度不触发任何动作。 (verification: Electron)
- AC5 — 静态快捷入口及替代它的合法 Worker 帧使用同一布局。当前帧校验失败时，恢复回退文档及原有绑定。过期帧无法恢复旧控件。多行头部和筛选后的列表保留 `flow`。 (verification: renderer)
- AC6 — 分别在编辑字段和等待命令完成时调整宽度。保留草稿、焦点、筛选和等待状态，不增加插槽读取、Worker 更新或提交次数。反馈内容仍然可读。 (verification: renderer)
- AC7 — 现有对话与回放样例和嵌入式表单保持原有行为。序列化文档和 Worker 消息中不增加布局模式字段。 (verification: renderer)
- AC8 — 使用相同的已安装插件包，固定头部快捷入口仍打开原来的页面。选择前，面板摘要遵守宿主布局约束。导航后，WebView 保留自己的样式。 (verification: packaged artifact)
- AC9 — 将同一徽标分别放在无动作和已绑定动作的宿主容器中。前者不增加键盘焦点，后者只增加一个。点击或键盘激活只触发一次绑定动作。调整宽度和回退到纯文字时保留无障碍名称，移除绑定后不再有可操作的目标。 (verification: renderer)
- AC10 — 在新插件适配器中直接或通过别名导入 `GenUiRenderer` 的样例无法通过 lint，报错指向统一入口。统一入口、独立图标、聊天、设置和隔离页面的样式表仍能通过。 (verification: unit)
- AC11 — 统一入口在类型检查时拒绝原始样式属性。运行时带入的额外属性不能改变根节点或提示内容。仅展示徽标或设置状态时不会启动 Worker。 (verification: renderer)
- AC12 — 用两个插件 ID 依次挂载同一份样例。在相同宽度、主题和文字缩放比例下，两次渲染的行数、图标尺寸、按钮相对容器的位置和尺寸都与同一模式下的共享渲染器一致。收窄容器后重复验证。 (verification: Electron)

## 风险

翻译后的标签、放大的字体和嵌套控件都可能提前耗尽行内空间。验证时应实际调整窗口大小、放大文字并使用键盘导航。徽标内容严格保持单行，同时检查整个会话行是否发生裁切。概览中的操作控件宁可增加高度，也要保留操作入口。

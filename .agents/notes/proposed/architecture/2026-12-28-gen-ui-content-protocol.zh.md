# Agent Note: 独立于插件展示位置的 GenUI 内容表达协议

Status: proposed

[English](2026-12-28-gen-ui-content-protocol.md) | 中文

## 问题

用户在概览中筛出检查失败的项，打开 PR 42，之后离线阅读一条与它相关的历史回答。筛选属于当前视图，点击需要当前有效的目标，历史回答应保留昨天的内容。更换插件 Logo、移除页面或停用 Worker 都不应改变回答的含义。

## 现状与证据

[服务端 TSX](../../../../packages/plugin-sdk/src/server/genUi.ts) 已能组合可移植的节点。[GitHub 摘要](../../../../plugins/github/src/worker/ReviewSummary.tsx)使用 React 状态筛选这些节点。[宿主投影逻辑](../../../../src/renderer/services/SurfaceWorker.ts)从当前服务端文档恢复每个绑定按钮的可见内容。

目前[插件声明](../../../../packages/plugin-sdk/src/server/surfaces.ts)反过来依赖 `GenUiIconName` 表达入口图标。即使工作区来源没有 GenUI 展示树，[插槽适配器](../../../../src/renderer/components/plugins/surfaceModule.tsx)仍会去内容渲染器查找图标。这样每增加一个插件 Logo，就要扩充模型输出、历史记录和其他读取器共享的词表。

## 限界上下文与领域模型

| 概念 | 身份与寿命 |
| --- | --- |
| 文档 | 一版不可变的展示节点。元素 ID 标识其中有意义的对象。 |
| 视图 | 一次挂载拥有自己的局部编辑和焦点。同一份数据的两个视图可以展示不同的子集。 |
| 手势 | 用户在当前显示的版本上激活控件。实时视图还要区分挂载实例和帧号。 |
| 绑定 | 接收方宿主在内部把不透明引用映射到当前目标。引用本身不授予权限。 |

文档中的 `Badge` 表达一个可视值。侧栏徽标是有名称、顺序和显隐偏好的宿主贡献，内部可以使用前者。一份含两个徽标的文档不会因此注册任何插槽。

## 所有权与边界

- [GenUI 组合协议](../../implemented/architecture/2026-12-27-gen-ui-composition.md)负责节点语义、子节点角色、局部编辑、可读降级与文本投影。桌面端通过现有的 [json-render 注册表](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx)映射到遵循主题的 Cherry 控件。
- 插件提供本地化内容和服务端降级视图。获准的[实时视图](../../implemented/architecture/2026-12-27-gen-ui-live-views.md)可以在 Worker 内使用 React 状态和回调。宿主管理 DOM、键盘行为和无障碍。
- [宿主扩展协议](2026-12-28-plugin-host-extensions.md)决定位置、入口图标和允许的交互。插件服务端拥有业务事实。主进程解析导航并执行审批流程。对话领域负责保存原始输入和显式提交消息。

## 不变量

1. 文档不能注册插件、插槽、路由、包内资源、权限或命令。更换承载内容的入口无需变更文档结构。
2. 图标提供语义提示。可读文本应保留事实，被截断的操作仍保留完整无障碍名称。不得只按位置、颜色或图形标识对象。
3. 一个手势只有一个去向。未绑定或已过期的引用不能变成本地回调、消息或另一个选择。
4. 局部编辑不改变读取结果、共享徽标、注册、用户偏好和历史记录。历史回答不能恢复可执行状态。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Chat[Chat tool input or saved answer] --> Reader[Portable document reader]
  Server[Server TSX] --> Host[One scoped reading in the host]
  Host --> Fallback[Current fallback document]
  Fallback --> Reader
  Host -->|Display props| Worker[Approved React Worker]
  Worker -->|Frame and local event IDs| Check[Host checks against fallback]
  Check -->|Accepted nodes| Reader
  Check -->|Failure| Fallback
  Reader --> UI[Themed host controls]
  UI -->|Built-in edit| Local[State in this mount]
  UI -->|Current local event ID| Worker
  UI -->|Bound plugin selection| Main[Main validates reference]
  UI -->|Explicit chat submission| Send[Chat validates message]
```

第 8 版对评审列表重排时，同一次挂载保留筛选，撤销第 7 版事件，在下一帧通过校验前展示当前降级视图。拒绝迟到的点击。即使 43 已排在第一位，用户重新点击 42 也必须打开 42。Worker 卡住时恢复降级视图，不重放输入。数据读取失败时保留上次可读的内容，禁用动作。账号或作用范围失效时清除旧内容和绑定。

## 可证伪假设与重审条件

插件更换品牌图标、增加启动台页面后，工具的输入结构、文档样例和导出结果都应保持不变。第二个插件也应能用现有节点展示自身状态。当具体案例表明现有组合无法表达可复用的语义、无障碍需求或交互时，再考虑新增基础组件。

## 考虑过的替代方案

在组件目录中加入 GitHub 专用行类型或包资源解析器，会让可移植文档的读取器依赖已安装的插件。额外的表达式语言会重复实现 React 状态和现有本地控件的能力。在窗口中运行插件 React 会丢失隔离，每行嵌入页面又会丢失宿主布局能力。

## 提案

### 按需要选择最简单的展示方式

| 需求 | 编写方式 | 效果边界 |
| --- | --- | --- |
| 侧栏状态或配置引导 | 用服务端 TSX 将现有 `Icon`、`Text` 和 `Badge` 组合成紧凑的只读内容。 | 宿主管理显隐、尺寸和独立的重新检查控件。无需 Worker 或页面。 |
| 列表、表单、排序或展开收起 | 使用普通文档和内置局部控件。 | 本地值留在挂载实例中。只有用户明确提交时，对话才能发送校验通过的 `message`。 |
| 跨行自定义筛选 | 一次读取同时返回降级视图和展示属性。宿主保留降级视图，只把展示属性交给已获准的摘要或动态顶部操作 Worker。 | React `useState` 和回调都在 Worker 内运行。本地点击只回传限定在当前挂载、版本和帧内的事件 ID。 |
| 带自定义 CSS 的差异编辑器 | 通过已绑定动作打开显式注册的 WebView。 | 选区留在页面内。命令和引用片段沿用宿主确认流程。 |

### 保持内容可移植

对话、智能体和插件插槽复用同一套展示节点。侧栏徽标和配置提示只接收适合当前空间的只读内容，由宿主在插槽入口校验。插件组合布局并提供本地化文本，宿主提供主题、间距约束和无障碍控件语义。遇到不支持的状态内容时，只显示其文本投影，不提供动作。摘要和动态顶部操作仍可交互。文档中不写入插槽 ID 或插件专用节点。

### 复用现有文档和事件路径

保留 `Icon.name` 作为可移植的降级图标，继续读取现有 `symbol` 细分符号，包括 `pull-request` 和 `create-pull-request`。入口图标由宿主按贡献解析。插件能否展示自己的 Logo 不再取决于[内容图标目录](../../../../packages/gen-ui-protocol/src/catalog.ts)。现有对话图片规则与包图标保持独立。

下面两个按钮可以在同一获准 Worker 中使用。第一个改变可见行，第二个请求服务端降级视图中已经展示的那个动作。

```tsx
<ui.Stack id="actions" gap="xs">
  <ui.Button id="filter" label={filterLabel} onClick={() => setFailedOnly((value) => !value)} />
  <ui.Button id={item.id} label={item.label} actionRef={item.openRef} />
</ui.Stack>
```

本地回调留在 Worker 内。宿主仅在对应帧仍显示时才能回传临时事件 ID。对于绑定按钮，宿主对照当前插槽的降级视图核对 ID、标签和完整的 `actionRef`，恢复已批准的子节点。只有用户实际激活控件时才进入 `plugin.surface.select`。目标、RPC 客户端和凭据留在服务端。内容文档和 Worker 帧均不能指定要执行的程序。

## 兼容性与迁移

保留[协议核心](../../implemented/architecture/2026-12-14-gen-ui-protocol-core-module.md)、现有 TSX 转换、Worker 授权和[恢复规则](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md)。在包接入时读取旧贡献的图标名称。先将调用方迁到插槽契约，再从新注册路径移除旧查找逻辑。保留已发布的图标名称、旧版标量行和原始 `render_ui` 参数。无需改写文档、增加求值器、RPC 分发器或后端服务。

## 验收标准

- AC1 — 更换入口 Logo 或让无页面的插件展示同一份状态内容，均无需改动 GenUI 文档结构。未安装插件时，旧图标符号仍有降级图标和可读文本。 (verification: 协议样例和渲染进程测试)
- AC2 — 在明暗主题下，状态能放进侧栏行，配置提示在 380 px 宽度下仍可读。只读插槽收到交互树时只展示文本，不分发动作。 (verification: 渲染进程与打包版 Electron)
- AC3 — 两次挂载中只筛选其中一个，该视图保留焦点，另一个视图的行、徽标计数和偏好不变。没有新增读取、选择或注册。 (verification: Worker 集成测试和 Electron 跟踪)
- AC4 — 重排后旧手势无效，新激活只打开一次 PR 42。更改业务标签、引用或替换子节点均无法改变目标。 (verification: 投影与主进程发布测试)
- AC5 — 未授权 Worker 或 Worker 故障时，当前服务端视图仍可打开正确目标。读取失败后旧动作失效。恢复时不重放操作。 (verification: 打包降级与故障回放)
- AC6 — 停用插件后，离线回答仍保留原始事实、本地控件和文本导出。对话拒绝插件动作，插件视图拒绝提交聊天消息，有效的对话表单仍只发送一次。 (verification: 严格写入、宽松读取和对话渲染测试)

## 风险

过窄的紧凑布局会遮住重要状态。应使用键盘和屏幕阅读器标签对照降级视图和 Worker 视图中的同一批样例。如果降级视图和 Worker 各用一份事实，两者可能出现偏差。应从同一份读取结果派生，并一起验证两条路径。

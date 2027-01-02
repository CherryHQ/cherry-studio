# Agent Note: 用共享 Canvas 2D 图渲染器替换 @xyflow/react

Status: proposed

[English](2026-12-28-shared-canvas-graph-renderer.md) | 中文

## 问题

渲染进程中的交互式图/流视图目前依赖 `@xyflow/react`，每个图节点都挂载为一棵 React DOM 子树，所有边都绘制在共享的 `.react-flow__edges` SVG 图层中。目前已经暴露出两个明确的性能缺陷（#30716）：

1. **高刷新率屏幕下的空闲 GPU 飙升（#20874）。** React Flow 的 `animated: true` 边样式在共享 SVG 边图层上动画化不可合成的 `stroke-dashoffset` CSS 属性，迫使 Chromium 每帧重新光栅化并上传边纹理（在 120 Hz MacBook XDR 屏幕上空闲时实测 GPU 占用 60%–99%、GPU 进程 CPU 约 31%）。
2. **中大型图与实时流式更新的帧率抖动开销。** 每个节点维护一棵 DOM 子树以及 Radix Popover/定时器状态，并在每次平移、缩放或实时流式状态更新时重新计算布局和 SVG 路径，当图超过约 100 个节点或高频接收多智能体更新时会导致帧节奏恶化。

当前及开发中的两类交互图界面——话题分支流画布与智能体子智能体/Swarm 关系图——都只需要只读布局查看、流畅平移/缩放、命中测试、选中/悬停浮层和缩略图，均不需要节点拖拽、连线重连或图编辑功能。继续保留 `@xyflow/react` 相当于为只读可视化支付了完整交互式编辑器的包体与运行时成本。

## 当前行为与证据

- 在 `main` 分支 `9484a1d692c5` 上，[TopicMessageFlowCanvas.tsx](../../../../src/renderer/components/chat/flow/TopicMessageFlowCanvas.tsx) 是唯一已合入的 `@xyflow/react` 调用方（`^12.4.4`，解析为 `12.10.0`，传递引入 `@xyflow/system@0.0.74`、`zustand@4.5.7`、`classcat` 和 5 个 `d3-*` 包；未压缩时核心 `@xyflow/react` ESM 为 223 kB + 18.6 kB CSS，`@xyflow/system` ESM 为 149 kB）。
- 尽管 PR #20212 曾计划关闭边动画，但该 PR 已关闭且未合入。目前 `main` 上的 [topicMessageFlowLayout.ts](../../../../src/renderer/components/chat/flow/topicMessageFlowLayout.ts) 仍输出 `animated: state === 'active'`，[TopicMessageFlowCanvas.tsx](../../../../src/renderer/components/chat/flow/TopicMessageFlowCanvas.tsx) 仍默认 `animated: edge.animated ?? edge.data?.isActivePath ?? false`，因此只要打开存在当前路径的分支面板，#20874 就会持续触发。
- [TopicMessageFlowNode.tsx](../../../../src/renderer/components/chat/flow/TopicMessageFlowNode.tsx) 中的每个节点都单独挂载了 `<Popover>` 和 `useTimer()` 钩子用于 300 ms 悬停预览卡（`MessageContent`），浮层 React 状态随节点数量线性增长。
- 流式输出期间，[useChatRuntimeState.ts](../../../../src/renderer/pages/home/useChatRuntimeState.ts) 在每次 `partsByMessageId` 变更时都会发出新的 `TopicMessageFlowLiveState`，导致 [TopicBranchPanel.tsx](../../../../src/renderer/pages/home/components/TopicBranchPanel.tsx) 反复重跑 `layoutTopicMessageFlowGraph`（`@dagrejs/dagre`）并重建所有节点和边模型，即便实际只有单个节点的预览文本发生变化。
- 在开发中的子智能体关系图分支（`cherry/worktree-ec4331`，提交 `07d2937a63aa`）上，`AgentSubagentGraphPanel.tsx`、`AgentSubagentGraphNode.tsx` 和 `agentSubagentGraphProjection.ts` 引入了第二个 `@xyflow/react` 调用方，需要异构节点尺寸（根节点 `236×76`、工作节点 `244×108`）、`smoothstep` 与 `bezier`（`default`）两种边类型、居中胶囊边标签、带焦点淡化（`opacity: 0.28`）的可点击/可选中边、双击打开子智能体流、仅限活跃工作节点（`in_progress` / `pending`）的边动画以及条件显示的缩略图（`nodes.length > 6`）。
- 3 套 Playwright E2E 测试——[topicBranchFlowLocate.test.ts](../../../../tests/e2e/smoke/topicBranchFlowLocate.test.ts)、[deleteConversationBranch.test.ts](../../../../tests/e2e/smoke/deleteConversationBranch.test.ts) 和 [messageBranches.ts](../../../../tests/e2e/regression/scenarios/messageBranches.ts)——以及 5 套单元测试依赖 `.react-flow*` 选择器或 mock 了 `@xyflow/react`。
- `.agents/notes/` 下目前没有既有活跃 Agent Note 负责图画布渲染；终端渲染器（`TerminalCanvas`）已在 Electron 窗口中验证了 HiDPI Canvas 2D 渲染路径（[终端命令块](../../implemented/feature/2026-11-22-terminal-command-blocks.md)）。

## 限界上下文与领域模型

共享渲染器位于独立的渲染进程展示模块（`src/renderer/components/graphCanvas/`）中，与业务投影和布局引擎严格分离。

- **图场景（`GraphScene<TNode, TEdge>`）：** 不可变的已布局快照，包含 `nodes`（每个节点带 `id`、`x`、`y`、`width`、`height` 及调用方所有的 `data`）和 `edges`（每条边带 `id`、`source`、`target`、`kind: 'smoothstep' | 'bezier'`、可选 `label`、`animated`、`selectable`、`style` 及调用方所有的 `data`）。
- **相机（`GraphCamera`）：** 由画布引擎在 React 状态之外维护的可变视口变换 `{ x, y, zoom }`，负责世界坐标与 CSS 像素屏幕坐标互转（`worldToScreen`、`screenToWorld`），并受 `[minZoom, maxZoom]` 约束。
- **空间索引与几何缓存：** 随布局衍生的辅助结构，负责视口可见性裁剪与命中测试，并缓存 `Path2D` 边路径、箭头几何与标签包围盒，仅在拓扑或几何变化时重建。
- **主题调色板（`GraphThemeTokens`）：** 从宿主容器计算样式中解析出的具体 CSS 颜色字符串（包括 Chromium 原生支持的 `oklch(...)` 值）与字体族，在主题/类名/配色方案变化时失效并刷新。
- **交互状态：** 引擎本地的悬停、指针拖拽和活跃动画时钟状态，仅向 React 派发离散语义回调（`onNodeClick`、`onNodeDoubleClick`、`onNodeContextMenu`、`onEdgeClick`、`onPaneClick`、`onNodeHoverChange`），不触发逐帧 React 重渲染。
- **DOM 浮层：** 叠加在 `<canvas>` 之上的轻量 React 外壳，负责控件、图例、缩略图、右键菜单锚点、单个活跃悬停 Popover 以及键盘/屏幕阅读器无障碍代理。

## 所有权与边界

| 所有者 | 写入 | 消费方 |
| --- | --- | --- |
| 领域投影与布局（`chat/flow`、`AgentRightPane`） | 图拓扑、Dagre 坐标、语义节点/边模型、拓扑与展示数据拆分 memo | 共享 `GraphCanvas` 组件及面板检查器 |
| 共享 `GraphCanvas` 引擎（`src/renderer/components/graphCanvas/`） | 相机变换、HiDPI 画布后备缓冲区、脏帧调度器、几何/文本缓存、命中测试、主题令牌解析 | `TopicMessageFlowCanvas`、`AgentSubagentGraphPanel`、缩略图、控件与浮层锚点定位 |
| 调用方节点绘制器（`drawNode`） | 使用共享文本折行、圆角矩形、徽章与令牌工具完成的业务卡片 Canvas 2D 绘制 | `GraphCanvas` 绘制循环 |
| 调用方 React 浮层 | 悬停预览 `Popover`（`MessageContent`）、`CommandContextMenu` 菜单项、图例、筛选栏、底部节点/边检查器 | 用户指针/键盘交互与 E2E 测试夹具 |
| 共享 `@dagrejs/dagre` 布局 | 基于拓扑与排序约束生成确定性节点 `(x, y)` 坐标 | 领域布局适配器（画布引擎永不直接调用） |

## 不变量

1. **空闲零 GPU 消耗：** 当没有活跃动画（`animatedEdgesInViewport === 0`，或 `prefers-reduced-motion: reduce`，或 `document.hidden === true`）且没有相机过渡动画时，引擎不调度任何 `requestAnimationFrame` 回调，也不执行任何画布重绘。
2. **相机变换不触发逐帧 React 重渲染：** 拖拽平移、滚轮/触控板平移、双指缩放与带动画的 `fitView` 直接更新 `GraphCamera` 并在下一帧重绘；React 只接收离散语义事件（选中、悬停目标变化、右键菜单命中或视口稳定后的查询）。
3. **拓扑布局与实时文本更新解耦：** 仅改变节点的流式预览文本、状态文案或选中态时，只触发画布帧重绘，不得重跑 Dagre 布局，也不得干扰用户当前视口。
4. **锐利 HiDPI 渲染与语义主题一致：** 画布后备缓冲区通过 `ResizeObserver` 和 `devicePixelRatio` 变化跟踪 `Math.ceil(cssWidth * dpr) × Math.ceil(cssHeight * dpr)`；所有颜色均从 Cherry Studio 语义 CSS 令牌在浅色与深色模式下动态解析，共享引擎内部不硬编码主题十六进制色值。
5. **无障碍与交互对等：** 每个交互节点都可通过键盘导航访问并具备语义 ARIA 标签，悬停 Popover 同一时刻最多挂载一个活跃 React 实例，右键节点必须在 `CommandContextMenu` 解析菜单项之前准确命中指针下的节点。
6. **保持懒加载边界：** 导入聊天启动模块或打开对话但未打开分支/子智能体图面板时，不得提前求值图画布或 Dagre 分包（保持 #16844 约束）。

## 生命周期、失败与恢复

```mermaid
flowchart TD
  Mount[Mount GraphCanvas] --> Measure[ResizeObserver measures positive size]
  Measure -->|width or height <= 0| WaitSize[Defer initial viewport and paint]
  WaitSize --> Measure
  Measure -->|layoutReady and focusReady| InitCam[Apply initial focus or fitView]
  InitCam --> Paint[Mark dirty and schedule single rAF]
  Paint --> Idle[Idle: zero rAF scheduled]
  Idle -->|Pointer / wheel / pinch / resize / theme / scene change| Dirty[Update camera or cache and mark dirty]
  Dirty --> Paint
  Idle -->|Active animated edge enters viewport| AnimLoop[Run rAF while visible and motion allowed]
  AnimLoop -->|Edges finish or leave viewport or tab hidden| Idle
  Paint -->|2D context unavailable| Fallback[Render accessible DOM fallback message]
```

- **零尺寸或隐藏面板挂载：** 当容器隐藏（`clientWidth === 0 || clientHeight === 0`）、`layoutReady === false` 或 `focusReady === false` 时，推迟初始聚焦且不消耗聚焦签名；一旦获得正宽高，立即在下一帧计算并绘制初始视口（与现有 `TopicBranchPanel.focus.test.tsx` 契约一致）。
- **主题切换或屏幕 DPR 变化（窗口在 1x/2x 显示器间拖动）：** 通过 `document.documentElement` 上的 `MutationObserver`（监听 `class`、`style`、`data-theme`）和 `matchMedia` 监听器（`prefers-color-scheme`、`prefers-reduced-motion`、`resolution`）使解析后的调色板或缓冲区失效，并标记一次脏重绘。
- **标签页隐藏 / Electron 窗口最小化 / 显示器休眠：** `visibilitychange` 立即暂停边动画循环；恢复可见后触发一次脏重绘即可恢复当前画面，不会丢失相机状态，也无需处理 WebGL 上下文恢复。
- **Canvas 2D 绘制上下文不可用（例如 jsdom 单测或 GPU 进程崩溃）：** 当 `getContext('2d')` 返回 `null` 时，引擎安全跳过像素绘制而不抛错，同时保持相机、命中测试模型、控件与无障碍浮层可正常工作。

## 可证伪假设与复审条件

- **假设 1（规模上限）：** 真实工作负载保持在 5–50 个实时 Swarm 节点与 50–500+ 个话题分支节点范围内，经视口裁剪后单帧可见元素少于 120 个节点和 200 条边。
  - *复审条件：* 若线上画像出现超过约 2,000 个同屏可见节点的持续场景（例如 5,000 节点图缩放到全景视图）且 Canvas 2D 在 M1/中端 Windows 硬件上单帧耗时超过 8 ms，则在内部 `GraphRenderBackend` 接口后引入离屏瓦片/节点位图缓存或可选 WebGL2 后端。
- **假设 2（固定或调用方声明的节点尺寸）：** 每个节点的 `(width, height)` 在布局前已知（话题分支流统一为 `220×112`；子智能体图为 `236×76` 与 `244×108`），不依赖 DOM 内部自适应重排。
  - *复审条件：* 若未来某个图界面需要动态自适应高度卡片或在每个节点内嵌入可交互输入框，该界面应退出纯 Canvas 2D 卡片，或仅为当前聚焦节点挂载混合编辑器浮层。
- **假设 3（Chromium 在 Canvas 2D 中原生支持 `oklch()`）：** Electron 内置的 Chromium（Electron 41+）在 `CanvasRenderingContext2D.fillStyle` / `strokeStyle` 中原生解析经 `getComputedStyle` 得到的 `oklch(...)` 与 `color-mix(...)`。
  - *复审条件：* 若任意令牌解析出 Canvas 2D 不支持的 CSS 颜色函数，则回退到使用 1×1 离屏探测画布（`getImageData`）解析令牌，沿用 [Merman Mermaid 渲染](../../implemented/feature/2026-10-30-merman-mermaid.md) 的已有做法。

## 备选方案

- **保留 `@xyflow/react` 并仅设置 `animated: false`：** 短期内可止血 #20874 的空闲 GPU 飙升，适合在完整迁移前作为应急热修，但无法解决每个节点的 React DOM 子树、N 个 Popover/定时器实例、SVG 路径重算、约 391 kB+ 的 `@xyflow/*` + `d3-*` 依赖包体以及 >100 节点/实时 Swarm 场景的帧率抖动问题。
- **以 WebGL2 / PixiJS / Sigma.js 作为默认后端：** 要么引入重型第三方依赖，要么自研着色器并维护庞大的 CJK/Emoji 动态字形图集（或叠加 DOM 文本），还会引入 Electron 多窗口 WebGL 上下文数量限制与 macOS 休眠唤醒后的 `webglcontextlost` 恢复路径，在 5–500 节点规模下相对 Canvas 2D 并无实质收益。
- **混合方案（Canvas 边 + React DOM 节点）：** 虽然消除了 SVG `stroke-dashoffset` 动画，但在缩放和实时流式更新数百张卡片时仍保留了 React 协调、DOM 布局抖动与合成层开销。
- **复用 ECharts（`package.json` 已包含 `echarts`）的关系图系列：** 其抽象面向统计图表，难以适配多徽章自定义交互卡片、精确 Dagre `smoothstep` 折线、触控板自由滚动平移、右键上下文菜单及锚定 Radix 悬停 Popover，强行定制会与图表框架对抗并将重型运行时拉入聊天面板。

## 方案

在新增的共享渲染进程模块 `src/renderer/components/graphCanvas/` 中采用 **Canvas 2D 默认后端**，并配合轻量 React 浮层承载富文本预览 Popover、右键菜单、控件、缩略图与无障碍能力。

### 共享模块结构与核心契约

在 `src/renderer/components/graphCanvas/` 中划分无 React 依赖的核心引擎与薄 React 壳层：

- `types.ts` — 通用 `GraphNode<T>`、`GraphEdge<E>`、`GraphScene<T, E>`、`GraphViewport`、`GraphCameraConfig`、`GraphThemePalette` 与 `GraphCanvasHandle` 契约。
- `camera.ts` — 纯视口数学运算（`worldToScreen`、`screenToWorld`、`clampZoom`、`computeFitViewport`、`computeFocusViewport`）以及由引擎循环驱动的平滑缓出相机插值。
- `edgeGeometry.ts` — `smoothstep` 正交圆角折线生成器、三次 `bezier` 曲线生成器（用于子智能体点对点消息边）、`ArrowClosed` 箭头几何、居中胶囊标签包围盒计算，以及支持可配置 `interactionWidth` 的点到折线/曲线命中测试。
- `textLayout.ts` — 支持 CJK 与 Emoji 的单行省略和多行截断（`line-clamp-2`）文本排版工具，使用以 `(text, font, maxWidth, maxLines)` 为键的有界 LRU 缓存。
- `themeTokens.ts` — 从容器计算样式解析语义 CSS 自定义属性（`--background`、`--card`、`--border`、`--border-strong`、`--border-selected`、`--foreground`、`--muted-foreground`、`--foreground-tertiary`、`--primary`、`--success`、`--info`、`--warning`、`--error`、`--ring` 等）并监听主题切换。
- `canvasEngine.ts` — 按需重绘的 HiDPI Canvas 2D 渲染器，负责 DPR 缩放、视口 AABB 裁剪、脏标记调度、可选低开销虚线边流动偏移（仅在视口内存在活跃动画边且允许动效时更新 `lineDashOffset`），以及指针手势处理（拖拽平移、`panOnScroll` 启用时的触控板/滚轮自由平移、围绕光标的 `ctrlKey`/双指缩放）。
- `GraphCanvas.tsx` — React 包装组件，绑定 `ResizeObserver`、指针/滚轮/键盘事件、声明式或命令式 `GraphCanvasHandle`（`setViewport`、`fitView`、`getViewport`）、可选 `GraphMiniMap`（独立紧凑 `<canvas>`，支持点击/拖拽平移）、`GraphControls`（放大、缩小、适应视图，带本地化无障碍标签）、单个锚定悬停插槽（`renderNodePopover`）以及无障碍浮层。

```ts
export interface GraphNode<TData = unknown> {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly data: TData
  readonly ariaLabel?: string
  readonly selected?: boolean
}

export interface GraphEdge<TData = unknown> {
  readonly id: string
  readonly source: string
  readonly target: string
  readonly kind: 'smoothstep' | 'bezier'
  readonly animated?: boolean
  readonly selectable?: boolean
  readonly selected?: boolean
  readonly interactionWidth?: number
  readonly label?: string
  readonly style?: GraphEdgeStyle
  readonly markerEnd?: { readonly color: string; readonly size: number }
  readonly data: TData
}

export interface GraphNodePaintContext {
  readonly ctx: CanvasRenderingContext2D
  readonly theme: GraphThemePalette
  readonly zoom: number
  readonly hovered: boolean
  readonly focused: boolean
  readonly selected: boolean
}

export interface GraphCanvasHandle {
  setViewport: (viewport: GraphViewport, options?: { duration?: number }) => void
  fitView: (options?: { padding?: number; maxZoom?: number; duration?: number }) => void
  getViewport: () => GraphViewport
  getNodeScreenRect: (nodeId: string) => DOMRect | null
}
```

### 无障碍、浮层与 E2E 可观测性

- **键盘与屏幕阅读器支持：** 画布宿主暴露 `role="region"`（带本地化 `aria-label`），并在图节点间维护 roving-tabindex 焦点（方向键按父/子/兄弟顺序移动，`Enter`/`Space` 触发 `onNodeClick`，`Shift+F10` / 菜单键触发 `onNodeContextMenu`，`+`/`-`/`0` 控制缩放与适应视图）。
- **可见节点语义代理按钮：** 仅针对当前与视口相交的节点（受视口裁剪约束，通常 10–60 个），渲染极轻量的透明定位 `<button>` 代理元素，携带 `data-graph-node-id`、调用方传入的 `data-message-id` / `data-active` / `data-testid` 及 `aria-label`，不含内部 DOM 子树也不挂载节点级 Popover 钩子。该设计在不付出 React 卡片子树成本的前提下，保留了屏幕阅读器空间命中、原生键盘焦点环、右键菜单可访问性以及确定性的 Playwright 节点包围盒与右键测试能力。
- **视口检查属性：** 在画布视口容器上暴露 `data-testid="graph-canvas"` 与 `data-viewport-x` / `data-viewport-y` / `data-viewport-zoom`，使 E2E 测试无需读取 `.react-flow__viewport` 的 CSS 矩阵即可精确校验相机坐标。
- **单实例悬停预览浮层：** `TopicMessageFlowCanvas` 仅追踪一个当前悬停节点 ID，沿用 300 ms 延迟打开 / 120 ms 延迟关闭的防抖策略，并将单个 `<Popover>`（`TopicMessageFlowNodePreviewCard`）锚定到 `handle.getNodeScreenRect(hoveredNodeId)`。

### 业务界面迁移与流式布局解耦

1. **在 `TopicBranchPanel` / `chat/flow` 中解耦拓扑布局与实时文本更新：** 按结构拓扑键（有序节点 ID、父链接及兄弟顺序约束）缓存 Dagre 坐标。仅修改 `preview`、`status` 或 `activeNodeId` 的流式更新直接复用缓存的 `(x, y)` 坐标并重绘 Canvas 2D，不再重跑 Dagre。
2. **`TopicMessageFlowCanvas` 的空闲安全动画默认策略：** 空闲时使用语义成功/主题色静态虚线区分当前路径；仅当边连接的节点处于活跃生成态（`status === 'pending'`）时开启流动边动画，确保 120 Hz 屏幕空闲时 0% GPU 占用（#20874）。
3. **迁移 `TopicMessageFlowCanvas`：** 用 Canvas 2D 卡片绘制器替换 `@xyflow/react` 导入与 `TopicMessageFlowNode` 卡片 DOM，保持完整视觉层级（角色标签、等宽模型短名、两行预览文本、状态点与文案、格式化时间，以及活跃/等待输入/新上下文/非活跃分支透明度），同时保留单个 `TopicMessageFlowNodePreviewCard` 悬停 Popover、`TopicMessageFlowLegend`、`MiniMap` 与 `Controls`。
4. **迁移 `AgentSubagentGraphPanel`：** 在合入后（或其堆叠分支上）替换为 `GraphCanvas`，提供根节点（`236×76`）与工作节点（`244×108`）的自定义绘制器（包含确定性 `SubagentAvatar` Canvas 绘制、状态图标、分组/模型标签、`shortCwd`、紧凑 token 计数与消息徽章），支持 `smoothstep` 与 `bezier` 边及居中计数胶囊、边点击选中与焦点淡化（`opacity: 0.28`）、双击 `onOpenFlow`、仅限 `in_progress`/`pending` 工作节点的边动画，以及条件 `MiniMap`（`nodes.length > 6`）。
5. **移除 `@xyflow/react`：** 删除 `src/renderer/assets/styles/vendor/xyflow.css`，从 `package.json` 移除 `@xyflow/react`，确认全仓无残留引用，并记录迁移前后的渲染进程包体大小与 120 Hz GPU/帧率对比数据。

## 兼容性与迁移

- **堆叠交付计划：**
  - *第 1 层（Spec PR）：* 本提案架构规格（`AC1`–`AC8`）。
  - *第 2 层（共享引擎）：* 新增 `src/renderer/components/graphCanvas/` 及单元测试，覆盖相机数学、`smoothstep`/`bezier` 几何、命中测试、CJK 文本截断、主题令牌解析及空闲零 rAF 不变量。
  - *第 3 层（`TopicMessageFlowCanvas` 迁移与流式布局解耦）：* 迁移 `src/renderer/components/chat/flow/`，保留 `TopicBranchPanel` 所需的 `TopicMessageFlowLayout` 导出并解除 `@xyflow/react` 类型耦合，更新单元测试与 3 套 Playwright E2E（`topicBranchFlowLocate.test.ts`、`deleteConversationBranch.test.ts`、`messageBranches.ts`），并在 120 Hz 显示器上验证 #20874。
  - *第 4 层（`AgentSubagentGraphPanel` 迁移与依赖清理）：* 协同 `cherry/worktree-ec4331` 迁移 `AgentSubagentGraphPanel`，移除 `@xyflow/react` 与 `src/renderer/assets/styles/vendor/xyflow.css`，记录前后包体与 GPU 基准数据，并将本规格流转至 `implemented/`。
- **公共类型兼容：** `src/renderer/components/chat/flow/types.ts` 移除来自 `@xyflow/react` 的 `Node` / `Edge` 导入，改用纯可序列化的 `GraphNode<TopicMessageFlowNodeData>` / `GraphEdge<TopicMessageFlowEdgeData>` 类型。不涉及任何 SQLite 表结构、IPC 通道或 DataApi 契约变更。
- **自定义 CSS 说明：** 曾因 #20874 在外观设置中添加 `.react-flow__edge.animated path` 临时自定义 CSS 的用户不会受到负面影响，因为空闲边默认不再播放动画且不再使用 `.react-flow` 选择器。

## 验收标准

- AC1 — 共享 `GraphCanvas` 引擎在 HiDPI Canvas 2D 上渲染节点以及 `smoothstep` 和 `bezier` 边；无活跃动画或相机过渡时调度零个 `requestAnimationFrame` 回调且空闲 GPU 增量为 0%，并在 `prefers-reduced-motion: reduce` 或 `document.hidden` 为真时停止动画。 (verification: 单元测试 + 120 Hz Electron GPU 实测)
- AC2 — `GraphCanvas` 支持拖拽平移、滚轮/触控板自由平移（`panOnScroll`）、受 `[minZoom, maxZoom]` 约束的双指/Ctrl+滚轮缩放、程序化 `setViewport` 与 `fitView`、节点与边命中测试、选中/悬停回调、可交互缩略图、缩放/适应控件，以及不含硬编码主题色值的浅色/深色语义令牌实时同步。 (verification: 单元测试 + 渲染进程测试)
- AC3 — `GraphCanvas` 保持键盘导航、ARIA 标签、单实例悬停 Popover 锚定、右键上下文菜单节点命中解析以及双击回调，并提供确定性的视口与节点检查钩子。 (verification: 渲染进程测试 + Electron)
- AC4 — `TopicMessageFlowCanvas` 迁移至 `GraphCanvas`，保持视觉与交互对等（容器测量为正尺寸后的活跃/根节点初始聚焦、自由滚轮平移、双指缩放、点击选中、右键 `CommandContextMenu`、300 ms 悬停 `MessageContent` 预览 Popover、图例、缩略图、控件），且仅预览文本变化的流式更新不重跑 Dagre 布局。 (verification: `TopicMessageFlowCanvas` / `TopicBranchPanel` 渲染进程测试 + Electron E2E `topicBranchFlowLocate.test.ts`、`deleteConversationBranch.test.ts` 与 `messageBranches.ts`)
- AC5 — 在 120 Hz 显示器上打开包含当前路径的话题分支面板不再出现空闲 GPU 飙升（解决 #20874），且流式生成期间的边动画保持流畅帧节奏而不触发 React 节点子树重渲染。 (verification: Electron 120 Hz GPU 实测)
- AC6 — `AgentSubagentGraphPanel` 迁移至 `GraphCanvas`，完整保持异构根/工作节点卡片、`smoothstep` 与 `bezier` 边及计数胶囊标签、边点击选中与焦点淡化、双击打开工作节点流、仅活跃工作节点开启动画、条件缩略图及底部检查器的对等体验。 (verification: `AgentSubagentGraphPanel` 渲染进程测试 + Electron)
- AC7 — 从工作区彻底移除 `@xyflow/react` 与 `src/renderer/assets/styles/vendor/xyflow.css` 且全仓零残留引用，图渲染分包保持与聊天启动隔离的懒加载边界，并记录迁移前后的渲染进程包体大小与 GPU/帧率实测结果。 (verification: 构建产物 + `pnpm check` + PR 证据)
- AC8 — 共享图控件中所有新增或修改的用户可见文案在所有随产品发布的语言包中完成本地化，且通过 i18n 检查。 (verification: `pnpm i18n:check`)

## 风险

- **与 `AgentSubagentGraphPanel` 分支的协同风险：** `AgentSubagentGraphPanel` 当前位于未合入分支（`cherry/worktree-ec4331`）。若在该分支合入或迁移前移除 `@xyflow/react` 会导致合并冲突，因此第 4 层必须在两个界面都完成迁移后执行。
- **Canvas 文本测量与 DOM 换行的细微差异：** `ctx.measureText` 在中英文混排、Emoji 字素簇与超长 URL 上的换行行为与 CSS 存在细微差别，折行实现需妥善处理字素/词边界并限制缓存容量，防止长会话内存增长。
- **大范围缩小时可见节点无障碍代理的数量开销：** 当用户将 500 节点图缩小至 `minZoom = 0.08` 时，全部 500 个节点都会进入视口；需在极端缩小阈值下限制/虚拟化代理按钮（仅保留活跃与邻近聚焦节点）或确保每个代理为无子节点的极简 `<button>` 以维持缩放流畅。
- **子智能体头像与图标在 Canvas 2D 中的保真度：** `AgentSubagentGraphNode` 当前渲染了 `SubagentAvatar` 和 Lucide React 图标（`Bot`、`GitBranch`、`MessageSquare`、`TaskStatusIcon`）；在 Canvas 2D 中保持锐利矢量外观需要共享 `Path2D` 图标路径或缓存精灵辅助函数，避免脆弱的手工近似绘制。
- **引用 `@xyflow/react` 的历史未合入 PR：** 仍导入 `@xyflow/react` 的未合入探索性 PR（例如 #16444）如后续重启，需要迁移到 `GraphCanvas` 或重新评估其依赖。

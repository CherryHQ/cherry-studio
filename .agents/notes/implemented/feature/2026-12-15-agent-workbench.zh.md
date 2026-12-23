# Agent Note: 智能体会话中的跨区按标签页停靠工作台

Status: implemented

[English](2026-12-15-agent-workbench.md) | 中文

## 问题

[AgentRightPaneShortcuts](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx) 曾在[会话详情](../../implemented/feature/2026-11-08-agent-session-details-card.md)旁分别放置文件、浏览器、终端和 Trace 按钮。用户寻找功能时得先辨认图标，每安装一个插件多一个按钮也让工具栏愈发拥挤。若仅把整个面板在右侧与底部间整体互换，也无法一边在右侧对照网页预览或文件，一边在底部运行较宽的终端。

## 决策

### 打开工具

会话详情保留为独立弹窗或内嵌卡片开关，内置工具入口（文件、变更、浏览器、终端与 Trace）合并为「工作台」。初次打开任一窗格时，该窗格展示启动台网格，每个可用工具图标下方显示本地化名称。点击工具直接打开对应资源标签页；收起工作台后再展开，无需配置或教程即可回到已有资源。

| 控件 | 行为 |
| --- | --- |
| 临时「新标签页」（`+`） | 点击窗格标签栏 `+`（新建标签页）保留当前完整标签栏与已打开资源，并在末尾追加可关闭的临时「新标签页」以展示紧凑图标网格，不设单独页头、独立标题及返回/`Escape` 导航。从「新标签页」选择多实例工具（终端、浏览器）将在原地新建实例替换该临时页（例如已有 `Terminal 1` 与 `2` 时新建得到 `Terminal 3`）；单例工具（文件、变更、Trace、插件）直接复用并激活已有实例而不干扰另一窗格。直接点击原有标签或关闭临时页即可返回；无任何标签时直接渲染启动台而不显示标签条。 |
| 终端右键菜单与资源标签 | 两侧窗格直接渲染 [AgentWorkbenchGroupPane](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchGroupPane.tsx) 标签栏（`+` 不再提供资源创建下拉菜单，并已移除旧版 `AgentResourceTabs`，共享头部槽位抽取至 [AgentResourceHeaderSlot](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentResourceHeaderSlot.tsx)）；终端标签右键菜单提供「新建终端」，通过 `Delete` 键关闭当前激活标签时会将键盘焦点移至接替的激活标签。已打开的 Trace、工具流（关闭时清理所属 `flowTabState` 避免被重新水合复活，同时保留嵌套返回）和插件面板同样作为独立可移动标签参与停靠；固定 `pageId` 浏览器运行横幅点击「查看」时真正激活目标页所属工作台标签与分组并取消对侧最大化。 |
| 统一更多菜单 | 标题栏保留单一 `•••` 更多按钮，合并工作台布局操作（「将此标签移至底部」/「将此标签移至右侧」、「自定义工具」、「恢复默认布局」）、有条件展示的未确认终端清理恢复与 `terminal.history_limited` 提示及当前激活资源的设置菜单；即使隐藏全部工具也保持可点击。 |
| 窗格开关 | 底部面板和右侧面板可以独立展开或收起。空窗格显示启动台，重新展开时恢复原有活动标签。关闭最后一个可见窗格时，焦点回到对应开关。 |

### 字重排版与快捷键

启动台工具标题采用常规 `400` 字重（`text-xs leading-4 font-normal`）替代过重的 `font-medium`，工作台普通标签保持 `400`、选中标签（含「新标签页」）最高为 `500` 中等字重（`data-[state=active]:font-medium`），通过 [AgentWorkbenchGroupPane](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchGroupPane.tsx) 与 [RightPaneTabs](../../../../src/renderer/components/RightPaneTabs.tsx) 的 `triggerClassName` 严格限定作用域，不影响其他页面。启动台内置工具图标默认保持简洁，仅在单独按住 Command（macOS）或 Ctrl（Windows/Linux）时于图标右下角浮现单个轻量 `<Kbd aria-hidden="true">` 角标展示本页单键（`F`、`C`、`B`、`T`、`R`，`400` 常规字重，绝不拼接全局组合键如 `T · ⌘J`）以避免垂直布局抖动；按钮本身提供 `aria-keyshortcuts` 并在 Tooltip 中通过 `.sr-only` 向读屏暴露本地单键而不重复展示可见 `<Kbd>`；可自定义全局组合键仅展示在对应工具的悬停/聚焦提示（终端为本地化「新建终端」搭配实时组合键）、终端标签右键菜单「新建终端」旁（同时兼容 Cherry 菜单及原生弹窗菜单 `registerAccelerator: false`）以及[快捷键设置](../../../../src/renderer/pages/settings/ShortcutSettings.tsx)，改键或禁用后即时更新。

键盘快捷键通过接入共享[命令注册表](../../../../src/shared/utils/command/definitions.ts)与[快捷键设置](../../../../src/renderer/pages/settings/ShortcutSettings.tsx)（经由 [AgentWorkbenchShortcuts](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchShortcuts.tsx)）实现，按命令 ID 稳定绑定而非随网格排序变化：

| 操作 | 默认按键绑定 | 作用域与行为 |
| --- | --- | --- |
| 开关右侧边栏（`topic.sidebar.toggle`） | `CommandOrControl+]` | 保持原有 `RightPanelKeyboardShortcut` 行为不变，独立控制右侧面板而不影响底部。 |
| 新建终端（`agent.workbench.open_terminal`） | `CommandOrControl+J` | 在当前焦点窗格（`right` 或 `bottom`）直接创建新的终端实例（已有多个终端时同样新建），仅在 Agent 工作台上下文激活（`agent.workbench.active && !input.focused && !webview.focused`）。 |
| 底部面板（`agent.workbench.toggle_bottom`） | 空（默认未绑定） | 可在快捷键设置中绑定，仅切换底部面板。 |
| 工作台新建标签页（`agent.workbench.new_tab`） | 空（默认未绑定） | 可在快捷键设置中自由绑定而不与 `topic.rename` 冲突（全平台含禁用默认项在内 `CommandOrControl+T` 仅归属 `topic.rename`）；`+` 工具提示动态同步自定义绑定。 |
| 内置工具命令（`open_files`、`open_changes`、`open_browser`、`open_trace`） | 空（默认未绑定） | 支持在快捷键设置中按工具分别自定义直达组合键；插件槽位不自动分配快捷键。 |
| 焦点位于启动台时的单键 | `F`、`C`、`B`、`T`、`R` | 仅在可见启动台持有焦点时生效（`F` 文件、`C` 变更、`B` 浏览器、`T` 终端、`R` 调用链）。点击 `+` 或触发 `agent.workbench.new_tab` 会聚焦启动台以支持紧接按 `T`；点击右上角工作台按钮仍按 AC4 规则保留按钮焦点。 |

全局工作台快捷键与启动台单键均会自动跳过不可用/隐藏工具，且绝不拦截文本输入框、[TerminalPane](../../../../src/renderer/components/terminal/TerminalPane.tsx) 表面（`data-terminal-surface`）、`<webview>` 网页容器（`!webview.focused`）及 IME 输入法组合态。

### 深色工作台表面与对比度

在深色模式下，由 [AgentWorkbenchGroupPane](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchGroupPane.tsx) 容器统一为右侧和底部窗格提供单一不透明基底（`dark:bg-sidebar`，即 `--sidebar` = `#1f1f1f`），并通过 `[data-workbench-group]` 局部覆盖三项派生变量，而不改动全局 `.dark` token、亮色模式或经典侧栏页面：

- `--background: var(--sidebar)` 让后代视图（包括 [TerminalCanvas](../../../../src/renderer/components/terminal/TerminalCanvas.tsx) 与 [ArtifactPane](../../../../src/renderer/components/chat/panes/ArtifactPane.tsx) 吸顶文件夹背景）统一继承 `#1f1f1f`，同时移除启动台与 [TerminalPane](../../../../src/renderer/components/terminal/TerminalPane.tsx) 的重复半透明 `bg-background` 叠加，以及标签条/流程标题栏独立的 `bg-card`，配合 `0.5px` 细分隔线。
- `--resource-list-row-hover: color-mix(in oklab, var(--accent) 55%, transparent)` 将悬停态（`#2b2b2b`）与选中态 `--resource-list-row-selected`（`#3f3f3f`）在标签、启动台磁贴、文件树行与调用链行上清晰分离。
- `--muted-foreground: color-mix(in oklab, var(--sidebar-foreground) 76%, var(--sidebar))` 将非激活标签、辅助文本、图标与 `<Kbd>` 胶囊（`dark:bg-muted/70`）提升至 `#bfbfbf`（在 `#1f1f1f` 上 `WCAG 8.96:1`、`APCA |Lc| = 66.1`；`<Kbd>` `|Lc| = 63.2`），并通过 `[&_h3]:font-medium [&_h3]:text-foreground` 为 `ArtifactPane` / `AgentFlowPanel` 的 `<EmptyState>` 标题与说明建立明确层级。
- 借助作用域限定的 `dark:[[data-workbench-group]_&]:bg-transparent`，[BrowserChrome](../../../../src/renderer/components/BrowserChrome.tsx)、[WebviewNavigation](../../../../src/renderer/components/WebviewNavigation.tsx) 地址栏外框、[TracePage](../../../../src/renderer/components/chat/trace/TracePage.tsx) 与 [TraceTree](../../../../src/renderer/components/chat/trace/TraceTree.tsx) 直接继承 `#1f1f1f`，浏览器地址 `<Input>` 通过 `dark:[[data-workbench-group]_&]:bg-input/30` 保留 `#262626` 输入框层级，并完整保留原网页 `bg-white`、终端 ANSI 配色、语法高亮与告警语义色。

### 水平悬浮工具栏

悬浮工具栏高 34px，与工作区名称同行，距对话区顶部和右侧各 8px。外框使用 `rounded-xl`，26px 图标按钮使用 `rounded-lg`，圆角半径之差与 3px 内边距加 1px 边框一致。内外轮廓使用相同的超椭圆曲线。半透明背景配合淡边框区分工具栏和对话区，悬停和键盘聚焦时增强对比度。

工具栏内从左到右依次为固定工具、分隔线、会话详情、底部面板和右侧面板按钮。默认无固定工具且不显示分隔线。固定图标向左延伸，三个固定入口位置不变。窗口变窄时，固定工具从最左侧起按保存顺序收进溢出菜单，宽度恢复后自动放回；工作区名称过长时截断，确保选择器与工具栏控件保持可达。

可在启动台磁贴右键菜单固定内置或插件工具，并在悬浮工具栏固定图标右键菜单取消固定（`<Tooltip asChild>` 外包 `<ContextMenuTrigger asChild>` 避免事件被吞）。点击固定图标打开或切换对应工具，再次点击当前聚焦窗格已激活的工具图标则收起该窗格；右侧或底部任意窗格激活的工具均高亮对应固定图标。拖动固定图标可独立排序而不影响启动台顺序，`AgentWorkbenchCustomizeDialog` 支持全键盘编辑（含上移、下移、显隐切换与恢复默认）。隐藏工具会自动取消固定但保留已打开资源和直达链接；恢复默认布局会重置自定义配置、标签分布与窗格尺寸，不关闭资源也不重放引导。

### 渐进式引导

| 时机 | 引导 | 停止条件 |
| --- | --- | --- |
| 初次进入启动台 | 底部轻提示「拖动图标可排序，右键可固定到右上角。」 | 关闭提示、离开启动台、排序或固定 |
| 首次手动在右侧打开终端标签 | 锚定在该终端标签上提示「将此终端标签移至底部，可获得更宽终端。」并提供动作与关闭按钮。 | 关闭提示、离开该终端标签或此前已移动过标签 |
| 标签页悬停或聚焦 | 简洁工具提示「拖动以停靠」；拖动时高亮可用落位并展示位置预览（右键与更多菜单保留移动操作）。 | 失焦或移出后隐藏；落位或取消后清除预览与高亮 |
| 新安装的工具 | 新声明启动台元数据的插件首次展示「新」角标一轮。 | 打开该工具或离开启动台后清除；初始内置工具与常规重启不触发 |

每次最多显示一条主动提示。展示与关闭状态按用户跨会话持久化，自动跳过已学会的操作，两条主动提示均提供「不再显示引导」。引导绝不抢占焦点、不遮挡输入框、也不主动展开面板；被动标签提示与菜单始终可用。

### 单标签拖动与右底双窗格协同

在 [ChatAppShell](../../../../src/renderer/components/chat/shell/ChatAppShell.tsx) 内，对话列（消息流、输入框与下方的 [BottomPaneHost](../../../../src/renderer/components/chat/shell/BottomPaneHost.tsx)）与 [RightPaneHost](../../../../src/renderer/components/chat/shell/RightPaneHost.tsx) 作为同一主工作区容器下可调节大小的兄弟节点共存。每个打开的资源标签实例（`files`、`changes`、`file:...`、`browser:...`、`terminal:...`、`cleanup:...`、`trace`、`flow:...` 或插件面板）分别归属 `right` 或 `bottom` 组，不再共享全局单一面板位置。

| 操作或状态 | 右侧与底部窗格 | 悬浮工具栏 |
| --- | --- | --- |
| 从右侧拖出单个标签到底部或菜单移动 | 仅把该具体标签实例移入底部组并激活；右侧其他标签（含同类型其余终端或网页）不移动、不交换。右侧仍有标签时保持打开，仅变空时自动收起。 | 右侧仍开启时跟随对话区右缘；右侧为空收起后锚定于右上角。 |
| 拖入已有对侧标签组 | 将该标签追加并激活于已打开的目标组内，原组其余标签顺序不变；源组仅在变空时收起。 | 只要右侧开着就跟随对话区右缘。 |
| 从底部拖回单个标签到右侧或菜单移动 | 仅把该标签移回右侧（若右侧已收起则重新展开）并激活。底部有剩余标签则继续保留，为空时自动收起。 | 右侧展开后立即跟随对话区右缘。 |
| 双窗格同时可见 | 右侧和底部可同时展开，各自独立选中与切换标签。 | 右侧开启时跟随对话区右缘。 |
| `Escape` 或无效放置 | 立即取消拖动，标签归属、激活状态与窗格尺寸均不变。 | 保持不变。 |
| 最大化 | 任一窗格当前激活标签允许 `canMaximize` 时可独立占满工作区，并在标题栏提供还原按钮。 | 隐藏，直到还原。 |

仅支持最大化的视图可进入最大化；切换到受限视图（`Trace`、启动台、`Flow`、资料页或受限插件）时先还原停靠布局。最大化绝不覆盖记忆的右侧宽度或底部高度。

### 尺寸、移动与冷启动恢复

可用工作区扣除侧栏导航与分隔条后计算。右侧沿用[现有宽度策略](../../../../src/renderer/components/chat/shell/paneWidthPolicy.ts)和预设，底部高度不触发横向侧栏自动折叠。

| 位置 | 初始尺寸 | 面板最小目标 | 对话区最小目标 |
| --- | --- | --- | --- |
| 右侧 | 宽度的 40% | 320 px | 420 px |
| 底部 | 高度的 32% | 180 px | 280 px |

两条分隔条各自支持指针和键盘调节，双击仅重置当前轴尺寸。共享宿主 [RightPaneHost](../../../../src/renderer/components/chat/shell/RightPaneHost.tsx) 与 [BottomPaneHost](../../../../src/renderer/components/chat/shell/BottomPaneHost.tsx) 保持与 Agent 解耦（分别消费通用 `RightPaneSizingPolicy` 与受控高度属性），Agent 专属尺寸策略与持久化归口在 [workbenchDockLayout](../../../../src/renderer/pages/agents/components/AgentRightPane/workbenchDockLayout.ts) 与 [AgentWorkbenchContext](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchContext.tsx)。空间收紧时临时夹紧而不覆盖用户自定义值；不可用目标位置在右键与更多菜单中禁用并附原因说明，同时跳过对应引导；窗口极端缩小时自动收起受影响窗格但保留标签与资源。会话内跨区移动期间拖拽仅展示预测落位预览而不卸载视图，松手落位或菜单确认后才提交迁移，确保网页表单草稿、多个并发 PTY 终端及文件未保存编辑缓冲完整保留。

冷启动重启与异步水合（`sessionId`、`workspacePath`、`developerMode`、插件就绪状态）仅恢复可恢复的布局与停靠分布、窗格尺寸预设和用户偏好——不恢复实时运行进程、网页表单状态或未保存编辑器缓冲。`AgentWorkbenchContext` 通过 `pendingRestorableToolIdsRef` 与 `pendingRestoreOpenRef` 暂存待恢复标签，避免清理处于 `'pending'` 就绪阶段的条目，防范空工作区误清理（判断 `buildAgentFileWorkspaceKey` 非 `''` 且非 `'\0'`），在 `RightPanel` 中使用 `openRequestPendingRef` 防止同次提交的父效果冲掉已恢复的停靠打开请求，并安全接纳晚到的 `SharedCache` 水合。

### 职责与兼容性

[agentRightPanelSlot](../../../../packages/plugin-sdk/src/ui/agent/index.ts) 直接复用上游声明式槽位契约（`icon`、`titleKey`、`order`、可选 `resolved.title` 回退到按插件命名空间翻译的 `titleKey`），并完整保留 `agentSessionHeaderSlot`、`agentSessionDetailsSlot`、`agentDiffSourceSlot`、`openDiffReview` 及 `onSendAgentPrompt`/`sendAgentPrompt`。内置「变更」（`changes`，允许最大化）在工作台组窗格中渲染 `AgentChangesRightPanel` 时省略重复的 `RightPanelHeaderControls`，并将 `openDiffReview` 请求精准路由到其所在窗格组（`right` 或 `bottom`）。[现有插件能力适配器](../../../../src/renderer/components/plugins/usePluginRightPanelCapabilities.tsx)将声明 `icon` 的插件接入启动台与自定义固定（默认不铺满横向胶囊栏），通过 [WorkbenchToolIcon](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchContext.tsx) 中的 `<PluginScopeProvider>` 与 `<ErrorBoundary>` 隔离插件图标与翻译作用域，遵循 `resolve` 可用性、隐藏与排序偏好；未声明 `icon` 的插件维持显式入口。资料页和经典右侧会话列表仍保持独立。

启动台顺序、固定 ID 列表、隐藏列表与引导状态存入 Preference（`agent.workbench.*`）；窗格尺寸预设（`ui.agent.workbench.right_width_custom`、`ui.agent.workbench.bottom_height`）存入持久化 Cache；各会话标签分组分布通过 [agentWorkbenchTabGroupsStore](../../../../src/main/data/services/agentWorkbenchTabGroupsStore.ts)（主进程权威 `MainPersistCache` 键 `agent.workbench.tab_groups` 搭配按会话隔离的 `SharedCache` 键 `agent.workbench.tab_groups.${sessionId}`）原子落盘，并在启动时清理 SQLite 孤儿记录以及在 [AgentSessionService](../../../../src/main/data/services/AgentSessionService.ts) / [AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) 永久删除会话时同步逐出，避免多窗口读写整张映射互相覆盖。[AgentBrowserRuntimeHost](../../../../src/renderer/components/AgentBrowserRuntimeHost.tsx)、[TerminalResourcesProvider](../../../../src/renderer/components/terminal/TerminalResourcesProvider.tsx) 与文件编辑草稿托管在双窗格之上，跨区移动不卸载组件、不重载网页、不强制写盘，同时继续遵循[实例身份规则](../../implemented/bug-fix/2026-10-31-right-panel-presentation-identity.md)。终端关闭仅确认 `'closed'` 才移除标签并在批量关闭遇到 `'unconfirmed'` 时立即停止保留重试，切换会话或停用插件导致资源失效时干净清理失效标签并收起空组而不误展旧页面；浏览器禁用与终端清理告警在工作台按钮、磁贴及固定按钮上提示。

## 考虑过的替代方案

最初考虑单一面板整体在右侧与底部之间互换，但无法一边在右侧对照文档或网页表单一边在底部运行较宽终端，也会迫使同类型所有标签一并搬家。采用按具体标签实例分组配合左右与底部双宿主渲染，在不复制底层资源状态的前提下直接支持单标签跨区拖拽与双区并排对照，并在各组内保持单层扁平标签栏。

## 后果

双窗格同时开启会切分可用视口高度与宽度，窄矮窗口需按优先级夹紧或平滑收起，同时保留标签归属以便空间恢复时还原。固定按钮必须由 `<Tooltip asChild>` 外包 `<ContextMenuTrigger asChild>` 才能让右键取消固定正常触发。将运行时宿主提升至双窗格之上在 `AgentWorkbenchContext` 引入了异步水合与待恢复状态协调复杂度，但换取了跨区拖动过程中零重载网页、持续运行终端与完整文件草稿的连续体验。

## 验证

合入 `origin/main` PR `#26417` 并修复 `AgentWorkbenchProvider` 的 React 渲染期 `setState` 警告后，在 Node v26.15.0 下通过了全部受影响验证：`@cherrystudio/plugin-sdk`（`2` 个文件 / `19` 项通过）、`@cherrystudio/protocol`（`1` 个文件 / `4` 项通过）、主进程测试（`7` 个文件 / `228` 项通过、`1` 项为 `AgentLifecycleService.workspace.test.ts` 既有跳过：`agentWorkbenchTabGroupsStore.test.ts`、`CacheService.persist.test.ts`、`CacheService.shared.test.ts`、`AgentSessionService.test.ts`、`AgentLifecycleService.workspace.test.ts`、`nativeMenuAdapter.test.ts` 与 `nativePopupMenu.test.ts`）、共享层测试（`3` 个文件 / `94` 项通过：`templateKey.test.ts`、`keybindings.test.ts` 与 `definitions.i18n.test.ts`）、受影响渲染测试套件（`29` 个文件 / `642` 项通过，覆盖 `AgentWorkbench.test.tsx`、`AgentWorkbenchResourceTabs.test.tsx`、`AgentRightPane.test.tsx`、`agentWorkbenchTabLayout.test.ts`、`workbenchDockLayout.test.ts`、`AgentWorkspaceOpenShortcut.test.tsx`、`RightPaneHost.test.tsx`、`BottomPaneHost.test.tsx`、`RightPanel.test.tsx`、`SessionBrowserView.test.tsx`、`RightPaneTabs.test.tsx`、`WebviewNavigation.test.tsx`、`ArtifactPane.test.tsx`、`TracePage.test.tsx`、`TraceTree.test.tsx`、`CommandMenus.test.tsx`、`useCommandShortcuts.test.tsx`、`ShortcutSettings.test.tsx`、`AgentChatWorkspaceIdentity.test.tsx`、`AgentChatSettingsPanel.test.tsx`、`AgentChatArtifactPane.test.tsx`、`AgentChatMain.test.tsx`、`AgentComposerSlot.test.tsx`、`ClaudeCodeDownloadStatus.test.tsx`、`AgentCitationsPanel.test.tsx`、`Sessions.test.tsx`、`PluginHostIntegration.test.tsx`、`AgentChatProvisioning.test.tsx` 与 `AgentWorkspaceProvisioningService.test.ts`），并通过 `pnpm --filter @cherrystudio/plugin-sdk typecheck`、`pnpm typecheck:web`、`pnpm typecheck:node`、`pnpm typecheck:e2e`、`pnpm lint`、`pnpm i18n:check`、`pnpm i18n:unused:check`、`pnpm build:builtin-knowledge:check` 与 `pnpm docs:check`。修订前真机 Electron（`verify-electron-all.mjs`、`verify-electron-restart.mjs`、`verify-new-tab-page.mjs` 与 `verify-dark-workbench.mjs`，CDP 端口 `9226`）覆盖了跨区单标签拖拽、冷启动布局恢复、字重排版、简洁「拖动以停靠」/「Drag to dock」提示、深色工作台前后对比取色与对比度（`#1f1f1f` 不透明容器、`#2b2b2b` 悬停 vs `#3f3f3f` 选中、`#bfbfbf` 辅助文本与标签 `WCAG 8.96:1` / `APCA |Lc| = 66.1`）及亮色回归；合入后隔离真机 Electron（`DevWbMergeVerify`，CDP 端口 `9236`）进一步验证了启动台单键 `<Kbd>`（`C`/`B`/`T`、`aria-keyshortcuts`、`400` 字重）、Tooltip `.sr-only` 与全局组合键单一 `<Kbd>`、终端移入底部后右侧/底部双区并存、拖拽缩放与双击还原（`428px -> 537px -> 428px`、`272px -> 353px -> 272px`）、主进程权威 `cache.json` 中 `agent.workbench.tab_groups` 落盘且无遗留 `ui.agent.workbench.tab_groups`、关闭底部终端自动收起、新建终端触发占位替换（`useLayoutEffect`）并关闭、页面重载恢复布局，且 `pageErrors: []`、控制台错误数为 `0`、React `Cannot update a component` 渲染期 `setState` 警告为 `0`：

- AC1 — `AgentRightPane.test.tsx`、`AgentChatArtifactPane.test.tsx`、`AgentWorkbench.test.tsx` 与 `verify-new-tab-page.mjs`：默认工具栏显示会话详情及两个窗格开关且无分隔线；打开详情不改变停靠几何；启动台展示本地化工具（文件、变更、浏览器、终端、Trace）并采用 `400` 常规字重（英文与窄屏简体中文实测 `12px`/`16px`），浏览器禁用时排除对应条目。
- AC2 — `AgentWorkbench.test.tsx`、`AgentRightPane.test.tsx`、`AgentChatArtifactPane.test.tsx`、`RightPaneTabs.test.tsx`、`agentWorkbenchTabLayout.test.ts` 与 `verify-new-tab-page.mjs`：点击 `+` 在末尾追加可关闭的临时「新标签页」，无下拉菜单及返回/`Escape` 导航，原地新建 `Terminal`/`Browser` 实例，终端右键菜单保留「新建终端」，支持 `Cmd/Ctrl+J`（`CommandOrControl+J`），保留 `Cmd/Ctrl+]` 与 `topic.rename`（`keybindings.test.ts` 校验 `CommandOrControl+T` 全平台仅归属 `topic.rename`），焦点位于启动台时按工具 ID 触发 `F/C/B/T/R` 且在输入框/终端/网页/IME/禁用态下安全拦截。
- AC3 — 修订前 Electron 冷重启（`verify-electron-restart.mjs`）与终版单测 `AgentWorkbench.test.tsx`（`ShortcutSettings.test.tsx`、`useCommandShortcuts.test.tsx`）：固定项键盘重排、自定义工具排序、可自定义工作台命令快捷键（`agent.workbench.new_tab` 及内置工具默认空绑定）与单标签停靠分布跨越重启与异步水合完整保留；恢复默认布局不关闭资源且不重放已关闭引导。
- AC4 — `AgentWorkbench.test.tsx` 与 `verify-new-tab-page.mjs`：启动台页脚提示与首次手动右侧打开终端提示在无焦点抢占下各触发一次（右上角工作台开关保留 AC4 按钮焦点，而 `+`/`agent.workbench.new_tab` 聚焦启动台），关闭/移动/不再显示后持久抑制，被动标签提示始终可用。
- AC5 — 修订前 Electron（`verify-electron-all.mjs`）与 `AgentWorkbench.test.tsx`、`AgentChatArtifactPane.test.tsx`、`AgentRightPane.test.tsx`、`verify-new-tab-page.mjs`：单标签（`Terminal`、`Browser`、`Files`、`Changes`）可在右侧、底部与已有标签组间跨区移动而不影响同组兄弟标签或另一窗格，源组仅变空收起，`Escape` 或无效放置不变，窄宽下输入框与经典右侧列表仍可用。
- AC6 — 修订前 Electron（`verify-electron-all.mjs`，含 259 帧 `roundtrip-continuity.mp4` 录屏）与修订后 `verify-new-tab-page.mjs`：多个实时 PTY 终端、`<webview>` 表单草稿与未保存 `FileEditor` 缓冲在单标签跨区往返与空底部自动收起期间完整保留连续运行。
- AC7 — `AgentWorkbench.test.tsx`、`AgentRightPane.test.tsx`、`PluginHostIntegration.test.tsx`、`usePluginRightPanelCapabilities`、`pnpm test:protocol` 与 `pnpm test:plugin-sdk`：声明上游 `icon`/`titleKey`/`order` 的插件进入启动台并支持自定义固定（动态安装时显示一轮「新」角标且不默认铺满横向胶囊，不自动占用全局快捷键），通过 `<PluginScopeProvider>` 与 `<ErrorBoundary>` 隔离异常图标并支持 `titleKey` 命名空间翻译及 `resolved.title` 回退，遵循 `resolve` 可用性、隐藏与排序；未声明 `icon` 的贡献保持显式入口，停用当前插件干净清理标签而不自动切换工具。
- AC8 — `AgentRightPane.test.tsx`、`AgentChatArtifactPane.test.tsx` 与 `AgentWorkbench.test.tsx`：切换至浏览器实例不同的会话不闪现旧页面，下次点击工作台进入启动台，显式文件与引用链接仍打开目标资源。
- AC9 — `AgentWorkbench.test.tsx` 与 `verify-new-tab-page.mjs`：内置与插件工具支持固定、拖拽排序与右键取消固定，`440x800` 收窄时最左侧固定项按序收进溢出菜单并保障工作区选择与控制按钮可达，拉宽恢复，零固定时隐藏分隔线。
- AC10 — 修订前 Electron（`verify-electron-all.mjs`）与 `AgentWorkbench.test.tsx`：34px（`h-8.5`、`p-[3px]`、`size-6.5`）悬浮工具栏在右侧展开时紧跟对话右缘、仅底部展开时锚定右上角，任一窗格最大化时隐藏并在还原后恢复分栏布局与记忆尺寸。
- AC11 — 修订前 Electron（`verify-electron-all.mjs`）与 `agentWorkbenchTabLayout.test.ts`、`AgentWorkbench.test.tsx`：拖拽预览框与目标位置一致，右宽与底高跨移动和最大化周期独立保存，不可用目标禁用并说明原因，普通标签 `400` / 激活标签 `500` 字重。

### 已知限制

- 若用户在 [快捷键设置](../../../../src/renderer/pages/settings/ShortcutSettings.tsx) 中同时启用 `topic.rename` 并为 `agent.workbench.new_tab` 手动绑定同一快捷键，需要用户清除或改绑其中一个命令；默认配置下 `agent.workbench.new_tab` 为空且禁用，`CommandOrControl+T` 仅归属 `topic.rename`。
- 单个 Agent 会话在 [TerminalService](../../../../src/main/services/terminal/TerminalService.ts) 中存在最多同时打开 4 个 PTY 终端实例的硬上限；达到上限后继续触发 `Cmd/Ctrl+J` 将无法新建第 5 个终端，直到关闭已有终端。
- 为保持共享告警语义色而不改全局 `.dark` token，深色调用链错误行沿用的 `text-destructive`（`#f04546`）在 `#1f1f1f` 背景上实测对比度为 `4.43:1`（略低于 `4.5:1`）。
- 按需 Playwright E2E（[agent-panel-intent.ts](../../../../tests/e2e/ondemand/specs/agent-panel-intent.ts)）已从 `workbench-grid-button` 更新为 `agent-resources-plus` 并通过类型检查，但未在本地针对完整构建运行按需 E2E 套件。

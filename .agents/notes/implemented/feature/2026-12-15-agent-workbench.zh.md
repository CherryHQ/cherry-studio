# Agent Note: 智能体会话中的跨区按标签页停靠工作台

Status: implemented

[English](2026-12-15-agent-workbench.md) | 中文

## 问题

[AgentRightPaneShortcuts](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx) 曾在[会话详情](../../implemented/feature/2026-11-08-agent-session-details-card.md)旁分别放置文件、浏览器、终端和 Trace 按钮。用户寻找功能时得先辨认图标，每安装一个插件多一个按钮也让工具栏愈发拥挤。若仅把整个面板在右侧与底部间整体互换，也无法一边在右侧对照网页预览或文件，一边在底部运行较宽的终端。

## 决策

### 打开工具

会话详情保留为独立弹窗或内嵌卡片开关，内置工具入口（文件、变更、浏览器、终端与 Trace）合并为「工作台」。初次打开工作台时，右侧展示启动台网格，每个可用工具图标下方显示本地化名称。点击工具直接打开对应资源标签页；收起工作台后再展开，无需配置或教程即可回到已有资源。

| 控件 | 行为 |
| --- | --- |
| 启动台与返回按钮 | 通过加号菜单「全部工具」在当前窗格打开启动台并保留已打开的资源。不再保留常驻左上角网格按钮；仅当该组存在上一个有效标签页时，标题栏显示左箭头「返回」按钮（并支持按 `Escape` 返回）。 |
| 资源标签和加号 | 保留[现有资源操作](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentResourceTabs.tsx)（新建终端、新建网页、清理等），并按窗格标签栏各自生效，加号菜单底部提供「全部工具」。已打开的 Trace、工具流和插件面板同样作为独立可移动标签参与停靠。 |
| 统一更多菜单 | 标题栏保留单一 `•••` 更多按钮，合并工作台布局操作（「将此标签移至底部」/「将此标签移至右侧」、「自定义工具」、「恢复默认布局」）与当前激活资源的设置菜单；即使隐藏全部工具也保持可点击。 |
| 窗格关闭与右侧开关 | 底部使用 `PanelBottomClose`、右侧使用关闭按钮，仅收起当前窗格并保留另一窗格中的资源；关闭最后一个可见窗格时焦点回到工作台按钮。当仅底部开启时，右上角工作台开关仍独立控制右侧面板展开与收起。 |

### 水平悬浮工具栏

在对话区右上角固定高 34 px（`h-8.5`）的胶囊形悬浮工具栏，与工作区名称同行，外框内边距 `p-[3px]` 搭配 `size-6.5`（`26px`）圆形按钮保持同心圆角。工具栏使用半透明表面、细描边和轻阴影，悬停或键盘聚焦时增强对比度，并为顶栏预留空间避免遮挡消息与工作区选择器，左侧会话列表与主导航保持原样。

胶囊内从左到右依次为固定工具、分隔线、会话详情和工作台按钮。默认无固定工具且不显示分隔线。固定图标向左延伸，两个固定入口位置不变。窗口变窄时，固定工具从最左侧起按保存顺序收进溢出菜单，宽度恢复后自动放回；工作区名称过长时截断，确保选择器与工具栏控件保持可达。

可在启动台磁贴右键菜单固定内置或插件工具，并在悬浮工具栏固定图标右键菜单取消固定（`<Tooltip asChild>` 外包 `<ContextMenuTrigger asChild>` 避免事件被吞）。点击固定图标打开或切换对应工具，再次点击当前聚焦窗格已激活的工具图标则收起该窗格；右侧或底部任意窗格激活的工具均高亮对应固定图标。拖动固定图标可独立排序而不影响启动台顺序，`AgentWorkbenchCustomizeDialog` 支持全键盘编辑（含上移、下移、显隐切换与恢复默认）。隐藏工具会自动取消固定但保留已打开资源和直达链接；恢复默认布局会重置自定义配置、标签分布与窗格尺寸，不关闭资源也不重放引导。

### 渐进式引导

| 时机 | 引导 | 停止条件 |
| --- | --- | --- |
| 初次进入启动台 | 底部轻提示「拖动图标可排序，右键可固定到右上角。」 | 关闭提示、离开启动台、排序或固定 |
| 首次手动在右侧打开终端标签 | 锚定在该终端标签上提示「将此终端标签移至底部，可获得更宽终端。」并提供动作与关闭按钮。 | 关闭提示、离开该终端标签或此前已移动过标签 |
| 标签页悬停或聚焦 | 工具提示说明可拖动标签页或通过右键 / 更多菜单移动；拖动时高亮可用落位并展示位置预览。 | 失焦或移出后隐藏；落位或取消后清除预览与高亮 |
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

两条分隔条各自支持指针和键盘调节，双击仅重置当前轴尺寸。空间收紧时临时夹紧而不覆盖用户自定义值；不可用目标位置在右键与更多菜单中禁用并附原因说明，同时跳过对应引导；窗口极端缩小时自动收起受影响窗格但保留标签与资源。拖拽期间只展示预测落位预览而不卸载视图，松手落位或菜单确认后才提交迁移，确保网页不重载与未提交表单、多个并发 PTY 终端及文件未保存编辑草稿完整保留。

面对冷启动异步水合（`sessionId`、`workspacePath`、`developerMode`、插件就绪状态），`AgentWorkbenchContext` 通过 `pendingRestorableToolIdsRef` 与 `pendingRestoreOpenRef` 暂存待恢复标签，避免清理处于 `'pending'` 就绪阶段的条目，防范空工作区误清理（判断 `buildAgentFileWorkspaceKey` 非 `''` 且非 `'\0'`），并在 `RightPanel` 中使用 `openRequestPendingRef` 防止同次提交的父效果冲掉已恢复的停靠打开请求。

### 职责与兼容性

为 [agentRightPanelSlot](../../../../packages/plugin-sdk/src/ui/agent/index.ts) 扩展可选 `launcher` 元数据（本地化名称、图标、默认顺序），并保留 `agentDiffSourceSlot` 与 `openDiffReview`。内置「变更」（`changes`，允许最大化）在工作台组窗格中渲染 `AgentChangesRightPanel` 时省略重复的 `RightPanelHeaderControls`，并将 `openDiffReview` 请求精准路由到其所在窗格组（`right` 或 `bottom`）。[现有插件能力适配器](../../../../src/renderer/components/plugins/usePluginRightPanelCapabilities.tsx)将声明入口的插件与内置工具共同映射进启动台与自定义列表，复用既有就绪态、错误边界和权限校验；未声明元数据的贡献维持显式入口。资料页和经典右侧会话列表仍保持独立。

启动台顺序、固定 ID 列表、隐藏列表与引导状态存入 Preference（`agent.workbench.*`）；各会话标签分组分布与右宽/底高预设存入持久化 Cache（`ui.agent.workbench.tab_groups`）。[AgentBrowserRuntimeHost](../../../../src/renderer/components/AgentBrowserRuntimeHost.tsx)、[TerminalResourcesProvider](../../../../src/renderer/components/terminal/TerminalResourcesProvider.tsx) 与文件编辑草稿托管在双窗格之上，跨区移动不卸载组件、不重载网页、不强制写盘，同时继续遵循[实例身份规则](../../implemented/bug-fix/2026-10-31-right-panel-presentation-identity.md)。切换会话或停用插件导致资源失效时干净清理失效标签并收起空组，不误展旧页面；浏览器禁用与终端清理告警在工作台按钮、磁贴及固定按钮上提示。

## 考虑过的替代方案

最初考虑单一面板整体在右侧与底部之间互换，但无法一边在右侧对照文档或网页表单一边在底部运行较宽终端，也会迫使同类型所有标签一并搬家。采用按具体标签实例分组配合左右与底部双宿主渲染，在不复制底层资源状态的前提下直接支持单标签跨区拖拽与双区并排对照，并在各组内保持单层扁平标签栏。

## 后果

双窗格同时开启会切分可用视口高度与宽度，窄矮窗口需按优先级夹紧或平滑收起，同时保留标签归属以便空间恢复时还原。固定按钮必须由 `<Tooltip asChild>` 外包 `<ContextMenuTrigger asChild>` 才能让右键取消固定正常触发。将运行时宿主提升至双窗格之上在 `AgentWorkbenchContext` 引入了异步水合与待恢复状态协调复杂度，但换取了跨区拖动过程中零重载网页、持续运行终端与完整文件草稿的连续体验。

## 验证

合并 `origin/main`（`3edae6a4c2156`）后在 Node v26.15.0 下完成了全部受影响静态门禁与单元测试验证：`pnpm test:protocol`（1 个文件 / 4 项通过）、`pnpm test:plugin-sdk`（2 个文件 / 19 项通过）、`pnpm test:main src/main/ai/agents/__tests__/AgentLifecycleService.workspace.test.ts`（1 个文件 / 71 项通过、darwin 下 1 项跳过）、`pnpm test:renderer` 覆盖 56 个受影响文件（56 个文件 / 748 项通过）、`pnpm --filter @cherrystudio/protocol typecheck`、`pnpm --filter @cherrystudio/plugin-sdk typecheck`、`pnpm typecheck:web`、`pnpm typecheck:node`、`pnpm i18n:check`（145,926 条翻译）与 `pnpm lint`（11,212 个文件 0 错误 / 0 警告；15,946 个文件大小写冲突检查通过）。真实 Electron 验收脚本（`verify-electron-all.mjs`、`verify-electron-restart.mjs`）于合入 `origin/main`（`Changes`、#27943、#27932）前已全部通过，本次未在合并后重跑真机脚本；完整仓库门禁由 CI 独立执行。

- AC1 — `AgentRightPane.test.tsx`、`AgentChatArtifactPane.test.tsx` 与 `AgentWorkbench.test.tsx`（合入后共 `748` 项渲染测试）：默认工具栏只保留会话详情与工作台入口且无分隔线；打开详情不改变停靠几何；启动台按本地化名称展示工具（含「变更」）并在浏览器禁用时隐藏浏览器项。
- AC2 — 合入前 Electron（`verify-electron-all.mjs` `[AC2] PASSED`）与合入后 `AgentRightPane.test.tsx`、`AgentChatArtifactPane.test.tsx`：移除多余左上角网格按钮，加号菜单「全部工具」打开启动台并支持左箭头返回及 `Escape` 返回上一标签，清理告警徽章与最后窗格关闭后焦点回到工作台按钮均通过。
- AC3 — 合入前 Electron 冷重启（`verify-electron-restart.mjs` `[AC3 RESTART] PASSED`）与合入后 `AgentWorkbench.test.tsx`（`RightPanel.test.tsx`）：键盘重排固定项、工具顺序及单标签停靠分布（底部 `changes`/`trace`、右侧 `files`）跨越重启与异步冷启动水合完整保留；恢复默认布局不关闭已有资源且不重放已关闭引导。
- AC4 — 合入后 `AgentWorkbench.test.tsx`：新用户无焦点抢占地先后触发启动台页脚提示及首次手动右侧打开终端时的「将此终端标签移至底部」提示，关闭、移动标签或不再显示后跨会话不再弹出，被动悬停与聚焦提示始终保留。
- AC5 — 合入前 Electron（`verify-electron-all.mjs` `[AC5+AC10+AC11] PASSED`）与合入后 `AgentWorkbench.test.tsx`、`AgentChatArtifactPane.test.tsx`、`ChatAppShell.test.tsx`、`AgentRightPane.test.tsx`：单标签（含 `changes` 与 `files` 并存及外部 `openDiffReview` 路由）可在右侧、底部与已有标签组间拖拽和菜单移动而不影响其余标签，源组仅在变空时收起，`Escape` 或无效放置无变化，极端缩窄保留输入框可用且经典右侧列表独立。
- AC6 — 合入前 Electron（`verify-electron-all.mjs` `[AC6] PASSED`，259 帧 `roundtrip-continuity.mp4` 录屏及明暗对比截图）：右侧同时运行两个 PTY 终端（`Terminal 1` 与 `Terminal 2`）、未保存表单网页与脏编辑状态 `notes.md`，仅迁移 `Terminal 2` 再迁入并拖回未保存文件与 `Terminal 2`（底部变空自动收起），全程网页 `__loadId` 未重载、表单草稿完好、双终端持续执行、文件未保存内容仍在。
- AC7 — 合入后 `usePluginRightPanelCapabilities`、`AgentWorkbench.test.tsx`、`pnpm test:protocol`（`4/4`）及 `pnpm test:plugin-sdk`（`19/19`）：声明 `launcher` 元数据的插件显示一轮「新」角标，未声明插件维持显式入口，停用当前插件干净清理标签而不自动切换工具。
- AC8 — 合入前 Electron（`verify-electron-all.mjs` `[AC8+AC9] PASSED`）与合入后 `AgentRightPane.test.tsx`、`AgentChatArtifactPane.test.tsx`：切换至浏览器实例不同的会话不闪现旧页面，下次点击工作台进入启动台，显式文件与引用链接仍打开目标资源。
- AC9 — 合入前 Electron（`verify-electron-all.mjs` `[AC8+AC9] PASSED`）与合入后 `AgentWorkbench.test.tsx`：内置与插件工具支持固定、拖拽排序及工具栏右键取消固定；`440x800` 缩窄时最左侧固定项按顺序收进溢出菜单并截断过长工作区名称以保按钮可达；拉宽自动恢复，移除最后一个固定项后分隔线消失。
- AC10 — 合入前 Electron（`verify-electron-all.mjs` `[AC5+AC10+AC11] PASSED`）：34 px 悬浮胶囊在右侧展开时紧跟对话右缘，仅底部展开时锚定右上角；任一窗格最大化均隐藏工具栏，还原时恢复双区布局与记忆尺寸；受限视图无法最大化并在切换前先行还原。
- AC11 — 合入前 Electron（`verify-electron-all.mjs` `[AC5+AC10+AC11] PASSED`）与合入后 `workbenchDockLayout.test.ts`、`BottomPaneHost.test.tsx`、`RightPaneHost.test.tsx`、`splitterA11y.test.ts`：拖拽预览框与落位边界一致，右宽与底高跨移动和最大化周期独立保存，双击仅重置当前轴，尊重已有自定义宽度，不可用目标禁用并给出原因且跳过引导。

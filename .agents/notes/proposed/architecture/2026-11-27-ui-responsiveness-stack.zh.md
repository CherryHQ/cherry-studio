# Agent Note: UI 响应性能优化栈（冷启动、全局搜索、主页面保活与话题原地复用）

Status: proposed

[English](2026-11-27-ui-responsiveness-stack.md) | 中文

## 问题

在运行中的 Electron 客户端上执行端到端 CDP 管线采样与 V8 CPU 分析后，定位到三处交互延迟痛点及其根因：

1. **冷启动到主窗口可见（dev 基线约 `7.59s`）**：`WindowManager.onAllReady()` 在主窗口冷启动阶段同步并发预热池化/单例辅助窗口（`subWindow`），`TrayService` 在 macOS/Linux 上重复解码并缩放托盘图标（在 Windows 上存在冗余 `setImage()` 调用），且 `LocalModelService` 在 `Phase.BeforeReady` 阶段串行 `await` 异步残留下载文件清扫（阻塞后续 `WhenReady` 窗口创建）。
2. **全局搜索弹窗开关卡顿（热打开约 `130ms`，Monitor 长任务 12 次、最高 `170ms`，`FireAnimationFrame` 耗时 `257.9ms`，关闭约 `260ms`）**：`GlobalSearchPopup` 在带动画的全屏弹窗上使用 `backdrop-blur-[8px]`；`GlobalSearchPanel` 静态导入 `GlobalSearchMessagePreviewPanel`（即使初始 `messagePreviewTarget` 为 `null` 也会在首次打开时承担模块加载与求值开销）、无条件挂载 `ResourceEditDialogHost`，在入场动画期间通过即时 `inputRef.current?.focus()` 触发同步重排，无空闲/悬停 Chunk 预加载，且每次关闭都播放完整退场动画再销毁。
3. **主页面与话题切换触发整棵子树销毁重建及 `<Activity>` 恢复同步回流**：
   - **单标签页内 `工作 ↔ 对话` 切换（约 `500–816ms`，21 次长任务）**：`TabRouter` 的 `<Activity>` 仅按标签页粒度保活，不保活同一标签页内的顶层主路由，导致 `/app/chat` 与 `/app/agents` 间切换会完整卸载并重建整个工作区。进一步引入 `<Activity>` 后，从隐藏切回显示会触发 React 的 `recursivelyTraverseReappearLayoutEffects`，导致 `DynamicVirtualList`（`measureScrollMargin`、`getRect`、`_willUpdate` 中的 `scrollTo`）、`MessageAnchorLine`（`scrollHeight`/`clientHeight`/`getBoundingClientRect`）与 `ComposerDockTransitionFrame`（重复两次同步 `updateInset`）集中发生同步强制重排。
   - **对话话题切换（约 `254–532ms`，10 次长任务）**：`Chat.tsx` 将外层 `<ChatContent>` 的 `key` 绑定到 `activeTopic.id`，`ChatComposerRoot` 又将 `<ComposerToolRuntimeProvider>` 的 `key` 绑定到 `draftCacheScopeKey`，导致每次切换话题都会销毁并重建整棵 `ChatContent`、ProseMirror/Tiptap 编辑器、`ChatMain` 与代码块（`CodeViewer` 还会沿祖先链调用 `getComputedStyle`、在未换行首次挂载时执行同步 `remeasureRows()`，并在布局观察器里同步读取边界）。
   - **关闭态菜单与工具栏急切求值**：未打开的 `CommandContextMenu` / `CommandPopupMenu`（`webcontents.context`）、`SessionItem`、`groupMoreMenus`、`ResourceListGroups`、`AssistantGroupMoreMenu` 与 `MessageMenuBar` 在列表或消息渲染阶段就会提前计算菜单动作、翻译项、快捷键监听与导出文本。

## 提案

将优化工作拆分为基于本 Spec 的 5 层线性实现栈，使每个 PR 都具备清晰内聚的边界、独立可测的回归契约与可量化收益：

1. **`perf/cold-start-boot-deferral`（第 1 层：主进程冷启动延后预热与后台并行清扫）**：
   - 当 `windowRegistry` 中声明了 `gatesEagerWarmup: true` 的窗口（`Main`）尚未触发 `ready-to-show` 时，将 `WindowManager` 急切预热（`runEagerWarmups()`）延后至 `ready-to-show` 之后（附带 `3000ms` `unref` 兜底定时器、退出/`onStop`/`onDestroy` 守卫清理、异常隔离以及计入 `inflightCreates` 的幂等池预热）；无待就绪门控窗口时保持即时预热。
   - `TrayService` 在创建 `Tray` 前一次性完成托盘图片缩放解码。
   - 将 `LocalModelService` 调整至 `Phase.Background`，按模型包并行清扫残留下载并去重共享运行时 staging 目录清理，同时使下载/删除操作等待进行中的启动清扫完成后再写入，避免清扫与写入竞态。
2. **`perf/global-search-responsiveness`（第 2 层：全局搜索去模糊、预加载与极速开关）**：
   - 移除全屏 `backdrop-blur-[8px]` 遮罩，通过 `React.lazy` + `Suspense` 代码拆分 `GlobalSearchMessagePreviewPanel`，按需条件挂载 `ResourceEditDialogHost`，使用 `requestAnimationFrame` + `preventScroll: true` 延后初次输入聚焦，收敛开关过渡动效（`motion="fade-scale"`，`45ms` 打开、`animate-none` 关闭），并导出幂等的 `preloadGlobalSearchPanel()` 在搜索按钮悬停/聚焦（`ShellTabBarActions`）及挂载后空闲时（`AppShell`）预加载面板 Chunk。
3. **`perf/lazy-command-and-message-menus`（第 3 层：命令、列表与消息菜单懒解析）**：
   - 在渲染层 `utils/command` 按 `location` 预索引静态菜单贡献（`hasStaticMenuContributions`），使关闭态 `cherry` 模式的 `CommandContextMenu` / `CommandPopupMenu` 触发器在打开前隔离 `shortcutPreferences`、命令上下文订阅与菜单解析，同时在 Radix `Presence` 退场动画期间保留弹窗菜单项并防止空菜单或纯分隔符菜单卡死打开态。
   - 通过 `getExtraItems` 回调、分组头可操作判定与懒加载工具栏 getter 在 `CommandPopupMenu`、`SessionItem`、`groupMoreMenus`、`ResourceListGroups`（`GroupHeader`）、`AssistantGroupMoreMenu` 及 `MessageMenuBar`（`hasMessageMenuBarMenuActions`、`hasMessageMenuBarTranslationItems`、按需导出文本计算）中延后动作求值，保持渲染结果、禁用态与原生菜单行为完全一致。
4. **`perf/route-keep-alive-zero-reflow`（第 4 层：主路由 `<Activity>` 保活与恢复零回流）**：
   - 在单标签页导航内使用 React 19 `<Activity>` 保活已挂载的主工作区路由（`/app/chat` 与 `/app/agents`，覆盖 `TabRouter`、`TabIdProvider`、`useIsActiveTab`），采用声明式保活路由配置、提交前跨槽位导航转交，以及独立的 `CommandFocusScope` 与 Portal 隔离边界（演进扩展 [命令焦点作用域决策](../../implemented/architecture/2026-11-09-command-focus-scopes.md)）。
   - 使 `DynamicVirtualList` 在 `<Activity>` 隐藏/显示重连间缓存 `scrollMargin` 与元素尺寸（`WeakMap`），忽略隐藏态 `0x0` 折叠、以 rAF 合并 `ResizeObserver`、保留首次挂载 `initialOffset`、跳过 `_willUpdate` 的 `scrollTo(0)`，并将非零重连滚动延后到可取消且带钳制校准的 rAF 中执行。
   - 在 `MessageAnchorLine` 中跳过未变化 `<Activity>` 恢复时的同步滚动与高度读取（保留未吸底手动滚动位置并将溢出重算延后至 rAF），在 `ComposerDockTransitionFrame` 中消除首次挂载与恢复时的重复同步测量。
5. **`perf/in-place-topic-switch-and-code-viewer`（第 5 层：话题原地切换、最近 3 话题保活与 `CodeViewer` 优化）**：
   - 移除 `ChatComposer` / `ComposerSurface` / `useComposerKnowledgeBaseScope` 中由 `key={draftCacheScopeKey}` 触发的卸载重建，改为就地切换草稿作用域（隔离跨话题撤销栈、挂起发送/附件操作、手动拖拽高度、快捷面板以及转入草稿的知识库恢复，同时严格遵守 [输入器重建 Token 恢复决策](../../implemented/bug-fix/2026-11-03-composer-token-restore.md)）。
   - 移除 `Chat.tsx` 外层的 `<ChatContent key={activeTopic.id}>`，隔离跨话题 SWR 缓存写入与实时分支状态、在渲染期按 `scopeKey` 同步重置 `MessageEditingContext`、按 `topic.id` 隔离定位请求 key、下沉每槽位消息上下文、淘汰已删除话题，并在 `ChatContent` 内用固定 DOM 顺序的 `<Activity>` LRU 槽位保活最近 3 个话题。
   - `CodeViewer` 向上查找滚动父级时对纵向可滚动的 `[data-slot="scroll-area-viewport"]` 走快速路径（不跳过更近的内层 `overflow-auto` 容器且排除 `overflow-y: hidden` 视口），跳过 `!wrapped` 首次挂载时的冗余同步 `remeasureRows()`，并以 rAF 合并布局观察器及 `<Activity>` 恢复时的 `updateMargin` 重算（同步更新 [CodeViewer 布局原点决策](../../implemented/bug-fix/2026-10-31-code-viewer-layout-origin.md)）。

## 考虑过的替代方案

- **仅修局部 Hook 与菜单微热点，不做路由保活与原地复用**：拒绝 — 首轮采样表明局部优化无法消除整棵路由树或对话/ProseMirror 重建带来的百毫秒级卡顿。
- **强制侧边栏每个主入口都在新标签页打开**：拒绝 — 会改变用户可见的标签页数量与使用模型，而非加速页内切换。
- **直接用 CSS `display: none` 隐藏而不使用 React 19 `<Activity>`**：拒绝 — 会让隐藏子树中的副作用、键盘监听与订阅继续活跃，无法借助 React 原生机制暂停。
- **把所有改动合进单一超大 PR**：拒绝 — 跨主进程启动、弹窗动效、菜单系统、虚拟列表/路由保活和对话/输入器/代码块多条主线，不利于评审与独立回滚。

## 验收标准

- AC1 — 启动期存在尚未触发 `ready-to-show` 的 `gatesEagerWarmup` 窗口（`Main`）时，`WindowManager` 将辅助窗口急切预热延后至 `ready-to-show` 之后（含兜底定时器、退出/`onStop`/`onDestroy` 清理与异常隔离），`TrayService` 仅执行一次托盘图片解码/缩放，且 `LocalModelService` 在 `Phase.Background` 并行清理残留下载文件（对共享运行时 staging 去重并与写入操作互斥同步）。（验证：unit）
- AC2 — 全局搜索移除全屏 `backdrop-blur`，代码拆分 `GlobalSearchMessagePreviewPanel`，按需条件挂载 `ResourceEditDialogHost`，支持悬停/聚焦/空闲预加载面板 Chunk，延后初次聚焦重排并实现极速开关动效（`45ms` 打开 / `animate-none` 关闭），同时保留查询、键盘导航、预览与编辑弹窗契约。（验证：renderer）
- AC3 — 无静态项的关闭态命令菜单（`webcontents.context`）与关闭态列表/分组/消息菜单跳过急切上下文与快捷键订阅、动作求值与导出文本计算，直到打开时按需计算，同时保持关闭退场动画、无菜单分组头事件透传、禁用态、快捷键与菜单输出完全一致。（验证：renderer）
- AC4 — 单标签页 `/app/chat ↔ /app/agents` 切换通过 `<Activity>` 保活已挂载路由（含路由内跨槽位跳转不双次挂载、不泄漏 `CommandFocusScope`/快捷键/Portal），同时 `DynamicVirtualList`、`MessageAnchorLine` 与 `ComposerDockTransitionFrame` 在恢复可见时不触发冗余同步布局或 `scrollTo` 回流，且不破坏 `initialOffset` 与主动/手动滚动状态。（验证：renderer）
- AC5 — 切换话题时原地复用 `ChatComposer`、Tiptap 与 `ChatContent` 且不发生跨话题缓存/草稿/撤销栈/附件/知识库/编辑态/快捷面板串扰，以 `<Activity>` LRU 保活最近 3 个活跃话题且不冻结后台流式更新，并消除 `CodeViewer` 的冗余滚动父级遍历、未换行首帧重测与同步边距重排。（验证：renderer）

## 风险

- **隐藏 `<Activity>` 边界泄漏**：React `<Activity mode="hidden">` 保留 DOM 并暂停 effect；焦点作用域、Tooltip、文本选区目标与 Portal 必须严格收敛在当前激活的路由与话题边界内。
- **可控内存开销**：保留至多 2 个主路由和至多 3 个最近话题会带来适度常驻内存，通过严格 `3` 槽位 LRU 上限与删除话题即时淘汰约束内存增长。
- **原地复用话题切换的状态串扰**：原地复用 `ChatComposer` 与 `ChatContent` 时必须显式隔离跨话题 SWR 缓存写入、草稿、撤销历史、Token、附件、知识库、定位请求与消息编辑态，由单测与实机回归保障。
- **开发环境与打包环境耗时差异**：Electron Dev 模式包含未打包 ESM、`jsxDEV`、React DevTools 与诊断日志开销；端到端对比需在相同操作序列与生产包（`electron-vite preview`）下进行。

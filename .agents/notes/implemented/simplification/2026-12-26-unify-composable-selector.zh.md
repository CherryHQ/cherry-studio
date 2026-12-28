# Agent Note: 基于 @cherrystudio/ui 可组合 Selector 原语统一选择器外壳

Status: implemented

[English](2026-12-26-unify-composable-selector.md) | 中文

## 问题

Cherry Studio 此前在 PR #30229 引入的可组合 `Selector.*` 原语之外，还同时存在两套单体化、重配置的选择器外壳：

- `src/renderer/components/SelectorShell.tsx`（685 行，仅限渲染进程）服务于 `ModelSelector`、`LocalAgentModelSelector`、`ResourceSelectorShell`（`AgentSelector`、`AssistantSelector`）、`WorkspaceSelector`、`KnowledgeBaseSelector` 和 `FileProcessorSelector`。由于位于 `src/renderer/` 下，插件无法复用；同时每个调用方都必须传入约 25 个配置 props（`search`、`searchEnd`、`headerEnd`、`filterContent`、`multiSelect`、`bottomAction`、`footerEnd`、`presentation`）以及 `children={({ availableListHeight, portalContainer, contentElement }) => ...}` render-prop。
- `packages/ui/src/components/composites/entity-selector/` 在 `src/` 和 `plugins/` 中没有任何生产调用方，却以另一套 20+ props 的单体 API 重复实现了弹出层接入、搜索头、筛选切换、多选工具栏与键盘导航。

在 `@cherrystudio/ui` 可组合 `Selector.*` 之外继续保留两套单体外壳，导致内置选择器与插件选择器视觉漂移、重复维护显隐与高度测量逻辑，并助长布尔/插槽 props 膨胀而非显式组合。

## 现状与证据

迁移前在 `packages/ui/src/components/composites/`、`src/renderer/components/` 与 `plugins/vcs/src/ui/` 中统计的基线情况：

| 领域 | 迁移前基线 | 已解决缺口 |
| --- | --- | --- |
| 渲染进程外壳 | `src/renderer/components/SelectorShell.tsx` 通过 `presentation` prop 封装 Radix Popover 与 Dialog，持有 `lazy-keep` 退场计时、`ResizeObserver` 高度测量与 `animation.css` 关键帧，并以 25 个配置 props 加 render-prop 暴露。 | 已由直接组合 `@cherrystudio/ui` `Selector.*` 与 `useSelectorLayout()` 替代，消除了仅限渲染进程的外壳重复与 render-prop 间接层。 |
| 未使用 UI 单体组件 | `packages/ui/src/components/composites/entity-selector/` 导出 `EntitySelector`，重复实现弹出层、搜索、筛选、多选与 `data-entity-context-menu-root` 防护。 | 在全仓库检索确认 `src/` 与 `plugins/` 中零生产调用方后，已连同导出、测试、Story 与右键菜单防护一并删除。 |
| 可组合原语 | [Selector](../../../../packages/ui/src/components/composites/selector/index.ts) 此前仅面向 `plugins/vcs` 提供弹出层根、搜索框、列表、虚拟列表、选项与底栏原语。 | 已扩展显式 Dialog 变体、裸外层加内层 `FloatingSurface` 拆分、共享进退场主题动画、`lazy-keep` 退场保持、`ResizeObserver` 布局 Hook 以及筛选/多选/动作组合子组件。 |

## 限界上下文与领域模型

选择器表面将**浮层展示与生命周期**同**选项数据与领域动作**解耦。`@cherrystudio/ui` 中的共享 UI 原语负责定位表面、视觉框架、显隐状态、高度测量与键盘焦点防护；宿主渲染进程与插件领域负责数据拉取、筛选、分组、拖拽与选中提交语义。

| 实体 | 权威定义与职责 |
| --- | --- |
| 展示变体（`Selector.Root` / `Selector.Content` 与 `Selector.DialogRoot` / `Selector.DialogContent`） | 显式的 Popover 与 Dialog 根/内容配对，共享同一个 React 19 `use()` 上下文接口（`{ state, actions, meta }`），将仅限弹出层的定位 props 与仅限弹窗的可访问性 props 明确隔离。 |
| 表面与动效拆分 | 外层 Radix 定位壳保持裸容器（无背景、边框或阴影）；内层 `FloatingSurface` 面板持有圆角表面样式、内边距与来自 `packages/ui/src/styles/theme.css` 的共享进退场关键帧。 |
| 布局与 Portal 上下文（`useSelectorLayout()`） | 使用 `ResizeObserver` 测量已注册的 `[data-selector-chrome]` 区域（`useSelectorChromeRef`），从可用视口/内容高度扣除面板内边距与外框高度，直接暴露 `{ availableListHeight, portalContainer, contentElement }` 而无需 render-prop。 |
| 显隐控制器（`useExitPresence`） | 管理 `lazy-keep` 在退场动画期间的挂载保持、关闭时立即施加 `inert`、提前重开时取消隐藏，并通过外部点击时间戳避免触发按钮点击导致的立即重开循环。 |
| 可组合外框插槽（`Selector.Search`、`Selector.Filter`、`Selector.MultiSelectBar`、`Selector.Body`、`Selector.Footer`、`Selector.Action`、`Selector.SelectableAction`） | 在 `Selector.Content` 或 `Selector.DialogContent` 中自注册高度的组合子组件；搜索栏尾部控件直接组合在 `Selector.Search` 的 `children` 中。 |
| 选项导航注册表（`Selector.List`、`Selector.VirtualList`、`Selector.Option`） | 面向扁平或虚拟化选项列表的可选键盘导航与选中上下文；自定义列表体选择器（如渲染 `ModelSelectorRow` 的 `ModelSelector`）可直接渲染于 `Selector.Body` 内以选择退出。 |

## 所有权与边界

每一层仅负责一个有界职责，且依赖方向严格向下指向 `@cherrystudio/ui`：

| 负责人 | 契约 |
| --- | --- |
| `@cherrystudio/ui` `Selector.*` | 持有组合组件上下文（`{ state, actions, meta }`）、Popover 与 Dialog 展示变体、裸外层/内层 `FloatingSurface` 拆分、`useSelectorLayout()`、`useSelectorChromeRef()`、可组合外框插槽与交互控件键盘防护。不包含业务领域模型、Store Hook 或文案键。 |
| `@cherrystudio/ui` Hooks 与主题生成器 | 持有可复用的 `useExitPresence`（`packages/ui/src/hooks/use-exit-presence.ts`）以及由 `packages/ui/scripts/build-theme-css.ts` 生成至 `packages/ui/src/styles/theme.css` 的共享选择器进退场关键帧（尊重 `prefers-reduced-motion`）。 |
| 渲染进程选择器（`src/renderer/`） | 直接组合 `@cherrystudio/ui` `Selector.*` 实现 `KnowledgeBaseSelector`、`FileProcessorSelector`、`WorkspaceSelector`、`ResourceSelectorShell`（`AgentSelector`、`AssistantSelector`）、`LocalAgentModelSelector` 与 `ModelSelector`。负责领域数据、虚拟滚动吸顶分组、dnd-kit 排序、能力筛选与多语言文案。 |
| 插件选择器（`plugins/*`） | 消费完全一致的 `@cherrystudio/ui` `Selector.*` 原语与共享主题表面（例如 `plugins/vcs` 的 `GitRefPickerPopover` 与 `WorktreeBaseRefPicker`），消除宿主与插件之间的外观分叉。 |

## 不变量

- **单一规范选择器外壳**：`src/renderer/` 与 `plugins/` 中的所有弹出层与弹窗选择器统一组合 `@cherrystudio/ui` `Selector.*`；仓库中不再保留 `SelectorShell` 或 `EntitySelector`。
- **显式展示变体**：Popover（`Selector.Root` / `Selector.Content`）与 Dialog（`Selector.DialogRoot` / `Selector.DialogContent`）保持为共享同一上下文接口的独立组件；不将仅限弹出层的定位 props 与仅限弹窗的可访问性 props 合并到同一根组件的布尔或枚举开关中。
- **裸定位外层加内层 `FloatingSurface`**：外层 Radix 定位容器绝不承载描边、背景或阴影样式；内层面板统一渲染 `FloatingSurface`，确保所有调用方拥有一致的进退场动效与层级阴影。
- **禁止嵌套 ARIA 选项角色与误劫持控件按键**：行内已声明 `role="option"` 的选择器（如 `ModelSelectorRow`）在 `Selector.Body` 内直接渲染而不嵌套 `Selector.Option`；根级键盘处理忽略搜索输入框与列表框之外的交互控件，确保通过 Tab 聚焦清空按钮或底部开关时按 Enter 不会误提交选项。
- **确定性 `lazy-keep` 显隐与 Portal 隔离**：关闭 `lazy-keep` 表面时立即设置 `inert`、在退场动画结束前保持挂载、退场中途重开时取消隐藏，并在表面内部解析局部 Portal 容器，使嵌套悬浮卡片与拖拽浮层保持可交互且不误关闭选择器。

## 生命周期、故障与恢复

| 阶段 | 提交点与失败行为 |
| --- | --- |
| 打开与聚焦 | Popover 或 Dialog 打开后默认聚焦 `Selector.Search`，除非传入 `autoFocus={false}`；通过同步 ref 注册与拦截 `onOpenAutoFocus`，确保 `autoFocus={false}` 不会被 Radix `FocusScope` 覆盖。 |
| 外框尺寸变化与动态筛选切换 | 任意 `[data-selector-chrome]` 区域（`Search`、`Filter`、`MultiSelectBar`、`Footer`）挂载、卸载或尺寸变化时触发 `ResizeObserver` 重算 `availableListHeight`；若视口可用高度未知或缺失，则回退到有界的 `contentHeight`，不产生 NaN 或负值。 |
| 运行时 Popover 切换至 Dialog | `ModelSelector` 从 Popover 切换为 Dialog 展示时保持搜索词、筛选状态，并将键盘焦点平稳恢复到新挂载弹窗的搜索输入框。 |
| `lazy-keep` 关闭与提前重开 | 关闭时 `useExitPresence` 设置 `data-state="closed"` 与 `inert`，等待退场时长后隐藏容器同时保留子节点状态。在退场完成前重新打开会取消隐藏定时器并恢复可交互性；外部点击时间戳防止点击触发器关闭弹出层后立即再次打开。 |
| 交互控件与清空动作 | 焦点位于清空按钮、底部开关或嵌套菜单时，按 `Enter` 或方向键原样透传；点击清空按钮会清空搜索词并将焦点归还搜索输入框。 |

## 可证伪假设与重审条件

- **不存在对 `EntitySelector` 的外部依赖**：假设移除 `packages/ui/src/components/composites/entity-selector/` 不会影响任何生产调用方，因为全仓库 `src/` 与 `plugins/` 检索结果为零导入。*重审条件*：若 monorepo 之外的下游消费者需要兼容层，应在独立包发版中提供薄弃用别名，而非复制外壳实现。
- **直接组合优于 render-prop 外壳**：假设在全部 8 个渲染进程选择器中直接组合 `Selector.*` 与 `useSelectorLayout()` 足以保持简洁，无需再引入渲染进程级通用外壳。*重审条件*：仅当多个同域选择器共享完全一致的领域语义时才抽离窄域辅助组件（如目录资源领域的 `ResourceSelectorShell`），绝不再引入通用 UI 配置大对象。
- **CSS 关键帧配合 `useExitPresence` 定时器足以满足 `lazy-keep`**：假设与 `theme.css` 关键帧时长匹配的固定时长退场控制（含减弱动态效果跳过）可在 Electron 各平台上避免 Web Animations API 复杂度。*重审条件*：若未来不同选择器表面需要动态参数化退场时长，再将 `useExitPresence` 演进为由 `animationend` 驱动完成。

## 考虑过的替代方案

- 将 `SelectorShell` 保留为 `Selector.*` 之上的薄兼容封装：会保留两套公开选择器 API，并让每个渲染进程调用方继续背负 render-prop 与配置大对象间接层。
- 不拆解 props 直接把 `SelectorShell` 原样搬入 `@cherrystudio/ui`：会把 25 个配置 props 的单体和 render-prop API 扩散到共享 UI 包，违背组合模式。
- 与 `Selector.*` 并存保留 `EntitySelector`：会留下零调用方的死代码与测试，与规范选择器原语竞争。
- 在 `Selector.Root` 上通过 `presentation="popover" | "dialog"` 折叠两种形态：会把仅适用于弹出层的 props（`side`、`align`、`sideOffset`、`mountStrategy`）与仅适用于弹窗的 props（`label`）混杂到同一接口，而非提供显式变体组件。

## 决策

渲染进程与插件中的所有弹出层和弹窗选择器已统一组合 `@cherrystudio/ui` 的 `Selector.*` 复合组件架构，同时移除了 `SelectorShell` 与未使用的 `EntitySelector`。

1. `@cherrystudio/ui` `Selector.*` 提供可组合的表面、显隐、布局测量与外框原语：
   - 显式展示变体（弹出层使用 `Selector.Root` / `Selector.Content`，弹窗使用 `Selector.DialogRoot` / `Selector.DialogContent`）共享同一个 React 19 `use()` 上下文接口（`{ state, actions, meta }`）。
   - 外层裸定位壳与内层 `FloatingSurface` 面板拆分、生成于 `packages/ui/scripts/build-theme-css.ts` 的 `packages/ui/src/styles/theme.css` 共享进退场动效（尊重 `prefers-reduced-motion`）、`lazy-keep` 挂载/退场状态管理（`packages/ui/src/hooks/use-exit-presence.ts` 及外部点击时间戳防护）以及局部兜底 Portal 容器解析均归口到 `@cherrystudio/ui`。
   - 选择器表面内部通过 `ResizeObserver` 测量已注册的 `[data-selector-chrome]` 元素（`useSelectorChromeRef`），并通过 `useSelectorLayout()` 直接暴露 `{ availableListHeight, portalContainer, contentElement }`，不再需要 render-prop 外壳。
   - 可组合外框子组件包括 `Selector.Search`（尾部通过 `children` 插槽组合筛选按钮、多选徽标与形态切换按钮）、`Selector.Filter`、`Selector.MultiSelectBar`、`Selector.Body`、`Selector.Footer`、`Selector.Action` 和 `Selector.SelectableAction`。
2. 所有渲染进程选择器均直接组合 `Selector.*`：
   - `KnowledgeBaseSelector`、`FileProcessorSelector`、`WorkspaceSelector` 与 `ResourceSelectorShell`（`AgentSelector`、`AssistantSelector`）组合 `Selector.Root` / `Selector.Content` 并读取 `useSelectorLayout()`。
   - `LocalAgentModelSelector` 与 `ModelSelector` 组合 `Selector.Root` / `Selector.Content`（`ModelSelector` 弹窗切换使用 `Selector.DialogRoot` / `Selector.DialogContent`），保持 `lazy-keep`、`DynamicVirtualList` 吸顶分组、悬浮卡片 Portal 容器与置顶拖拽排序。
3. 已删除 `src/renderer/components/SelectorShell.tsx` 及其测试、`src/renderer/assets/styles/animation.css` 中的选择器外壳规则，以及未使用的 `packages/ui/src/components/composites/entity-selector/`（含导出、测试、Story 与 `data-entity-context-menu-root` 防护）。

## 兼容性与迁移

- 以 4 层栈式 PR 交付（`docs/spec-unify-composable-selector` → `@cherrystudio/ui` 原语 → 简单/资源选择器迁移 → 模型选择器迁移与旧外壳删除），确保每个中间层均可独立构建、测试与回退。
- 现有 `plugins/vcs` 调用方（`GitRefPickerPopover`、`WorktreeBaseRefPicker`、`GitBranchStatusPill`、`VcsDiffHeaderActions`）在每一层均保持源码兼容。
- 未涉及数据库、IPC、偏好配置 Schema 或持久化用户状态迁移。

## 后果

- 渲染进程选择器与插件（`plugins/vcs`）共享同一套 `@cherrystudio/ui` 可组合 `Selector.*` 实现、搜索头、`FloatingSurface` 动效与高度测量机制。
- 从 `@cherrystudio/ui` 移除 `EntitySelector` 对任何外部直接导入方属于破坏性变更；全仓库检索确认 `src/` 与 `plugins/` 中零生产调用方。
- 渲染 `ModelSelectorRow` 的渲染进程选择器通过 `<Selector.Body>` + `<ScrollArea>` + `useSelectorLayout()` 组合，而不在 `ModelSelectorRow` 外层嵌套 `<Selector.Option>`，避免产生嵌套的 `role="option"` ARIA 元素。

## 验证

- AC1 — `pnpm exec vitest run packages/ui/src/components/composites/selector/__tests__/selector.test.tsx packages/ui/scripts/__tests__/build-theme-css.test.ts`（PR #30239）：10/10 项 `Selector` 单元测试与 4/4 项主题契约测试通过，覆盖 Popover/Dialog 变体、裸外层/FloatingSurface 拆分、`lazy-keep` 退场保持与提前重开、`useSelectorLayout()` 高度扣除与动态 `Filter` 切换、`autoFocus={false}`、Clear 按钮 Enter/焦点防护、`Action`/`SelectableAction` 以及独立 `SelectorSearch`。
- AC2 — `pnpm test:renderer src/renderer/components/__tests__/KnowledgeBaseSelector.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/ResourceSelectorShell.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/WorkspaceSelector.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/AgentSelector.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/AssistantSelector.test.tsx src/renderer/pages/knowledge/panels/ragConfig/__tests__/RagConfigPanel.test.tsx`（PR #30241）：6/6 个测试文件、102/102 项测试通过。
- AC3 — `pnpm test:renderer src/renderer/components/ModelSelector/__tests__/ModelSelector.test.tsx src/renderer/components/ModelSelector/__tests__/ModelSelector.presentation.test.tsx src/renderer/components/ModelSelector/__tests__/ModelSelector.scroll.test.tsx src/renderer/components/ModelSelector/__tests__/ModelSelector.pinnedReorder.test.tsx src/renderer/components/localAgent/__tests__/LocalAgentModelList.test.tsx`：5/5 个测试文件、68/68 项测试通过，覆盖弹出层/弹窗焦点保持、虚拟滚动、置顶 dnd-kit 排序、标签筛选、多选徽标与底部操作栏。
- AC4 — `rg -n "SelectorShell|EntitySelector|entity-selector|animation-selector-shell|data-selector-shell|data-entity-context-menu-root" src/ packages/ plugins/` 以及 `pnpm --filter @cherrystudio/ui build && pnpm --filter @cherrystudio/ui type:check && pnpm typecheck:web`：仓库中零残留已删除的 `SelectorShell` 或 `EntitySelector` 引用，全部包与渲染进程类型检查通过。
- AC5 — Electron 实机 CDP 验证（CDP 端口 9322，0 控制台/页面报错）：截图实测确认 `ModelSelector`（弹出层、多选徽标、弹窗三种形态）、`WorkspaceSelector` 以及 `plugins/vcs` `WorktreeBaseRefPicker` 均具备统一的 `FloatingSurface` + `Selector.Search` 外观、搜索自动聚焦、弹出层切弹窗以及底部操作栏。
- AC6 — `pnpm --filter @cherrystudio/ui build`、`pnpm --filter @cherrystudio/ui theme:check`、`pnpm --dir plugins/vcs test`（47/47 文件、453/453 用例）、作用域 `oxfmt` / `oxlint --deny-warnings`（0 warnings、0 errors）、`pnpm docs:check-pairing`、`pnpm docs:check-notes`、`pnpm docs:check` 与 `pnpm agent-notes:check-transition --base docs/spec-unify-composable-selector` 全部通过。

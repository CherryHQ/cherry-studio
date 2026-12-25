# Agent Note: 基于 @cherrystudio/ui 可组合 Selector 原语统一选择器外壳

Status: proposed

[English](2026-12-26-unify-composable-selector.md) | 中文

## 问题

Cherry Studio 当前在 PR #30229 引入可组合 `Selector.*` 原语的同时，仍并存两套单体配置型选择器外壳：

- `src/renderer/components/SelectorShell.tsx`（685 行，仅限 renderer 内部）服务于 `ModelSelector`、`LocalAgentModelSelector`、`ResourceSelectorShell`（`AgentSelector`、`AssistantSelector`）、`WorkspaceSelector`、`KnowledgeBaseSelector` 与 `FileProcessorSelector`。由于位于 `src/renderer/`，插件无法复用它，同时它强制所有调用方传入包含 25 个配置属性的大对象（`search`、`searchEnd`、`headerEnd`、`filterContent`、`multiSelect`、`bottomAction`、`footerEnd`、`presentation`）以及 `children={({ availableListHeight, portalContainer, contentElement }) => ...}` 渲染属性函数。
- `packages/ui/src/components/composites/entity-selector/` 在 `src/` 和 `plugins/` 中零生产调用，却用另一套超过 20 个属性的单体 API 重复实现了弹出层封装、搜索头、筛选开关、多选栏与键盘导航。

在 `@cherrystudio/ui` 可组合 `Selector.*` 之外继续保留两套单体外壳，会导致内置选择器与插件选择器视觉漂移、重复维护退场状态与高度测量逻辑，并助长布尔开关与插槽属性膨胀而非组合设计。

## 提案

将 renderer 和插件中的所有弹出层与对话框选择器统一收敛到 `@cherrystudio/ui` 的可组合 `Selector.*` 复合组件体系，并退役 `SelectorShell` 与未使用的 `EntitySelector`。

1. 扩展 `@cherrystudio/ui` `Selector.*`，补齐可组合的表面容器、退场保留、布局测量与 Chrome 子组件：
   - 提供显式呈现变体（用于弹出层的 `Selector.Root` / `Selector.Content` 与用于对话框的 `Selector.DialogRoot` / `Selector.DialogContent`），共享同一套 React 19 `use()` 上下文接口（`{ state, actions, meta }`）。
   - 将外层 bare 定位壳与内层 `FloatingSurface` 面板拆分、开合动画 CSS（遵循 `prefers-reduced-motion`）、`lazy-keep` 挂载与退场保留（含共享 `useExitPresence` 与外部点击时间戳防误关守卫）以及本地回退 portal 容器解析下沉到 `@cherrystudio/ui`。
   - 在选择器表面容器内通过 `ResizeObserver` 测量 `[data-selector-chrome]` 高度，并通过 `useSelectorLayout()` 暴露 `{ availableListHeight, portalContainer, contentElement }`，让子元素无需 render-prop 外壳即可直接组合。
   - 新增显式可组合 Chrome 子组件：`Selector.Filter`（带动画筛选栏）、`Selector.MultiSelectBar`（标签/提示/开关行）、`Selector.Body`（用于自定义或虚拟列表的 flex 容器），以及 `Selector.Footer` 内的 `Selector.Action` / `Selector.SelectableAction`。继续通过 `Selector.Search` 的 `children` 组合右侧控件（筛选按钮、多选徽章、呈现切换按钮），不再新增位置枚举属性。
2. 分两层将全部 renderer 选择器从 `SelectorShell` 迁出：
   - 第一层迁移 `KnowledgeBaseSelector`、`FileProcessorSelector`、`WorkspaceSelector` 与 `ResourceSelectorShell`（覆盖 `AgentSelector` 与 `AssistantSelector`）。
   - 第二层迁移 `LocalAgentModelSelector` 与 `ModelSelector`（保留运行时弹出层/对话框切换、`lazy-keep`、`DynamicVirtualList` 吸顶分组、悬浮卡片 portal 容器与置顶拖拽排序）。
3. 删除 `src/renderer/components/SelectorShell.tsx`，将其退场保留、高度测量与表面拆分测试迁移到 `@cherrystudio/ui`，在样式迁入 `@cherrystudio/ui` 后清理 `src/renderer/assets/styles/animation.css` 中的 selector-shell 规则，并删除零使用的 `packages/ui/src/components/composites/entity-selector/` 及其导出、Storybook 示例和 `data-entity-context-menu-root` 守卫。

## 考虑过的替代方案

- 将 `SelectorShell` 保留为套在 `Selector.*` 之上的兼容包装层：仍维持两套公开选择器 API，且每个 renderer 调用方都继续背负 render-prop 与配置对象间接层。
- 将 `SelectorShell` 原封不动迁入 `@cherrystudio/ui` 而不拆解属性：会把 25 属性的配置单体和 render-prop API 扩散到共享 UI 包，违背组合模式原则。
- 在 `Selector.*` 旁继续保留 `EntitySelector`：留下零调用的死代码和测试，与标准选择器原语形成竞争并增加误用风险。
- 用 `Selector.Root` 上的 `presentation="popover" | "dialog"` 属性合并弹出层与对话框：会把弹出层专有属性（`side`、`align`、`sideOffset`、`mountStrategy`）与对话框专有属性（`dialogLabel`）混在同一个组件表面上，不如显式变体清晰。

## 验收标准

- AC1 — `@cherrystudio/ui` 暴露可组合 `Selector.*` 原语，支持显式 Popover（`Selector.Root` / `Selector.Content`）与 Dialog（`Selector.DialogRoot` / `Selector.DialogContent`）变体、外层 bare 定位加内层 `FloatingSurface` 开合动画、`lazy-keep` 退场保留、`useSelectorLayout()` 高度与 portal 测量，以及可组合 Chrome 子组件（`Selector.Search`、`Selector.Filter`、`Selector.MultiSelectBar`、`Selector.Body`、`Selector.Footer`、`Selector.Action`、`Selector.SelectableAction`），不存在 render-prop 或位置枚举外壳膨胀（验证：unit、renderer）
- AC2 — `KnowledgeBaseSelector`、`FileProcessorSelector`、`WorkspaceSelector` 与 `ResourceSelectorShell`（`AgentSelector` 与 `AssistantSelector`）直接组合 `@cherrystudio/ui` `Selector.*`，并保留搜索、筛选、多选切换、置顶/编辑/新建、键盘导航及动态列表高度契约（验证：renderer、Electron）
- AC3 — `LocalAgentModelSelector` 与 `ModelSelector` 直接组合 `@cherrystudio/ui` `Selector.*`，并保留弹出层/对话框切换、`lazy-keep` 退场保留、虚拟列表吸顶分组、悬浮卡片 portal 容器、置顶拖拽排序、标签筛选、多选徽章与底部动作契约（验证：renderer、Electron）
- AC4 — 删除 `src/renderer/components/SelectorShell.tsx` 及零使用的 `packages/ui/src/components/composites/entity-selector/`（含导出、测试、stories 与 `data-entity-context-menu-root` 守卫），在 `src/`、`packages/` 与 `plugins/` 中不再残留生产或测试引用（验证：source search、scoped typechecks、unit）
- AC5 — 在实机 Electron 中验证 `ModelSelector`（弹出层与对话框模式）、`WorkspaceSelector`、`AgentSelector` / `AssistantSelector`、`KnowledgeBaseSelector` 与 `plugins/vcs` `WorktreeBaseRefPicker` 的搜索头一致性、开合动画、键盘导航无回归，且无布局或 portal 异常（验证：Electron）
- AC6 — 各层的定向 Oxlint（`--deny-warnings`）、Oxfmt 格式化、`@cherrystudio/ui` 包构建、受影响的 unit/renderer 测试、文档配对（`pnpm docs:check-pairing`）及 `pnpm docs:check` 全部通过（验证：scoped local checks、docs gate）

## 风险

将定位/面板拆分、CSS 动画与 `ResizeObserver` 高度测量迁入 `@cherrystudio/ui` 会触及对时序敏感的 `lazy-keep` 退场保留、`ModelSelector` 在弹出层与对话框之间切换时的 Radix 焦点恢复，以及悬浮卡片 / `DragOverlay` 的 portal 容器归属。每一层都会保留定向 unit/presence 测试，并在删除 `SelectorShell` 前完成 Electron 实机验证。

删除 `EntitySelector` 对外部直接从 `@cherrystudio/ui` 导入它的调用方属于破坏性变更；全仓搜索已确认 `src/` 和 `plugins/` 中零生产调用，相关 Storybook 示例会在最终层同步删除。

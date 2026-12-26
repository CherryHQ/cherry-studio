# Agent Note: 产品级 UI 组合架构与渲染进程收敛

Status: proposed

[English](2026-12-27-ui-composition-consolidation-architecture.md) | 中文

## 问题

`@cherrystudio/ui`（`packages/ui`）已经具备较广的基础原语覆盖（59 个原语、27 个复合组件目录）以及规范的语义变量契约（[design-token-system.md](../../../../packages/ui/docs/design-token-system.md)），但缺少统一的产品级组合层与完整的包导出契约。这导致各渲染进程业务域反复在本地重建平行的迷你设计系统，而不是扩展 `@cherrystudio/ui`：

- 设置域维护了一套平行的 token 与类名表（[classNames.ts](../../../../src/renderer/pages/settings/ProviderSettings/primitives/classNames.ts)，465 行），并叠加三层重叠的原语封装（`SettingsPrimitives`、`ProviderSettingsPrimitives`、`UsageSettingsPrimitives`），以及重复的提示框、分割线、搜索栏和遗留 `popup.confirm` 调用。
- 浮层与弹出表面在 `DialogContent`、`PopoverContent`、`DropdownMenuContent` 与 `SelectContent` 之间持续分叉，默认尺寸与内边距不符合产品信息密度，引发数十处本地 `className` 覆盖、硬编码 `z-10000`/`z-[10010]`、手动滚动锁以及监听 Radix `aria-hidden` 内部属性的变通代码。
- 尽管 [可组合 Selector 迁移](../../implemented/simplification/2026-12-26-unify-composable-selector.md) 已移除 `SelectorShell` 与 `EntitySelector`，剩余选择器（`WorkspaceSelector`、`LanguagePicker`、`VertexAiSettings`、`ModelSelector` 的全局 `window` keydown 监听以及 #25724 中 Popover + `MenuList` 菜单）仍存在碎片化的键盘与 ARIA 接线，且遗留复合组件（`SelectDropdown`、`CompositeInput`）仍处于导出状态。
- 聊天消息、RichEditor/Composer、扩展/本地智能体、知识库/文件与 App Shell 各自重复实现状态徽章、紧凑型提示框、折叠面板、复制按钮、缺少强制无障碍标签的图标按钮以及纯 `div` 空态/加载态。
- `packages/ui/package.json` 缺少高频子路径导出声明（`@cherrystudio/ui/lib/utils`），桶导出中存在 `menuItemVariants` 遮蔽冲突，缺失部分关键 props 类型，并导致 6 个渲染进程文件直接导入 `@radix-ui/*`。

在共享组合边界、控件尺寸阶梯、浮层所有权与可度量基线达成一致之前，单独修补某一个域或某一个弹出层只会把重复代码转移到别处。

## 现状与证据

在 `HEAD` 上通过 `pnpm ui:audit:baseline`（[ui-duplication-baseline.ts](../../../../scripts/ui-duplication-baseline.ts)）扫描 2,615 个非测试 `src/renderer/` 源文件与 12 个已声明的 `@cherrystudio/ui` 子路径导出得到的实测数据：

| 指标 | 基线出现次数 | 基线涉及文件数 | 对应追踪子 Issue |
| --- | --- | --- | --- |
| `rawButtonElements` | 210 | 127 | #30382、#30385–#30389 |
| `directRadixImports` | 6 | 6 | #30381、#30390 |
| `undeclaredUiSubpathImports` | 113 | 113 | #30381、#30390 |
| `popupConfirmCalls` | 48 | 36 | #30385、#30388 |
| `providerSettingsClassNamesImports` | 2 | 1 | #30385 |
| `providerSettingsPrimitivesImports` | 57 | 57 | #30385 |
| `usageSettingsPrimitivesImports` | 4 | 4 | #30385 |
| `settingsPrimitivesImports` | 90 | 90 | #30385 |
| `localSettingDividerImports` | 472 | 68 | #30385 |
| `dialogContentClassOverrides` | 83 | 79 | #30382 |
| `popoverContentClassOverrides` | 40 | 38 | #30382 |
| `dropdownMenuContentClassOverrides` | 40 | 38 | #30382 |
| `selectContentClassOverrides` | 36 | 23 | #30382 |
| `manualHighZIndexHacks` | 3 | 2 | #30383 |
| `arbitrarySmallTextClasses` | 354 | 164 | #30381、#30385 |
| `legacySelectorComposites` | 2 | 1 | #30384 |

`HEAD` 上已验证的补充代码证据：

- `packages/ui/src/components/index.ts` 从 `composites/menu-list` 导出 `menuItemVariants`，遮蔽了 `primitives/context-menu.tsx` 导出的同名 `menuItemVariants`。
- `src/main/features/plugins/package/official/hostExports.json` 当前同时向官方插件暴露 `CompositeInput` 与 `SelectDropdown`，因此下线任一复合组件都需要同步核对宿主导出清单。
- `src/renderer/components/RichEditor/CommandListPopover.tsx` 仍作为生产死代码留在代码树中。
- `scripts/lint/ui-composition.mjs`（由 [shadcn-lint](../../implemented/process/2026-11-11-shadcn-lint.md) 治理）已强制检查嵌套按钮图标尺寸与手写菜单行，可直接作为 Wave 3 护栏的 lint 扩展点。

## 限界上下文与领域模型

产品级 UI 组合划分为四个有界层次，以便在集中管理可复用交互契约的同时，遵循 [DESIGN.md](../../../../DESIGN.md) 保留业务域的页面布局自由度：

| 层次 | 实体与职责 |
| --- | --- |
| 基础 Token 与导出层（`@cherrystudio/ui`） | 规范控件尺寸阶梯（`xs/sm/md/lg`）、间距 token 绑定、显式 `package.json` `exports` 映射、公开 props/变体类型导出，以及重导出的 Radix 原语（`Slot`、`RovingFocusGroup`）。 |
| 产品级组合原语（`@cherrystudio/ui`） | 至少被两到三个渲染进程业务域复用的跨领域组件：`IconButton`、`StatusBadge` / `Badge` `success`、紧凑型 `Alert`、具备剪贴板状态的 `CopyButton`、可组合 `EmptyState`、`Card`/`Section`、`Toolbar`、`ListRow`/`SelectableRow`、`PopoverList` 与 `DialogContent` 表面变体，以及可扩展的 `PageHeader`。 |
| 浮层与交互基础设施（`@cherrystudio/ui` + 渲染进程宿主） | 集中式 z-index 层级 token、滚动锁所有权、共享浮动编辑面板（portal、Escape、外部点击、焦点陷阱与焦点归还），以及统一的 `Selector.*` / `MenuList` 键盘与 ARIA 契约。 |
| 业务域组合层（`src/renderer/*`、`plugins/*`） | 领域专属布局、数据获取、Store 绑定、国际化文案，以及经确认的定制交互表面（虚拟化列表/表格、领域命令面板、FileTree 行渲染、AppShell 标签页拖拽与固定机制）。 |

## 所有权与边界

依赖方向严格由渲染进程与插件向下指向 `@cherrystudio/ui`，并在各域边界保留明确的非目标豁免项：

| 负责人 | 权威范围与契约 |
| --- | --- |
| `@cherrystudio/ui`（`packages/ui`） | 负责控件尺寸 token、共享原语/复合组件、公开 props 类型、Storybook 示例、组件测试与公开导出路径。不包含渲染进程 Store Hook、业务模型或硬编码英文界面文案。 |
| 官方插件宿主边界（`src/main/features/plugins/package/official/hostExports.json`） | 负责定义桥接给官方插件的 `@cherrystudio/ui` 导出集合；任何已导出 UI 复合组件的弃用或移除都必须在同一 Wave 内同步核对该清单。 |
| 渲染进程业务域（`src/renderer/pages/*`、`src/renderer/components/*`） | 直接组合 `@cherrystudio/ui` 原语，并负责页面几何、领域状态与国际化文案。禁止直接导入 `@radix-ui/*` 或深入引用未声明的 `@cherrystudio/ui/*` 内部路径。 |
| 工具链与 Lint 护栏（`scripts/ui-duplication-baseline.ts`、`scripts/lint/ui-composition.mjs`） | 负责可重复的重复度基线度量、增量对比报告以及迁移后的 lint 防回退强制检查。 |

明确的非目标（不得强行迁移）：

- 持有虚拟化或列表框所有权的表面（Global Search、Quick Panel、聊天历史列表）保留其虚拟化与键盘所有权，仅复用兼容的行/状态原语。
- 虚拟化表格与非虚拟化 `DataTable` 保持分离；领域命令面板与通用 `Command` 保持分离。
- AppShell 标签页拖拽/固定行为、`FileTree` 行渲染、厂商覆盖样式、隐藏原生文件输入框及应用外壳窗口几何保持归业务域所有。

## 不变量

- **单一控件高度阶梯**：交互输入与触发器（`Input`、`InputGroup`、`InputNumber`、`Select`、`Combobox`、`Button`、`SegmentedControl`）共用一套有文档记录且接入共享 token 的 `xs/sm/md/lg` 高度/内边距阶梯，不再按组件族各自硬编码 Tailwind 高度。
- **沉淀门槛**：仅当某个模式在至少两到三个独立业务域中复用时才进入 `@cherrystudio/ui`；一次性业务卡片与页面布局留在对应功能页内。
- **渲染进程零直接 Radix 导入与零未声明 UI 子路径导入**：Wave 1（#30381）完成后，`src/renderer/` 仅通过 `@cherrystudio/ui` 获取所需 Radix 工具，且仅通过 `packages/ui/package.json` 中已声明的子路径导入 `@cherrystudio/ui`。
- **可访问的纯图标与复合控件**：所有 `IconButton` 必须具备可访问名称；自定义浮层必须具备 Escape 关闭、焦点陷阱与焦点归还；选择器与标签栏暴露完整的 ARIA 角色（`combobox`/`listbox`/`option`、`tablist`/`tab`）并具备 IME 防误触的局部作用域键盘处理。
- **语言无关的共享复合组件**：`@cherrystudio/ui` 共享复合组件（`ConfirmDialog`、`DateTimePicker`、`PageSidePanel`）不内置硬编码英文默认界面文案；由调用方通过 `i18next` 传入本地化文案。
- **单一规范选择器架构**：所有剩余选择器/拾取器的键盘与 ARIA 补齐均基于 [已落地的 `Selector.*` 架构](../../implemented/simplification/2026-12-26-unify-composable-selector.md) 扩展，不再引入新的外壳封装。

## 生命周期、故障与恢复

| 阶段 | 提交点与失败行为 |
| --- | --- |
| Wave 0 — Spec 与基线（#30380） | 锁定架构不变量并通过 `pnpm ui:audit:baseline` 记录 `HEAD` 计数。若某项指标匹配出现误报或遗漏相对导入，必须在将其用于 Wave 3 卡点之前修复扫描器与单元测试。 |
| Wave 1 — 底座供给（#30381–#30383） | 以附带单元测试与 Storybook 示例的窄 PR 交付尺寸 token、导出修复、共享原语与浮层基础设施。若某个共享 API 在首批 1–2 个试点调用点中表现别扭，先修订 Spec 与原语再铺开 Wave 2 迁移。 |
| Wave 2 — 业务域并行迁移（#30384–#30389） | 按子 Issue 逐域迁移（选择器、设置、聊天、Composer/RichEditor、扩展/智能体/文件、Shell/搜索/通知）。每个 PR 保持构建通过、不触碰无关业务域，并在出现视觉或键盘回归时可独立回滚。 |
| Wave 3 — 库卫生与护栏（#30390） | 核对 `hostExports.json` 后下线剩余死代码/低采纳复合组件，开启禁止直接 Radix 导入与未声明子路径导入的 lint 护栏，与 Wave 0 基线对比最终指标，并将本 Spec 流转为 `implemented/`。 |

## 可证伪假设与重审条件

- **共享表面变体可消除大多数本地 `className` 覆盖**：假设为 `PopoverContent`、`DialogContent`、`DropdownMenuContent` 与 `SelectContent` 补齐显式尺寸/内边距/列表变体后，可消除 `src/renderer/` 中合计 199 处浮层 `className` 覆盖中的大部分。*重审条件*：若在 S2 与 Wave 2 试点迁移后仍有超过 40% 的覆盖属于真正的业务定制需求，则保留窄组合插槽而非继续膨胀变体矩阵。
- **`SelectDropdown` 与 `CompositeInput` 可安全下线或收窄**：假设 `HistoryTopBar.tsx` 是 `SelectDropdown` 在渲染进程中的唯一调用方，且 `CompositeInput` 在渲染进程中零调用，官方插件也未使用它们或可迁移至 `Selector.*` / `InputGroup`。*重审条件*：若已发布的官方插件在运行时依赖 `SelectDropdown` 或 `CompositeInput`，则在插件升级前于 `hostExports.json` 中保留弃用重导出。
- **正则与路径基线扫描足以支撑 Wave 0–2 的趋势追踪**：假设 `scripts/ui-duplication-baseline.ts` 中的快速源码扫描可在无 AST 开销的前提下，为 2,600+ 文件提供准确的方向性度量，而 Wave 3 的硬性 CI 卡点落在 Oxlint AST 规则（`scripts/lint/ui-composition.mjs` 与 `scripts/lint/import-boundaries.mjs`）。*重审条件*：若某项指标在贡献者 PR 中频繁出现误报，提前将其替换为 AST 规则。

## 考虑过的替代方案

- **跳过 Wave 1 供给阶段直接迁移各渲染进程业务域**：被否决，因为当前 `@cherrystudio/ui` 的缺口（`Badge` 缺少 `success`、`PopoverContent` 固定宽边距、`CopyButton` 无状态、`EmptyState` 仅限字符串、缺少 `IconButton`/`Card`/`Toolbar`）正是重复滋生的根因；先迁移只会把本地封装在不同目录间来回搬运。
- **在单个巨型重构分支中一次性落地全部改动**：被否决，因为 #30295 同时涉及 150+ 设置文件、6 个以上渲染进程域及 `@cherrystudio/ui` 公开导出，单个 PR 无法安全评审、验证或回滚。
- **将所有定制表面强行迁入 `@cherrystudio/ui`**：被否决，因为虚拟化列表、命令面板（Global Search、Quick Panel）、FileTree 行及 AppShell 标签页拖拽/固定具有领域专属性能与交互约束，强行抽象会使共享原语过度膨胀。
- **另起一套新的选择器抽象**：被否决，因为 `Selector.*` 已在渲染进程与 `plugins/vcs` 中落地并经过生产验证。

## 提案

将 #30295 按四个 Wave、十一个原生挂载在 #30295 下的子 Issue 分阶段推进：

1. **Wave 0 — 契约与基线（#30380，本 PR）**：
   - 发布本 `proposed` 架构 Spec，确立四层所有权模型、控件尺寸契约、导出边界、浮层契约与明确的非目标。
   - 交付 `pnpm ui:audit:baseline`（[ui-duplication-baseline.ts](../../../../scripts/ui-duplication-baseline.ts)）及单元测试（[ui-duplication-baseline.test.ts](../../../../scripts/__tests__/ui-duplication-baseline.test.ts)），支持 Markdown、JSON 以及 `--compare` / `--fail-on-regression` 模式。
2. **Wave 1 — `@cherrystudio/ui` 底座（#30381、#30382、#30383）**：
   - 统一控件尺寸阶梯与间距 token，修复 `packages/ui/package.json` `exports`，补齐缺失 props 类型导出，解决 `menuItemVariants` 遮蔽，并重导出所需 Radix 原语（#30381）。
   - 交付高频缺失组合原语（`IconButton`、`StatusBadge`/`Badge` `success`、紧凑型 `Alert`、具备状态的 `CopyButton`、可组合 `EmptyState`、`Card`/`Section`、`Toolbar`、`ListRow`/`SelectableRow`、`PopoverList`、`DialogContent` 变体、可扩展 `PageHeader`）并移除硬编码英文默认文案（#30382）。
   - 集中管理浮层层级顺序、滚动锁所有权，并提供共享浮动编辑面板原语/Hook（#30383）。
3. **Wave 2 — 业务域并行迁移（#30384–#30389）**：
   - 统一选择器/拾取器键盘与 ARIA 契约，修复 Popover + `MenuList` 方向键导航（#25724），迁移剩余选择器并明确处置 `SelectDropdown`/`CompositeInput`（#30384）。
   - 收敛设置原语，替换 `popup.confirm`/提示框/搜索栏/分割线/API-Key 列表，并删除 `ProviderSettings/primitives/classNames.ts`（#30385）。
   - 收敛聊天/消息中的工具徽章、折叠面板、文件/结果卡片、错误兜底与复制工具栏（#30386）。
   - 删除死代码 `RichEditor/CommandListPopover.tsx`，将 `LinkEditor`/`MathInputDialog` 迁至共享浮动面板，去重 Composer 外框与暂停按钮，并在 `QuickPanel` 采用共享行原语（#30387）。
   - 收敛扩展、本地智能体与知识库/文件的状态色、提示框、加载态、详情页头、拾取器与预览工具栏（#30388）。
   - 修复 `AppShellTabBar` 的 `tablist`/`tab` 语义与 `SpotlightCoachmark` 焦点移动，并在 Shell、Global Search 与通知中心采用共享搜索/空态/加载态/错误态/缩放原语（#30389）。
4. **Wave 3 — 库卫生与防回退护栏（#30390）**：
   - 清理/对齐剩余低采纳复合组件，在 `packages/ui/README.md` 与 Storybook 中明确公开/内部组件规范，添加禁止渲染进程直接导入 Radix 与未声明子路径的 Oxlint 护栏，重跑 `pnpm ui:audit:baseline` 验证指标持续下降，并将本 Spec 流转为 `implemented/`。

## 兼容性与迁移

- Wave 1 所有新增原语均为增量扩展，对现有渲染进程与插件调用方保持源码兼容。
- 移除或重命名任何 `@cherrystudio/ui` 顶层导出（如 `SelectDropdown`、`CompositeInput` 或重复的 `menuItemVariants`）时，必须在同一 PR 中同步更新 `src/main/features/plugins/package/official/hostExports.json` 并运行插件测试。
- 无需 SQLite Schema、IPC 协议、Preference Schema 或持久化用户状态迁移。
- 每个 Wave 2 子 Issue 内部拆分为可独立合入的窄 PR（机械替换与结构删除分离），并关联回对应子 Issue 与 #30295。

## 验收标准

- AC1 — `pnpm ui:audit:baseline` 在 `src/renderer/` 上确定性运行，输出基线与 `--compare` 增量表并具备单元测试覆盖 (verification: unit)
- AC2 — `@cherrystudio/ui` 在输入框/选择器/按钮/分段控件族之间实施统一的 `xs/sm/md/lg` 控件尺寸阶梯，解决 `menuItemVariants` 遮蔽冲突，声明受支持的子路径导出，补齐缺失 props 类型导出，并消除 `src/renderer/` 中全部直接 `@radix-ui/*` 导入 (verification: unit)
- AC3 — `@cherrystudio/ui` 交付带测试与文档的共享原语（`IconButton`、`StatusBadge`/`Badge` `success`、紧凑型 `Alert`、功能完备的 `CopyButton`、可组合 `EmptyState`、`Card`/`Section`、`Toolbar`、`ListRow`/`SelectableRow`、`PopoverList`、`DialogContent` 变体、可扩展 `PageHeader`），且 `ConfirmDialog`、`DateTimePicker` 与 `PageSidePanel` 不含硬编码英文默认文案 (verification: unit)
- AC4 — 集中管理浮层层级、滚动锁所有权及带焦点陷阱/焦点归还的共享浮动编辑面板，移除手动 `z-10000`/`z-[10010]` 硬编码及 `QuitConfirmationHost` 对 Radix `aria-hidden` 的变通监听 (verification: renderer)
- AC5 — 剩余选择器（`WorkspaceSelector`、`LanguagePicker`、`VertexAiSettings`、`HistoryTopBar`、`ModelSelector`）及 Popover + `MenuList` 菜单实现统一的局部作用域键盘与 ARIA 语义，并完成 `SelectDropdown`/`CompositeInput` 处置及 `hostExports.json` 对齐 (verification: renderer)
- AC6 — 设置域下线 `ProviderSettings/primitives/classNames.ts`，收敛重叠的设置原语层，合并 API-Key 列表，并用共享原语替换设置内的 `popup.confirm`、本地提示框、分割线与手写搜索栏 (verification: renderer)
- AC7 — 聊天/消息与 Composer/RichEditor/QuickPanel 删除死代码 `CommandListPopover.tsx`，将 `LinkEditor`/`MathInputDialog` 迁至共享浮动面板，并收敛工具徽章、折叠面板、文件/结果卡片、复制工具栏、Composer 底座与 QuickPanel 行控件 (verification: renderer)
- AC8 — 扩展、本地智能体、知识库/文件及 App Shell/Global Search/通知中心采用共享状态、提示框、加载态、空态与预览工具栏原语，修复 `AppShellTabBar` `tablist`/`tab` 语义与 `SpotlightCoachmark` 焦点移动，且不回归已豁免的定制表面 (verification: renderer)
- AC9 — 库卫生收尾明确 `@cherrystudio/ui` 公开与内部组件文档，落地禁止渲染进程直接 `@radix-ui/*` 导入与未声明子路径导入的 lint 护栏，通过 `pnpm ui:audit:baseline --compare` 证明追踪指标净下降，并完成亮暗双主题视觉校验 (verification: Electron)
- AC10 — 架构 Spec 在 `proposed` 阶段通过 `pnpm docs:check`，并在 Waves 1–3 全部完成后附带完整 AC 证据流转为 `implemented/` (verification: docs gate)

## 风险

- **统一控件高度与表面默认样式时可能引发亮暗主题视觉回归**：通过为 Wave 1 token/变体改动补充 Storybook 示例，并在各迁移域分批完成亮暗双主题视觉抽检来缓释，避免一次性翻转全部调用方。
- **移除渲染进程未使用的复合组件可能破坏官方插件运行时**：在移除任何 `@cherrystudio/ui` 顶层导出前，必须检查 `src/main/features/plugins/package/official/hostExports.json` 并运行插件测试套件。
- **过度迁移可能损伤虚拟化或专用键盘交互表面**：在本 Spec 中写明非目标并同步标注到每个 Wave 2 子 Issue，确保贡献者保留定制虚拟化与命令面板行为。
- **半途而废导致新旧原语长期并存**：通过 `pnpm ui:audit:baseline` 持续追踪具体计数，每个域子 Issue 均以删除被替代的本地原语收尾，并在 Wave 3 锁定 lint 防回退护栏。

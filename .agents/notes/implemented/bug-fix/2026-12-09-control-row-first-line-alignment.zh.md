# Agent Note: 使用 ControlRow 与 ControlSlot 实现行内控件首行对齐

Status: implemented

[English](2026-12-09-control-row-first-line-alignment.md) | 中文

## Problem

在 Cherry Studio 的设置项、弹窗和 TipTap 任务列表中，将 `Checkbox` 或 `RadioGroupItem` 与文本并排的行要么使用了 flex `items-center`（一旦本地化文案或窄视口标签折成多行，控件就会漂移到垂直正中），要么使用 `items-start` 搭配 `mt-0.5`、`mt-px` 等写死的上边距偏移（只在单一控件尺寸和文本行高组合下对齐，遇到不同字号或 `size="sm"` 控件就会错位）。

TipTap Markdown 任务列表在 `src/renderer/assets/styles/richtext.css` 中也存在同样的问题：`.tiptap ul[data-type='taskList'] li` 使用了 `align-items: center`，导致多行任务项的复选框被拉到中间行。

## Decision

在 `@cherrystudio/ui`（`packages/ui/src/components/primitives/control-row.tsx`）中引入 `ControlRow` 与 `ControlSlot`，利用 CSS `1lh` 单位使行内控件始终对齐首行文本，而不依赖具体的控件尺寸（`sm`、default）或文本行高：

- `ControlRow` 默认渲染为 `<label>`（需要嵌套交互控件或独立的 `<Label htmlFor>` 关联时可使用 `as="div"`），应用 `flex items-start gap-2 text-sm [&_[data-slot=label]]:leading-[inherit]`，并根据 `ControlSlot` 内的 `[data-disabled]` 自动派生禁用态鼠标样式。
- `ControlSlot` 渲染 `inline-flex h-[1lh] shrink-0 items-center`（`data-slot="control-slot"`），自动匹配当前行排版的一个行框高度，无需手工外边距即可将控件居中于第一行。
- 将所有 26 处适用的渲染进程 `Checkbox` / `RadioGroupItem` 标签行、`gen-ui` 的 `RadioGroup` / `CheckboxGroup`、基础原语 `Field`（`horizontal` / `responsive` 方向，移除 `mt-px`）以及 Storybook 中的复选/单选示例迁移为 `ControlRow` 与 `ControlSlot`，移除手工 `mt-0.5` / `mt-px` 补偿；表格选择列、媒体/头像卡片、工具栏和纯图标单选卡片保持原样不动。
- 在 `src/renderer/assets/styles/richtext.css` 中将 `.tiptap ul[data-type='taskList'] li` 改为 `align-items: flex-start`，并为 `li > label` 设置与 `.tiptap p` 一致的 `height: 1lh; line-height: var(--editor-paragraph-line-height, 1.6)`。
- 在 `oxlint.config.mts` 中新增三条 `shadcn/no-restyle` 规则（延续 [shadcn-lint](../process/2026-11-11-shadcn-lint.md) 中的集成方式），禁止在 `Checkbox` / `RadioGroupItem` 上使用纵向补偿工具类（`m-*`、`mt-*`、`mb-*`、`my-*`、`translate-y-*`、`self-*`），禁止在 `ControlRow` 上覆盖 `items-*`，以及禁止在 `ControlSlot` 上覆盖 `h-*`、`items-*` 或纵向偏移类。

## Alternatives considered

- 继续用 `items-start` 加统一的 `mt-0.5` 偏移：对齐效果与 16px 控件配 20px 行高的假设强耦合，遇到 `text-xs`、`leading-relaxed` 或 `size="sm"` 控件即失效。
- 把 `1lh` 包裹器直接写进 `Checkbox` 和 `RadioGroupItem` 内部：会破坏表格选择列、图标卡片及自定义 flex 容器等非文本布局场景。
- 仅靠代码约定而不加 lint 约束：后续贡献者很容易重新在 `ControlRow` 和 `ControlSlot` 上添加 `mt-0.5` 或 `items-center` 覆盖类。

## Consequences

无论文本是一行还是折成多行，行内控件行都会稳定居中于第一行，无需按调用点微调间距。由于 Oxlint 在 UI 作用域内对 `@shadcn/no-restyle` 违规报错，之后若在 `Checkbox`、`RadioGroupItem` 或 `ControlSlot` 上新增纵向偏移工具类（如 `mt-*`、`my-*`），或在 `ControlRow` 上覆盖 `items-*`，都会在 `pnpm lint`（`oxlint --deny-warnings`）中失败。

`ControlRow` 依赖 CSS `1lh` 单位支持（Chromium 156 / Electron 45 已支持）；表格选择列、头像/媒体卡片和悬浮工具栏等非文本复选槽位有意保留为独立控件。

## Verification

- 回归 — `pnpm test:pkg:ui packages/ui/src/components/primitives/__tests__/control-row.test.tsx packages/ui/src/components/composites/gen-ui/__tests__/gen-ui-renderer.test.tsx`：2 个测试文件共 23 个用例通过，验证了 `ControlRow` 默认 `<label>` 与 `as="div"` 语义、`h-[1lh]` 槽位标记、自定义槽位辅助器及 `gen-ui` `CheckboxGroup`/`RadioGroup` 渲染。
- 回归 — `pnpm test:scripts scripts/lint/__tests__/repository-rules.test.ts`：1 个测试文件共 4 个用例通过，验证了 `@shadcn/no-restyle` 会拦截 `Checkbox`、`RadioGroupItem`、`ControlRow` 与 `ControlSlot` 上禁止的纵向对齐补偿类，同时放行 `gap-3` 等合法间距类。
- 回归 — `pnpm test:renderer`（覆盖 `DeviceConnectionsSettings.test.tsx`、`DiagnosticBundlePanel.test.tsx`、`ClearCachePopup.test.tsx`、`SelectionAssistantSettings.test.tsx`）及 `pnpm lint` 与类型检查（`type:check`、`theme:check`、`typecheck:web`）：4 个渲染测试文件共 71 个用例通过，10,779 个文件 lint 0 警告 0 错误。
- macOS — 在 `960x720` 浅色模式下通过 CDP 驱动 Electron 调试构建对比基线 `origin/main`（`a6cc5f33db77`）与本 PR 的代码状态：诊断包导出 2 行隐私确认复选框中心与首行中心的偏差从 `10.25px` 降至 `0.25px`，TipTap 3 行任务列表项复选框偏差从 `25.89px` 降至 `0.3px`（单行项保持 `0.3px`）。

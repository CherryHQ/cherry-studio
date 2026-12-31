# Agent Note: cherry 品牌色下的完成态颜色

Status: proposed

[English](2026-12-10-state-completion-colors.md) | 中文

## Problem

[#26278](https://github.com/CherryHQ/cherry-studio/pull/26278) 把默认品牌色从绿色 `#00b96b` 改为 Muted Cherry `#ba4b61`(OKLCH 色相 11°),与错误色(`--cs-error-base`,浅色下色相 25°、深色下 22°)非常接近。有几个地方是在品牌色还是绿色时写的,至今仍用 `primary` 表示积极的完成状态,因此在默认主题下这些状态读起来像错误。该需求记录在 [Issue #26612](https://github.com/CherryHQ/cherry-studio/issues/26612),其截图展示了每一处。

该 issue 的截图是在选用 Muted Cherry 品牌色作为 primary 时拍摄的。当前冻结的默认偏好(`ui.theme_user.color_primary`,见 `preferenceSchemas.ts`)已再次是绿色 `#00b96b`,因此在默认偏好下复现会从绿色开始,无法展示该问题。触发条件是 cherry primary(历史上的或用户选用的 Muted Cherry 配色);实现阶段的验证必须显式设置该 primary,并在其下复现每个指定的表面,而不能依赖默认值。

在当前 main(`30d312e4c2`)上,仍有四处存在该问题:

1. **设置 → 依赖,工具卡片**:已安装工具的图标底色是 `bg-primary/10 text-primary`(`EnvironmentDependencies.tsx`),品牌图标被染成樱桃色,衬在淡粉色底上。该图标底色只在 MCP 安装路由(`/settings/mcp/mcp-install`)渲染的网格布局中使用 primary 分支;默认的列表布局保持柔和色,不受影响。
2. **Agent 会话,AskUserQuestion 卡片**:已回答框是 `border-primary/30 bg-primary/10`,图标和答案文字是 `text-primary`(`AskUserQuestionCard.tsx`),与 `SetupErrorMessage` 等错误提示结构相同。
3. **Workflow 工具,脚本复制按钮**:已复制的对勾是 `Button` 内的 `text-primary`(`WorkflowTool.tsx`)。
4. **MCP npx 搜索结果**:已安装的对勾是 `Button` 内的 `text-primary`(`NpxSearch.tsx`)。

第 3、4 处今天并不会渲染成樱桃色:`button.tsx` 中的 `[&_.lucide:not(.lucide-custom)]:text-current` 编译后优先级为 (0,3,0),压过 `text-primary` 的 (0,1,0),所以这两个对勾取的是按钮文字色。预期的状态色根本没有生效;无论选定什么颜色,都必须真正落到图标上。

issue 提到的第五处 **设置 → 本地模型** 已不再使用 `primary`:就绪卡片现在渲染的是柔和色能力图标和一个 secondary 的"就绪"徽标。本 Spec 保持这一处理,并加上防回归守卫。

这些状态已经带有不依赖色相的提示(依赖页有版本/来源徽标和安装操作,本地模型有"就绪"徽标,卡片有对勾图标和已回答标签,复制与已安装按钮有图标切换、tooltip 和无障碍名称),因此即使不看色相也满足 WCAG 2.2 SC 1.4.1。剩下的是色相本身:完成状态不应与近似错误色的品牌色共用。

## Proposal

把四处完成状态从 `primary` 改为 **success 反馈色族**(`--cs-success-*`,以 `text-success`、`bg-success-subtle`、`border-success-border` 暴露):

1. 依赖页:已安装工具的图标底色用 `bg-success-subtle text-success`;未安装的工具保持 `bg-muted text-muted-foreground`。
2. AskUserQuestion 已回答框:`border-success-border bg-success-subtle`,对勾图标用 `text-success`,答案文字用 `text-success-subtle-foreground`(目录中与 `bg-success-subtle` 配对的 token;`bg-success-subtle` 上的 `text-success` 在浅色下约为 2.19:1,普通文字不达标,因此答案文字必须使用 subtle 配对,并在两种主题下满足 4.5:1)。
3. Workflow 复制按钮与 npx 搜索已安装按钮:对勾图标在 `Button` 内使用 `lucide-custom text-success`,这是共享 Button 为显式 Lucide 颜色规定的契约(`packages/ui/README.md`),因此不需要 `!important`,也不需要页面级 SVG 覆盖。任何需要同样非继承颜色的替换或加载图标都遵循同一模式。

本地模型不是重新着色的表面,而是单独的守卫:保持当前的中性处理,并通过防回归守卫确保 `LocalModelsSection.tsx` 的就绪状态不再引入 `primary`。

状态色与品牌色解耦:用户自定义的 primary 不会给完成状态换色,未来的品牌色调整也不会再次让完成态回归。

## Alternatives considered

- **完成态继续用 `primary`。** 否决:在 Muted Cherry 默认主题下它们读起来像错误,这正是 bug 本身。
- **四处全部改为柔和/中性色。** 否决:完成信号将完全消失;绿色品牌色时代有独立的积极状态色,success 色族恰好恢复这一个。
- **使用 info(蓝色)色族。** 否决:info 读起来像进行中或提示,不是已完成;对勾图标的语义是 success。
- **新建一套专用的完成态 token。** 暂缓:success 色族已带浅色/深色变体,并被 `alert`、`toast` 使用;新建色族没有语义收益,只是重复。
- **只修优先级泄漏、保留 `text-primary`。** 否决:这会让两个对勾真的显示成樱桃色,把近似错误色扩散到更多地方。

## Acceptance criteria

- AC1 — 在 MCP 安装网格(`/settings/mcp/mcp-install`,网格布局)中,已安装工具的图标底色渲染为 success 色族(`bg-success-subtle text-success`),未安装工具为 `bg-muted text-muted-foreground`,浅色与深色主题均如此;默认列表布局保持不变(verification: renderer)
- AC2 — AskUserQuestion 已回答框渲染 `border-success-border bg-success-subtle`,图标为 `text-success`、答案文字为 `text-success-subtle-foreground`,且已回答框上不再保留任何 `primary` 类;答案文字在浅色与深色主题下对 `bg-success-subtle` 的对比度均需达到 4.5:1 以上(verification: unit,加对比度检查)
- AC3 — Workflow 复制按钮的已复制对勾与 npx 搜索的已安装对勾在 `Button` 内使用 `lucide-custom text-success`,且本次改动不添加 `!important`、不使用页面级 SVG 覆盖;通过计算样式探针确认图标解析为 success 前景色,并通过源码检查确认契约类存在(verification: renderer)
- AC4 — `LocalModelsSection.tsx` 中就绪状态不包含任何 `primary` 引用(verification: unit)
- AC5 — 在模拟红色盲下,四处重新着色的表面(依赖工具图标底色、AskUserQuestion 已回答框、Workflow 已复制对勾、npx 已安装对勾)仍能不依赖色相识别其状态(沿用现有的徽标、标签、图标切换或禁用操作);本地模型就绪状态保持中性处理与"就绪"徽标(verification: Electron)
- AC6 — 本 Spec 笔记及其中文配对通过 docs gate(verification: docs gate)

## Risks

- **红色盲下 success 与 error 同样无法区分。** 接受:现有的不依赖色相的提示承担了该场景下的状态传达,AC5 对其进行守卫。
- **自定义 primary 主题。** 设置了自定义品牌色的用户保留其设置;完成状态按设计保持 success 绿。这种解耦正是本 Spec 的目的,实现 PR 会在截图中注明。
- **深色主题对比度。** success 色族的深色变体已在 `alert` 与 `toast` 中满足对比度;实现 PR 会在两种主题下验证已回答框与图标底色使用同一组 token。
- **范围蔓延到其他 `primary` 状态用法。** 本 Spec 覆盖上述四处及本地模型的守卫。issue 中列为相关的其他 `primary` 状态用法不在范围内,可后续各自单独成文。

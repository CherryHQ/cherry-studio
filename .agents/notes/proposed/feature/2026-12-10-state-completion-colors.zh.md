# Agent Note: cherry 品牌色下的完成态颜色

Status: proposed

[English](2026-12-10-state-completion-colors.md) | 中文

## Problem

[#26278](https://github.com/CherryHQ/cherry-studio/pull/26278) 把默认品牌色从绿色 `#00b96b` 改为 Muted Cherry `#ba4b61`(OKLCH 色相 11°),与错误色(`--cs-error-base`,浅色下色相 25°、深色下 22°)非常接近。有几个地方是在品牌色还是绿色时写的,至今仍用 `primary` 表示积极的完成状态,因此在默认主题下这些状态读起来像错误。该需求记录在 [Issue #26612](https://github.com/CherryHQ/cherry-studio/issues/26612),其截图展示了每一处。

该 issue 的截图是在选用 Muted Cherry 品牌色作为 primary 时拍摄的。当前冻结的默认偏好(`ui.theme_user.color_primary`,见 `preferenceSchemas.ts`)已再次是绿色 `#00b96b`,因此在默认偏好下复现会从绿色开始,无法展示该问题。触发条件是 cherry primary(历史上的或用户选用的 Muted Cherry 配色);实现阶段的验证必须显式设置该 primary,并在其下复现每个指定的表面,而不能依赖默认值。

在当前 main(`3158e378`)上,仍有两处存在该问题:

1. **Agent 会话,AskUserQuestion 卡片**:已回答框是 `border-primary/30 bg-primary/10`,图标和答案文字是 `text-primary`(`AskUserQuestionCard.tsx`),与 `SetupErrorMessage` 等错误提示结构相同。
2. **Workflow 工具,脚本复制按钮**:已复制的对勾是 `Button` 内的 `text-primary`(`WorkflowTool.tsx`)。

第 2 处今天并不会渲染成樱桃色:`button.tsx` 中的 `[&_.lucide:not(.lucide-custom)]:text-current` 编译后优先级为 (0,3,0),压过 `text-primary` 的 (0,1,0),所以该对勾取的是按钮文字色。预期的状态色根本没有生效;无论选定什么颜色,都必须真正落到图标上。

本 Spec 早前版本列出的另外两个表面在当前 main 上已不存在。MCP 安装路由(`/settings/mcp/mcp-install`)现在只是重定向到 `/app/marketplace/mcp`,`NpxSearch.tsx` 也已被删除,因此 npx 搜索的已安装对勾以及该路由渲染的依赖网格图标都不可达;依赖图标本身已在 `EnvironmentDependencies.tsx` 中使用成功色系([#27684](https://github.com/CherryHQ/cherry-studio/pull/27684)、[#29761](https://github.com/CherryHQ/cherry-studio/pull/29761)、[#31215](https://github.com/CherryHQ/cherry-studio/pull/31215))。Local Models 就绪状态(`LocalModelsSection.tsx`)同样已经渲染 `text-success` 与 `text-success-subtle-foreground`,因此本 Spec 把它作为回归防护,而不是需要重新着色的表面。

这些状态本就带有不依赖色相的线索(卡片上的对勾图标与"已回答"标签、复制按钮上的图标切换加提示与可访问名称、Local Models 的就绪徽章与能力图标),因此无需色相即可满足 WCAG 2.2 SC 1.4.1。剩下的就是色相本身:完成态不应与接近错误的品牌色共用颜色。

## Proposal

两个表面从 `primary` 迁到**成功反馈色系**(`--cs-success-*`,以 `text-success`、`bg-success-subtle`、`border-success-border` 暴露):

1. AskUserQuestion 已回答框:`border-success-border bg-success-subtle`,对勾图标用 `text-success`,答案文字用 `text-success-subtle-foreground`(目录中与 `bg-success-subtle` 配对的令牌;`text-success` 在该背景上浅色模式约为 2.19:1,用于正文不达标,因此答案文字必须使用该柔和配对,并在两种主题下达到 4.5:1)。
2. Workflow 复制按钮:已复制的对勾在 `Button` 内使用 `lucide-custom text-success`,这是共享 Button 为显式 Lucide 颜色规定的契约(`packages/ui/README.md`),因此不需要 `!important`,也不需要页面级 SVG 覆盖。任何需要同样非继承颜色的替换图标或加载图标都遵循同一模式。

Local Models 是独立的回归防护,不是需要重新着色的表面:它保持当前已有的成功色处理,并由回归防护断言 `LocalModelsSection.tsx` 的就绪状态不会退回 `primary`。

状态色与品牌色解耦:用户自定义的 primary 不会再改变完成态颜色,将来的品牌调整也不会再次让它回归。

## Alternatives considered

- **完成态继续使用 `primary`。** 否决:在 Muted Cherry 默认下它们读起来像错误,这正是该 bug。
- **两个状态都改用柔和/中性色。** 否决:完成信号会完全消失;绿色品牌时期本来就有独立的积极状态色,成功色系恰好恢复了唯一的那一个。
- **使用 info(蓝色)色系。** 否决:info 读起来是进行中或提示,而不是已完成;对勾语义属于成功。
- **新增一套专门的完成态令牌。** 暂缓:成功色系已随 `alert` 与 `toast` 提供浅色/深色变体,新增一套只是重复,没有语义收益。
- **只修优先级泄漏,保留 `text-primary`。** 否决:那会让复制对勾明显变成樱桃色,把接近错误的颜色扩散到另一处。
- **保留 Spec 最初的四个表面。** 否决,理由见上:其中两个在当前 main 上已不再渲染,而验收标准在目标分支上无法观察的 Spec 是不可验证的。

## Acceptance criteria

- AC1 — AskUserQuestion 已回答框渲染 `border-success-border bg-success-subtle`,对勾图标为 `text-success`,答案文字为 `text-success-subtle-foreground`,且已回答框上不再残留 `primary` 类;答案文字在浅色与深色主题下相对 `bg-success-subtle` 的对比度均不低于 4.5:1(验证方式:单元测试,外加对比度检查)
- AC2 — Workflow 复制按钮的已复制对勾在 `Button` 内渲染 `lucide-custom text-success`,改动不引入 `!important`,也不引入页面级 SVG 覆盖,并由源码检查确认契约类存在(验证方式:渲染测试)
- AC3 — `AskUserQuestionCard.tsx` 与 `WorkflowTool.tsx` 都不再保留表示完成态的 `primary` 类,且 `LocalModelsSection.tsx` 保持其成功色系的就绪处理、不退回 `primary`(验证方式:单元测试)
- AC4 — 在模拟红色盲(protanopia)下,两个重新着色的表面仍能不依赖色相辨识其状态(卡片上的"已回答"标签与对勾图标,复制按钮上的图标切换加提示与可访问名称),Local Models 就绪状态保留其对勾图标与成功色文字(验证方式:Electron)
- AC5 — Spec 文档及其中文配对通过文档门禁(验证方式:docs gate)

## Risks

- **在红色盲下成功与错误同样难以区分。** 接受:已有的不依赖色相的线索在这些情况下承载状态,AC4 对其进行防护。
- **自定义 primary 主题。** 设置自定义品牌色的用户保留其选择;完成态按设计保持成功绿。这种解耦正是本 Spec 的目的,实现 PR 会在截图中说明。
- **深色主题对比度。** 成功色系的深色变体已在 `alert` 与 `toast` 中满足对比度;实现 PR 会在两种主题下用同一组令牌验证已回答框。
- **范围蔓延到其他 `primary` 状态用法。** 本 Spec 只覆盖上述两处以及 Local Models 防护;issue 中列为相关的其他 `primary` 状态用法不在范围内,可以各自另立笔记。
- **目标分支漂移。** 这正是本次修订的起因:上一版点名的表面中有已被合并的重构删除或改色的。验证必须在将要合入的分支上运行,而不是冻结的基线。

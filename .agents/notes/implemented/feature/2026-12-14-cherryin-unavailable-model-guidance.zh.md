# Agent Note：CherryIN 不可用模型的指引说明

Status: implemented

[English](2026-12-14-cherryin-unavailable-model-guidance.md) | 中文

## Problem

CherryIN 曾将 `stepfun/step-3.5-flash:free` 作为免费模型提供。在 Cherry Studio 2.0.9 中，已保存的该模型显示为不可用，而 CherryIN 连通性检查仍返回 HTTP 200，用户因此失去了正常工作流，却得不到任何解释：该状态是否为暂时的、哪个可用模型可以替代，以及免费可用性是否曾经是永久承诺（#19450）。

## Decision

不可用的 CherryIN 模型保持可见，但绝不以可选状态呈现，并附带基于证据的状态解释：

- `src/shared/utils/cherryInModelAvailability.ts` 通过 `classifyErrorCategory`，依据健康检查证据将状态分类为 `retired`、`free_tier_changed`、`temporary`、`unsupported` 或 `unknown`。没有任何信号的提供商状态一律标记为 `unknown`，绝不猜测。
- `findCompatibleCherryInAlternatives()` 推荐最多三个同提供商、已启用、未隐藏、未弃用且对话/非对话形态一致的模型，免费模型优先。该函数只做推荐，从不自动替换用户已保存的配置。
- 服务商设置页在模型行展示 `Unavailable` 徽标，并在健康检查浮层中给出简明原因、上次检查时间（`ModelWithStatus.checkedAt`）、第三方免费可用性可能变化的声明、最多三个可直接过滤定位的替代模型按钮，以及打开 CherryIN 模型页面的提供商详情入口。
- 模型选择器（`getCherryInSelectorPresentation`，串联于 `CherryCloudModelSelector.presentModel`）将已弃用或健康检查失败的 CherryIN 行置为禁用并显示相同的原因文案，同分组内的兼容替代模型即为直接可选路径。
- 文案位于 `settings.models.check.unavailable.*`（11 个键，已翻译全部 18 个语言）。

## Alternatives considered

- 聚光灯/新手引导：否决，因为 product-guide 规则将引导保留给移动的入口、变更的默认值或隐藏的新解锁能力；此处属于行内状态解释。
- 将已保存的默认模型自动迁移到替代模型：否决，因为静默改写用户配置会掩盖提供商的变化；替换必须由用户显式执行。
- 隐藏不可用模型：否决，因为保留上下文很重要（已保存的默认值、历史记录）；模型行保持可见、带标记，并在可选择的位置禁用。

## Consequences

过期的 CherryIN 免费模型保留其行与配置，同时以原因和时间戳明确标示为不可用。已弃用或检查失败的 CherryIN 选择器行被禁用并显示相同原因；其他提供商不受影响。健康检查结果新增 `checkedAt` 字段，为可选增量字段，不影响现有消费者。

## Verification

- 契约 — `src/shared/utils/__tests__/cherryInModelAvailability.test.ts`：下架/弃用/被替代映射为 retired，配额耗尽映射为 free-tier 变化，404/model-not-found 映射为 retired，瞬时故障映射为 temporary，鉴权/权限映射为 unsupported，无信号状态映射为 unknown；替代推荐优先免费，并排除不可用/失败/隐藏/弃用行。8 个测试通过。
- 契约 — `cherryInModelPresentation.test.ts`：非 CherryIN 不受影响，已启用的 CherryIN 模型保持可选，已弃用/失败的 CherryIN 行被禁用并附 retired 原因。4 个测试通过。
- 回归 — `ModelCheckStatus.test.tsx` CherryIN 用例：浮层展示标题、retired 原因、声明、上次检查时间，替代按钮可触发查看替代回调。所在文件 5 个测试通过。
- 回归 — ModelList、useHealthCheck、checkModelsHealth、CherryCloudModelSelector 套件通过；`tsc --noEmit`、`oxlint`、`oxfmt`、`pnpm i18n:check`（140,320 条）、`git diff --check` 均干净。
- 未在 Electron 中验证：浅色/深色浮层截图、真实应用中选择器的禁用行行为，以及查看替代的列表过滤，均未在开发实例中复演。

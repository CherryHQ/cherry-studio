# Agent Note: 重算历史用量费用

Status: implemented

[English](2026-12-14-usage-cost-recalculation.md) | 中文

## Problem

用量统计汇总的是请求完成时保存的费用。用户事后补填价格，早期请求仍可能没有费用估算。
用户修改费率后，总额中也会保留按旧费率估算的费用。用户需要在界面上修正这两种情况，无需手动编辑数据库（#27243）。

## Decision

沿用 [AI 用量记录](../../../../docs/dev/references/ai/ai-usage-records.md) 和
[深度求索默认分时计费](../../proposed/feature/2026-11-14-deepseek-default-billing.md) 对历史记录的约定。
修改模型价格或提供商计费规则本身绝不会自动改写历史记录。
费用只增不改的规则仅有一个例外。只有用户在用量统计页明确确认「重新计算费用」后，才允许覆盖历史估算。

预览时统计全部历史记录中将发生变化的行数，不受看板筛选条件限制。确认前向用户说明影响范围。
预览和执行采用相同的筛选规则。用户确认后，在同一个写事务中重新检查记录并更新，报告实际更新行数。
仅在有变更的事务提交成功后刷新用量统计。

先在记录所属的提供商下精确匹配原始模型 ID。即使模型 ID 以提供商 ID 和 `::` 开头，也保留完整的原始 ID。
仅当候选模型实际使用的端点为 `GOOGLE_GENERATE_CONTENT` 时，才允许尝试 `models/` 回退匹配。
跳过无法确定的匹配。按当前生效的费率和已保存的用量计算费用。
保留提供商上报的费用，包括零费用。若缺少当前规则所需的数据，则保留原有估算。

按请求开始时间计费时，依次取 `pricedAt`、`capturedAt`、`createdAt`。
若调用方明确表示开始时间未知，采集时会在新建的定价快照中标记这一点，重算时回退到峰价。
缺少 `pricedAt` 的历史 `external-cli` 记录也回退到峰价，即使缺少该标记或整个快照。
CherryIN 分时计费使用完成时间（`createdAt`）。保留历史 `isFreeQuota` 值，计费时不使用点击按钮的时间。

仅当金额、币种、费用来源或费用明细发生变化时才计入行数。明确配置零费率后，原本无法估算的费用可计为零。
只更新相应 `ai_usage_record` 行的 `cost`、`costCurrency`、`costSource`（设为 `computed`）、
`costBreakdown` 和 `pricingSnapshot`。仅快照变化时不写入。

## Alternatives considered

- 保存设置时自动重算，会在用户日常修改设置时悄然覆盖历史估算。
- 仅在展示时重算，会导致按存储值计算的总额和费用排序与页面明细不一致。
- 只重算看板时间窗口内的费用，会让更早的请求继续沿用旧费率。
- 重建消息统计会改动对话数据，还可能更新消息时间戳。

## Consequences

重算不修改 `message.stats` 和 `agent_session_message.stats`，因此用量总额更新后，消息详情仍可能显示原估算。
预览和确认分别扫描全部历史记录。期间新增记录或修改定价可能导致实际更新行数与预览不同。
事务失败时所有更新一并回滚。

## Verification

- AC1 — `UsageSettings.test.tsx` 验证预览计数、取消和防止重复提交。Electron 冒烟测试（`tests/e2e/smoke/usageCostRecalculation.test.ts`）覆盖设置页和启动台两个用量入口。
- AC2 — `AiUsageRecordService.test.ts` 通过真实处理器验证旧记录更新、汇总、时间线和三条通知。`UsageSettings.test.tsx` 验证实际计数。Electron 冒烟测试确认提交后汇总和明细无需刷新页面即自动更新。
- AC3 — `AiUsageRecordService.test.ts` 和 `providerBilling.integration.test.ts` 验证保留实付费用、本地观测、无法匹配的记录和缺少计费输入的估算。
- AC4 — `usagePricing.test.ts`、`AiUsageRecordService.test.ts` 和 `providerBilling.integration.test.ts` 验证缓存、零费率、阶梯、嵌入、图片、模型匹配、历史计费时间和免费额度标记。
- AC5 — `AiUsageRecordService.test.ts` 比较消息、会话、智能体、助手、凭据、配置和非费用列，并验证未触发 `invocationsRecorded`。Electron 冒烟测试确认更新后的费用在应用重启后仍然保留，且无关记录未被改动。
- AC6 — `AiUsageRecordService.test.ts` 验证无变化时不写入、不通知，以及写入失败时回滚。`UsageSettings.test.tsx` 验证信息提示、失败恢复和无清空统计入口。
- AC7 — `pnpm i18n:check` 检查 18 个语言包，`pnpm docs:check` 检查更新后的参考文档和双语记录。Electron 冒烟测试在 macOS 上验证窄窗口深色布局，`launchpadUsage.test.ts` 覆盖浅色和深色主题。

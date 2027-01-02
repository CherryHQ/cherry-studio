# Agent Note: 重算历史用量费用

Status: proposed

[English](2026-12-14-usage-cost-recalculation.md) | 中文

## Problem

用量统计汇总的是请求完成时保存的费用。用户事后补填价格，早期请求仍可能没有费用估算。
用户修改费率后，总额中也会保留按旧费率估算的费用。用户需要在界面上修正这两种情况，无需手动编辑数据库（#27243）。

## Proposal

沿用 [AI 用量记录](../../../../docs/dev/references/ai/ai-usage-records.md) 和
[深度求索默认分时计费](2026-11-14-deepseek-default-billing.md) 对历史记录的约定。
修改模型价格或提供商计费规则本身绝不会自动改写历史记录。
费用只增不改的规则仅有一个例外。只有用户在用量统计页明确确认「重算费用」后，才允许覆盖历史估算。

预览时统计全部历史记录中将发生变化的行数，不受看板筛选条件限制。确认前向用户说明影响范围。
预览和执行采用相同的筛选规则。用户确认后，在同一个写事务中重新检查记录并更新，报告实际更新行数。
仅在有变更的事务提交成功后刷新用量统计。

先在记录所属的提供商下精确匹配原始模型 ID。旧格式的提供商前缀只有在与该提供商匹配时才能去掉。
仅当候选模型实际使用的端点为 `GOOGLE_GENERATE_CONTENT` 时，才允许尝试 `models/` 回退匹配。
跳过无法确定的匹配。按当前生效的费率和已保存的用量计算费用。
保留提供商上报的费用，包括零费用。若缺少当前规则所需的数据，则保留原有估算。

按请求开始时间计费时，依次取 `pricedAt`、`capturedAt`、`createdAt`。
若原记录明确标注因开始时间未知而回退到峰价，则保留该处理方式。
CherryIN 分时计费使用完成时间（`createdAt`）。保留历史 `isFreeQuota` 值，绝不使用点击按钮的时间。

仅当金额、币种、费用来源或费用明细发生变化时才计入行数。明确配置零费率后，原本无法估算的费用可计为零。
只更新相应 `ai_usage_record` 行的 `cost`、`costCurrency`、`costSource`（设为 `computed`）、
`costBreakdown` 和 `pricingSnapshot`。仅快照变化时不写入。

## Alternatives considered

- 保存设置时自动重算，会在用户日常修改设置时悄然覆盖历史估算。
- 仅在展示时重算，会导致按存储值计算的总额和费用排序与页面明细不一致。
- 只重算看板时间窗口内的费用，会让更早的请求继续沿用旧费率。
- 重建消息统计会改动对话数据，还可能更新消息时间戳。

## Acceptance criteria

- AC1 — 配置或更新模型价格或提供商计费规则后，用户在用量统计页（`/settings/usage` 和 `/app/usage`）主动点击「重算费用」，即可在写入前预览受影响的历史记录数，取消后所有持久化数据均保持不变 (verification: renderer & Electron)
- AC2 — 确认重算后，系统按已保存的用量和当前生效的价格及计费规则，以原子方式仅更新全部历史记录中符合条件的 `ai_usage_record` 行的五个费用列（`cost`、`costCurrency`、`costSource`、`costBreakdown`、`pricingSnapshot`），范围包括当前看板时间窗口之外的记录，通过现有读模型变更通知刷新用量总额和明细，无需手动编辑数据库，并报告实际更新行数 (verification: main & Electron)
- AC3 — 对于提供商上报的费用（`costSource = 'provider'`）、缺失、已删除或未定价的模型、不支持的模态（`rerank`、`perImage.unit = 'pixel'`）、依赖已丢弃数据而无法完整应用的规则（CherryIN Gemini 分模态计费、GPT Image 2、CherryIN 按时长加权的缓存写入、采用 `inputTokenTiers` 的多请求 `legacy-aggregate`）以及 `local-agent:%` 观测记录，均保持原样，不清除已有估算 (verification: main)
- AC4 — 常规 token 计价（包括缓存扣减、明确设置的零费率、`inputTokenTiers`、`embedding`、`perImage` 和 `CHERRYIN_FIXED_IMAGE_VERSION`）、同一提供商内的身份匹配（保留原始 ID 中的 `::`，仅在实际生效的端点为 `GOOGLE_GENERATE_CONTENT` 时允许 `models/` 回退匹配）、历史计费时间和历史 `isFreeQuota` 事实在重复重算时均产生确定的结果 (verification: shared & main)
- AC5 — 重算绝不修改 `message`、`agent_session_message`（包括两者的 `stats` 和 `updatedAt`）、对话、智能体、助手、提供商或模型设置、凭据以及 `ai_usage_record` 的非费用列，也绝不触发 `invocationsRecorded` (verification: main & Electron)
- AC6 — 没有变化时再次重算，只弹出提示变更数为零的信息框，不提供可执行重算的确认操作，不写入也不发送通知。事务失败时整体回滚。不新增清空、删除或重置用量统计的控件或 API（#18254） (verification: main, renderer & Electron)
- AC7 — 所有用户可见文案均通过 i18next 在全部 18 个渲染进程语言包中完成本地化，操作按钮在浅色和深色主题及窄布局下均清晰可读，`docs/dev/references/ai/ai-usage-records.md` 说明显式重算这一例外以及保留 `message.stats` 不变的取舍 (verification: i18n, docs gate & Electron)

## Risks

用量总额变化后，消息详情卡片仍可能显示原有估算。我们接受这一差异，
以便保留 `message.stats` 和 `agent_session_message.stats` 原值，保持对话和智能体会话历史不变。

预览与确认之间新增的记录或价格调整可能改变最终更新行数。
数据量较大时，两次扫描全部历史记录可能较慢。调整超时或重试策略前，应在已有数据的数据库上分别测量两次操作的耗时。

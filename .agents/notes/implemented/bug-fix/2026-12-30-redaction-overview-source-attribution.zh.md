# Agent Note: 精简脱敏概览卡片并解析智能体来源归因

Status: implemented

[English](2026-12-30-redaction-overview-source-attribution.md) | 中文

## Problem

脱敏概览卡片将横向空间分给了右侧装饰性流程图，挤压了 7 天和 30 天趋势柱状图的宽度。同时，经网关转发的智能体请求缺少 `scope.assistant`，导致审计记录和实时事件统一写入泛化的 `Agent` 名称与机器人图标，无法区分具体来自哪个本地 CLI 智能体或 Cherry 智能体。

## Decision

移除 `RedactionFlowDiagram`、不再使用的流动线动画以及 4 个废弃的 i18n key，让脱敏总数、时间范围切换和趋势柱状图横向占满概览卡片。

在 `RedactionAuditRecordSchema`（由 `RedactionLiveEventSchema` 共享）中新增可选归因字段（`sourceAgentId`、`sourceAgentType`、`sourceAgentPresetId`、`sourceAgentAvatar`）。在 `RedactionAuditService` 中通过归一化 `sessionId` 对 `agent_session`、`agent`、`agent_provider_binding` 和 `agent_provider` 执行一次批量只读联表查询（无需数据库迁移）。在 `privacyRedaction.ts` 写入审计和广播实时事件时带上归因信息；在查询与关键字搜索中富化记录（读取时将历史 `'Agent'` 替换为真实智能体名称，并支持按解析后的智能体名和本地 preset 名搜索）；在 `RedactionIndicators.tsx` 中渲染 `LocalAgentIcon`（自定义名与 preset 名不同时附带淡色括号提示）或 `AgentAvatarGlyph`。

## Alternatives considered

在 `redaction_request_audit` 表新增图标或 preset 列需要数据库迁移，且仍无法补全历史 `'Agent'` 记录。继续在趋势图旁保留流程图会让 30 天柱状图横向空间过窄。

## Consequences

已有历史审计记录无需迁移即可直接显示来源智能体的当前名称与 Logo。若智能体后续被删除，已记录的 `sourceName` 会保留，图标回退为通用 `Bot` 图标。

## Verification

- Regression — `RedactionAuditService.test.ts` 写入智能体、本地 provider 绑定（`opencode`）、会话和历史 `'Agent'` 审计行，验证读取富化、preset 关键字搜索、详情返回和概览来源汇总。
- Regression — `privacyRedactionFeature.test.ts` 验证智能体归因元数据写入审计与实时事件，并在不可用时回退为 `'Agent'`。
- Regression — `OverviewHeroCard.test.tsx`、`AuditConsoleSection.test.tsx` 和 `RedactionSettings.test.tsx` 验证全宽趋势图渲染、本地 CLI Logo 与不重复的 preset 提示以及 Cherry 智能体头像展示。
- Regression — 实时 Electron dev 检查确认趋势图已拉满整行，且既有审计记录正确显示 OpenCode Logo 与名称。

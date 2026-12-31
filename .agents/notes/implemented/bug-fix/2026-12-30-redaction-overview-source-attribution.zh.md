# Agent Note: 精简脱敏概览卡片并持久化智能体来源归因

Status: implemented

[English](2026-12-30-redaction-overview-source-attribution.md) | 中文

## Problem

脱敏概览卡片将横向空间分给了右侧装饰性流程图，挤压了 7 天和 30 天趋势柱状图的宽度。同时，经网关转发的智能体请求缺少 `scope.assistant`，导致审计记录和实时事件统一写入泛化的 `Agent` 名称与机器人图标，无法区分具体来自哪个本地 CLI 智能体或 Cherry 智能体。如果直接通过 `agent_session.agent_id` 联表回查历史记录，在会话切换绑定的智能体后会错误篡改历史归属。

## Decision

移除 `RedactionFlowDiagram`、不再使用的流动线动画以及 4 个废弃的 i18n key，让脱敏总数、时间范围切换和趋势柱状图横向占满概览卡片。

在 `RedactionAuditRecordSchema`（由 `RedactionLiveEventSchema` 共享）中新增可选归因字段（`sourceAgentId`、`sourceAgentType`、`sourceAgentPresetId`、`sourceAgentAvatar`），并通过追加迁移 `0073_redaction_audit_source_agent_id` 在 `redaction_request_audit` 表新增可空列 `source_agent_id`（无外键约束）。在 `privacyRedaction.ts` 处理请求时解析一次当前会话归属智能体，在实时事件中附带归因元数据，并将 `sourceAgentId` 写入审计记录。

在 `RedactionAuditService` 中将 `sourceAgentId` 作为读取、关键字搜索、概览聚合与按值汇总的统一稳定身份（仅当智能体已删除或 `source_agent_id` 为 `NULL` 的旧记录时回退到落库的 `sourceName`）。按 `sourceAgentId` 对 `agent`、`agent_provider_binding`、`agent_provider` 和 `agent_avatar_file_ref` 执行一次批量查询：仅基础本地智能体跳过头像解析以展示 `LocalAgentIcon`，自定义本地配置（`configuration.local_profile === true`）与 Cherry 智能体优先使用 `FileManager.getUrl(fileEntryId)` 返回的上传图片，再回退到 emoji 或默认 Cherry IP 头像。`SourceIcon` 优先渲染 `agentAvatar` 再回退到 `LocalAgentIcon`，`RequestRoute` 在自定义名与 preset 名不同时附带淡色括号提示，`AuditConsoleSection.tsx` 在 Live 事件搜索中纳入解析后的本地 preset 名。

## Alternatives considered

直接通过 `agent_session.agent_id` 联表虽然不需要数据库迁移，但一旦用户在会话中切换智能体，历史记录的归属和搜索结果会被改写为新智能体。把完整头像 URL 和 preset 名称冗余写入 `redaction_request_audit` 会复制可变展示字段，不如只持久化不可变的请求时刻 `source_agent_id`。

## Consequences

新审计记录在会话切换智能体后仍准确保留请求发生时的归属，同时能反映智能体当前名称、上传头像与本地 preset 元数据，改名后不会拆裂概览统计；迁移 `0073` 之前的旧记录保持原有 `Agent` 通用归属，不会误归因给新智能体。若智能体后续被删除，记录会保留 `sourceName` 与 `sourceAgentId`，图标回退为通用 `Bot` 图标。

## Verification

- Regression — `RedactionAuditService.test.ts` 覆盖会话切换智能体后的列表、详情、关键字搜索、概览来源汇总和按值汇总；覆盖智能体改名后的统一展示、概览聚合、按值去重与搜索（及删除后回退）；验证旧记录保持通用归属、持久化 `sourceAgentId` 支持本地 preset 搜索、基础本地智能体与自定义 `local_profile` 头像区分，以及 `agent_avatar_file_ref` 上传图片优先于 emoji。
- Regression — `privacyRedactionFeature.test.ts` 验证 `sourceAgentId` 会传入 `enqueueRequestAudit`，且归因元数据会同步到实时事件。
- Regression — `OverviewHeroCard.test.tsx`、`AuditConsoleSection.test.tsx` 和 `RedactionSettings.test.tsx` 验证全宽趋势图渲染、本地 CLI Logo 与不重复的 preset 提示、自定义本地配置与上传图片 `<img>` 头像优先于 CLI 图标，以及 Live 搜索匹配本地 preset 名。
- Regression — 实时 Electron dev 检查确认趋势图已拉满整行且智能体来源展示正常。

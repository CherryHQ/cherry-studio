# Agent Note: DeepSeek 导入容忍导出差异并隔离失败

Status: implemented

[English](2026-11-29-deepseek-import-tolerance.md) | 中文

## 问题

Issue #24831 的后续反馈称真实 DeepSeek 导出包出现`无法正常导入 DeepSeek 对话`。此前导入器在首个异常处即中止整个归档：严格要求 `export_format_version: 3`、索引与会话文件一一对应、`message_count` 完全一致、消息 ID 为数字、角色与状态为固定枚举、时间戳仅接受字符串、片段形状完全匹配，且附件大小必须一致。预览阶段逐个加载全部会话且无隔离，`AgentImportService.run` 在首个坏会话处停止，仅报告 `failed: 1`，没有部分成果。

## 决策

在保留按会话原子发布、摘要与重试、以及不复制 ZIP 等保证的前提下，改为防御性解析与按会话失败：

- 接受 `export_format_version >= 3`（含数字字符串）；以索引为来源，忽略多余的 `chat_sessions/*.json` 文件，并忽略过期的 `message_count`。
- 消息、会话、索引与文件 ID 仅在字符串与有限数字之间互转；对象等其他类型直接拒绝，不再字符串化为 `[object Object]` 并错误关联消息。接受秒或毫秒级 epoch 时间戳；角色统一大写，未知角色默认为 `ASSISTANT`；保留未知状态，仅 `FINISHED` 映射为成功。
- 未知片段类型（例如 `PATTERN`）作为无害历史保留，不再中止导入；形状不完整的已知片段（例如 `files: [null]` 的 `FILE`、或 `results: ["bad"]` 的 `TOOL_SEARCH`）映射为独立的无害 `UNKNOWN` 记录并保留 `originalType`，不再保留可执行的 `FILE`/`TOOL_*` 类型。只有校验通过的 `FILE`/`TOOL_*` 片段才会进入附件与工具处理。缺失的 `queries`、`results` 与 `content` 默认为空；但已存在且非字符串的 `content`（对象、数组或数字，适用于 `REQUEST`/`RESPONSE`/`THINK`），以及缺失、为 null 或类型错误的工具 `status`，均视为畸形并变为无害的 `UNKNOWN`，不再字符串化为 `[object Object]` 可见文本，也不再虚构 `FINISHED` 完成状态。非字符串的消息 `status`（对象、数组、数字或布尔值）降级为 `INCOMPLETE`，对象型的搜索结果 `site_name` 使其片段变为无害 `UNKNOWN`，不再持久化虚构的 `[OBJECT OBJECT]` 字符串；`elapsed_secs` 为 null、空或纯空白时不产生用时，而不是虚构 `thinkingMs: 0`（真实的 `0` 仍记为 `0`）。索引中的 `message_count` 被完全忽略（包括过期或类型错误的值），消息数从会话文件本身统计。
- 未知与畸形片段经 ZIP 加载保留进持久化来源：`DeepSeekImporter` 将其原始类型记入 `importedHistory.inertFragments`，不产生可见文本或可执行工具部件。
- 无效附件引用降级为缺失文件提示：不安全路径、缺失条目、目录条目、大小不一致与不支持的图片负载均不再中止所在会话。
- 预览按会话跳过坏会话，但聚合的 100,000 消息上限保留在按会话捕获之外，超大归档仍在创建操作前拒绝；运行循环捕获每个会话的失败，累加 `failed`，记录 `Failed <sourceId>: <原因>`，继续处理其余会话；只要有会话发布成功即报告 `completed`。
- 部分完成保持 `completed`，且当 `failed > 0` 时仍提供 Retry，复用已有操作与已发布回执；`AgentImportPopup` 在 `completed` 且 `failed > 0` 时显示 Retry，仅在全部成功时隐藏。

本次更新了 [DeepSeek 智能体导入](../feature/2026-11-17-deepseek-agent-import.md) 原有的失败语义，该版本对未知片段、目录或大小不一致的附件以及不支持的负载均直接报错。

## 备选方案

- 保留首错即停，仅优化报错信息：否决——真实导出在 ID、时间戳、计数与附件元数据上普遍存在差异，不应因单个过期字段阻塞数十个有效会话。
- 静默跳过坏会话并报告 `completed`：否决——用户需要 `failed` 计数与问题会话 ID，才能修复并重试。
- 补齐缺失字节或推测附件内容：否决——不得虚构历史，仅保留缺失标记与来源信息。

## 后果

其余有效会话不受坏会话影响；坏会话计入 `failed`，在 `operation.error` 中具名，可修复后重试且不重复已发布会话，包括部分 `completed` 且 `failed > 0` 时的 Retry。未知与畸形片段不产生可见内容或可执行工具记录，但会保留在 `importedHistory.inertFragments` 中。大小不一致或不支持的附件显示为缺失文件占位。超过 100,000 消息的聚合归档仍在预览阶段拒绝。对象 ID 仍会明确失败，而不会错误关联无关消息。真正不支持的归档（版本小于 3、ID 重复、图结构损坏、摘要变化）仍会明确失败。

## 验证

- Regression — `pnpm exec vitest run --project main src/main/ai/agentSession/import/__tests__/deepseek.test.ts src/main/ai/agentSession/import/__tests__/deepseekArchive.test.ts src/main/ai/agentSession/import/__tests__/DeepSeekImporter.test.ts src/main/ai/agentSession/import/__tests__/deepseekContent.test.ts src/main/ai/agentSession/import/__tests__/AgentImportService.test.ts`：59 项通过，覆盖字符串与数字 ID（含对象 ID 拒绝）、小写角色、数字时间戳、未知片段作为无害历史且 `PATTERN` 经 ZIP 加载保留进 `inertFragments`、畸形 `FILE`/`TOOL_SEARCH` 映射为无害 `UNKNOWN` 且不产生已完成工具记录、非字符串文本内容与缺失或类型错误的工具状态映射为无害 `UNKNOWN` 且不虚构文本或完成状态、非字符串消息状态降级为 `INCOMPLETE`、对象型 `site_name` 映射为无害 `UNKNOWN`，以及 `elapsed_secs` 为 null 或空时不产生 `thinkingMs` 而真实 `0` 仍保留、版本 3/4 通过且版本 2 拒绝、大小不一致与不安全路径降级、实际过期（999/0）与类型错误的索引计数及多余文件、预览跳过坏会话但仍执行聚合消息上限，以及 `imported: 1 failed: 1` 的部分完成与复用已发布回执的重试。
- Regression — `pnpm exec vitest run --project renderer src/renderer/pages/settings/DataSettings/__tests__/AgentImportPopup.test.tsx src/renderer/pages/settings/DataSettings/__tests__/ImportMenuSettings.test.tsx`：3 项通过，包括部分 `completed` 且 `failed > 0` 时提供 Retry、全部成功时隐藏。

# Agent Note: DeepSeek 导入容忍导出差异并隔离失败

Status: implemented

[English](2026-11-29-deepseek-import-tolerance.md) | 中文

## 问题

Issue #24831 的后续反馈称真实 DeepSeek 导出包出现`无法正常导入 DeepSeek 对话`。此前导入器在首个异常处即中止整个归档：严格要求 `export_format_version: 3`、索引与会话文件一一对应、`message_count` 完全一致、消息 ID 为数字、角色与状态为固定枚举、时间戳仅接受字符串、片段形状完全匹配，且附件大小必须一致。预览阶段逐个加载全部会话且无隔离，`AgentImportService.run` 在首个坏会话处停止，仅报告 `failed: 1`，没有部分成果。

## 决策

在保留按会话原子发布、摘要与重试、以及不复制 ZIP 等保证的前提下，改为防御性解析与按会话失败：

- 接受 `export_format_version >= 3`（含数字字符串）；以索引为来源，忽略多余的 `chat_sessions/*.json` 文件，并忽略过期的 `message_count`。
- 消息与会话 ID 在数字与字符串之间互转；接受秒或毫秒级 epoch 时间戳；角色统一大写，未知角色默认为 `ASSISTANT`；保留未知状态，仅 `FINISHED` 映射为成功。
- 未知片段类型作为无害历史保留，不再中止导入；形状不完整的已知片段同样降级处理。缺失的 `queries`、`results` 与 `content` 默认为空。
- 无效附件引用降级为缺失文件提示：不安全路径、缺失条目、目录条目、大小不一致与不支持的图片负载均不再中止所在会话。
- 预览跳过坏会话；运行循环捕获每个会话的失败，累加 `failed`，记录 `Failed <sourceId>: <原因>`，继续处理其余会话；只要有会话发布成功即报告 `completed`。

本次更新了 [DeepSeek 智能体导入](../feature/2026-11-17-deepseek-agent-import.md) 原有的失败语义，该版本对未知片段、目录或大小不一致的附件以及不支持的负载均直接报错。

## 备选方案

- 保留首错即停，仅优化报错信息：否决——真实导出在 ID、时间戳、计数与附件元数据上普遍存在差异，不应因单个过期字段阻塞数十个有效会话。
- 静默跳过坏会话并报告 `completed`：否决——用户需要 `failed` 计数与问题会话 ID，才能修复并重试。
- 补齐缺失字节或推测附件内容：否决——不得虚构历史，仅保留缺失标记与来源信息。

## 后果

其余有效会话不受坏会话影响；坏会话计入 `failed`，在 `operation.error` 中具名，可修复后重试且不重复已发布会话。未知片段不产生可见内容，但不再中止导入。大小不一致或不支持的附件显示为缺失文件占位。真正不支持的归档（版本小于 3、ID 重复、图结构损坏、摘要变化）仍会明确失败。

## 验证

- Regression — `pnpm exec vitest run --project main src/main/ai/agentSession/import/__tests__/deepseek.test.ts src/main/ai/agentSession/import/__tests__/deepseekArchive.test.ts src/main/ai/agentSession/import/__tests__/DeepSeekImporter.test.ts src/main/ai/agentSession/import/__tests__/deepseekContent.test.ts src/main/ai/agentSession/import/__tests__/AgentImportService.test.ts`：46 项通过，覆盖字符串与数字 ID、小写角色、数字时间戳、未知片段作为无害历史、版本 3/4 通过且版本 2 拒绝、大小不一致与不安全路径降级、过期计数与多余文件，以及 `imported: 1 failed: 1` 的部分完成。
- Regression — `pnpm exec vitest run --project renderer src/renderer/pages/settings/DataSettings/__tests__/AgentImportPopup.test.tsx src/renderer/pages/settings/DataSettings/__tests__/ImportMenuSettings.test.tsx`：2 项通过。

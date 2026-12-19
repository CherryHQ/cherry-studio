# Agent Note: 限制 Agent 消息持久化大小

Status: implemented

[English](2026-12-01-agent-message-persist-size-cap.md) | 中文

## Problem

单个 Agent 回合可以将任意大小的消息写入本地数据库：`AgentSessionMessageService` 原样写入所有文本、推理和工具结果分片，而 `agent_session_tool_output` 旁表保存完整的序列化输出。某用户数据库膨胀到 19.5 GB，单条消息达 493.7 MB，导致启动和迁移停滞。另有迁移 0035（`task_schedule_id` → `task_id`）在已迁移的库上重放时因 `no such column: agent_session_task_schedule_id` 失败，版本切换后应用无法打开。

## Decision

`extractMessageToolOutputs` 在写入分片和旁表之前强制执行写入侧预算：文本/推理分片 512 KiB、序列化工具结果 1 MiB、工具输入 512 KiB、内联文件 data URL 256 KiB、单消息总量（分片加旁表）5 MiB。超限内容替换为有界的首尾摘录并保留原始字节数；分片顺序、类型、`toolCallId` 和延迟引用保持不变，超量时优先压缩最大的项。落盘后的工具媒体外置（`replaceToolOutputMedia`）在回写已展开的 `image_ref` 表示前重新执行相同的 1 MiB / 5 MiB 预算——外置会把工具输入的 `sourcePath` 复制到每个引用，数千个引用可把保存时合规的结果展开至超过两个上限；先删除重复的 `sourcePath` 出处信息，再裁剪尾部引用，保留可水合的最长合规前缀。启动时修复（`repairAgentSessionTaskOwnership`）补回可空的 `task_schedule_id` 列（若存在 `task_id` 则回填），使 0035 的 `coalesce` 不再读取缺失列。

## Alternatives considered

- 仅限制旁表会让完整的推理块和内联 data URL 继续在 `agent_session_message_part` 中无界增长。
- 读取时截断无法阻止数据库膨胀，启动/迁移仍会被最大行卡住。
- 无法将已发布的 0035 SQL 改为条件语句：drizzle-kit 生成静态语句，因此改为迁移前修复。

## Consequences

超过预算的 Agent 历史持久化是有损的：截断写入后，本地数据库不再保留完整的超大输出。水合读取返回截断信封（`_cherryTruncated`）而非原始结构。列表读取此前已因延迟引用保持小体积，现在旁表同样有界。

## Verification

- Regression — `pnpm vitest run --project main src/main/data/services/__tests__/agentSessionPersistLimits.test.ts`：10 MB 工具结果落盘时旁表 ≤1 MiB、消息总量 ≤5 MiB；3 MB 推理块落盘 ≤5 MiB；预算与幂等迁移修复均已覆盖（7 个测试）。
- Regression — `pnpm vitest run --project main src/main/data/services/__tests__/AgentSessionMessageService.test.ts src/main/data/db/__tests__/applyMigrations.test.ts`：140 个测试通过。
- Regression — `replaceToolOutputMedia` 写入 2,500 个共享 2,048 字符 `sourcePath` 的外置引用：旁表与内联分片回写均满足单结果 ≤1 MiB、单消息 ≤5 MiB 且引用仍可水合（`agentSessionPersistLimits.test.ts`）。

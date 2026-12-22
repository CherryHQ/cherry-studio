# Agent Note: 让回复正文和临时状态留在各自的时间线区段

Status: proposed

[English](2026-12-22-agent-reply-source-order.md) | 中文

## 问题

流式来源可能省略正式快照中出现的空白片段。此时按数组下标匹配正文可能让开场段落跑到最终答案下方。用户插话后复用旧重试状态 ID，还可能让新状态显示在插话上方。这些顺序问题不同于[片段 ID 唯一性](../../implemented/bug-fix/2026-12-02-agent-session-part-ownership.md)问题。

## 方案

在[回复账本](../../../../src/main/ai/agentSession/ReplyLedger.ts)中，先依据同一来源和可靠证据匹配文字与推理，再分配新位置。过滤占位空白后，从同一有序序列生成片段、ID 和位置。不得移动工具或越过用户输入、独立来源及压缩边界。[恢复和历史读取](../../../../src/main/data/services/AgentSessionMessageService.ts)遵循同样约束。仅在证据明确时校正历史展示，不迁移存储记录。

同一轮状态更新使用一个临时标识。文字或图片插话落位后，新的一轮状态需要新的区段标识。迟到或重复的结束事件不能关闭新状态。草稿正文绝不写入持久历史。

## 考虑过的替代方案

- 按文本或到达时间对整条回复排序。两种方法都可能打乱工具或重复段落。
- 只在渲染时把临时数据移到末尾。这样无法修正已绑定在先前区段的 ID。

## 验收标准

- AC1 — 在包含 48 次工具调用的 24 步模拟回复中，收尾时加入前置空白，保存和重开后仍保持开场 → 答案的顺序，片段、ID、位置数组长度一致。 (verification: integration, owner: reply ledger)
- AC2 — 恢复后保留工具顺序和输入边界。归属不明、导入或不完整的历史保持原样。重复对齐结果不变。 (verification: integration, owner: session messages)
- AC3 — 文字或图片插话后的新状态出现在该输入之后。重复的结束事件不会移除后续状态或保存草稿。 (verification: renderer, owner: message projection)

## 风险

重复文字不能可靠标识片段。来源或边界证据不足时保留原位置。

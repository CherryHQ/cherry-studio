# Agent Note: 删除单条智能体回复时确认

Status: implemented

[English](2026-12-29-agent-reply-delete-confirmation.md) | 中文

## 问题

[PR #24093](https://github.com/CherryHQ/cherry-studio/pull/24093) 隐藏了删除操作，因为删除应用消息不会移除运行时中的副本。用户仍需要从可见会话中移除不需要的单条回复。[运行时的所有权边界](../../../../docs/dev/references/ai/agent-session-runtime.md) 保持不变。

## 决策

在可写的智能体会话中为单条回复复用「删除」操作。即使关闭普通删除确认也必须弹窗，并说明删除可见记录不会清除运行时上下文。时间线拆分后的回复定位到实际存储的源消息。保留现有存储保护，不允许批量删除智能体回复。

## 考虑过的替代方案

- 继续隐藏入口：虽然保留了所有权边界，但用户无法从会话中移除单条回复。
- 新增持久化隐藏标记：会引入第二套可见性状态，而不是复用已有删除操作。
- 改写原生历史：违反运行时所有权，也超出需求范围。

## 影响

重新打开会话后仍不会显示已删除的回复，但运行时仍可能把它提供给模型。用户消息和普通助手回复的删除行为不变。

## 验证

- Regression — `MessageMenuBar.deleteAffordance.test.tsx` 和 `agentMessageListAdapter.test.tsx`：覆盖强制确认、取消、错误、拆分回复定位和排除批量删除。
- Regression — 使用回环模型服务和 Pi Durable 的 Electron 实测：取消保留回复，确认仅移除回复，重新打开后仍不显示，下一轮请求仍包含运行时中的副本。

# Agent Note: 空智能体会话的模型选择仅作用于当前会话

Status: implemented

[English](2026-12-31-empty-agent-session-model.md) | 中文

## Problem

输入框的模型选择器始终通过带有 `modelSessionId` 的 `updateAgent` 保存选择。这一操作会同时修改智能体默认模型和当前会话。因此，在第一条消息之前选择模型，也会改变其他会话和定时任务继承的模型。

## Decision

会话加载出消息之前，输入框选择器使用已有的会话级更新。当前会话保存选中的模型，智能体默认模型保持原值，后续新会话继续继承该默认值。已有消息的会话保留原来的默认模型同步行为。详情面板和错误恢复选择器保留现有作用范围。

## Alternatives considered

PR #25790 曾有意让会话选择器同步智能体默认模型，后续修改删除了说明这一影响的确认框。让空会话继续同步默认值会保留报告中的意外影响。将所有会话选择器改为会话级会把修复扩大到已有历史的会话。

## Consequences

本修复改变了 #25790 引入的空会话行为，需要按 issue #30354 的讨论由维护者审阅。不迁移已存储的数据，空会话中或历史加载期间的新选择采用会话级更新。历史尚未确定时，选择也仅保存到当前会话，避免加载期间意外修改共享默认值。

## Verification

- Regression — `pnpm test:renderer src/renderer/pages/agents/__tests__/AgentChatSettingsPanel.test.tsx src/renderer/pages/agents/__tests__/AgentComposerSlot.test.tsx` 验证空会话仅保存当前模型、已有消息时同步默认值，以及现有详情面板选择路径。
- Regression — 隔离 Electron 回放通过输入框选择另一模型，经 DataApi 读取智能体和会话，重载后再创建新会话。当前会话保留选择，新会话继续跟随未变的智能体默认模型。

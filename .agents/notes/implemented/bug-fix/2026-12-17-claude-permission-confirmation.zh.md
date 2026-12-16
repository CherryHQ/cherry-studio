# Agent Note: 向运行中的 Claude Code CLI 确认工具权限

Status: implemented

[English](2026-12-17-claude-permission-confirmation.md) | 中文

## 问题

管理策略可以禁用自动模式或完全访问权限。CLI 此时仍可能以默认模式成功启动。如果 Cherry 在确认前就按请求的模式审批，工具可能获得超出 CLI 所报告范围的权限。

## 决策

托管会话在原生初始化事件确认请求模式前，将工具策略标记为待确认。在线切换时也要求 SDK 确认模式。等待期间拒绝执行工具，模式不一致时让操作失败。强制检查和提示性钩子分开注册，确保检查失败时阻止工具执行。

## 考虑过的替代方案

静默接受回退会让用户选择的模式与实际会话不一致。只在启动时检查会遗漏在线切换期间的风险。

## 影响

管理策略禁用所选模式时，用户需要选择可用的模式。技能内联命令没有交互审批环节，需要审批时无法运行。

## 验证

- Regression — `desktopRuntime.integration.test.ts` 使用原生 CLI 验证两种模式被策略降级和轮次中途切换的场景。
- Regression — `settingsBuilder.test.ts` 验证初始化前的两条审批路径，以及技能对已禁用 Shell 的访问。

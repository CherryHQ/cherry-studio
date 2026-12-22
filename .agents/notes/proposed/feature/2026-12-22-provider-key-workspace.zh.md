# Agent Note: 按筛选范围管理已保存的提供商密钥

Status: proposed

[English](2026-12-22-provider-key-workspace.md) | 中文

## 问题

在[密钥抽屉](../../../../src/renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiKeyListDrawer.tsx)中，查找条目和修改启用组合是两件事。管理数百条记录时，用户很难判断“仅启用所选”是否还会停用筛选之外的条目。本提案不涉及[导入提案](https://github.com/CherryHQ/cherry-studio/pull/28762)中的新增条目。

## 方案

每页显示 32 条。支持按备注、掩码后缀、启用状态、列表位置（`#12-15,#27`）和启用池位置（`@2`）查找。跨页按稳定 ID 保留选择，切换筛选或提供商时清空，区分本页和全部匹配项。保留[编辑遮挡](../../implemented/bug-fix/2026-12-15-provider-api-key-masking.md)，提供键盘操作、紧凑布局和减少动态效果的反馈。

启用、停用和仅启用所选前预览数量，包括受影响的隐藏项。删除单独确认。由 [ProviderService](../../../../src/main/data/services/ProviderService.ts) 在写入事务中重新核对身份、资格和版本，范围过期则整批拒绝。每个提供商仅在本次运行中保留连续第一次独占切换前的组合。不恢复已删除或不安全的条目。为已启用条目提供明确的轮询起点操作和上次起点标记，仅浏览不得改变轮询。

## 考虑过的替代方案

- 逐行修改可见项。这样会遗漏其他页面，还可能只改完一部分。
- 保存整份列表供撤销使用。这会复制敏感值，还可能恢复已删除条目。

## 验收标准

- AC1 — 在 1,000 条模拟记录中，区间查找和跨页选择按稳定 ID 工作。切换筛选会清空选择，不显示完整密钥。 (verification: renderer, owner: provider settings)
- AC2 — 启用匹配项不影响其余条目。仅启用所选会统计筛选外的变动。并发编辑或事务被拒绝时整批保持不变。 (verification: integration, owner: ProviderService)
- AC3 — 重启前连续独占切换可恢复最初仍符合条件的组合。过期的起点不能改变下一次调用。删除条目必须单独确认。 (verification: integration, owner: key management)

## 风险

隐藏项的变动容易出乎意料。停用最后一个启用项前应警告。选择和恢复元数据只保存 ID，不保存凭证。

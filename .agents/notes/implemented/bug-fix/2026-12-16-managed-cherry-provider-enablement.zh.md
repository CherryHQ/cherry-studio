# Agent Note: 重新启用被停用的托管 Cherry 提供商

Status: implemented

[English](2026-12-16-managed-cherry-provider-enablement.md) | 中文

## Problem

在 #28131 中，一位 Cherry Plus 订阅用户的模型选择器里只剩下带锁的 AMD 行。`user_provider` 中 `cherryai-subscription` 这一行的 `is_enabled = 0`。模型同步仍会写入套餐模型，但选择器只读取已启用的提供商，于是把它们丢掉了。有效套餐又已经关闭了订阅推广行，所以界面上没有任何提示。用户无法修改托管的 Cherry 提供商，seeder 也只补缺失的行，这个状态因此一直无法恢复。

## Decision

`CherryAiDefaultModelSeeder` 在 `cherryai` 或 `cherryai-subscription` 存在但被停用时将其重新启用，并记录一条警告日志。版本哈希中加入 `SEEDER_REVISION`，让 `SeedRunner` 在升级后对每个已有安装执行一次修复。

## Alternatives considered

在每次 Cherry Cloud 模型同步时检查这一行，也能在不发版的情况下修复之后再次被停用的行。由于停用值的来源尚不清楚，且同步是高频路径，这次没有采用。让选择器显示被停用的托管提供商下的模型，只会掩盖损坏状态，而不是修复它。

## Consequences

被停用的托管行被视为数据损坏，而不是用户意图。这是安全的，因为 `ProviderService` 会拒绝对托管 Cherry 提供商的任何修改。如果应用之外的操作再次停用这一行，它会保持停用，直到下一次 seeder 修订。警告日志可以记录这种情况何时发生。

## Verification

- Regression — `cherryaiDefaultModelSeeder.test.ts`：被停用的托管提供商变为启用，改过名字的行保留原名，无关的已停用提供商保持停用。去掉修复调用后该测试失败。

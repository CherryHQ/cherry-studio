# Agent Note: 重新启用被停用的托管 Cherry 提供商

Status: implemented

[English](2026-12-16-managed-cherry-provider-enablement.md) | 中文

## Problem

在 #28131 中，一位 Cherry Plus 订阅用户的模型选择器里只剩下带锁的 AMD 行。`user_provider` 中 `cherryai-subscription` 这一行的 `is_enabled = 0`。模型同步仍会写入套餐模型，但选择器只读取已启用的提供商，于是把它们丢掉了。有效套餐又已经关闭了订阅推广行，所以界面上没有任何提示。用户无法修改托管的 Cherry 提供商，seeder 也只补缺失的行，这个状态因此一直无法恢复。

## Decision

`CherryAiDefaultModelSeeder` 在 `cherryai` 或 `cherryai-subscription` 存在但被停用时将其重新启用，并记录一条警告日志。版本哈希中加入 `SEEDER_REVISION`，让 `SeedRunner` 在升级后对每个已有安装执行一次修复。

之后再次被停用的行由系统诊断修复。当任一行存在但被停用时，`provider-cherry-enabled` 检查失败。该问题归因于应用而不是用户设置，并提供 `enable` 修复。`provider-model` 检查把被停用的托管提供商报告为 `managed_provider_disabled`，不再链接到提供商设置，因为设置页隐藏了这些提供商。

两处修复都调用 `ProviderService.enableManagedCherryProvidersTx`。这是唯一可以改变托管提供商启用状态的写入，并且只能将其设为 `true`。系统诊断修复通过 `enableManagedCherryProviders` 在 `withWriteTx` 中执行它。该方法会记录一条带提供商 ID 的警告日志，然后发布 `/providers` 数据变更，让已打开的窗口重新读取提供商。`ProviderService.update` 仍会拒绝对托管提供商的任何修改。

该修复声明为 `reversible: false`。应用中没有任何路径会再次停用托管提供商，而停用会重新引发这个问题。用户可以在系统诊断面板中应用该修复。诊断 Agent 调用 `doctor_fix` 时，该修复会成为一条由用户应用的提案。

## Alternatives considered

在每次 Cherry Cloud 模型同步时检查这一行，也能在不发版的情况下修复之后再次被停用的行。由于停用值的来源尚不清楚，且同步是高频路径，这次没有采用。系统诊断修复改为按需覆盖这种情况。允许 `ProviderService.update` 接受 `isEnabled: true`，也能让诊断 Agent 的 `data_api_patch` 修复这一行。但这会为所有调用方放宽限制，因此没有采用。让选择器显示被停用的托管提供商下的模型，只会掩盖损坏状态，而不是修复它。

## Consequences

被停用的托管行被视为数据损坏，而不是用户意图。这是安全的，因为 `ProviderService` 会拒绝对托管 Cherry 提供商的任何修改。如果这一行再次被停用，它会保持停用，直到下一次 seeder 修订或用户应用系统诊断修复。seeder 和系统诊断修复都会记录警告日志，可以记录这种情况何时发生。系统诊断检查只是一次数据库读取，并且只在系统诊断运行时执行，因此模型同步不受影响。

## Verification

- Regression — `cherryaiDefaultModelSeeder.test.ts`：被停用的托管提供商变为启用，改过名字的行保留原名，无关的已停用提供商保持停用。去掉修复调用后该测试失败。
- Regression — `DoctorService.test.ts`：系统诊断检查会报告被停用的 `cherryai`、`cherryai-subscription` 或两者，并提供修复。诊断 Agent 的 `doctor_fix` 会重新启用这两行，且不改变被停用的 `deepseek`。
- Regression — `provider.test.ts`：`provider-model` 不会把被停用的托管提供商链接到提供商设置。
- Regression — `ProviderService.update.test.ts` 和 `ProviderService.managedCherry.test.ts`：普通修改仍无法重新启用托管提供商；修复会记录提供商 ID 并发布提供商数据变更。

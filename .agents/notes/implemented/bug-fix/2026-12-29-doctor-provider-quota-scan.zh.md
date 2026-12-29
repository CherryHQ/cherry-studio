# Agent Note: 让服务商支付扫描规则复用额度耗尽文案

Status: implemented

[English](2026-12-29-doctor-provider-quota-scan.md) | 中文

## Problem

Doctor 的 `provider-payment-required` 日志扫描规则自行维护了一份中文额度文案，其中只包含 `余额不足`。共享错误分类器已经能识别 `额度不足` 和 `预扣费额度失败`，并处理限流文案的优先级（[#23594](https://github.com/CherryHQ/cherry-studio/pull/23594)、[#30293](https://github.com/CherryHQ/cherry-studio/pull/30293)），原生诊断也会把普通 Error 的 403 额度拒绝归类为服务商失败（[#30645](https://github.com/CherryHQ/cherry-studio/pull/30645)）。因此 [#30757](https://github.com/CherryHQ/cherry-studio/issues/30757) 的 QA 日志在应用内已有额度诊断，却在 Doctor 中只产生通用的 `chat-stream-error` 发现。

## Decision

扫描规则的锚点除正则表达式外也接受谓词函数。`provider-payment-required` 规则使用一个谓词：命中显式 402/payment-required 标记，或把额度文案判断委托给共享的 `isQuotaExhaustionMessage` 分类器。规则校验只对正则表达式锚点检查有状态的 `g`/`y` 标志。渲染端分类路径保持不变，并用回归测试锁定问题中序列化后的普通 Error 403 请求体行为。

## Alternatives considered

- 只把 `额度不足` 加入扫描规则的正则，能修掉当前日志行，但会保留第二份与分类器漂移的文案列表，并丢掉限流优先级。
- 把额度分类迁移到主进程会复制一份已由渲染端与主进程共享的契约，还要迁移现有测试。
- 不含共享限流排除地匹配额度字样，会把虽然含有相同汉字、实际表示限流的消息误报为额度问题。

## Consequences

Doctor 会把中文额度拒绝日志归因到服务商支付规则；经 `isQuotaExhaustionMessage` 分类的未来文案变更会同时作用于界面诊断与日志扫描。谓词锚点会执行任意同步代码，因此使用它的规则必须保持确定性且易于逐条日志测试。规则定义仍局限于诊断扫描包内部。

## Verification

- Regression — `src/main/services/diagnostics/scan/__tests__`: 记录中的中文额度日志会产出 `provider-payment-required`；包含 `额度不足` 的限流文案仍被排除；谓词锚点通过校验，空锚点列表仍被拒绝。
- Regression — `src/renderer/utils/__tests__/errorClassifier.test.ts`: 序列化后的普通 Error 403 `用户额度不足` 负载会路由到 `cherryin` 的 `error.diagnosis.quota`。
- 诊断服务、共享错误分类与渲染端分类器的 `vitest` 套件通过；Oxlint、Oxfmt 以及渲染端与主进程类型检查通过。

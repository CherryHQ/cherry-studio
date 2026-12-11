# Agent Note: 同址供应商端点使用已保存的主地址

Status: implemented

[English](2026-12-11-cohosted-provider-endpoint-urls.md) | 中文

## 问题

[Issue #27221](https://github.com/CherryHQ/cherry-studio/issues/27221) 报告用户修改 DashScope 的 Chat 主地址后，Responses 仍访问预设地址。这两个端点在预设中共用地址，而选中的 Responses 模型会解析出单独的端点。

## 决策

解析请求时，仍使用与主端点相同的预设地址的端点会跟随用户保存的主地址。使用独立预设地址的端点和单独配置了不同地址的端点继续使用各自的地址。连接诊断的模型列表探测也使用已解析的地址。

## 备选方案

读取供应商时填充继承地址会使这些地址进入设置快照。保存旧快照可能会将继承地址持久化为独立覆盖。在构建请求时解析地址，可以让设置快照和持久化覆盖独立于继承规则。

## 影响

已有主地址无需迁移即可生效。与预设地址不同的端点级配置继续优先。

## 验证

- Regression — `ProviderService.readMerge.test.ts` 使用真实 SQLite 验证修改主地址、保存旧快照、重置以及单独配置 Responses 地址时的 DashScope 路由。
- Regression — `connectivity.test.ts` 验证 DashScope Responses 模型的列表探测访问已配置的本地 HTTP 端点。

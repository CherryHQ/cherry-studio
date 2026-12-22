# Agent Note: 预览选中提供商的协议变更

Status: proposed

[English](2026-12-22-provider-protocol-preview.md) | 中文

## 问题

逐个编辑多个提供商时，修改默认值容易忽略模型固定使用的其他端点。整份复制提供商配置还可能覆盖可用的目标地址和无关设置。

## 方案

在[提供商列表](../../../../src/renderer/pages/settings/ProviderSettings/ProviderList/ProviderList.tsx)提供批量管理 Chat Completions 和 Responses 的操作。沿用[单个端点操作](../../../../src/renderer/pages/settings/ProviderSettings/hooks/providerSetting/useProviderEndpointActions.ts)的校验。区分添加或切换协议、设置默认值和移除端点。删除需单独选择且默认关闭。允许在配置面板直接选择要编辑的端点，不改变默认值。

支持按名称、主机或协议搜索，并筛选已启用的提供商。预览当前与目标主机、默认值、跳过项及原因。不展示查询参数、用户信息、请求头或凭证。保留已有目标地址和无关编辑。写入每个提供商前再次检查，写入后回读实际默认值。部分失败按提供商报告。确认面板支持键盘操作、窄窗口和减少动态效果。

## 考虑过的替代方案

- 覆盖完整配置。这会丢失与协议无关的并发编辑。
- 每次切换都移除旧端点。仍使用它的模型可能失效。

## 验收标准

- AC1 — 预览和取消不写入。模拟凭证与查询参数不出现在预览中。 (verification: renderer, owner: provider list)
- AC2 — 模型固定端点、预设及依赖关系无法核实的端点不能移除。并发修改过的端点被跳过，无关设置保留。 (verification: integration, owner: provider settings)
- AC3 — 单项写入或回读失败时，不得把该项报告为成功，也不抹去其他提供商已核实的结果。 (verification: integration, owner: provider settings)

## 风险

协议变更可能影响可用的模型能力。请求失败后不得擅自改变协议。

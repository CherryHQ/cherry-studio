# Agent Note: 服务层级说明

Status: implemented

[English](2026-11-14-service-tier-explanations.md) | 中文

跟踪：CherryHQ/cherry-studio#20244

## Problem

`ModelSpeedControl`（`src/renderer/components/ModelSpeedControl.tsx` 中的 `supportsServiceTier` 区块）的服务层级单选组过去只显示 `agent.speed.service_tier.*` 的简短标签：Standard、Auto、Fast、Flex。用户无法判断每个层级改变了什么（延迟、费用、队列优先级、容量）、哪些模型支持它，以及所选层级不受支持时会发生什么。Issue 中的 “Elastic” 标签在 UI 中并不存在；范围是现有的四个层级。

当时还有两个行为使问题更严重：

- `resolveSupportedServiceTier` 会悄悄把不受支持的选择替换为模型默认值。弹窗显示被替换后的值，却没有任何说明。
- 保存的选择与生效的选择可能不同，而 UI 不会说明这一点。

## Decision

[推理滑块修复](../bug-fix/2026-12-17-reasoning-slider.md)替代了此前展开描述和详情开关的展示方式。回退契约继续生效。

1. **简短层级标签。** Standard、Auto、Fast 和 Flex 显示在紧凑下拉列表中，不附加通用说明段落。
2. **服务商术语保持独立。** 可选的 `requestControls.serviceTier.values` 投影仍为展示元数据；控件不展示 wire 参数值或详情开关。
3. **由注册表决定可选项。** 可选层级仅来自当前端点的 `requestControls.serviceTier.options`。不受支持的已保存层级仍然可见，但被禁用。
4. **说明不受支持的选择。** 禁用选项可见地显示 `已保存 → 生效`。关联的屏幕阅读器说明解释回退，不依赖原生 tooltip。读取选择不会改写它。
5. **保存值与生效值保持可见。** 两者不同时，外层触发按钮和下拉触发按钮均显示 `已保存 → 生效`。受支持的选择只显示名称。
6. **安全默认值。** 默认值仍为 `standard`；请求映射与提交时的收敛逻辑不变。

超出范围：费用确认步骤、新增服务商层级和请求管线改动。

## Alternatives considered

- **保持静默回退，并在别处说明。** 已否决：Issue 要求在使用处说明，而静默替换正是混淆的主要来源。
- **保存时再给出校验提示，而非禁用单选项。** 已考虑。它允许用户先选中不可能的组合，事后才修正。选定方案在选择前阻止，并说明原因。
- **在注册表中加入延迟、费用和容量数值。** 暂缓。服务商不公布可比较的数值，且注册表目前也没有这类字段（`packages/provider-registry/src/schemas/provider.ts`）。定性文案可避免编造数字。
- **用服务商术语作为标签。** 已否决：违反 Issue 中“保持服务商术语与 Cherry Studio 自身界面文案分开”的要求。

## Consequences

下拉列表保持紧凑。选中值是已保存的选择，请求则通过 `resolveSupportedServiceTier` 获取生效层级。不受支持的已保存选择保持选中且禁用，直到用户改选受支持的选项。保存值与生效值之间的箭头和无障碍说明让回退可见，不恢复冗长描述或提供商参数读数。

## Verification

- Regression — `src/renderer/components/__tests__/ModelSpeedControl.ui.test.tsx` 验证只有已声明层级可以选择，不受支持的已保存层级只出现一次且禁用，选择不会被改写。
- Regression — 同组测试验证两个触发按钮中的保存值到生效值文案、禁用选项的无障碍说明，以及改选受支持选项。
- Regression — 没有服务档位控件的模型仍由 `resolveSupportedServiceTier` 回退为 Standard。提供商 wire 映射未改变。

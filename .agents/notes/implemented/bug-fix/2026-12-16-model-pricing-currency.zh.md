# Agent Note: 定价币种切换受阻后需重新选择

Status: implemented

[English](2026-12-16-model-pricing-currency.md) | 中文

## Problem

在 #28040 中，未完成分层的负价阻止了保存。抽屉仍显示 ¥，模型保存的币种却是美元。

## Decision

`ModelPricingFields` 根据父组件传入的定价显示币种和价格单位。校验阻止切换时，币种控件说明如何重试，出错的字段显示对应的错误。

## Alternatives considered

如果保留用户请求的币种并在下次编辑合法时自动应用，用户在 $ 旁输入的价格就可能按 ¥ 保存。

## Consequences

修正分层后，币种保持不变。用户需重新选择目标币种。异步保存失败仍沿用抽屉现有的重试逻辑。

## Verification

- Regression — `EditModelDrawer.test.tsx`: 检查价格单位、删除分层后的字段错误，以及重新选择币种前后的美元和人民币更新请求。

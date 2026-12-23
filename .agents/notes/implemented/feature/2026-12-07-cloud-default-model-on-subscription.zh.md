# Agent Note: 套餐生效时采用 Cherry Cloud 目录默认模型

Status: implemented

[English](2026-12-07-cloud-default-model-on-subscription.md) | 中文

部分内容已被[按服务端策略在客户端为 Cherry Cloud Auto 选模型](../../proposed/feature/2026-12-16-cloud-auto-model-policy.md)取代：套餐生效时，新套餐的 Auto 策略标了 `auto_model.is_default` 才把默认模型切到 Auto，绝不切到目录默认模型，也不再提示切换。下面关于套餐生效和适用范围的规则仍然有效。

## 问题

新订阅用户付费后仍沿用之前的默认模型，通常是内置免费模型。产品希望订阅用户从服务推荐的模型开始使用，该模型将由服务端自动路由（Auto），并且希望不发版就能调整推荐。

## 决策

完整 Cloud 目录最多将一个模型标记为 `is_default`。模型同步在账号可将该模型用于对话和翻译时将其报告为 `defaultModelId`，否则为 null。主窗口观察到已登录账号的付费套餐生效时，将指向 Cherry 提供的模型（内置 CherryAI 模型或 Cherry Cloud 模型）的对话、快捷助手和翻译默认模型切换为该模型，并为未设置的对话和翻译默认模型填入该模型。未设置的快捷助手模型本来就跟随对话默认模型，因此保持未设置；翻译没有这种回退。其他服务商的模型保持不变。默认值发生变化时，会提示切换后的模型名称。切换使用宣布套餐生效的那份回执，且仅在该回执的模型信息为最新时执行。

## 考虑过的替代方案

- 写死 `auto` 模型 ID：服务端无法在不发版的情况下让新订阅用户改用其他模型。
- 总是替换默认值：会覆盖用户从自己的服务商中选择的模型。
- 在生效提示中询问用户：多数订阅用户本来就会接受，额外增加一步操作。

## 影响

服务端通过设置 `is_default` 决定新订阅用户使用的模型。登录时已是付费账号，或重启后才发现套餐生效的情况，默认值保持不变。生效时模型信息不是最新时跳过切换，不会重试。

## 验证

- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：`defaultModelId` 仅对账号可用于对话和翻译的模型跟随 `is_default`。
- Regression — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：套餐生效时，Cherry 提供的默认值以及未设置的对话和翻译默认值切换为目录默认模型并显示提示，其他服务商的模型以及未设置的快捷助手模型保持不变，登录时已付费的账号不受影响。

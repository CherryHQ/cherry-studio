# Agent Note: 套餐生效时采用 Cherry Cloud 目录默认模型

Status: implemented

[English](2026-12-07-cloud-default-model-on-subscription.md) | 中文

## 问题

新订阅用户付费后仍沿用之前的默认模型，通常是内置免费模型。产品希望订阅用户从服务推荐的模型开始使用，该模型将由服务端自动路由（Auto），并且希望不发版就能调整推荐。

## 决策

完整 Cloud 目录最多将一个模型标记为 `is_default`。模型同步在账号可用该模型时将其报告为 `defaultModelId`，否则为 null。主窗口观察到已登录账号的付费套餐生效时，将对话、快捷助手和翻译的默认模型切换为该模型。仅当默认值未设置或指向 Cherry 提供的模型（内置 CherryAI 模型或 Cherry Cloud 模型）时才切换；其他服务商的模型保持不变。切换使用宣布套餐生效的那份回执，且仅在该回执的模型信息为最新时执行。

## 考虑过的替代方案

- 写死 `auto` 模型 ID：服务端无法在不发版的情况下让新订阅用户改用其他模型。
- 总是替换默认值：会覆盖用户从自己的服务商中选择的模型。
- 在生效提示中询问用户：多数订阅用户本来就会接受，额外增加一步操作。

## 影响

服务端通过设置 `is_default` 决定新订阅用户使用的模型。登录时已是付费账号，或重启后才发现套餐生效的情况，默认值保持不变。生效时模型信息不是最新时跳过切换，不会重试。

## 验证

- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：`defaultModelId` 仅对账号可用的模型跟随 `is_default`。
- Regression — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：套餐生效时，未设置和 Cherry 提供的默认值切换为目录默认模型，其他服务商的模型保持不变，登录时已付费的账号不受影响。

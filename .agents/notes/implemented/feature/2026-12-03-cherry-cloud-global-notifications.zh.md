# Agent Note: 所有地区都提供 Cherry Cloud 通知和订阅提醒

Status: implemented

[English](2026-12-03-cherry-cloud-global-notifications.md) | 中文

## 问题

海外账号收不到 Cherry Cloud 通知（订阅开通、续费、即将到期、权益变化等），也看不到订阅提醒红点；第三方服务商额度用完时，也没有「去订阅」的提示。这三处都只对国内地区生效，海外用户因此缺少国内用户能看到的订阅提醒和状态更新。

## 决定

- `CherryCloudNotificationService` 对任何已登录账号都建立通知连接，不再区分地区。
- `useCherryCloudSubscribeReminder` 在所有地区的侧边栏和账号菜单显示订阅红点，仍沿用原有的「未看过」和「无付费套餐」条件。
- `useCherryCloudSubscriptionOffer` 在所有地区的 `ProviderQuotaNotice` 中显示「去订阅」，仍沿用原有的「无付费套餐」条件。
- Cherry Cloud 的额度用完提示本来就不区分地区，保持不变。

## 备选方案

- **等海外服务端确认提供通知接口后再放开。** 已否决：客户端遇到 404 会视为「通知不可用」，每五分钟再检查一次，提前放开的代价只是每次检查一个安静的请求。
- **改按账号地区判断，而不是按客户端地区。** 已否决：产品希望所有地区都有同样的提醒，所以不再保留任何地区判断。

## 影响

如果海外服务端还没有通知接口，海外账号看不到通知，每五分钟会多一个请求。订阅提醒进入的订阅流程与国内相同。

## 验证

- Regression — `pnpm test:main src/main/services/cherryCloud/__tests__/CherryCloudNotificationService.test.ts`：海外账号也会建立通知连接。
- Regression — `pnpm test:renderer src/renderer/components/__tests__/UserAccountPanel.test.tsx src/renderer/components/composer/__tests__/ProviderQuotaNotice.test.tsx`：海外版也会显示订阅红点，以及服务商额度用完时的「去订阅」提示。

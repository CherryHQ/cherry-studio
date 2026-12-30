# Agent Note: Cherry Cloud 额度拒绝以服务端为准

Status: implemented

[English](2026-11-16-cherry-cloud-quota-refusal-snapshot.md) | 中文

## Problem

Cloud 网关在处理请求前，会预扣"预估输入费用 + 按次费用"，不预扣 `max_tokens`。已用额度、其他进行中请求的预扣和本次预扣加起来超过任一窗口上限时，网关返回 `429 QUOTA_EXHAUSTED`。因此，请求可能在额度池仍有余量时被拒绝，一秒后的下一个请求又能成功。窗口额度真正用完时也返回同一个错误码；网关只通过 `Retry-After` 和提示文字（其中写明建议等待多久）区分两者。

`CherryCloudService` 会记录每个被拒绝的模型，并一直把它所在的额度池标为已耗尽，直到某个窗口的 `remaining_units` 超过拒绝时的值。一次拒绝就会让模型选择器和输入框在该额度窗口剩余时间内锁定该模型。所有 Cloud 额度拒绝也都显示为"套餐额度已用完"，即使套餐还剩大部分额度。

独立模型（standalone），例如目录中的 `is_default` 免费模型，使用自己的按次计数额度池。账号快照只列出套餐额度池，所以去掉拒绝状态后，客户端再也无法把独立模型标为已耗尽，输入框只显示错误，不显示免费每日次数提示和"去订阅"。

## Decision

客户端不再自行推断请求被拒的原因。

- [`CherryCloudService`](../../../../src/main/services/cherryCloud/CherryCloudService.ts) 不再为套餐额度池保存任何拒绝状态。只有某个窗口的已结算用量达到上限（`used_units >= limit_units`）时，套餐额度池才视为耗尽。不使用 `remaining_units`，因为它还扣除了进行中请求的预扣，而这些预扣几秒内就会释放。
- 模型请求（`/v1/messages` 或 `/v1/chat/completions`）收到 `429 QUOTA_EXHAUSTED` 后（无论是首次响应，还是认证或重放重试后的响应），服务立即返回拒绝，并以 `quota_refusal` 为原因在后台完整刷新账号（账号、模型、套餐）。同一账号范围内并发的拒绝共用这次刷新；刷新未完成时记录日志。
- 独立模型的请求在准入时扣除自己额度池的一次，因此它的 `QUOTA_EXHAUSTED` 表示该额度池已用完。服务从请求体的 `model` 字段读出被拒模型。如果当前目录把它列为独立模型，且它不是 AMD 模型，服务会在账号刷新返回前把它加入 `quotaExhaustedModelIds` 并重新发布回执。标记持续到 `Retry-After` 为止，按整秒读取，最长一天。没有可用的响应头时持续一分钟，即服务端的复查窗口。标记失效前，每次同步都保留它；失效后服务会重新发布不含它的回执。登录、退出登录和服务停止都会清除所有标记。
- [错误块](../../../../src/renderer/components/chat/messages/blocks/ErrorBlock.tsx)和 [toast](../../../../src/renderer/services/toast.ts) 对所有 Cloud 额度拒绝统一显示"套餐额度不足以完成本次请求"，并显示服务端原文，其中带有网关自己估算的重试时间。输入框的恢复时间也按同样的已结算用量规则计算。

本决定部分取代 [Cherry Cloud 归属 Spec](../../proposed/architecture/2026-11-08-cherry-cloud-ownership-convergence.md) 中"保留 quota-refusal floors"的要求。

## Alternatives considered

- 保留 floors，只是更早刷新：不采用，因为进行中请求的预扣释放后余量不变，floor 仍会锁住额度池。
- 在 `remaining_units == 0` 时锁定，并根据刷新后的快照在"已用完"和"本次不足"两种标题间选择：不采用，因为并发的进行中预扣会让余量读成零，锁住几秒后就能恢复的模型，而且拒绝必须等待刷新完成。
- 根据 `Retry-After` 选择标题：不需要，因为服务端原文已写明等待时间；传递这个响应头需要让 Cloud 专属信息穿过共享错误序列化。
- 根据提示文字推断原因：不采用，因为提示文字不是契约。
- 每个被拒模型都标记到 `Retry-After`：套餐额度池因上述原因不采用。独立额度池每次只预扣一次请求，从不预扣预估费用，所以它的拒绝不存在"本次请求放不下"的情况。
- 等账号刷新来报告独立模型耗尽：不采用，因为快照从不列出独立额度池。

## Consequences

被拒绝的模型在窗口已结算用量用完之前保持可选，拒绝也会立即送达会话。标题不再区分"套餐已用完"还是"只是本次请求放不下"，由下方的服务端原文说明。只剩少量额度的额度池仍会拒绝较大的请求但保持可选，每次拒绝都显示服务端建议的等待时间。

用完独立免费模型的用户，会在对话和 Agent 输入框看到免费每日次数提示，直到额度池恢复。已登录且没有生效中或即将生效的付费套餐的用户还会看到"去订阅"。标记期间无法发送。错误或缺失的 `Retry-After` 最多让模型被锁一天，或者一分钟；之后再次被拒会重新标记。

## Verification

- Regression — `pnpm test:main src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：`quota refusals` 用例覆盖刷新完成前即返回拒绝、进行中预扣占满额度池时被拒模型仍可用、只在已结算用量达到上限时锁定并在用量重置后解除、并发拒绝共用一次刷新、重放请求上的拒绝，以及模型请求以外不刷新。其中五个用例在本次修复之前的实现上失败。
- Regression — `pnpm test:renderer src/renderer/hooks/__tests__/useCherryCloudQuotaExhaustion.test.tsx`：仅因进行中预扣而读成零的窗口不会推迟恢复时间。
- Regression — `pnpm test:main src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：`standalone default model` 用例使用一个独立的 `is_default` 模型。覆盖被拒的 `/v1/messages` 或 `/v1/chat/completions` 请求在刷新返回前即报告耗尽、后续同步保留标记且在 `Retry-After` 过后清除、没有可用响应头时锁定一分钟，以及退出登录时清除标记。其中六个用例在本次修复之前的实现上失败。另一个用例改由免费套餐额度池提供该 `is_default` 模型：拒绝不会标记它，只由快照决定。
- Regression — `pnpm test:renderer src/renderer/components/composer/__tests__/CherryCloudQuotaNotice.test.tsx`：回执把独立默认模型列为免费且已耗尽时，已登录且没有付费套餐的用户会看到免费每日次数提示，点击"去订阅"会开始订阅。

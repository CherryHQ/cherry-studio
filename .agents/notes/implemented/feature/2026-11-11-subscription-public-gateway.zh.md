# Agent Note: 通过公共网关调用 CherryAI 订阅

Status: implemented

[English](2026-11-11-subscription-public-gateway.md) | 中文

## 问题

CherryAI 订阅模型可以通过内部网关调用，但单独的公共模型过滤规则会向外部客户端和 Code Mate 隐藏并拒绝这些模型。

## 决策

公共模型列表和 Claude Code、OpenClaw、DeepSeek Harness 设置页按网关路由规则与当前 Cherry Cloud 模型权益筛选。目录移除模型或账号失去权益后，模型会从可选列表中消失。已保存的选择保留模型标识，并标为不可用。Cherry Cloud provider 检查当前权益后使用已登录账号发出请求，服务端执行订阅额度限制。网关仍要求鉴权。

本决策被[API 网关中的 Cherry Cloud 模型以服务端网关目录为准](../../implemented/feature/2026-12-06-cloud-gateway-model-catalog.md)部分替代：该提案只把上面“仅按权益判断”的规则改为“有权益且在服务端网关目录中”。已保存的选择、网关鉴权、provider 的权益检查和服务端额度限制仍按本文执行。

## 考虑过的替代方案

- 继续将订阅限制为内部调用：无法满足外部客户端使用的需求。
- 向客户端导出账号凭据：provider 已负责鉴权请求，无须导出。

## 影响

持有网关密钥的客户端可以消耗已登录账号的订阅额度。非聊天模型、未启用的服务商或模型以及托管默认模型保留现有限制。外部请求不会获得内部 Agent 用量归属或内部请求权限。

## 验证

- Regression — `src/main/features/apiGateway/utils/__tests__/models.test.ts`：订阅模型具备资格、可列出并解析；不支持的模型仍被排除。
- Regression — `src/main/ai/provider/__tests__/cherryCloud.test.ts`：托管鉴权、订阅权限失败及服务端额度响应保留现有行为。
- Regression — `src/renderer/pages/code/hooks/__tests__/useConfigMetadata.test.ts`：可以通过网关选择订阅模型。

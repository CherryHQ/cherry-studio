# Agent Note: API 网关中的 Cherry Cloud 模型以服务端网关目录为准

Status: proposed

[English](2026-12-06-cloud-gateway-model-catalog.md) | 中文

## 问题

[通过公共网关调用 CherryAI 订阅](../../implemented/feature/2026-11-11-subscription-public-gateway.md)向 API 网关开放了所有有权益的 Cherry Cloud 模型，包括免费模型。因此外部客户端和 Cherry 启动的 Code 工具都能消耗业务上只打算给应用内使用的免费模型额度。客户端不发版就无法调整这一策略。

## 提案

Cherry Cloud 提供 `GET /v1/gateway/models`，列出当前环境向网关开放的模型。模型同步在读取完整目录的同时读取该接口：未登录时使用客户端 HMAC，登录后使用 Product Session 和设备签名 v2，两种情况都不带请求体和幂等键。同步时将该目录与账号可用模型取交集，得到 `gatewayAvailableModelIds`；读取失败时该字段为 null，不影响同步的其余部分。

公共模型列表、公共生成请求和所有限定范围凭据都使用同一份网关可用模型集合。网关在确定最终模型后检查访问权限，包括续接请求。Code 工具和 BabelDOC PDF 翻译沿用现有凭据，调用方无需声明策略。网关目录不可读时，这些入口不开放任何 Cloud 模型。Work 智能体会话、应用内直接调用和普通文本翻译沿用原有权益。

本提案部分替代[通过公共网关调用 CherryAI 订阅](../../implemented/feature/2026-11-11-subscription-public-gateway.md)。只改变其中 Cloud 模型“仅按权益判断”的规则；已保存选择标为不可用、网关鉴权、provider 发送前的权益检查和服务端额度限制仍以该笔记为准。

## 考虑过的替代方案

- 像现在处理托管默认模型一样，在客户端写死免费模型 ID：每次调整策略都要发版。
- 根据现有的 `freeModelIds` 推导规则：无法表达服务端想开放的免费模型，也无法表达想关闭的付费模型。
- 让调用方自行选择目录策略会把商业规则带入运行时。PDF 翻译和 OpenClaw 可以申请完全相同的凭据，网关无法根据路径或模型可靠地区分两者。
- 限制所有内部请求会误伤 Work 智能体会话。
- 目录无法读取时回退到权益规则：服务故障期间或服务端上线接口之前，免费模型会进入网关。

## 验收标准

- AC1 — 模型同步在未登录时用客户端 HMAC、登录后用会话和设备签名 v2 读取 `/v1/gateway/models`；读取失败时得到 `gatewayAvailableModelIds: null`，模型同步不失败（verification: unit）
- AC2 — 公共模型列表和公共请求只提供网关目录中有权益的 Cloud 模型，目录无法读取时一个都不提供（verification: unit）
- AC3 — 所有限定范围凭据（包括 Code 工具和 BabelDOC PDF 翻译）都受网关目录限制，Work 智能体会话不受此限制（verification: unit）
- AC4 — Code、本地智能体和 BabelDOC PDF 翻译仅允许选择网关可用的 Cloud 模型。已保存但未开放的模型不能启动 PDF 翻译，普通文本翻译不受影响（verification: renderer）
- AC5 — 连接已提供该接口的 Cherry Cloud 后端时，外部客户端的 `/v1/models` 不包含网关目录未列出的有权益模型，Code 工具也无法选择该模型（verification: Electron）

## 风险

- 客户端不能先于服务端提供 `/v1/gateway/models` 发布；在此之前网关不提供任何 Cloud 模型。
- 运行中的 Code 工具绑定在已选模型上；目录移除该模型后，它的请求返回 400，不会自动换模型。
- 每次模型同步多一个请求，沿用现有 60 秒快照缓存。

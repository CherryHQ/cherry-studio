# Agent Note: 网关模型可读名称及旧版别名

Status: implemented

[English](2026-12-16-gateway-readable-model-names.md) | 中文

## 问题

手动添加的服务商使用 UUID 作为 id，网关因此展示不透明地址（`fae1d752-…:Qwen3-32B`，见 #21479）。第三方 OpenAI 兼容客户端只渲染 wire `id`，用户只能逐个试 UUID，且与内置短 id 风格不一致（见 #27432）。机器 hostname 不得出现在客户端可见标识符中。

## 决策

`GET /v1/models` 与网关面板展示人类可读地址 `providerSlug:apiModelId`：

- 稳定的 registry id 原样通过（`openai:gpt-4o`），内置地址永不变化。
- 不透明 UUID（手动添加）服务商解析为 slug 化名称加短归属后缀（`Work Provider` → `work-provider-fae1d752:Qwen3-32B`），新增、改名或禁用兄弟服务商不会转移已有地址。
- Slug 确定性生成（按 id 排序）；所有原始 id（稳定与 UUID，不区分大小写）优先保留，可读别名永不遮蔽原始地址，名为 `OpenAI` 的自定义服务商保留归属后缀，不会抢占 `openai`。
- 目录与解析器使用同一全量服务商集合（含已禁用）构建 slug 映射，广告地址与解析归属始终一致。
- 旧版不透明 `providerId:apiModelId` 地址作为别名永久可路由；`resolveGatewayModelAddress` 接受两种分段并始终解析到真实服务商记录。
- 分段永不包含 `:` 或 `@`，hostname 永不出现在 id 中。`api_gateway.models` 额外暴露 `legacyId`（相同时省略），以便 UI 仍能通过之前复制的 id 找到模型。
- 部分继承“Agent connections through the API gateway”（2026-11-20-gateway-agent-connections）：该笔记曾否决模型别名，UUID 不透明证据（#21479、#27432）使其重新权衡。

## 备选方案

逐模型用户自定义显示名已推迟：它需要 schema 与迁移，而服务商 slug 已解决报告的不透明问题。`provider/model` 的 `/` 分隔形式被否决，因为 `/` 已出现在 apiModelId 中（Fireworks、Antigravity 路径），且各方言都按首个 `:` 切分地址。按服务商持久化 slug 已推迟，确定性归属后缀在无需迁移的情况下保证稳定。DeepSeek Harness 网关目标使用与目录相同的可读 slug，保证 live 切换精确匹配；其余内部与文件型消费者继续写旧版地址，该地址依然有效。

## 后果

服务商改名会改变其可读 id，复制过旧可读 id 的客户端需重新复制；旧版 UUID 地址继续有效。内置地址与之前字节一致。模型 id 不暴露 hostname；hostname 仅保留在配对/LAN 负载中。

## 验证

- AC1 — `src/main/features/apiGateway/utils/__tests__/models.test.ts`（3 个 `#27432` 用例）：UUID 服务商展示为 `mlx-serve-fae1d752:Qwen3-32B` 且 `legacyId` 为 `<uuid>:Qwen3-32B`；两种形式解析到同一模型；所有 id 均不含 `@`。
- AC2 — `src/shared/utils/__tests__/apiGateway.test.ts`（slug 用例）：UUID 识别、slug 安全性（不含 `:`/`@`）、稳定 id 原样通过、归属后缀稳定性、UUID 形态原始 id 保留、首个冒号解析。
- 回归 — `routes.integration.test.ts` + `proxyStream.parse.test.ts` + `gatewayModel.test.ts`：116 项通过；`ApiGatewayService.test.ts`：47 项通过；`ApiGatewayPanel.test.tsx` + handler + shared 套件：30 项通过。
- `pnpm docs:check`、`pnpm i18n:check` 与相关文件的 `oxlint`：干净。未运行 Electron smoke（见 PR 说明的缺口）。

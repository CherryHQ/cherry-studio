---
description: 统一网关线协议方言与 AI SDK v6 用量元数据的编译期防御性模式
---

# 统一网关方言与用量边界

[English](api-gateway-dialects.md) | 中文

本指南记录 `src/main/features/apiGateway/` 中无法仅靠语法 lint 规则守护的类型级不变量（遵守 G.3）。下文每个 `ts bad` 反例均由 `@cherrystudio/docs-content-mapper`（`pnpm docs:check-types`）在编译期校验。

## 将网关方言封闭在 `InputFormat` 与 `OutputFormat` 联合类型内

`@ref src/main/features/apiGateway/adapters/interfaces.ts#InputFormat` 与 `@ref src/main/features/apiGateway/adapters/interfaces.ts#OutputFormat` 是封闭联合类型（`'anthropic' | 'openai' | 'openai-responses' | 'gemini'`）。新增路由时若未成对注册转换器与流适配器，会破坏请求/响应方言对称性。

```ts bad
import type { OutputFormat } from '../../../src/main/features/apiGateway/adapters/interfaces.ts'

const unsupportedDialect: OutputFormat = 'bedrock'
void unsupportedDialect
```

## 在 `GatewayUsageMetadata` 上使用 AI SDK v6 嵌套 `stats` 字段

`@ref src/main/features/apiGateway/adapters/interfaces.ts#GatewayUsageMetadata` 在 `stats` 下承载 token 总量以及缓存/推理细分（`inputTokens`、`outputTokens`、`inputTokenDetails.cacheReadTokens`、`outputTokenDetails.reasoningTokens`）。严禁在元数据顶层直接读写已退役的 v1 扁平字段（`promptTokens`、`completionTokens`、`thoughtsTokens`）。

```ts bad
import type { GatewayUsageMetadata } from '../../../src/main/features/apiGateway/adapters/interfaces.ts'

const legacyUsage: GatewayUsageMetadata = {
  promptTokens: 100,
  completionTokens: 50
}
void legacyUsage
```

合法的 v6 用量投影如下：

```ts check
import type { GatewayUsageMetadata } from '../../../src/main/features/apiGateway/adapters/interfaces.ts'

const usage: GatewayUsageMetadata = {
  stats: {
    inputTokens: 120,
    outputTokens: 40,
    totalTokens: 160,
    inputTokenDetails: { noCacheTokens: 20, cacheReadTokens: 100 },
    outputTokenDetails: { reasoningTokens: 15 }
  }
}
void usage
```

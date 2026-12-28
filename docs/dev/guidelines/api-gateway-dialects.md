---
description: Type-checked defensive patterns for Unified Gateway wire dialects and v6 usage metadata
---

# Unified Gateway Dialect & Usage Boundaries

English | [中文](api-gateway-dialects.zh.md)

This guideline covers type-level invariants in `src/main/features/apiGateway/` that cannot be enforced by syntactic lint rules alone (G.3). Every `ts bad` block below is verified by `@cherrystudio/docs-content-mapper` (`pnpm docs:check-types`).

## Keep gateway dialects closed to `InputFormat` and `OutputFormat`

`@ref src/main/features/apiGateway/adapters/interfaces.ts#InputFormat` and `@ref src/main/features/apiGateway/adapters/interfaces.ts#OutputFormat` are closed unions (`'anthropic' | 'openai' | 'openai-responses' | 'gemini'`). Adding a route without registering both converter and stream adapter breaks symmetric dialect framing.

```ts bad
import type { OutputFormat } from '../../../src/main/features/apiGateway/adapters/interfaces.ts'

const unsupportedDialect: OutputFormat = 'bedrock'
void unsupportedDialect
```

## Use AI SDK v6 nested `stats` fields on `GatewayUsageMetadata`

`@ref src/main/features/apiGateway/adapters/interfaces.ts#GatewayUsageMetadata` carries token totals and cache/reasoning breakdowns under `stats` (`inputTokens`, `outputTokens`, `inputTokenDetails.cacheReadTokens`, `outputTokenDetails.reasoningTokens`). Never read or write retired v1 flat fields (`promptTokens`, `completionTokens`, `thoughtsTokens`) directly on the metadata envelope.

```ts bad
import type { GatewayUsageMetadata } from '../../../src/main/features/apiGateway/adapters/interfaces.ts'

const legacyUsage: GatewayUsageMetadata = {
  promptTokens: 100,
  completionTokens: 50
}
void legacyUsage
```

Valid v6 usage projection:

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

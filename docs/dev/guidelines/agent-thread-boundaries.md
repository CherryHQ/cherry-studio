---
description: Type-checked defensive patterns for Agent Session vs. Harness Thread ownership boundaries
---

# Agent Thread & Runtime Boundaries

English | [中文](agent-thread-boundaries.zh.md)

This guideline covers type-system and architectural boundaries in `src/main/ai/agentSession/` that cannot be reduced to purely syntactic lint rules (G.3: syntactic bans such as raw message SQL or ambient DB calls live in `scripts/lint/`). Every `ts bad` block below is verified at compile time by `@cherrystudio/docs-content-mapper` (`pnpm docs:check-types`).

## Never mix Product Session and Harness Thread IDs

`@ref src/main/ai/agentSession/threadOwnership.ts#ProductSessionId` and `@ref src/main/ai/agentSession/threadOwnership.ts#HarnessContextId` are distinct branded types. Passing a bare `string` or swapping a `ProductSessionId` into a `HarnessContextId` parameter silently corrupts session-to-runtime lookups at runtime and is rejected by the compiler.

```ts bad
import type { HarnessContextId, ProductSessionId } from '../../../src/main/ai/agentSession/threadOwnership.ts'

declare function attachHarness(contextId: HarnessContextId): void
declare const sessionId: ProductSessionId

attachHarness(sessionId)
attachHarness('raw-unbranded-id')
```

Construct branded IDs exclusively through the validated constructors (`asProductSessionId`, `asHarnessContextId`, `asNativeThreadId`, `asProductMessageId`, `asDurableStoreId`):

```ts check
import {
  asHarnessContextId,
  type HarnessContextId
} from '../../../src/main/ai/agentSession/threadOwnership.ts'

const id: HarnessContextId = asHarnessContextId('ctx-1')
void id
```

## Preserve discriminated `HandoffState` invariants

`@ref src/main/ai/agentSession/threadOwnership.ts#HandoffState` pairs `status` with `cutoffMessageId`. A `pending` or `delivered` handoff must carry a branded `ProductMessageId`; allowing `null` breaks pre-admission reference-history clamping.

```ts bad
import type { HandoffState } from '../../../src/main/ai/agentSession/threadOwnership.ts'

const invalidPending: HandoffState = {
  status: 'pending',
  cutoffMessageId: null
}
void invalidPending
```

## Keep `LiveRuntimeKind` closed to registered drivers

`@ref src/main/ai/agentSession/threadOwnership.ts#LiveRuntimeKind` is the closed union of shipped desktop drivers (`'pi-durable' | 'claude-code' | 'local'`). Never pass retired runtime identifiers (such as legacy `'pi'`) or open `string` keys into driver dispatch.

```ts bad
import type { LiveRuntimeKind } from '../../../src/main/ai/agentSession/threadOwnership.ts'

const legacyKind: LiveRuntimeKind = 'pi'
void legacyKind
```

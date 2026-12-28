---
description: 智能体会话与 Harness 线程所有权边界的编译期防御性模式
---

# 智能体线程与运行时边界

[English](agent-thread-boundaries.md) | 中文

本指南记录 `src/main/ai/agentSession/` 中无法简化为纯语法 lint 规则的类型系统与架构边界（遵守 G.3：原始消息 SQL、事务内隐式 DB 访问等语法禁令均位于 `scripts/lint/`）。下文每个 `ts bad` 反例均由 `@cherrystudio/docs-content-mapper`（`pnpm docs:check-types`）在编译期实时校验。

## 严禁混用 Product Session 与 Harness Thread ID

`@ref src/main/ai/agentSession/threadOwnership.ts#ProductSessionId` 与 `@ref src/main/ai/agentSession/threadOwnership.ts#HarnessContextId` 是互斥的 Branded 类型。传入裸 `string` 或把 `ProductSessionId` 误传给 `HarnessContextId` 参数会在运行期静默破坏会话与运行时的映射，必须由编译器直接拦截。

```ts bad
import type { HarnessContextId, ProductSessionId } from '../../../src/main/ai/agentSession/threadOwnership.ts'

declare function attachHarness(contextId: HarnessContextId): void
declare const sessionId: ProductSessionId

attachHarness(sessionId)
attachHarness('raw-unbranded-id')
```

必须仅通过经过校验的构造函数（`asProductSessionId`、`asHarnessContextId`、`asNativeThreadId`、`asProductMessageId`、`asDurableStoreId`）构建 Branded ID：

```ts check
import {
  asHarnessContextId,
  type HarnessContextId
} from '../../../src/main/ai/agentSession/threadOwnership.ts'

const id: HarnessContextId = asHarnessContextId('ctx-1')
void id
```

## 保持判别联合 `HandoffState` 的不变量

`@ref src/main/ai/agentSession/threadOwnership.ts#HandoffState` 将 `status` 与 `cutoffMessageId` 绑定在一起。处于 `pending` 或 `delivered` 状态的 handoff 必须携带 Branded `ProductMessageId`；允许 `null` 会破坏准入前历史截断边界。

```ts bad
import type { HandoffState } from '../../../src/main/ai/agentSession/threadOwnership.ts'

const invalidPending: HandoffState = {
  status: 'pending',
  cutoffMessageId: null
}
void invalidPending
```

## 将 `LiveRuntimeKind` 严格限定为已注册驱动

`@ref src/main/ai/agentSession/threadOwnership.ts#LiveRuntimeKind` 是已发布桌面驱动的封闭联合类型（`'pi-durable' | 'claude-code' | 'local'`）。严禁将已退役的运行时标识（如旧版 `'pi'`）或开放的 `string` 键传入驱动分发。

```ts bad
import type { LiveRuntimeKind } from '../../../src/main/ai/agentSession/threadOwnership.ts'

const legacyKind: LiveRuntimeKind = 'pi'
void legacyKind
```

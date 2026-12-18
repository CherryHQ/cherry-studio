# Agent Note: 在提供商拒绝请求后修复工具输入模式的嵌套深度

Status: implemented

[English](2026-12-18-tool-schema-depth.md) | 中文

## Problem

只要一个工具的输入模式超过嵌套上限，提供商就可能在选择工具之前拒绝整轮请求。`tools[9]` 这样的索引表示工具在本次请求中的位置，不同请求中该位置的工具可能不同。

## Decision

根据被拒绝的请求定位工具，依据提供商的报错降低嵌套深度。由于 `ai-retry` 不会合并 `tools` 或 `toolChoice`，修复在调用模型时生效。本地校验保持不变。两轮降深后，只有在能唯一定位工具、历史中没有该工具的调用或结果、且当前工具选择允许移除时，才可跳过这一个工具并发出警告。

## Alternatives considered

统一将深度限制为 12 会削弱本可接受完整输入模式的提供商收到的约束。首次拒绝后就移除工具，可能丢失通过降低嵌套深度就能保留的能力。

## Consequences

恢复需要额外请求，模型看到的深层参数约束有所减少。工具归属不明确或无法安全移除时，错误仍会呈现。

## Verification

- Regression — `anthropicAgent.integration.test.ts` 和 `toolSchemaDepthRetry.test.ts` 验证 Work 恢复、浅层工具保持不变，以及归属不明确时不会跳过工具。

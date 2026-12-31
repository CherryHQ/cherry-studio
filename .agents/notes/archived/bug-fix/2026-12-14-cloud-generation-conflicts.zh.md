# Agent Note: 云端生成请求冲突

Status: implemented

[English](2026-12-14-cloud-generation-conflicts.md) | 中文

## 问题

AI SDK 默认会重试 HTTP 409。Cherry Cloud 可能已接受生成请求，模型包装器还可能单独向备用模型发起第二次生成。

## 决策

[服务商错误处理](../../../../src/main/ai/runtime/aiSdk/params/features/providerErrorBoundary.ts)保留 409 及其详情，在 Cherry-Error-Code 取三个特定值时标记为不可重试。REQUEST_ALREADY_COMPLETED、REQUEST_IN_PROGRESS 和 REQUEST_OUTCOME_UNKNOWN 也会阻止[切换备用模型](../../../../src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts)。

## 考虑过的替代方案

禁用所有 409 重试会影响普通冲突。更换请求标识再次提交也无法确定原请求的结果。

## 后果

调用方收到冲突错误。CherryCloudService 内部仍然处理认证和重放恢复。此规则不匹配自由文本，也不从 HTTP 400 推断嵌套状态。

## 验证

- Regression — [重试测试](../../../../src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts)使用 OpenAI 兼容 SDK 和本地响应。每个错误码下，流式包装器和 SDK 生成各发送一次请求。普通冲突仍可恢复。

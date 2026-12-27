# Agent Note: OpenRouter 免费模型每日额度耗尽时跳过短时重试

Status: implemented

[English](2026-12-27-openrouter-daily-quota.md) | 中文

## Problem

OpenRouter 将免费模型每日额度耗尽报告为可重试的 HTTP 429。三次重试让错误提示延迟了 14 秒，聊天界面还建议用户稍等片刻（[#30458](https://github.com/CherryHQ/cherry-studio/issues/30458)）。

## Decision

额度诊断与短时重试规则共用同一个消息判断。当 HTTP 429 包含 `Rate limit exceeded: free-models-per-day` 时，跳过使用同一模型、同一密钥的重复请求。仍可轮换密钥或切换到备用模型。

## Alternatives considered

禁用全部 429 重试会妨碍短时限流后的恢复。等待每日额度重置可能让当前对话轮次持续数小时。

## Consequences

其他 429 错误保留原有重试策略。如果 OpenRouter 更改错误文案，需要另行验证新文案。

## Verification

- Regression — `createRetryableWrap.test.ts` 验证流式请求只尝试一次，并验证备用模型可成功接手。`errorCategory.test.ts` 区分每日额度耗尽和每分钟限流。

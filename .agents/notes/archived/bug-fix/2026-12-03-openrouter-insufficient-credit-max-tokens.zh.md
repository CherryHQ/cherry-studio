# Agent Note: OpenRouter 剩余额度不足以覆盖 max_tokens 时按可负担额度重试

Status: implemented

[English](2026-12-03-openrouter-insufficient-credit-max-tokens.md) | 中文

## Problem

普通 Anthropic 端点会话会把模型目录上限直接作为 `max_tokens` 发送（例如 `openrouter:anthropic/claude-fable-5.2` 发送 `65536`）。OpenRouter 按输出价格预扣 `input + max_tokens`，剩余额度不足时返回 `402 "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571."`。此时余额并非为零，按原上限重试只会一直失败，而客户端只显示通用的“账户额度已用完”，隐藏了请求值与可负担值。

## Decision

- [`resolveOutputReservation`](../../../../src/main/ai/contextBuild/resolveOutputReservation.ts) 仅对窗口级 Anthropic 默认值做裁剪（`boundAnthropicDefaultMaxOutputTokens()`）：当 `maxOutputTokens >= contextWindow` 时，预留为 `floor(contextWindow * 0.8)`。调用级覆盖、自定义参数和已启用的助手上限不受裁剪影响。
- 新增 [`insufficientCreditRetry`](../../../../src/main/ai/runtime/aiSdk/retry/insufficientCreditRetry.ts)：`402` 错误中带有 `requested up to N ... can only afford M` 时，以 `maxOutputTokens = affordable - thinkingBudget` 重试。未携带上限的默认 chat-completions 请求会显式钉住可负担值；线上的自定义 completion 上限接管实际请求时跳过修复；第二次带数字的 `402` 直接抛出（每个模型调用最多修复一次）。没有任何数字的普通 `402` 直接报额度不足。该修复已接入 [`createRetryableWrap`](../../../../src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts) 的已有上限修复链。
- [`errorCategory`](../../../../src/shared/utils/errorCategory.ts) 新增 `parseInsufficientCreditMaxTokens()`，并把 `requires more credits`、`fewer max_tokens`、`can only afford` 视为额度信号，纯文本错误也能归为 `quota`。
- [错误诊断](../../../../src/renderer/utils/errorDiagnosis.ts)直接写出请求值与可负担值，不再只报“额度已用完”；聊天错误卡（[`ErrorBlock`](../../../../src/renderer/components/chat/messages/blocks/ErrorBlock.tsx)）通过 `error.diagnosis.quota_insufficient_credit_max_tokens` 显示同样的带数字标题（已识别的 quota 错误无法使用 AI 诊断按钮）。[provider 扫描规则](../../../../src/main/services/diagnostics/scan/rules/provider.ts)新增 `provider-insufficient-credit-for-max-tokens` 规则，通用 `provider-payment-required` 规则排除带数字形态，使 Doctor 只计一次。

## Alternatives considered

- 把所有 Anthropic 默认值压到 `DEFAULT_MAX_TOKENS`：不采用，余额充足用户的长输出请求会被误伤。
- 对所有 `402` 都重试：不采用，余额真正为零时会空转多次才报额度不足。
- 新增独立错误分类：不采用，根因仍是计费；保留 quota 大类并在诊断中写出数字即可，同时不破坏现有看板。

## Consequences

余额能覆盖较小输出预算的会话，现在经过一次修复即可成功，不再误报额度耗尽。真正无法负担的请求仍归为 `quota`，但诊断与保留的服务端原文都会写出两个数字。窗口级目录上限不再占满 Anthropic 端点的整个窗口。

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/main/ai/contextBuild/__tests__/resolveOutputReservation.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/insufficientCreditRetry.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts`：299 通过，覆盖 #25536 请求/可负担解析、`65536 -> 64571` 重试、缺省上限钉住、自定义上限跳过、单次修复后直接抛出、无数字 402 不重试，以及窗口裁剪用例。
- Regression — `pnpm vitest run src/main/services/diagnostics/scan/__tests__/rules.fixtures.test.ts src/main/services/diagnostics/scan/__tests__/billingOverlap.test.ts src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx`：扫描 fixture 与单次计数的计费重叠用例通过；ErrorBlock 除 2 个与本变更无关的既有 AI 诊断隐私门禁失败外全部通过（去掉本变更同样失败）。
- Regression — `pnpm oxlint <变更源码文件>`：干净。
- Regression — `pnpm eslint <变更源码文件>`：干净。

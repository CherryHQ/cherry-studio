# Agent Note: OpenRouter insufficient credit for max_tokens retries with the affordable budget

Status: implemented

English | [中文](2026-12-03-openrouter-insufficient-credit-max-tokens.zh.md)

## Problem

Ordinary Anthropic-endpoint chat sent the model catalogue ceiling as `max_tokens` (e.g. `65536` for `openrouter:anthropic/claude-fable-5.2`). OpenRouter pre-authorises `input + max_tokens` at the output price and rejects with `402 "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571."` The balance is not zero, so retrying the same ceiling fails forever, and the client surfaced a generic "Account quota exhausted" message that hid the requested/affordable numbers.

## Decision

- [`resolveOutputReservation`](../../../../src/main/ai/contextBuild/resolveOutputReservation.ts) bounds only the window-sized Anthropic default via `boundAnthropicDefaultMaxOutputTokens()`: when `maxOutputTokens >= contextWindow`, the reservation is `floor(contextWindow * 0.8)`. Explicit call overrides, custom parameters, and enabled assistant limits bypass the bound.
- [`insufficientCreditRetry`](../../../../src/main/ai/runtime/aiSdk/retry/insufficientCreditRetry.ts) retries a `402` whose message/response body carries the `requested up to N ... can only afford M` pair with `maxOutputTokens = affordable - thinkingBudget`. Bare `402`s without numbers still surface immediately. It is wired into [`createRetryableWrap`](../../../../src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts) alongside the existing ceiling repairs.
- [`errorCategory`](../../../../src/shared/utils/errorCategory.ts) exports `parseInsufficientCreditMaxTokens()` and treats `requires more credits`, `fewer max_tokens`, and `can only afford` as quota signals, so text-only errors still classify as `quota`.
- [Error diagnosis](../../../../src/renderer/utils/errorDiagnosis.ts) names the requested and affordable numbers instead of reporting only "quota exhausted"; the [provider scan rules](../../../../src/main/services/diagnostics/scan/rules/provider.ts) gained a dedicated `provider-insufficient-credit-for-max-tokens` rule.

## Alternatives considered

- Clamp every Anthropic default to `DEFAULT_MAX_TOKENS`: rejected because it would shrink legitimate long-output requests for users with sufficient balance.
- Retry every `402`: rejected because a genuinely empty balance would loop through repairs before surfacing quota.
- New error category for reservation failures: rejected because the parent cause stays billing; the shared quota bucket plus numbered diagnosis preserves dashboards while fixing the message.

## Consequences

A turn whose balance covers a smaller output budget now succeeds after one repair instead of failing with a misleading exhausted-quota title. Truly unaffordable requests still end as `quota`, but the diagnosis and the preserved provider message name both numbers. Window-sized catalogue ceilings no longer reserve the whole window on the Anthropic endpoint.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/main/ai/contextBuild/__tests__/resolveOutputReservation.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/insufficientCreditRetry.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts`: 294 passed, including the #25536 requested/affordable parse, the `65536 -> 64571` retry, the bare-402 no-retry, and the window-sized bound cases.
- Regression — `pnpm oxlint <9 changed files>`: clean.
- Regression — `pnpm eslint <6 source files>`: clean.

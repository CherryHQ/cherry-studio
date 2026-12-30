# Agent Note: OpenRouter insufficient credit for max_tokens retries with the affordable budget

Status: implemented

English | [中文](2026-12-03-openrouter-insufficient-credit-max-tokens.zh.md)

## Problem

Ordinary Anthropic-endpoint chat sent the model catalogue ceiling as `max_tokens` (e.g. `65536` for `openrouter:anthropic/claude-fable-5.2`). OpenRouter pre-authorises `input + max_tokens` at the output price and rejects with `402 "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571."` The balance is not zero, so retrying the same ceiling fails forever, and the client surfaced a generic "Account quota exhausted" message that hid the requested/affordable numbers.

## Decision

- [`resolveOutputReservation`](../../../../src/main/ai/contextBuild/resolveOutputReservation.ts) bounds only the window-sized Anthropic default via `boundAnthropicDefaultMaxOutputTokens()`: when `maxOutputTokens >= contextWindow`, the reservation is `floor(contextWindow * 0.8)`. Explicit call overrides, custom parameters, and enabled assistant limits bypass the bound.
- [`insufficientCreditRetry`](../../../../src/main/ai/runtime/aiSdk/retry/insufficientCreditRetry.ts) retries a `402` whose message/response body carries the `requested up to N ... can only afford M` pair with `maxOutputTokens = affordable - thinkingBudget`. Requests that omitted the cap (default chat-completions) pin the affordable budget explicitly; a custom completion cap that owns the wire skips the repair; a second numbered `402` surfaces immediately (one repair per model call). Bare `402`s without numbers still surface immediately. It is wired into [`createRetryableWrap`](../../../../src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts) alongside the existing ceiling repairs.
- [`errorCategory`](../../../../src/shared/utils/errorCategory.ts) exports `parseInsufficientCreditMaxTokens()` and treats `requires more credits`, `fewer max_tokens`, and `can only afford` as quota signals, so text-only errors still classify as `quota`.
- [Error diagnosis](../../../../src/renderer/utils/errorDiagnosis.ts) names the requested and affordable numbers instead of reporting only "quota exhausted"; the chat error card ([`ErrorBlock`](../../../../src/renderer/components/chat/messages/blocks/ErrorBlock.tsx)) shows the same numbered heading via `error.diagnosis.quota_insufficient_credit_max_tokens` since the AI-diagnosis action is unavailable for recognized quota errors. The [provider scan rules](../../../../src/main/services/diagnostics/scan/rules/provider.ts) gained a dedicated `provider-insufficient-credit-for-max-tokens` rule, and the generic `provider-payment-required` rule excludes the numbered shape so Doctor counts one occurrence.

## Alternatives considered

- Clamp every Anthropic default to `DEFAULT_MAX_TOKENS`: rejected because it would shrink legitimate long-output requests for users with sufficient balance.
- Retry every `402`: rejected because a genuinely empty balance would loop through repairs before surfacing quota.
- New error category for reservation failures: rejected because the parent cause stays billing; the shared quota bucket plus numbered diagnosis preserves dashboards while fixing the message.

## Consequences

A turn whose balance covers a smaller output budget now succeeds after one repair instead of failing with a misleading exhausted-quota title. Truly unaffordable requests still end as `quota`, but the diagnosis and the preserved provider message name both numbers. Window-sized catalogue ceilings no longer reserve the whole window on the Anthropic endpoint.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/main/ai/contextBuild/__tests__/resolveOutputReservation.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/insufficientCreditRetry.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts`: 299 passed, including the #25536 requested/affordable parse, the `65536 -> 64571` retry, the omitted-cap pinning, the custom-cap skip, the single-replay surface, the bare-402 no-retry, and the window-sized bound cases.
- Regression — `pnpm vitest run src/main/services/diagnostics/scan/__tests__/rules.fixtures.test.ts src/main/services/diagnostics/scan/__tests__/billingOverlap.test.ts src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx`: scan fixtures plus the single-occurrence billing overlap pass; ErrorBlock passes except 2 pre-existing AI-diagnosis privacy-gate failures that also fail without this change.
- Regression — `pnpm oxlint <changed source files>`: clean.
- Regression — `pnpm eslint <changed source files>`: clean.

# Agent Note: Output-token budgets never exceed the u32 wire range or model ceiling

Status: implemented

English | [中文](2026-12-05-output-budget-u32-clamp.zh.md)

## Problem

A Work conversation on `deepseek:deepseek-flash` failed before generation with HTTP 422: `max_tokens: invalid value: integer 9999998385071, expected u32` (#26372). The number is not a model limit, provider ceiling, or plausible user value. The same shape previously shipped `Number.MAX_SAFE_INTEGER` as `max_output_tokens` on the Responses path (#22504), and DeepSeek also rejects values above the model ceiling with `valid range [1, 393216]` (#22197).

Every layer trusted its input: the assistant editor allowed up to `Number.MAX_SAFE_INTEGER`, `AssistantSettingsSchema.maxTokens` had no upper bound, `resolveRequestedMaxOutputTokens` returned overrides/custom/assistant values verbatim, `buildAgentParams`/`gatewayModelBinding`/custom body passthrough forwarded them, `outputTokenRetry` only recognized ceiling phrasings (never `expected u32`), and `classifyErrorCategory` mapped 422 to `unknown`, so the turn surfaced a generic failure instead of the provider detail.

## Decision

- New [`outputBudget`](../../../../src/shared/utils/outputBudget.ts) owns the contract: `MAX_OUTPUT_TOKENS_WIRE_VALUE = 4294967295`, `resolveOutputBudgetCeiling()` prefers a usable model `maxOutputTokens` and falls back to the wire maximum, `clampOutputBudget()` clamps to `min(model ceiling, u32)` and returns `undefined` for missing/invalid/non-positive values, `clampWireOutputBudget()` clamps raw body values without a model row.
- [`resolveOutputReservation`](../../../../src/main/ai/contextBuild/resolveOutputReservation.ts) clamps every `resolveRequestedMaxOutputTokens()` return path (per-request override, custom parameter, enabled assistant limit, Anthropic default) to the model ceiling/wire maximum with warn logging. Explicit assistant limits still bypass the Anthropic window bound when within the ceiling, but no longer exceed it.
- [`buildAgentParams`](../../../../src/main/ai/runtime/aiSdk/params/buildAgentParams.ts) clamps the reasoning `maxTokens` input, the final `maxOutputTokens` after `adjustMaxOutputTokensForReasoning()`, and `applyCallOverrides()` merges.
- [`gatewayModelBinding`](../../../../src/main/ai/runtime/piDurable/gatewayModelBinding.ts) clamps pi-durable `maxTokens` (`model.maxOutputTokens ?? 8192`, fallback `8192`).
- [`customParamsFetch`](../../../../src/main/ai/runtime/aiSdk/params/customParamsFetch.ts) sanitizes `max_tokens`/`max_completion_tokens`/`max_output_tokens` on the snapshot and merged wire body (invalid values dropped so the provider default wins); the Chat path also checks completion/output keys before skipping the wrap.
- [`outputTokenRetry`](../../../../src/main/ai/runtime/aiSdk/retry/outputTokenRetry.ts) recognizes `expected u32` deserialization failures: above the wire maximum it repairs to `4294967295` first (a provider/model ceiling such as DeepSeek `[1, 393216]` then surfaces through the existing ceiling patterns), otherwise it halves.
- [`errorCategory`](../../../../src/shared/utils/errorCategory.ts) classifies 422 as `bad_request`, so a rejected request body surfaces provider detail with the provider-settings recovery action instead of `unknown`.
- [`assistant`](../../../../src/shared/data/types/assistant.ts) caps `AssistantSettingsSchema.maxTokens` at the wire maximum; the assistant edit dialog spinner max drops from `Number.MAX_SAFE_INTEGER` to the same constant.

Related: the [OpenRouter insufficient-credit note](../../archived/bug-fix/2026-12-03-openrouter-insufficient-credit-max-tokens.md) owns the 402 affordable-budget retry and quota diagnosis in the same files; this note owns the orthogonal wire-format/model-ceiling clamp and 422 repair.

## Alternatives considered

- Omit the field when the computed budget exceeds the ceiling instead of clamping: rejected because an explicit user/caller cap carries intent (e.g. long output); clamping preserves the largest acceptable budget while staying on the wire.
- Leave explicit assistant limits unclamped to preserve the old window-bound bypass: rejected because a stored/corrupt value above the model ceiling (or u32) can never succeed; within-ceiling values still bypass the window bound.
- Retry every 422: rejected because non-budget 422s (e.g. schema errors) would loop through budget repairs; only the `expected u32` shape with an output-token field repairs.
- New error category for u32 failures: rejected because the cause stays a rejected request; the shared `bad_request` bucket plus preserved provider text keeps dashboards while fixing the message (same rationale as the request-body parse note).

## Consequences

No request can put `max_tokens`/`max_completion_tokens`/`max_output_tokens` above `min(model ceiling, u32)` on the wire from the guarded paths; invalid values omit the field and let the provider default apply. A u32 rejection now repairs once toward a sendable budget and, when it still fails, reports `bad_request` with the provider's own text. Stored assistant limits above the wire maximum are rejected by schema and repaired to defaults by the existing form normalization.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/outputBudget.test.ts src/shared/utils/__tests__/errorCategory.test.ts src/main/ai/contextBuild/__tests__/resolveOutputReservation.test.ts src/main/ai/contextBuild/__tests__/resolveOutputReservation.u32.test.ts src/main/ai/runtime/aiSdk/params/__tests__/customParamsFetch.test.ts src/main/ai/runtime/aiSdk/params/__tests__/customParamsFetch.u32.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/outputTokenRetry.u32.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts src/main/data/api/handlers/__tests__/assistants.test.ts`: 339 passed, including the `9999998385071 -> 393216` and `MAX_SAFE_INTEGER -> u32 max` clamps and the u32 retry repairs.
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts src/shared/utils/__tests__/errorCategory.test.ts src/renderer/utils/resourceCatalog/__tests__/assistantForm.test.ts`: 649 passed.
- Regression — `pnpm vitest run src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx -t "normalizes unsafe max tokens"`: 1 passed; `-t "preserves newer assistant edits"`: 2 passed (full-file run hits an unrelated 20s worker timeout under load).
- Regression — `pnpm vitest run src/main/ai/utils/__tests__/modelParameters.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/insufficientCreditRetry.test.ts`: passed (2 files, with the EditDialogs full-file caveat above).
- Regression — `pnpm exec oxlint <all touched source + test files>`: clean.

# Agent Note: Omit sampling parameters for active OpenAI reasoning requests

Status: implemented

English | [中文](2026-12-26-openai-reasoning-sampling-params.zh.md)

## Problem

OpenAI reasoning models reject `temperature` and `top_p` whenever reasoning is active or always-on (tracked in `#28940`). Extending the baseline parameter filter recorded in [the archived model sampling support note](../../archived/bug-fix/2026-11-18-model-sampling-support.md), four gaps still let sampling parameters leak or drop prematurely:

- Relay-prefixed, namespaced, and route-suffixed model IDs (such as `openai/gpt-5.5` and `openai/gpt-5.6-luna:online`) bypassed bare ID checks.
- Sampling parameters were evaluated before merging `customParameters` and API gateway `callOverrides`, while pre-pipeline callers such as `translateService.resolveRequestParameters` discarded enabled `temperature`/`topP` before custom `reasoning_effort: 'none'` overrides could apply.
- Schema-filtering native SDK namespaces (such as `openai`) dropped unserialized aliases (`reasoning_effort`, nested `reasoning`, `thinking`, and `extra_body`), while `bodyParams` still governed the wire payload and OpenRouter nested `reasoning` competed with top-level effort aliases; meanwhile whitespace `reasoningEffort` could overwrite a valid sibling `reasoning_effort` on compatible Chat Completions adapters.
- `ProviderRegistryService` and `ModelService` copied the user's `userDefaultReasoningEffort` onto `model.reasoning.defaultEffort`, which could be mistaken for a server-side default when reasoning is omitted.

## Decision

Keep the OpenAI reasoning sampling policy inside the main process across `src/main/ai/utils/modelParameters.ts` and `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts`:

- Normalize model IDs (`normalizeOpenAIModelId`) and parse dot/hyphen minor versions without confusing dated snapshots (`gpt-5-2025-08-07`), mapping models to `'always-omit'` (o-series, GPT-5.0, GPT-6+, and GPT-5.1+ SKUs whose `selectableEfforts` excludes `'none'`, plus Codex/Pro fallbacks), `'omit-when-active'` (GPT-5.1+ SKUs supporting `'none'`), or `'none'` (image SKUs, non-reasoning chat SKUs, `gpt-oss`, GPT-4*, and non-OpenAI models).
- Enforce OpenAI reasoning sampling omission exclusively inside `stripUnsupportedModelParams` (not `getTemperature` / `getTopP`), so pre-pipeline callers like Translate keep enabled sampling until endpoint projection and custom overrides merge; Claude reasoning-aware `temperature` omission and `topP` clamping remain in `getTemperature` / `getTopP`.
- Read intrinsic server defaults via `getCatalogDefaultReasoningEffort` (preferring `control.default` and ignoring `reasoning.defaultEffort` when `userDefaultReasoningEffort` is set) so `'omit-when-active'` models omit sampling on `omit` only when the catalog default is active (`!== 'none'`).
- Strip blank `reasoningEffort` / `reasoning_effort` aliases from the active `providerOptions` namespace (`stripBlankReasoningEffortAliases`) before serialization so whitespace strings cannot overwrite a valid sibling effort on compatible adapters.
- Resolve `effectiveReasoning` inside `buildAgentOptions` after merging `callOverrides.providerOptions` using adapter-schema-aware `readProviderOptionsReasoningKind` (`openai` checks native Responses wire-ID, `forceReasoning`, and `supportedReasoningEfforts` eligibility mirroring `@ai-sdk/openai` before accepting `reasoningEffort`, except `open-responses` which always accepts `reasoningEffort`; `xai` reads `reasoningEffort` only; `anthropic`/`google-vertex-anthropic` read `thinking`/`effort`; `google`/`google-vertex` read `thinkingConfig`/`thinkingLevel`; `bedrock` reads `reasoningConfig`; `openrouter` prefers nested `reasoning`, then `reasoning_effort` and `extra_body`; spreading compatible adapters read `reasoningEffort`, `reasoning_effort`, nested `reasoning`, `thinking`, and `extra_body`), before falling back to `bodyParams` and `bodyParams.extra_body`.
- Evaluate `stripUnsupportedModelParams(params, invocationModel, provider, effectiveReasoning)` against the endpoint-projected `invocationModel` and post-override `effectiveReasoning`, keeping `provider` as the 3rd argument and `reasoning` as the 4th.

## Alternatives considered

- Strip sampling unconditionally in `patches/@ai-sdk__openai@3.0.150.patch`: rejected because third-party reasoning models routed through Responses can accept sampling parameters.
- Place the OpenAI reasoning sampling helpers in `src/shared/`: rejected because no renderer code consumes them and keeping them in `src/main/` avoids widening the blast radius.
- Gate OpenAI reasoning sampling inside `getTemperature` / `getTopP`: rejected because `translateService.resolveRequestParameters` calls them before custom overrides merge and would prematurely drop enabled sampling when `customParameters` sets `reasoning_effort: 'none'`.
- Disable sampling for every reasoning model: rejected because non-OpenAI reasoning models (such as `qwen3-max`, `deepseek-v3.2`, and `doubao-seed-*`) and GPT-5.1+ requests with reasoning set to `'none'` accept sampling parameters.
- Check `bodyParams` before `providerOptions` or ignore SDK namespace schemas: rejected because SDK-serialized `providerOptions` override `bodyParams` in `createCustomParamsFetch`, while unserialized aliases inside native namespaces are dropped by the SDK and must not shadow `bodyParams`.

## Consequences

OpenAI reasoning requests stop sending conflicting `temperature` and `top_p` across UI chat, Translate, custom parameters, and API gateway overrides, including namespaced and route-suffixed relay IDs. Non-OpenAI reasoning models, GPT-5.1+ requests with reasoning off or omitted, and Translate reverse-override requests keep their sampling parameters. Blank effort aliases no longer overwrite valid sibling efforts on compatible Chat Completions wire bodies. No database schema, preference key, IPC format, patch, or shared module change is required.

## Verification

- Regression — `pnpm test:main src/main/ai/utils/__tests__/modelParameters.test.ts` (154 tests passed): verifies ID normalization, dated-snapshot handling, always-omit vs omit-when-active vs non-OpenAI policies, catalog default detection ignoring `userDefaultReasoningEffort`, Gemini 3 `topK` stripping, and deferral of OpenAI reasoning omission from `getTemperature` / `getTopP` to `stripUnsupportedModelParams`.
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` (425 tests passed): verifies post-override `effectiveReasoning` precedence across adapter schemas (including ignored `openai.reasoning_effort`/`openai.reasoning` and omitted namespaced `openai.reasoningEffort`), blank `reasoningEffort` removal with Chat Completions wire verification, OpenRouter nested `reasoning`, endpoint-projected `invocationModel`, Translate reverse-override preservation, and custom opt-out stripping.
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/openaiReasoningSampling.aimock.integration.test.ts` (10 tests passed): verifies loopback `@copilotkit/aimock` HTTP 400 rejection guards (for both Responses `reasoning.effort` and Chat `reasoning_effort`), active-reasoning sampling omission, disabled-reasoning preservation, Translate reverse-override and active-reasoning paths, flat `reasoning` vs ignored/omitted scoped `openai` aliases, and compatible Chat Completions blank `reasoningEffort` handling end-to-end through `AiService.generateText` and `translateService.resolveRequestParameters`.
- Regression — `pnpm test:main src/main/ai/provider/__tests__/openaiResponsesSamplingParamsPatch.test.ts src/main/ai/provider/__tests__/reasoningModelTransform.test.ts src/main/features/apiGateway/adapters/__tests__/providerOptionsMapper.test.ts src/main/services/translate/__tests__/translateService.test.ts` (125 tests passed; 714 total across all 7 suites): confirms untouched patch behavior, reasoning transform, gateway mapping, and translate caller compatibility.
- Regression — `pnpm exec oxfmt --check` and `pnpm exec oxlint --deny-warnings` on all 5 modified/added TS files, `pnpm typecheck:node`, and `pnpm docs:check`: confirms clean formatting, zero lint warnings, type safety, and compliance with all 11 documentation governance gates.

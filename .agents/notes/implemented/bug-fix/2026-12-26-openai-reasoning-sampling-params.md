# Agent Note: Omit sampling parameters for active OpenAI reasoning requests

Status: implemented

English | [中文](2026-12-26-openai-reasoning-sampling-params.zh.md)

## Problem

OpenAI reasoning models reject `temperature` and `top_p` whenever reasoning is active or always-on (tracked in `#28940`). Extending the baseline parameter filter recorded in [the archived model sampling support note](../../archived/bug-fix/2026-11-18-model-sampling-support.md), four gaps still let sampling parameters leak onto outbound requests:

- Relay-prefixed, namespaced, and route-suffixed model IDs (such as `openai/gpt-5.5` and `openai/gpt-5.6-luna:online`) bypassed bare ID checks.
- Sampling parameters were evaluated before merging `customParameters` and API gateway `callOverrides`, so a request that turned reasoning on via overrides kept its assistant `temperature` or `topP`.
- Schema-filtering native SDK namespaces (such as `openai`) dropped unknown `providerOptions.extra_body` fields while `bodyParams.extra_body` was still forwarded, and OpenRouter nested `reasoning` competed with top-level effort aliases.
- `ProviderRegistryService` and `ModelService` copied the user's `userDefaultReasoningEffort` onto `model.reasoning.defaultEffort`, which could be mistaken for a server-side default when reasoning is omitted.

## Decision

Keep the OpenAI reasoning sampling policy inside the main process across `src/main/ai/utils/modelParameters.ts` and `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts`:

- Normalize model IDs (`normalizeOpenAIModelId`) and parse dot/hyphen minor versions without confusing dated snapshots (`gpt-5-2025-08-07`), mapping models to `'always-omit'` (o-series, GPT-5.0, GPT-6+, and GPT-5.1+ SKUs whose `selectableEfforts` excludes `'none'`, plus Codex/Pro fallbacks), `'omit-when-active'` (GPT-5.1+ SKUs supporting `'none'`), or `'none'` (image SKUs, non-reasoning chat SKUs, `gpt-oss`, GPT-4*, and non-OpenAI models).
- Read intrinsic server defaults via `getCatalogDefaultReasoningEffort` (preferring `control.default` and ignoring `reasoning.defaultEffort` when `userDefaultReasoningEffort` is set) so `'omit-when-active'` models omit sampling on `omit` only when the catalog default is active (`!== 'none'`).
- Resolve `effectiveReasoning` inside `buildAgentOptions` after merging `callOverrides.providerOptions`, inspecting `providerOptions[providerOptionsKey]` before `bodyParams`, skipping `providerOptions[key].extra_body` for schema-filtering native SDKs (`openai`, `anthropic`, `google`, `vertex`, `xai`, `bedrock`), prioritizing OpenRouter's nested `reasoning` ahead of unrecognized flat effort keys, and falling through blank `reasoningEffort` strings to `reasoning_effort`.
- Evaluate `getTemperature`, `getTopP`, and `stripUnsupportedModelParams(params, invocationModel, provider, effectiveReasoning)` against the endpoint-projected `invocationModel` and post-override `effectiveReasoning`, keeping `provider` as the 3rd argument and `reasoning` as the 4th.

## Alternatives considered

- Strip sampling unconditionally in `patches/@ai-sdk__openai@3.0.150.patch`: rejected because third-party reasoning models routed through Responses can accept sampling parameters.
- Place the OpenAI reasoning sampling helpers in `src/shared/`: rejected because no renderer code consumes them and keeping them in `src/main/` avoids widening the blast radius.
- Disable sampling for every reasoning model: rejected because non-OpenAI reasoning models (such as `qwen3-max`, `deepseek-v3.2`, and `doubao-seed-*`) and GPT-5.1+ requests with reasoning set to `'none'` accept sampling parameters.
- Check `bodyParams` before `providerOptions`: rejected because SDK-serialized `providerOptions` override `bodyParams` in `createCustomParamsFetch`.

## Consequences

OpenAI reasoning requests stop sending conflicting `temperature` and `top_p` across UI chat, custom parameters, and API gateway overrides, including namespaced and route-suffixed relay IDs. Non-OpenAI reasoning models and GPT-5.1+ requests with reasoning off or omitted keep their sampling parameters. No database schema, preference key, IPC format, patch, or shared module change is required.

## Verification

- Regression — `pnpm test:main src/main/ai/utils/__tests__/modelParameters.test.ts` (211 tests passed): verifies ID normalization, dated-snapshot handling, always-omit vs omit-when-active vs non-OpenAI policies, catalog default detection ignoring `userDefaultReasoningEffort`, and Gemini 3 `topK` stripping alongside OpenAI rules.
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` (412 tests passed): verifies post-override `effectiveReasoning` precedence across `providerOptions`, `bodyParams`, `extra_body`, OpenRouter nested `reasoning`, blank `reasoningEffort`, endpoint-projected `invocationModel`, and custom opt-out stripping on Responses and Chat Completions.
- Regression — `pnpm test:main src/main/ai/provider/__tests__/openaiResponsesSamplingParamsPatch.test.ts src/main/ai/provider/__tests__/reasoningModelTransform.test.ts src/main/features/apiGateway/adapters/__tests__/providerOptionsMapper.test.ts src/main/services/translate/__tests__/translateService.test.ts` (125 tests passed; 748 total across all 6 suites): confirms untouched patch behavior, reasoning transform, gateway mapping, and translate caller compatibility.
- Regression — `pnpm exec oxlint --deny-warnings` on all 4 modified TS files, `pnpm typecheck:node`, and `pnpm docs:check`: confirms zero lint warnings, type safety, and compliance with all documentation governance gates.

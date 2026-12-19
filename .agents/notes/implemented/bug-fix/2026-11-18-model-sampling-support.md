# Agent Note: Apply model parameter support after request overrides

Status: implemented

English | [中文](2026-11-18-model-sampling-support.zh.md)

## Problem

Missing catalog restrictions let compatible adapters send unsupported parameters. Kimi K3 restrictions exist only on selected provider offers, MiniMax M3 models advertise configurable sampling that the official API ignores, and Gemini penalty overrides can produce HTTP 400. GLM's official API requires top-p of at least 0.01, but runtime support types omit the catalog's nested range. OpenAI reasoning models routed under namespaced or route-suffixed IDs (such as `openai/gpt-5.5` and `openai/gpt-5.6-luna`) also bypass `@ai-sdk/openai`'s bare-ID allowlist, and per-request overrides can activate reasoning after initial resolution, causing `temperature` or `top_p` to be sent alongside active or always-on reasoning.

## Decision

Creator declarations own model-wide restrictions for Kimi K3 and MiniMax M3/M3.1 Flash. Official GLM 5-series ranges belong to the ZhiPu and Z.AI provider offers because other hosts can implement different bounds. GPT 5.6 Luna omits top-p based on the reported rejection. Retired models receive no new declarations.

Runtime support preserves catalog and persisted `range` values; legacy flat bounds remain accepted. Missing bounds stay unspecified. The final request filter clamps finite temperature/top-p values to declared ranges and removes unsupported frequency/presence penalties in camelCase and snake_case across standard parameters, provider namespaces, and body passthrough. Gemini 3/4 penalties are omitted even for models without registry metadata. Other request fields and nested application data retain their values.

`buildAgentOptions` resolves the post-override effective reasoning mode from `providerOptions` and `bodyParams` before evaluating sampling gates and final sanitization. `getTemperature`, `getTopP`, and `stripUnsupportedModelParams` omit `temperature`, `topP`, and `top_p` for OpenAI reasoning models across bare, namespaced, and route-suffixed IDs: always for o-series, GPT-5.0, GPT-6+, and GPT-5.1+ SKUs whose declared efforts exclude `'none'`, and whenever reasoning is active (or omitted on a SKU declaring an active `defaultEffort`) for GPT-5.1+ SKUs supporting `'none'`. Non-OpenAI reasoning models and GPT-5.x image and non-reasoning chat SKUs keep their sampling parameters.

## Alternatives considered

- Rely on each SDK: compatible adapters do not share native SDK filtering, and body overrides can bypass it.
- Strip sampling whenever `forceReasoning` is set or widen `@ai-sdk/openai`'s allowlist: third-party reasoning models on Responses rely on keeping sampling parameters, and compatible/non-OpenAI adapters bypass `@ai-sdk/openai`.
- Disable sampling for every reasoning model: some active models support sampling, sometimes only in selected thinking modes.
- Put GLM bounds in the base model: hosted deployments can differ from the official API.
- Reject out-of-range settings: clamp at the existing final sanitation boundary so persisted settings remain usable.

## Consequences

Model-specific compatibility is declared in catalog sources and enforced after overrides. OpenAI reasoning sampling restrictions apply uniformly across UI chat, custom parameters, and API gateway overrides without affecting third-party reasoning models. No database migration or settings rewrite is required. Accepted-but-ignored parameters are not described as provider errors. Official references: [Kimi K3](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart), [MiniMax](https://platform.minimax.io/docs/api-reference/text-chat-anthropic), [Gemini](https://firebase.google.com/docs/ai-logic/model-parameters?platform=flutter), [GLM](https://docs.z.ai/api-reference/llm/chat-completion).

## Verification

- Regression — Existing focused registry, model-service, request-builder, shared-model, and parameter-filter suites pass, including focused tests for OpenAI reasoning sampling omission, post-override reasoning resolution, and third-party sampling preservation. Real provider requests are not performed.

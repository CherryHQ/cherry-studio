# @cherrystudio/ai-sdk-provider

## Unreleased

### Patch Changes

- Include a package-local MIT license file.

## 0.1.18

### Patch Changes

- [#29736](https://github.com/CherryHQ/cherry-studio/pull/29736) [`73f78c7`](https://github.com/CherryHQ/cherry-studio/commit/73f78c7fe9559a229005028aeb5a81ce5bcb64f1) Thanks [@DeJeune](https://github.com/DeJeune)! - Match relay-namespaced OpenAI reasoning model IDs (such as `external/gpt-5.6-luna` and `openai:gpt-6.1-sol`) while preserving colon tag suffixes when converting `max_tokens` to `max_completion_tokens`.

## 0.1.17

### Patch Changes

- [#29802](https://github.com/CherryHQ/cherry-studio/pull/29802) [`68383b6`](https://github.com/CherryHQ/cherry-studio/commit/68383b660b17d50d585453df53f732c78f218362) Thanks [@DeJeune](https://github.com/DeJeune)! - Align `@ai-sdk/*` provider dependencies to `ai-v6` (`@ai-sdk/provider@3.0.19` and `@ai-sdk/provider-utils@4.0.69`) to support cross-provider streaming `tool_calls` compatibility.

## 0.1.16

### Patch Changes

- [#27171](https://github.com/CherryHQ/cherry-studio/pull/27171) [`d0ed2b2`](https://github.com/CherryHQ/cherry-studio/commit/d0ed2b2418f02e1d570ca23458a204e9e2591de8) Thanks [@VIOLETee0](https://github.com/VIOLETee0)! - Generate unique Gemini parallel `toolCallId` values in `createCherryIn` instead of using a same-millisecond `Date.now()` fallback.

- [#24571](https://github.com/CherryHQ/cherry-studio/pull/24571) [`1fa4611`](https://github.com/CherryHQ/cherry-studio/commit/1fa4611dbb5ad63a71de45b3086f9963d8ec29a0) Thanks [@kangfenmao](https://github.com/kangfenmao)! - Keep exact paid and free provider offers separate and refresh the verified Qwen4 Max and Nemotron 3.5 Lightning catalog entries.
  
  Add verified CherryIN prices, model endpoints, and limits, including exact free routes and per-image billing.
  
  Use the published CherryIN fixed and context-tier prices for their exact routes. Preserve image usage metadata per provider call and include Gemini tool prompt tokens in the input count. Route Gemini chat and image generation with their exact CherryIN IDs.

## 0.1.15

### Patch Changes

- [#26944](https://github.com/CherryHQ/cherry-studio/pull/26944) [`f2f3188`](https://github.com/CherryHQ/cherry-studio/commit/f2f3188b0227311fa7d748f89d2bd05501ee7de6) Thanks [@DeJeune](https://github.com/DeJeune)! - Support Nano Banana 3 image options on CherryIN Gemini image models: 8K resolution, transparent or opaque backgrounds, upscale and SVG layering tasks.

## 0.1.14

### Patch Changes

- [#26701](https://github.com/CherryHQ/cherry-studio/pull/26701) [`7b8ddea`](https://github.com/CherryHQ/cherry-studio/commit/7b8ddea46be0ae4a2ab5a7b2f6e2731e1fe18b9f) Thanks [@kangfenmao](https://github.com/kangfenmao)! - Route Gemini Nano Banana image requests through `generateContent` and preserve the full model ID when CherryIN uses its default chat endpoint.

## 0.1.13

### Patch Changes

- [#25726](https://github.com/CherryHQ/cherry-studio/pull/25726) [`740b341`](https://github.com/CherryHQ/cherry-studio/commit/740b341497b48fc0ce400ea812cbd7fad3ba1550) Thanks [@DeJeune](https://github.com/DeJeune)! - Recognize OpenAI-prefixed reasoning model aliases when serializing Chat Completions output limits on compatible gateways.

## 0.1.12

### Patch Changes

- [#24234](https://github.com/CherryHQ/cherry-studio/pull/24234) [`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658) Thanks [@DeJeune](https://github.com/DeJeune)! - Standardize public libraries on MIT and include package-local license files.

## 0.1.11

### Patch Changes

- [#23678](https://github.com/CherryHQ/cherry-studio/pull/23678) [`b027c45`](https://github.com/CherryHQ/cherry-studio/commit/b027c45369c18d6775b907ea8100c3868a652e73) Thanks [@ousugo](https://github.com/ousugo)! - Require the AI SDK 6-compatible OpenAI adapter with GPT Image 2.6 complexity and animated GIF generation options.

## 0.1.10

### Patch Changes

- [#23382](https://github.com/CherryHQ/cherry-studio/pull/23382) [`1ad6b7f`](https://github.com/CherryHQ/cherry-studio/commit/1ad6b7f56a8735111641a05005f234b44d8bfcae) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Omit the unsupported `strict` tool field on CherryIN's Anthropic endpoint, whose Bedrock-backed upstream rejects it as an extra input.

## 0.1.9

### Patch Changes

- [#22001](https://github.com/CherryHQ/cherry-studio/pull/22001) [`9fb431d`](https://github.com/CherryHQ/cherry-studio/commit/9fb431de1807b6182b7b6bced728eb634444aa03) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Fix CherryIN Anthropic requests by omitting unsupported tool input examples in both generation and streaming calls while preserving the caller's tools and other endpoints.

## 0.1.8

### Patch Changes

- [#21625](https://github.com/CherryHQ/cherry-studio/pull/21625) [`7a7a424`](https://github.com/CherryHQ/cherry-studio/commit/7a7a4247185a8187e54bb09b77f407bd0c04981c) Thanks [@DeJeune](https://github.com/DeJeune)! - Support Gemini 4 Argon with the updated Google adapter and model catalog. Export context usage helpers that exclude repeated continuation prompts from context occupancy while preserving billed token counts, and allow catalog generation to refresh selected models.

## 0.1.7

### Patch Changes

- [#14988](https://github.com/CherryHQ/cherry-studio/pull/14988) [`11604e0`](https://github.com/CherryHQ/cherry-studio/commit/11604e09cc864246aef8adfecf86a7648c1444b7) Thanks [@LWWZH](https://github.com/LWWZH)! - Add 'embedding' endpoint type to CherryInProviderSettings for embedding model support in NEWAPI configuration.

- [#19364](https://github.com/CherryHQ/cherry-studio/pull/19364) [`18c287b`](https://github.com/CherryHQ/cherry-studio/commit/18c287b020ff95cc2a12fc389ea4748957fbaf49) Thanks [@tommyzhang100504](https://github.com/tommyzhang100504)! - Upgrade `@ai-sdk/google` 3.0.64 → 3.0.113 (with `@ai-sdk/google-vertex` 4.0.112 → 4.0.188), picking up upstream's conditional `includeServerSideToolInvocations` for Gemini 3 built-in-tool + function-calling requests. Converge `@ai-sdk/openai-compatible` consumers on 2.0.72 and align the `@ai-sdk/provider-utils` / `@ai-sdk/provider` overrides so every provider resolves a single SDK instance.

- [#17309](https://github.com/CherryHQ/cherry-studio/pull/17309) [`84bf496`](https://github.com/CherryHQ/cherry-studio/commit/84bf496ff3beb0903440e78528a62c98deb197ab) Thanks [@DeJeune](https://github.com/DeJeune)! - Bump `@ai-sdk/openai-compatible` from 2.0.37 to 2.0.62 (latest within the `@ai-sdk/provider@3` / `provider-utils@4` generation the rest of the suite is on). The local patch (chat image support + Jina embedding `usage` leniency for responses missing `prompt_tokens`) re-applies cleanly.

- [#14578](https://github.com/CherryHQ/cherry-studio/pull/14578) [`26d877e`](https://github.com/CherryHQ/cherry-studio/commit/26d877e0fadc38a08da5ae888f4c9661038556c5) Thanks [@DeJeune](https://github.com/DeJeune)! - Fix CherryIN image-edit requests failing with `invalid character '-' in numeric literal`.

  The JSON headers getter hard-coded `Content-Type: application/json`, which leaked into `OpenAICompatibleImageModel`'s `/images/edits` call. That path uses `postFormDataToApi` and relies on `fetch` to auto-set `multipart/form-data; boundary=...`; forcing JSON made the server try to parse the multipart body as JSON and choke on the leading `--boundary`. Removed the explicit `Content-Type` — `postJsonToApi` still defaults it for JSON endpoints.

- [#18768](https://github.com/CherryHQ/cherry-studio/pull/18768) [`0dc91d6`](https://github.com/CherryHQ/cherry-studio/commit/0dc91d6e7290f589da38465c8219204773422e40) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Fix OpenAI reasoning models (o1, o3, o4-mini, GPT-5) rejecting max_tokens in favor of max_completion_tokens

- [#20056](https://github.com/CherryHQ/cherry-studio/pull/20056) [`8708944`](https://github.com/CherryHQ/cherry-studio/commit/8708944f74b4ed10083b1b603af1fbcc1a8e25f8) Thanks [@SiinXu](https://github.com/SiinXu)! - Support GPT-6 Astra in OpenAI and ChatGPT OAuth (OpenAI Codex), including Ultra reasoning and OpenAI request parameter compatibility.

- [#14488](https://github.com/CherryHQ/cherry-studio/pull/14488) [`c0b3c88`](https://github.com/CherryHQ/cherry-studio/commit/c0b3c880e3b3846cf457648f3ed826b5e0f4e508) Thanks [@DeJeune](https://github.com/DeJeune)! - Support OpenAI `gpt-image-2`:

  - Bump `@ai-sdk/openai` peer/dependency range to `^3.0.53` and refresh all other first-party `@ai-sdk/*` packages to their current `latest` (anthropic `^3.0.71`, azure `^3.0.54`, amazon-bedrock `^4.0.96`, cerebras `^2.0.45`, cohere `^3.0.30`, gateway `^3.0.104`, google `^3.0.64`, google-vertex `^4.0.112`, groq `^3.0.35`, huggingface `^1.0.43`, mistral `^3.0.30`, perplexity `^3.0.29`, togetherai `^2.0.45`, xai `^3.0.83`). Re-port `@ai-sdk/google` patch (`getModelPath`) to 3.0.64; keep `@ai-sdk/openai-compatible` on its currently-patched version. Narrow `getAnthropicReasoningParams` return so the new `xhigh` effort from `@ai-sdk/anthropic@3.0.71` does not leak into `AgentSessionContext.effort`.
  - Pin `@ai-sdk/provider-utils` to `4.0.23` via `pnpm.overrides` so the rest of the `@ai-sdk/*` tree resolves a single provider-utils, avoiding a TS2742 portability error in `coreExtensions`' declaration emit.
  - Patch `@ai-sdk/openai@3.0.53` to add `gpt-image-2` to `modelMaxImagesPerCall` and `defaultResponseFormatPrefixes`, mirroring vercel/ai#14680 / #14682 (backport to `release-v6.0`). Without the patch the provider sends `response_format: 'b64_json'` to `gpt-image-2`, which OpenAI rejects with `400 Unknown parameter: 'response_format'`. Drop the patch once `@ai-sdk/openai@3.0.54+` publishes.
  - Widen `ToolFactoryPatch.tools` from `ToolSet` to `Record<string, any>`. The tightened `Tool<INPUT, OUTPUT>` generics in `@ai-sdk/openai@3.0.53` (e.g. `webSearch` / `webSearchPreview`) no longer collapse to the `ToolSet` union. Runtime is a shallow copy into `params.tools`, so the shape is equivalent.

- [#14578](https://github.com/CherryHQ/cherry-studio/pull/14578) [`26d877e`](https://github.com/CherryHQ/cherry-studio/commit/26d877e0fadc38a08da5ae888f4c9661038556c5) Thanks [@DeJeune](https://github.com/DeJeune)! - Fix `Unknown parameter: 'response_format'` when generating images with `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1`, `gpt-image-1-mini`, or `chatgpt-image-*` through any provider that routes the image model via `OpenAICompatibleImageModel` (e.g. `openai-compatible` typed providers and the AiHubMix / NewAPI / CherryIN gateways in this repo).

  `OpenAICompatibleImageModel.doGenerate` unconditionally added `response_format: "b64_json"` to `/images/generations` bodies. The previous `@ai-sdk/openai@3.0.53` patch only covered `OpenAIImageModel` (direct OpenAI + Azure via `@ai-sdk/azure`), so users on the compatible route (AiHubMix, NewAPI, CherryIN, generic openai-compatible) kept hitting this 400 on newer gpt-image models. Extended `patches/@ai-sdk__openai-compatible@2.0.37.patch` with the same `hasDefaultResponseFormat` guard used upstream by `@ai-sdk/openai`. Drop the addition once `@ai-sdk/openai-compatible` ships the equivalent check.

- [#18798](https://github.com/CherryHQ/cherry-studio/pull/18798) [`4523a1a`](https://github.com/CherryHQ/cherry-studio/commit/4523a1a8b8517a270a94acffd555a530cae83476) Thanks [@ActiveSky](https://github.com/ActiveSky)! - Support OpenAI image responses returned as URLs in addition to Base64 data.

- [#20130](https://github.com/CherryHQ/cherry-studio/pull/20130) [`7fc9b06`](https://github.com/CherryHQ/cherry-studio/commit/7fc9b062d7ebdb0fd9fa9504d3bd4b01e2b47cae) Thanks [@DeJeune](https://github.com/DeJeune)! - Stop replaying `function_call` item ids to the OpenAI Responses API.

  - Bump `@ai-sdk/openai` from `3.0.53` to `3.0.109`, which drops `id` from replayed `function_call` input items (upstream fix in `3.0.73`). Cherry always sends `store: false`, so that id names nothing on the server; a relay that synthesizes its own item ids (a UUID rather than `fc_…`) used to poison a topic permanently, because the bad id lived in the persisted history and every later turn replayed it into a `400 invalid_request`. `call_id` alone pairs the call with its `function_call_output`.
  - Rebuild the local `@ai-sdk/openai` patch onto `3.0.109`. Seven hunks carry forward (`forceReasoning` sampling params, image `url` fallback, Ark assistant `type`/`status`, `rawReasoningContent` replay, `response.reasoning_text.delta`, `annotations` leniency); the `gpt-image-2` hunk is dropped now that upstream matches a generic `gpt-image-` prefix.
  - Bump `@ai-sdk/provider-utils` to `4.0.50` via `pnpm.overrides` — `3.0.109` imports `EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL`, which `4.0.48` does not export — and `@ai-sdk/azure` to `3.0.116`, whose pinned `@ai-sdk/openai` is `3.0.109`. Without the azure bump its exact pin resolves to an unpatched `3.0.53` carrying both the bug and none of the local hunks.

- [#14349](https://github.com/CherryHQ/cherry-studio/pull/14349) [`1f86774`](https://github.com/CherryHQ/cherry-studio/commit/1f867749b8b2a3325813b6fac4dbc0d77f93516b) Thanks [@DeJeune](https://github.com/DeJeune)! - Support Claude Opus 4.7:

  - Bump `@ai-sdk/anthropic` peer/dependency range to `^3.0.71`, which adds the `claude-opus-4-7` model id, native `xhigh` reasoning effort, `display` on adaptive thinking, and `taskBudget`.
  - Widen `ToolFactoryPatch.tools` from `ToolSet` to `Record<string, any>`. The tightened `Tool<INPUT, OUTPUT>` generics in `@ai-sdk/anthropic@3.0.71` (e.g. `webSearch_20260209` returns `Tool<{ query: string }, { type: 'web_search_result', ... }[]>`) are no longer assignable to `ToolSet`'s `Tool<any,any>|Tool<any,never>|Tool<never,any>|Tool<never,never>` union-with-`Pick` intersection. Runtime is a shallow copy into `params.tools`, so the shape is equivalent.

- [#15154](https://github.com/CherryHQ/cherry-studio/pull/15154) [`2650859`](https://github.com/CherryHQ/cherry-studio/commit/26508591f86f36dbc8b0f5acf44b838db766390f) Thanks [@kangfenmao](https://github.com/kangfenmao)! - Wire the v2 paintings image-generation path through patched AI SDK image models:

  - Activate the `ai@6.0.143` patch (adds the `experimental_download` option to
    `generateImage`) so HTTP(S) image outputs are classified and downloaded by
    the SDK while data-URL outputs pass through untouched.
  - Extend the `@ai-sdk/openai-compatible` patch to support `url`-field image
    responses and skip the `response_format` parameter for `gpt-image-*` models.
  - Extend the `@ai-sdk/google` patch with model-path / `isGeminiModel` prefix
    handling for Gemini/Imagen image models.

  These are targeted shims for the OpenAI-compatible / Google image gateways used
  by the painting providers; non-image OpenAI-compatible calls are unaffected.

- [#17034](https://github.com/CherryHQ/cherry-studio/pull/17034) [`20e87bd`](https://github.com/CherryHQ/cherry-studio/commit/20e87bdb8c1673f2a65182a1a4324ecdf1c4e92f) Thanks [@DeJeune](https://github.com/DeJeune)! - Add data-driven reasoning profiles and preserve each submitted reasoning selection through chat, API gateway, and agent-session request paths. Update the AI SDK provider dependencies so native reasoning options remain compatible across supported adapters.

## 0.1.6

### Patch Changes

- [#12783](https://github.com/CherryHQ/cherry-studio/pull/12783) [`336176b`](https://github.com/CherryHQ/cherry-studio/commit/336176be086c8294d9aa21da9ce83242af8aa9a8) Thanks [@EurFelux](https://github.com/EurFelux)! - Baseline release for previously unmanaged package changes while introducing changesets-based publishing

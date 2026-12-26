# @cherrystudio/ai-core

## Unreleased

### Patch Changes

- Include a package-local MIT license file and correct the README license link.

## 2.6.10

### Patch Changes

- [#30172](https://github.com/CherryHQ/cherry-studio/pull/30172) [`841e25f`](https://github.com/CherryHQ/cherry-studio/commit/841e25f1bb89b5da395a64e7811fbee7df0639eb) Thanks [@1lck](https://github.com/1lck)! - Keep tool-output truncation from emitting half a surrogate pair.

## 2.6.9

### Patch Changes

- [#29885](https://github.com/CherryHQ/cherry-studio/pull/29885) [`ae61882`](https://github.com/CherryHQ/cherry-studio/commit/ae6188232a0779d53f9be9996f39443ab137f517) Thanks [@1lck](https://github.com/1lck)! - Keep the complete trailing line when context truncation lands exactly on a line boundary.

## 2.6.8

### Patch Changes

- Updated dependencies [[`73f78c7`](https://github.com/CherryHQ/cherry-studio/commit/73f78c7fe9559a229005028aeb5a81ce5bcb64f1)]:
  - @cherrystudio/ai-sdk-provider@0.1.18

## 2.6.7

### Patch Changes

- [#29802](https://github.com/CherryHQ/cherry-studio/pull/29802) [`68383b6`](https://github.com/CherryHQ/cherry-studio/commit/68383b660b17d50d585453df53f732c78f218362) Thanks [@DeJeune](https://github.com/DeJeune)! - Align `@ai-sdk/*` provider dependencies to `ai-v6` (`@ai-sdk/provider@3.0.19` and `@ai-sdk/provider-utils@4.0.69`) to support cross-provider streaming `tool_calls` compatibility.
- Updated dependencies [[`68383b6`](https://github.com/CherryHQ/cherry-studio/commit/68383b660b17d50d585453df53f732c78f218362)]:
  - @cherrystudio/ai-sdk-provider@0.1.17

## 2.6.6

### Patch Changes

- [#27971](https://github.com/CherryHQ/cherry-studio/pull/27971) [`5db1a6b`](https://github.com/CherryHQ/cherry-studio/commit/5db1a6b05bb9ca2e067c2901aaa3eb7765bcf9d3) Thanks [@DeJeune](https://github.com/DeJeune)! - Ask the history summarizer to retain methods the user explicitly required or ruled out for the active task.

## 2.6.5

### Patch Changes

- [#24571](https://github.com/CherryHQ/cherry-studio/pull/24571) [`1fa4611`](https://github.com/CherryHQ/cherry-studio/commit/1fa4611dbb5ad63a71de45b3086f9963d8ec29a0) Thanks [@kangfenmao](https://github.com/kangfenmao)! - Keep exact paid and free provider offers separate and refresh the verified Qwen4 Max and Nemotron 3.5 Lightning catalog entries.
  
  Add verified CherryIN prices, model endpoints, and limits, including exact free routes and per-image billing.
  
  Use the published CherryIN fixed and context-tier prices for their exact routes. Preserve image usage metadata per provider call and include Gemini tool prompt tokens in the input count. Route Gemini chat and image generation with their exact CherryIN IDs.
- Updated dependencies [[`d0ed2b2`](https://github.com/CherryHQ/cherry-studio/commit/d0ed2b2418f02e1d570ca23458a204e9e2591de8), [`1fa4611`](https://github.com/CherryHQ/cherry-studio/commit/1fa4611dbb5ad63a71de45b3086f9963d8ec29a0)]:
  - @cherrystudio/ai-sdk-provider@0.1.16

## 2.6.4

### Patch Changes

- Updated dependencies [[`f2f3188`](https://github.com/CherryHQ/cherry-studio/commit/f2f3188b0227311fa7d748f89d2bd05501ee7de6)]:
  - @cherrystudio/ai-sdk-provider@0.1.15

## 2.6.3

### Patch Changes

- Updated dependencies [[`7b8ddea`](https://github.com/CherryHQ/cherry-studio/commit/7b8ddea46be0ae4a2ab5a7b2f6e2731e1fe18b9f)]:
  - @cherrystudio/ai-sdk-provider@0.1.14

## 2.6.2

### Patch Changes

- [#25803](https://github.com/CherryHQ/cherry-studio/pull/25803) [`b6c2ea8`](https://github.com/CherryHQ/cherry-studio/commit/b6c2ea87ed5c2244e2727c10ead19031492f3c94) Thanks [@LWWZH](https://github.com/LWWZH)! - Fixed Work Chat showing a generic request-failed error when the input exceeds the model's maximum length; it now shows the actionable conversation-too-long guidance.

## 2.6.1

### Patch Changes

- Updated dependencies [[`740b341`](https://github.com/CherryHQ/cherry-studio/commit/740b341497b48fc0ce400ea812cbd7fad3ba1550)]:
  - @cherrystudio/ai-sdk-provider@0.1.13

## 2.6.0

### Minor Changes

- [#25634](https://github.com/CherryHQ/cherry-studio/pull/25634) [`7157ffe`](https://github.com/CherryHQ/cherry-studio/commit/7157ffea44449cdec59ce899c0dbc3546be42eae) Thanks [@DeJeune](https://github.com/DeJeune)! - Allow context middleware to estimate the outgoing history for compression decisions while preserving provider-reported usage.

## 2.5.3

### Patch Changes

- [#25413](https://github.com/CherryHQ/cherry-studio/pull/25413) [`5c2c798`](https://github.com/CherryHQ/cherry-studio/commit/5c2c798395f0c3f87e1efc00d757ea095b20b5b4) Thanks [@DeJeune](https://github.com/DeJeune)! - Update the DeepSeek AI SDK provider to 2.0.79 to support replaying reasoning content in follow-up requests.

## 2.5.2

### Patch Changes

- [#24913](https://github.com/CherryHQ/cherry-studio/pull/24913) [`8692e8f`](https://github.com/CherryHQ/cherry-studio/commit/8692e8f8755b9ad10187453a5e4f689b5dc1d2dc) Thanks [@DeJeune](https://github.com/DeJeune)! - Apply an optional caller model wrapper after provider middleware for single-step streaming and generation requests.

## 2.5.1

### Patch Changes

- [#24830](https://github.com/CherryHQ/cherry-studio/pull/24830) [`01f35cb`](https://github.com/CherryHQ/cherry-studio/commit/01f35cb5716191a81402969c8b59c8c0c8b5d3a3) Thanks [@kovsu](https://github.com/kovsu)! - Recognize llama.cpp's "exceeds the available context size" error as a context overflow.

## 2.5.0

### Minor Changes

- [#24410](https://github.com/CherryHQ/cherry-studio/pull/24410) [`1885c63`](https://github.com/CherryHQ/cherry-studio/commit/1885c63d7bdf66dd6d6f535dbcb32ee5661a6e7f) Thanks [@DeJeune](https://github.com/DeJeune)! - Export a shared matcher for provider context-overflow messages.

## 2.4.9

### Patch Changes

- [#24234](https://github.com/CherryHQ/cherry-studio/pull/24234) [`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658) Thanks [@DeJeune](https://github.com/DeJeune)! - Standardize public libraries on MIT and include package-local license files.
- Updated dependencies [[`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658)]:
  - @cherrystudio/ai-sdk-provider@0.1.12

## 2.4.8

### Patch Changes

- [#23678](https://github.com/CherryHQ/cherry-studio/pull/23678) [`b027c45`](https://github.com/CherryHQ/cherry-studio/commit/b027c45369c18d6775b907ea8100c3868a652e73) Thanks [@ousugo](https://github.com/ousugo)! - Require the AI SDK 6-compatible OpenAI adapter with GPT Image 2.6 complexity and animated GIF generation options.
- Updated dependencies [[`b027c45`](https://github.com/CherryHQ/cherry-studio/commit/b027c45369c18d6775b907ea8100c3868a652e73)]:
  - @cherrystudio/ai-sdk-provider@0.1.11

## 2.4.7

### Patch Changes

- [#23893](https://github.com/CherryHQ/cherry-studio/pull/23893) [`02f8389`](https://github.com/CherryHQ/cherry-studio/commit/02f8389bd4f94602a5d701dd8eacf9809b160d49) Thanks [@kovsu](https://github.com/kovsu)! - Drop the unused `@ai-sdk/provider-utils` runtime dependency.

## 2.4.6

### Patch Changes

- [#23793](https://github.com/CherryHQ/cherry-studio/pull/23793) [`354ca0c`](https://github.com/CherryHQ/cherry-studio/commit/354ca0cb88fb0e8ed34d64b28568abc7fb73e4ce) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Assign the resolved model to `context.model` in the non-streaming text and image paths, so plugins observe the same resolved model there as they do in the streaming path.

## 2.4.5

### Patch Changes

- [#23471](https://github.com/CherryHQ/cherry-studio/pull/23471) [`e19a772`](https://github.com/CherryHQ/cherry-studio/commit/e19a772a0620902507fd844f163b122c93512a48) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Discover OpenRouter reranking models and rerank through the OpenRouter provider: the model list now reads the rerank catalog (`?output_modalities=rerank`) and marks those models as rerank-capable, and the OpenRouter extension now provides a reranking model so the connection check reaches `POST /api/v1/rerank` instead of failing with `No such rerankingModel`.

## 2.4.4

### Patch Changes

- Updated dependencies [[`1ad6b7f`](https://github.com/CherryHQ/cherry-studio/commit/1ad6b7f56a8735111641a05005f234b44d8bfcae)]:
  - @cherrystudio/ai-sdk-provider@0.1.10

## 2.4.3

### Patch Changes

- [#23014](https://github.com/CherryHQ/cherry-studio/pull/23014) [`da43afa`](https://github.com/CherryHQ/cherry-studio/commit/da43afa57cd2456838c3692bbccc85b69ab85812) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Fix the Azure OpenAI chat-mode extension crashing on native web search: the `customProvider` wrapper returned by `AzureExtension.create` now carries the SDK provider's `tools`, so `toolFactories.webSearch` no longer dereferences `provider.tools.webSearchPreview` on `undefined`.

## 2.4.2

### Patch Changes

- Updated dependencies [[`9fb431d`](https://github.com/CherryHQ/cherry-studio/commit/9fb431de1807b6182b7b6bced728eb634444aa03)]:
  - @cherrystudio/ai-sdk-provider@0.1.9

## 2.4.1

### Patch Changes

- [#20281](https://github.com/CherryHQ/cherry-studio/pull/20281) [`efa7600`](https://github.com/CherryHQ/cherry-studio/commit/efa760045a932ba7c709112839d7036977d5d227) Thanks [@Dante-dan](https://github.com/Dante-dan)! - Restore tool result names from their originating tool calls when rebuilding saved conversation history.

## 2.4.0

### Minor Changes

- [#20746](https://github.com/CherryHQ/cherry-studio/pull/20746) [`0b625df`](https://github.com/CherryHQ/cherry-studio/commit/0b625dfe8c5a28e6ea75701f110003b3692f206d) Thanks [@AtomsH4](https://github.com/AtomsH4)! - Add one-shot speech generation and transcription operations for resolved V3 models, with explicit cancellation, no implicit provider resolution or retries, WAV speech output, and result metadata limited to audio or transcripts.

## 2.3.0

### Minor Changes

- [#21625](https://github.com/CherryHQ/cherry-studio/pull/21625) [`7a7a424`](https://github.com/CherryHQ/cherry-studio/commit/7a7a4247185a8187e54bb09b77f407bd0c04981c) Thanks [@DeJeune](https://github.com/DeJeune)! - Support Gemini 4 Argon with the updated Google adapter and model catalog. Export context usage helpers that exclude repeated continuation prompts from context occupancy while preserving billed token counts, and allow catalog generation to refresh selected models.

### Patch Changes

- Updated dependencies [[`7a7a424`](https://github.com/CherryHQ/cherry-studio/commit/7a7a4247185a8187e54bb09b77f407bd0c04981c)]:
  - @cherrystudio/ai-sdk-provider@0.1.8

## 2.2.0

### Minor Changes

- [#21498](https://github.com/CherryHQ/cherry-studio/pull/21498) [`59e7814`](https://github.com/CherryHQ/cherry-studio/commit/59e7814354c96c24aa29ce01de4f624f491d4e95) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Add an optional `onProviderCallStart` callback to capture request-specific context before each image, embedding, or reranking provider invocation, including SDK retries and batches. Preserve unobserved reranking models and isolate observation failures from successful AI results.

## 2.1.1

### Patch Changes

- [#17610](https://github.com/CherryHQ/cherry-studio/pull/17610) [`98863dd`](https://github.com/CherryHQ/cherry-studio/commit/98863dd545a2b732d1717b638c007e4cf4a5c13d) Thanks [@DeJeune](https://github.com/DeJeune)! - Align the Zod dependency with the MCP TypeScript SDK v2 runtime requirements.

## 2.1.0

### Minor Changes

- [#15988](https://github.com/CherryHQ/cherry-studio/pull/15988) [`d635b5f`](https://github.com/CherryHQ/cherry-studio/commit/d635b5fb9feb644343b18d716db79f1e9dc6dd53) Thanks [@MyPrototypeWhat](https://github.com/MyPrototypeWhat)! - Vendor the consumed slice of `@context-chef/*` (MIT, same author) as a new platform-neutral `core/context` module, and drop the external dependency. Public surface: `createContextMiddleware` (tool-result truncation via a pluggable `VFSStorageAdapter`, mechanical compaction, budget guard with `onBeforeCompress`), `compactModelMessages` / `summarizeModelMessages` (durable + in-loop LLM compaction primitives), and `ContextPrompts` (truncation-marker / summary-wrapper contracts). Trimmed relative to upstream: no in-flight LLM compress, skills, dynamic state, placeholder clearing, custom tokenizers, or VFS read-back/cleanup — storage lifecycle stays host-owned. The node-only `FileSystemAdapter` moved to the main process (`VfsBlobService`).

- [#16057](https://github.com/CherryHQ/cherry-studio/pull/16057) [`12498d6`](https://github.com/CherryHQ/cherry-studio/commit/12498d68ecb4fb261670843ca7a8e4e64a37526a) Thanks [@DeJeune](https://github.com/DeJeune)! - Add a `wrapModel` hook on `createAgent` (`CreateAgentOptions.wrapModel`) so callers can wrap the fully-resolved language model (after middleware) as the outermost layer — used for retry/fallback. Also exports a `resolveLanguageModel(providerId, providerSettings, modelId, plugins?)` helper to instantiate a language model for any provider through the standard plugin pipeline; the optional `plugins` argument applies their `configureContext` middleware to the resolved model (used to give a retry fallback its own feature middleware).

### Patch Changes

- [#14988](https://github.com/CherryHQ/cherry-studio/pull/14988) [`11604e0`](https://github.com/CherryHQ/cherry-studio/commit/11604e09cc864246aef8adfecf86a7648c1444b7) Thanks [@LWWZH](https://github.com/LWWZH)! - Add 'embedding' endpoint type to CherryInProviderSettings for embedding model support in NEWAPI configuration.

- [#15830](https://github.com/CherryHQ/cherry-studio/pull/15830) [`cdeaf05`](https://github.com/CherryHQ/cherry-studio/commit/cdeaf05af086f630d40b0e88f2c0c3e910a5f825) Thanks [@xianzuyang9-blip](https://github.com/xianzuyang9-blip)! - Align published package entrypoints with the files emitted by the tsdown build.

- [#16207](https://github.com/CherryHQ/cherry-studio/pull/16207) [`16ebe24`](https://github.com/CherryHQ/cherry-studio/commit/16ebe2443c5486d88d5b5a3b6314efb0f95141e0) Thanks [@DeJeune](https://github.com/DeJeune)! - Forward the caller-injected `fetch` in the `azure-anthropic` provider variant. The variant rebuilds the Anthropic provider via `createAnthropic(...)` from a curated subset of settings and previously dropped `fetch`, so a custom fetch (e.g. a proxy-aware implementation) injected at the provider-config layer was silently lost for Azure Claude requests. This restores proxy support for third-party APIs behind a proxy/VPN (e.g. yunwu.ai) when routed through the Azure Anthropic path — fixes #18633.

- [#15988](https://github.com/CherryHQ/cherry-studio/pull/15988) [`d635b5f`](https://github.com/CherryHQ/cherry-studio/commit/d635b5fb9feb644343b18d716db79f1e9dc6dd53) Thanks [@MyPrototypeWhat](https://github.com/MyPrototypeWhat)! - Budget the compaction request itself, and stop masking an empty summary.

  Compaction protects the context window, but the summarize call is a window-bound request too — and it was neither budgeted on input nor sized on output:

  - `createCompressionAdapter` hardcoded `maxOutputTokens: 2048`. The compaction prompt asks for an `<analysis>` scratchpad _and_ a `<summary>` block, and on a reasoning model the thinking tokens are billed against that same budget and emitted before any text. Measured against `deepseek-v4-flash`, one compression needed 2233 output tokens, so the budget ran out mid-thinking and the model returned no text. The budget is now derived from the compression model's window via `resolveCompressionOutputTokens()` (25% of the window, clamped to 4096–16384) and overridable per call with `maxOutputTokens`.
  - An empty model output was replaced with a `'[Compression produced no output]'` placeholder. Both callers already fail open on an empty summary (`compactHistory` keeps the history; hosts serve the un-compacted view), but the placeholder made the summary look non-empty, so those guards never fired and the folded turns were dropped behind the placeholder. The adapter now returns the model's output verbatim, empty included.
  - `summarizeHistory` gains `maxInputTokens`: tool results are stubbed progressively until the estimated input fits, and if stubbing everything still isn't enough the slice is clamped (keeping the first message — often the accumulated prior summary — plus the most recent turns) with an in-band note about what was omitted.

- [#14032](https://github.com/CherryHQ/cherry-studio/pull/14032) [`fe502e8`](https://github.com/CherryHQ/cherry-studio/commit/fe502e850486f143130d43c7efd227f6ecc591de) Thanks [@DeJeune](https://github.com/DeJeune)! - Add `createAgent` factory and `PluginEngine.resolveModel` for ToolLoopAgent with plugin pipeline support

- [#17612](https://github.com/CherryHQ/cherry-studio/pull/17612) [`3128391`](https://github.com/CherryHQ/cherry-studio/commit/31283910da1ad9351cd115df06a8c96da1919418) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve custom request parameter names when provider schemas filter serialized request bodies.

- [#16528](https://github.com/CherryHQ/cherry-studio/pull/16528) [`6119445`](https://github.com/CherryHQ/cherry-studio/commit/611944599f5567fe1a909ee8407d1fcd4e5cda78) Thanks [@DeJeune](https://github.com/DeJeune)! - Replace the misdeclared `biome@^0.3.3` devDependency — an unrelated legacy BDD test framework that dragged `lodash` 3.x/4.x (via `inquirer`/`request-promise`) into the dependency tree — with the intended `@biomejs/biome` CLI that the package's `format` scripts actually invoke.

- [#19364](https://github.com/CherryHQ/cherry-studio/pull/19364) [`18c287b`](https://github.com/CherryHQ/cherry-studio/commit/18c287b020ff95cc2a12fc389ea4748957fbaf49) Thanks [@tommyzhang100504](https://github.com/tommyzhang100504)! - Upgrade `@ai-sdk/google` 3.0.64 → 3.0.113 (with `@ai-sdk/google-vertex` 4.0.112 → 4.0.188), picking up upstream's conditional `includeServerSideToolInvocations` for Gemini 3 built-in-tool + function-calling requests. Converge `@ai-sdk/openai-compatible` consumers on 2.0.72 and align the `@ai-sdk/provider-utils` / `@ai-sdk/provider` overrides so every provider resolves a single SDK instance.

- [#15988](https://github.com/CherryHQ/cherry-studio/pull/15988) [`d635b5f`](https://github.com/CherryHQ/cherry-studio/commit/d635b5fb9feb644343b18d716db79f1e9dc6dd53) Thanks [@MyPrototypeWhat](https://github.com/MyPrototypeWhat)! - Expose `RuntimeExecutor.languageModel(modelId)` as public API so callers can resolve a `LanguageModelV3` through the same path the agent uses; the private `resolveModel` now delegates to it (behavior-preserving). Consumed by the app's context-build compression-model resolver.

- [#17686](https://github.com/CherryHQ/cherry-studio/pull/17686) [`60c74d1`](https://github.com/CherryHQ/cherry-studio/commit/60c74d105d946077defeced25e24bed6d61c32ca) Thanks [@vaayne](https://github.com/vaayne)! - Correct the README's built-in plugin list. It still advertised a `toolUse` plugin, which was removed along with the rest of the prompt-based tool-use path; `@cherrystudio/ai-core/built-in/plugins` exports `providerToolPlugin`.

- [#14911](https://github.com/CherryHQ/cherry-studio/pull/14911) [`5706307`](https://github.com/CherryHQ/cherry-studio/commit/5706307451648bd3a169bff04e27bdcd45e98c78) Thanks [@DeJeune](https://github.com/DeJeune)! - Remove the prompt-based tool-use plugin end-to-end. Tool use now relies solely on native provider tool calling, so `promptToolUsePlugin` (with its `StreamEventManager`, `ToolExecutor`, and tag-extraction helpers) and the public exports `ToolUseRequestContext` and `AiRequestMetadata.isPromptToolUse` are gone. Also switch the provider cache from `lru-cache` to `quick-lru`.

- [#20921](https://github.com/CherryHQ/cherry-studio/pull/20921) [`0ff55e7`](https://github.com/CherryHQ/cherry-studio/commit/0ff55e7e0e8b31ab92826f5c3240a36e2787db9e) Thanks [@kovsu](https://github.com/kovsu)! - Scope the executor's internal resolver plugins to each request. `RuntimeExecutor` no longer mutates `PluginEngine.basePlugins` (or the caller's `plugins` array) on every `streamText` / `generateText` / `generateImage` call, so a reused executor's plugin chain stays fixed and an image id resolved after a text call goes through `imageModel` again. Removed `RuntimeExecutor.createResolveModelPlugin()` and `createConfigureContextPlugin()`; use the new `executor.resolveLanguageModel(modelId)` instead (`createAgent` and the package-level `resolveLanguageModel` already do). `PluginEngine.resolveModel` and the three `execute*WithPlugins` methods accept an optional trailing `requestPlugins` argument.

- [#15542](https://github.com/CherryHQ/cherry-studio/pull/15542) [`67554c5`](https://github.com/CherryHQ/cherry-studio/commit/67554c5703e9aa23628a425550d506ee40fdceaa) Thanks [@eeee0717](https://github.com/eeee0717)! - Add rerank runtime support. Exposes a `rerank` runtime helper (plus `RerankParams` / `RerankResult` types and `RuntimeExecutor.rerank`) and an `OpenAICompatibleRerankingModel` provider model (with `createOpenAICompatibleRerankingModel` and its config/settings types) so OpenAI-compatible providers can serve reranking through the standard runtime.

- [#14718](https://github.com/CherryHQ/cherry-studio/pull/14718) [`06f93a0`](https://github.com/CherryHQ/cherry-studio/commit/06f93a0d2f0c4e3de5011f40b81dbcdd48a25864) Thanks [@DeJeune](https://github.com/DeJeune)! - Bump `@ai-sdk/deepseek` from 2.0.29 to 2.0.30 to pick up upstream fix preserving `reasoning_content` for `deepseek-v4` in multi-turn requests. Local patch adding the `reasoning_effort` option re-applies cleanly.

- [#17309](https://github.com/CherryHQ/cherry-studio/pull/17309) [`84bf496`](https://github.com/CherryHQ/cherry-studio/commit/84bf496ff3beb0903440e78528a62c98deb197ab) Thanks [@DeJeune](https://github.com/DeJeune)! - Bump `@ai-sdk/openai-compatible` from 2.0.37 to 2.0.62 (latest within the `@ai-sdk/provider@3` / `provider-utils@4` generation the rest of the suite is on). The local patch (chat image support + Jina embedding `usage` leniency for responses missing `prompt_tokens`) re-applies cleanly.

- [#19236](https://github.com/CherryHQ/cherry-studio/pull/19236) [`6973510`](https://github.com/CherryHQ/cherry-studio/commit/697351019ef5648d4ba68df5d773fdc3e8aeb8cb) Thanks [@EurFelux](https://github.com/EurFelux)! - Upgrade @ai-sdk/deepseek to 2.0.57 so DeepSeek vision models receive image input. The previous version flattened user messages into a plain string and dropped every non-text part, and it is no longer patched locally.

- [#18768](https://github.com/CherryHQ/cherry-studio/pull/18768) [`0dc91d6`](https://github.com/CherryHQ/cherry-studio/commit/0dc91d6e7290f589da38465c8219204773422e40) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Fix OpenAI reasoning models (o1, o3, o4-mini, GPT-5) rejecting max_tokens in favor of max_completion_tokens

- [#14488](https://github.com/CherryHQ/cherry-studio/pull/14488) [`c0b3c88`](https://github.com/CherryHQ/cherry-studio/commit/c0b3c880e3b3846cf457648f3ed826b5e0f4e508) Thanks [@DeJeune](https://github.com/DeJeune)! - Support OpenAI `gpt-image-2`:

  - Bump `@ai-sdk/openai` peer/dependency range to `^3.0.53` and refresh all other first-party `@ai-sdk/*` packages to their current `latest` (anthropic `^3.0.71`, azure `^3.0.54`, amazon-bedrock `^4.0.96`, cerebras `^2.0.45`, cohere `^3.0.30`, gateway `^3.0.104`, google `^3.0.64`, google-vertex `^4.0.112`, groq `^3.0.35`, huggingface `^1.0.43`, mistral `^3.0.30`, perplexity `^3.0.29`, togetherai `^2.0.45`, xai `^3.0.83`). Re-port `@ai-sdk/google` patch (`getModelPath`) to 3.0.64; keep `@ai-sdk/openai-compatible` on its currently-patched version. Narrow `getAnthropicReasoningParams` return so the new `xhigh` effort from `@ai-sdk/anthropic@3.0.71` does not leak into `AgentSessionContext.effort`.
  - Pin `@ai-sdk/provider-utils` to `4.0.23` via `pnpm.overrides` so the rest of the `@ai-sdk/*` tree resolves a single provider-utils, avoiding a TS2742 portability error in `coreExtensions`' declaration emit.
  - Patch `@ai-sdk/openai@3.0.53` to add `gpt-image-2` to `modelMaxImagesPerCall` and `defaultResponseFormatPrefixes`, mirroring vercel/ai#14680 / #14682 (backport to `release-v6.0`). Without the patch the provider sends `response_format: 'b64_json'` to `gpt-image-2`, which OpenAI rejects with `400 Unknown parameter: 'response_format'`. Drop the patch once `@ai-sdk/openai@3.0.54+` publishes.
  - Widen `ToolFactoryPatch.tools` from `ToolSet` to `Record<string, any>`. The tightened `Tool<INPUT, OUTPUT>` generics in `@ai-sdk/openai@3.0.53` (e.g. `webSearch` / `webSearchPreview`) no longer collapse to the `ToolSet` union. Runtime is a shallow copy into `params.tools`, so the shape is equivalent.

- [#18472](https://github.com/CherryHQ/cherry-studio/pull/18472) [`94a0cf9`](https://github.com/CherryHQ/cherry-studio/commit/94a0cf937d8b0a59b1fad3f1beb68d42d0ed9d39) Thanks [@DeJeune](https://github.com/DeJeune)! - Load provider SDK implementations when their provider is created, and defer OpenAI-compatible reranking setup until the first rerank request.

- [#15992](https://github.com/CherryHQ/cherry-studio/pull/15992) [`2ea3159`](https://github.com/CherryHQ/cherry-studio/commit/2ea315919dd08b202f06be874c575e824b87e68b) Thanks [@DeJeune](https://github.com/DeJeune)! - Add optional per-provider-call observation hooks for image, embedding, and rerank runtimes, including invocation identity, usage when available, and completion metrics for per-invocation usage and performance projections.

- [#14578](https://github.com/CherryHQ/cherry-studio/pull/14578) [`26d877e`](https://github.com/CherryHQ/cherry-studio/commit/26d877e0fadc38a08da5ae888f4c9661038556c5) Thanks [@DeJeune](https://github.com/DeJeune)! - Fix `Unknown parameter: 'response_format'` when generating images with `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1`, `gpt-image-1-mini`, or `chatgpt-image-*` through any provider that routes the image model via `OpenAICompatibleImageModel` (e.g. `openai-compatible` typed providers and the AiHubMix / NewAPI / CherryIN gateways in this repo).

  `OpenAICompatibleImageModel.doGenerate` unconditionally added `response_format: "b64_json"` to `/images/generations` bodies. The previous `@ai-sdk/openai@3.0.53` patch only covered `OpenAIImageModel` (direct OpenAI + Azure via `@ai-sdk/azure`), so users on the compatible route (AiHubMix, NewAPI, CherryIN, generic openai-compatible) kept hitting this 400 on newer gpt-image models. Extended `patches/@ai-sdk__openai-compatible@2.0.37.patch` with the same `hasDefaultResponseFormat` guard used upstream by `@ai-sdk/openai`. Drop the addition once `@ai-sdk/openai-compatible` ships the equivalent check.

- [#18798](https://github.com/CherryHQ/cherry-studio/pull/18798) [`4523a1a`](https://github.com/CherryHQ/cherry-studio/commit/4523a1a8b8517a270a94acffd555a530cae83476) Thanks [@ActiveSky](https://github.com/ActiveSky)! - Support OpenAI image responses returned as URLs in addition to Base64 data.

- [#20130](https://github.com/CherryHQ/cherry-studio/pull/20130) [`7fc9b06`](https://github.com/CherryHQ/cherry-studio/commit/7fc9b062d7ebdb0fd9fa9504d3bd4b01e2b47cae) Thanks [@DeJeune](https://github.com/DeJeune)! - Stop replaying `function_call` item ids to the OpenAI Responses API.

  - Bump `@ai-sdk/openai` from `3.0.53` to `3.0.109`, which drops `id` from replayed `function_call` input items (upstream fix in `3.0.73`). Cherry always sends `store: false`, so that id names nothing on the server; a relay that synthesizes its own item ids (a UUID rather than `fc_…`) used to poison a topic permanently, because the bad id lived in the persisted history and every later turn replayed it into a `400 invalid_request`. `call_id` alone pairs the call with its `function_call_output`.
  - Rebuild the local `@ai-sdk/openai` patch onto `3.0.109`. Seven hunks carry forward (`forceReasoning` sampling params, image `url` fallback, Ark assistant `type`/`status`, `rawReasoningContent` replay, `response.reasoning_text.delta`, `annotations` leniency); the `gpt-image-2` hunk is dropped now that upstream matches a generic `gpt-image-` prefix.
  - Bump `@ai-sdk/provider-utils` to `4.0.50` via `pnpm.overrides` — `3.0.109` imports `EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL`, which `4.0.48` does not export — and `@ai-sdk/azure` to `3.0.116`, whose pinned `@ai-sdk/openai` is `3.0.109`. Without the azure bump its exact pin resolves to an unpatched `3.0.53` carrying both the bug and none of the local hunks.

- [#17087](https://github.com/CherryHQ/cherry-studio/pull/17087) [`f4a2da3`](https://github.com/CherryHQ/cherry-studio/commit/f4a2da35e4c9105a00c0338a763b8190c424a395) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve OpenRouter image response media types, including SVG output from Recraft vector models.

- [#16467](https://github.com/CherryHQ/cherry-studio/pull/16467) [`65c54e5`](https://github.com/CherryHQ/cherry-studio/commit/65c54e5ce56e26ce9533f9b1cd497d130e329caf) Thanks [@Robinnnnn](https://github.com/Robinnnnn)! - Bump `@openrouter/ai-sdk-provider` to `^2.10.0` to pick up OpenRouter's dedicated images endpoint and refresh the local `strictJsonSchema` patch against the v2.10.0 dist files.

- [#17913](https://github.com/CherryHQ/cherry-studio/pull/17913) [`3995836`](https://github.com/CherryHQ/cherry-studio/commit/3995836eb5d8fa468838a47e733b794209892fc4) Thanks [@DeJeune](https://github.com/DeJeune)! - Migrate OpenRouter's built-in web search and web fetch to OpenRouter's native server tools (`openrouter:web_search` / `openrouter:web_fetch`), replacing the deprecated `plugins: [{ id: 'web' }]` route so they ride the standard `tools` array as provider-defined tools alongside function tools. Extends the local `@openrouter/ai-sdk-provider` patch to complete `WebSearchToolArgs` with domain filtering (`allowedDomains` / `excludedDomains`) and to expose a `webFetch` provider tool.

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

- [#15154](https://github.com/CherryHQ/cherry-studio/pull/15154) [`2650859`](https://github.com/CherryHQ/cherry-studio/commit/26508591f86f36dbc8b0f5acf44b838db766390f) Thanks [@kangfenmao](https://github.com/kangfenmao)! - Drop the stale `'tokenflux'` alias from `OpenRouterExtension` in
  `packages/aiCore/src/core/providers/core/initialization.ts`. The alias was a
  temporary `// TODO: 实现注册后修改拓展配置` placeholder while TokenFlux did
  not yet have its own provider extension; `TokenFluxExtension` is now
  registered separately (in this repo's renderer-side `extensions/index.ts`),
  so the alias would otherwise collide with the real `'tokenflux'` provider id.

  `createOpenRouter` is no longer reachable via the `'tokenflux'` provider id;
  chat resolution for TokenFlux now goes through the dedicated extension. If
  a downstream consumer was relying on the OpenRouter SDK's features
  (transforms / plugins / fallback_models / OpenRouter-style web-search) when
  addressing TokenFlux, route it explicitly through `name: 'openrouter'`
  instead.

- Updated dependencies [[`11604e0`](https://github.com/CherryHQ/cherry-studio/commit/11604e09cc864246aef8adfecf86a7648c1444b7), [`18c287b`](https://github.com/CherryHQ/cherry-studio/commit/18c287b020ff95cc2a12fc389ea4748957fbaf49), [`84bf496`](https://github.com/CherryHQ/cherry-studio/commit/84bf496ff3beb0903440e78528a62c98deb197ab), [`26d877e`](https://github.com/CherryHQ/cherry-studio/commit/26d877e0fadc38a08da5ae888f4c9661038556c5), [`0dc91d6`](https://github.com/CherryHQ/cherry-studio/commit/0dc91d6e7290f589da38465c8219204773422e40), [`8708944`](https://github.com/CherryHQ/cherry-studio/commit/8708944f74b4ed10083b1b603af1fbcc1a8e25f8), [`c0b3c88`](https://github.com/CherryHQ/cherry-studio/commit/c0b3c880e3b3846cf457648f3ed826b5e0f4e508), [`26d877e`](https://github.com/CherryHQ/cherry-studio/commit/26d877e0fadc38a08da5ae888f4c9661038556c5), [`4523a1a`](https://github.com/CherryHQ/cherry-studio/commit/4523a1a8b8517a270a94acffd555a530cae83476), [`7fc9b06`](https://github.com/CherryHQ/cherry-studio/commit/7fc9b062d7ebdb0fd9fa9504d3bd4b01e2b47cae), [`1f86774`](https://github.com/CherryHQ/cherry-studio/commit/1f867749b8b2a3325813b6fac4dbc0d77f93516b), [`2650859`](https://github.com/CherryHQ/cherry-studio/commit/26508591f86f36dbc8b0f5acf44b838db766390f), [`20e87bd`](https://github.com/CherryHQ/cherry-studio/commit/20e87bdb8c1673f2a65182a1a4324ecdf1c4e92f)]:
  - @cherrystudio/ai-sdk-provider@0.1.7

## 2.0.1

### Patch Changes

- [#14087](https://github.com/CherryHQ/cherry-studio/pull/14087) [`1f72f98`](https://github.com/CherryHQ/cherry-studio/commit/1f72f9890508c6fc0bc95793e286cf61b991c51c) Thanks [@DeJeune](https://github.com/DeJeune)! - fix(providers): azure-anthropic variant uses correct Anthropic toolFactories for web search

  - Add `TOutput` generic to `ProviderVariant` so `transform` output type flows to `toolFactories` and `resolveModel`
  - Add Anthropic-specific `toolFactories` to `azure-anthropic` variant (fixes `provider.tools.webSearchPreview is not a function`)
  - Fix `urlContext` factory incorrectly mapping to `webSearch` tool key instead of `urlContext`
  - Fix `BedrockExtension` `satisfies` type to use `AmazonBedrockProvider` instead of `ProviderV3`

## 2.0.0

### Major Changes

- [#12235](https://github.com/CherryHQ/cherry-studio/pull/12235) [`1c0a5a9`](https://github.com/CherryHQ/cherry-studio/commit/1c0a5a95faeea8a9b55e1ae647bc55692d167aec) Thanks [@DeJeune](https://github.com/DeJeune)! - Migrate to AI SDK v6 - complete rewrite of provider and middleware architecture

  - **BREAKING**: Remove all legacy API clients, middleware pipeline, and barrel `index.ts`
  - **Image generation**: Migrate to native AI SDK `generateImage`/`editImage`, remove legacy image middleware
  - **Embedding**: Migrate to AI SDK `embedMany`, remove legacy embedding clients
  - **Model listing**: Refactor `ModelListService` to Strategy Registry pattern, consolidate schema files
  - **OpenRouter image**: Native image endpoint support via `@openrouter/ai-sdk-provider` 2.3.3
  - **GitHub Copilot**: Simplify extension by removing `ProviderV2` cast and `wrapProvider`
  - **Rename**: `index_new.ts` → `AiProvider.ts`, `ModelListService.ts` → `listModels.ts`

### Patch Changes

- [#13787](https://github.com/CherryHQ/cherry-studio/pull/13787) [`6b4c928`](https://github.com/CherryHQ/cherry-studio/commit/6b4c92805679e00440c7610c82bdf02eb4916b1a) Thanks [@EurFelux](https://github.com/EurFelux)! - Add missing @openrouter/ai-sdk-provider dependency to fix package build

- [#12783](https://github.com/CherryHQ/cherry-studio/pull/12783) [`336176b`](https://github.com/CherryHQ/cherry-studio/commit/336176be086c8294d9aa21da9ce83242af8aa9a8) Thanks [@EurFelux](https://github.com/EurFelux)! - Baseline release for previously unmanaged package changes while introducing changesets-based publishing

- Updated dependencies [[`336176b`](https://github.com/CherryHQ/cherry-studio/commit/336176be086c8294d9aa21da9ce83242af8aa9a8)]:
  - @cherrystudio/ai-sdk-provider@0.1.6

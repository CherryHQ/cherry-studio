---
description: Enumerated served image capabilities, terminal consumers, protocol gaps and pending acceptance evidence
sources:
  - packages/provider-registry/data/models.json
  - packages/provider-registry/data/provider-models.json
  - src/main/ai/provider/custom
  - src/main/ai/utils/imageResults.ts
  - src/main/data/services/PaintingService.ts
---

# Image Generation Protocol Audit

Historic baseline snapshot: `2026-10-09` pre-v5 catalog enumeration, kept separately from the live v5 acceptance catalog (which adds QwenCloud rows and marks both Ollama rows with known `images.max = 0`).
This is an audit artifact, **not** a runtime routing table or a live v5 acceptance report.

## Enumerated scope

From the `2026-10-09` baseline snapshot, start with every non-disabled provider-model row in the bundled catalog. Resolve its creator base and provider differences with `resolveImageGenerationSupport`, then enumerate declared operations with/without image input through `resolveImageCapability`. Exclude only impossible input combinations (positive minimum without input, or known zero maximum with input), never models whose executable target or mapping fails.

In that `2026-10-09` revision, the result is **129 served rows, 249 operation/input combinations, 14 provider IDs** (whereas the downstream v5 catalog yields 162 rows and 299 combinations across 18 provider IDs, including QwenCloud and zero-image-limit Ollama rows).
All currently enumerated operations are `generate`; separate Ideogram remix/upscale
paths still need explicit manually configured-model scenarios. Unknown image support
is included, not interpreted as proof that references work.

| Provider | Served rows | Operation/input combinations |
| --- | ---: | ---: |
| 302ai | 3 | 6 |
| aihubmix | 13 | 24 |
| dashscope | 14 | 24 |
| dmxapi | 12 | 23 |
| gateway | 7 | 14 |
| minimax | 2 | 4 |
| minimax-global | 2 | 4 |
| nvidia | 2 | 3 |
| ollama | 2 | 4 |
| openrouter | 52 | 104 |
| ppio | 11 | 21 |
| tokenhub | 4 | 8 |
| vertexai | 3 | 6 |
| zhipu | 2 | 4 |

ModelScope, SiliconFlow, OVMS and ComfyUI transports exist but have no active served
rows in this snapshot. Native OpenAI/Google discovery and user-added models are separate
connection scenarios; creator catalog membership alone is not serving membership.

## Terminal consumers and independent evidence

The canonical keys for **every row** appear in the appendix. This table identifies
their consumers, not an inferred whitelist. `customSize` is composed into `size`
by the form/tool before Main, never forwarded as a vendor option.

| Family | Terminal consumer / placement | Evidence and remaining limits |
| --- | --- | --- |
| OpenAI, including DMX GPT | OpenAI SDK owns n/size and quality/background/moderation/style; outputFormat/outputCompression must be camelCase SDK options, then snake_case HTTP fields | [OpenAI Images](https://developers.openai.com/api/reference/resources/images), retrieved 2026-10-09. Added real-SDK generation/edit fixtures; unrun |
| OpenRouter | Native SDK n/size/aspectRatio/seed; top-level resolution/quality/output_format/background/output_compression; exact endpoint provider.options for FLUX safety and GPT moderation | [Image API](https://openrouter.ai/docs/guides/overview/multimodal/image-generation), endpoint discovery retrieved 2026-10-08. Earlier OpenRouter acceptance does not cover current refactor |
| Google / Vertex | Google SDK; aspectRatio and imageResolution enter imageConfig, personGeneration is SDK-cased | [ImageConfig](https://ai.google.dev/api/generate-content#ImageConfig). Gemini 2.5 selectable resolution removed at the creator source; no cross-version assumption |
| Gateway | OpenAI options under openai; Gemini language-to-image adapter consumes aspectRatio/imageResolution | [Provider options](https://vercel.com/docs/ai-gateway/models-and-providers/provider-options), retrieved 2026-10-09. HTTP fixture added for OpenAI namespace, unrun |
| AiHubMix | Bound transport or delegated SDK; FLUX input.aspect_ratio/safety_tolerance/seed, Doubao size/watermark/sequential fields, Ideogram FormData ratios/rendering speed, Qianfan prediction input | [Image API](https://docs.aihubmix.com/cn/api/Image-Gen), [Ideogram](https://docs.aihubmix.com/cn/api/IdeogramAI). Existing legacy bindings retained; current predictions declarations and legacy endpoints are not interchangeable evidence |
| PPIO | ppioTransport model branch consumes canonical size/seed, watermark, promptEnhancement→use_pre_llm and outputFormat→output_format | [Task query](https://ppio.com/docs/models/reference-get-async-task-result). Prior unavailable 4.5/5.0 protocol evidence remains unavailable, not certified by the catalog |
| DashScope | dashscopeTransport owns input versus parameters, n/seed/size, prompt/negative prompt, watermark, edit controls and translation language fields | [Task management](https://help.aliyun.com/en/model-studio/manage-asynchronous-tasks); model-specific source links in boundary fixtures. Cancel can fail after PENDING |
| TokenHub | Hunyuan size/seed/revise; Seedream size/output_format/watermark/sequential options; Vidu aspect_ratio/resolution/seed | [Hunyuan](https://cloud.tencent.com/document/product/1823/135745), [Seedream](https://cloud.tencent.com/document/product/1823/136609), [Vidu](https://cloud.tencent.com/document/product/1823/135746), [Tencent catalog](https://cloud.tencent.com/document/product/1823/130051). Tencent marks `hy-image-v3` and `seedream-image-v5.0-lite` retired; served rows stay unchanged in this refactoring stack pending separate catalog deprecation. Earlier fixtures must be rerun after canonical migration |
| DMX custom | Responses string/messages and wrapped Qwen result protocols; seed/size/watermark/output/sequential and Wan n/prompt controls | Mixed protocol gaps below; current family reachability is not a wire oracle |
| MiniMax / global | minimaxImageTransport consumes n/seed/aspect_ratio, size→width/height, outputFormat→response_format, promptEnhancement→prompt_optimizer, addWatermark→aigc_watermark | [Official MiniMax client](https://github.com/MiniMax-AI/cli/blob/main/src/commands/image/generate.ts), retrieved 2026-10-09. Strict response and canonical adapter fixtures added, unrun |
| Ollama | ollamaTransport consumes dimensions/steps and options.seed | Characterization only; no reliable public image protocol oracle established |
| 302.AI / NVIDIA / Zhipu compatible | Configured compatible SDK; native n/size and wire-named extras | Passthrough does not prove field consumption. 302.AI and NVIDIA protocol gaps below; Zhipu exact upstream acceptance remains unverified |
| Non-catalog transport scenarios | ModelScope steps/guidance/negative_prompt, SiliconFlow model-specific slots, OVMS rng_seed, ComfyUI workflow consumer | Explicit fixtures, not part of the 129-row catalog count. OVMS keeps /images/generations; no endpoint upgrade |

Source dates on older protocol tests remain their actual retrieval dates (2026-09-09
or 2026-10-08). The 2026-10-09 enumeration does not re-certify every external source.

## Open protocol decisions — not hidden by green reachability

1. **DMX Nano Banana**: compatible SDK ignores the declared native aspectRatio.
   Nano Banana's legacy API uses ratio-shaped size; [Nano Banana 2](https://doc.dmxapi.cn/nano-banana-2-01.html)
   uses aspect_ratio and size for resolution (retrieved 2026-10-09). Text versus
   edit protocol details must be bound explicitly before altering the mapper.
2. **DMX Seedream 4.x**: prefix routing still chooses responses-string, although
   source rows do not provide that protocol declaration and older public examples
   use images endpoints. A valid 5.0 Responses fixture passes unit tests, which
   does not verify live 4.x endpoints.
3. **302.AI Gemini**: inherited Google controls currently reach a generic compatible
   image SDK; it ignores native aspectRatio and wire-passes imageResolution as size.
   An actual supported endpoint/parameter contract is needed before choosing a
   different protocol or correcting source declarations.
4. **NVIDIA Qwen**: creator capabilities are inherited without an image-specific
   executor. Generic compatible /images requests and passthrough cannot certify
   NVIDIA's model-specific image contract. Do not fabricate integration from a model name.
These gaps are preserved in scope. No served model has been removed to make the
inventory pass, and no new protocol endpoint has been invented.

**Corrected source defect:** Gemini 2.5 / preview no longer declare selectable
imageResolution. [Google's model-specific resolution table](https://ai.google.dev/gemini-api/docs/generate-content/image-generation)
(retrieved 2026-10-09) distinguishes fixed 2.5 dimensions from 3.x selectable
resolution. Source-generated data was projected for only those two creator
capabilities and the now-redundant OpenRouter alias removal; no upstream metadata,
membership or pricing changed. Tests using those real producer rows pass.

**Approved DMX Gemini 2.5 correction:** keep the existing Google generateContent
protocol and URL; replace the provider's sole size=1x1 option with aspectRatio=1:1,
without widening selectable ratios. [DMX's native protocol example](https://doc.dmxapi.cn/img-25flash-images.html)
and [Google ImageConfig](https://ai.google.dev/api/generate-content#ImageConfig)
(retrieved 2026-10-09) support the native field. The provider source and scoped
generated override are updated. A real-SDK HTTP regression covers generation and
reference inputs, rejected size/resolution, and the square wire value.

**Ollama text-only correction:** Ollama's `x/flux2-klein` and `x/z-image-turbo` declare
`inputs.images.max = known(0)` instead of `unknown`, matching `inputModalities: ['text']`
so `generateImageTool` and `usePaintingModelSwitch` treat them accurately as text-to-image models.

## Verified acceptance scenarios (local suites; no live vendor runs)

- Canonical 0/false survives the real Job database payload and captured HTTP body.
- Task ID persistence precedes query; startup abandons old payloads without parsing/resubmit.
- SDK result bytes are saved without another download; partial writes/abort compensate.
- File-domain compensation uses actual references and policy, preserving pinned/attached files.
- Painting delivery rechecks the receipt and atomically associates the complete output set.
- Cancellation before delivery cleans staged output; after synchronous commit it preserves history.
- Renderer success after a late abort still displays the committed files, with no output PATCH.
- Image HTTP helpers require valid response parsing; captured requests no longer mask exceptions.

The scoped suites (`imageSdk`, `nativeSdkImageExecution`, boundary protocol files,
`imageJobExecution.integration`, `imageResults`, `executeImageRequest`, `paintingDelivery`,
`prepareImageRequest`, `generateImageTool`, and renderer painting pipeline/hook tests)
and 4 deliberate boundary fault injections passed after PR-3 implementation.
The reachability suite only detects missing adapter inputs, not a vendor consuming them;
live provider generation requires named models and a budget, and Electron E2E was not
run in this stack.

## Per-model canonical declarations

This appendix is generated from the snapshot's real producers. It is not a promise
that unknown input combinations or inherited parameters are accepted by a vendor.

| Provider | API model ID | Enumerated inputs | Canonical keys |
| --- | --- | --- | --- |
| 302ai | `gemini-2.5-flash-image` | without / with references | `aspectRatio` |
| 302ai | `gemini-3.1-flash-image-preview` | without / with references | `aspectRatio`, `imageResolution` |
| 302ai | `gemini-3-pro-image-preview` | without / with references | `aspectRatio`, `imageResolution` |
| aihubmix | `doubao-seedream-4-0` | without / with references | `addWatermark`, `sequentialImageGeneration`, `seed`, `size` |
| aihubmix | `doubao-seedream-4-5` | without / with references | `addWatermark`, `sequentialImageGeneration`, `seed`, `size` |
| aihubmix | `ernie-irag-edit` | references only | `seed` |
| aihubmix | `flux-2-flex` | without / with references | `aspectRatio`, `safetyTolerance`, `seed` |
| aihubmix | `flux-2-pro` | without / with references | `aspectRatio`, `safetyTolerance`, `seed` |
| aihubmix | `ideogram/V3` | without / with references | `aspectRatio`, `renderingSpeed`, `seed` |
| aihubmix | `imagen-3.0-generate-002` | without / with references | `numImages` |
| aihubmix | `imagen-4.0-fast-generate-001` | without / with references | `numImages` |
| aihubmix | `imagen-4.0-generate-001` | without / with references | `numImages` |
| aihubmix | `imagen-4.0-ultra-generate-001` | without / with references | `numImages` |
| aihubmix | `irag-1.0` | without / with references | `addWatermark`, `numImages`, `seed` |
| aihubmix | `qwen-image` | without / with references | `numImages`, `size`, `addWatermark`, `seed` |
| aihubmix | `qwen-image-edit` | references only | `addWatermark`, `seed`, `size` |
| dashscope | `qwen-image` | without / with references | `numImages`, `size`, `addWatermark`, `negativePrompt`, `promptExtend`, `seed` |
| dashscope | `qwen-image-3.0` | without / with references | `negativePrompt`, `numImages`, `seed`, `size`, `addWatermark`, `promptExtend` |
| dashscope | `qwen-image-3.0-pro` | without / with references | `negativePrompt`, `numImages`, `seed`, `size`, `addWatermark`, `promptExtend` |
| dashscope | `qwen-image-edit` | references only | `addWatermark`, `seed`, `negativePrompt` |
| dashscope | `qwen-mt-image` | references only | `sourceLang`, `targetLang` |
| dashscope | `wan2.5-i2i-preview` | references only | `addWatermark`, `negativePrompt`, `numImages`, `promptExtend`, `seed`, `size` |
| dashscope | `wan2.6-image` | without / with references | `addWatermark`, `imageResolution`, `negativePrompt`, `promptExtend`, `seed`, `enableInterleave`, `numImages` |
| dashscope | `wan2.7-image` | without / with references | `addWatermark`, `imageResolution`, `seed`, `thinkingMode`, `numImages` |
| dashscope | `wan2.7-image-pro` | without / with references | `addWatermark`, `imageResolution`, `seed`, `thinkingMode`, `numImages` |
| dashscope | `wanx-v1` | without / with references | `negativePrompt`, `numImages`, `refMode`, `refStrength`, `seed`, `size`, `style` |
| dashscope | `wanx2.0-t2i-turbo` | without / with references | `addWatermark`, `negativePrompt`, `numImages`, `promptExtend`, `seed`, `size` |
| dashscope | `wanx2.1-imageedit` | references only | `addWatermark`, `bottomScale`, `function`, `isSketch`, `leftScale`, `numImages`, `rightScale`, `seed`, `strength`, `topScale`, `upscaleFactor` |
| dashscope | `wanx2.1-t2i-plus` | without / with references | `addWatermark`, `negativePrompt`, `numImages`, `promptExtend`, `seed`, `size` |
| dashscope | `wanx2.1-t2i-turbo` | without / with references | `addWatermark`, `negativePrompt`, `numImages`, `promptExtend`, `seed`, `size` |
| dmxapi | `dall-e-3` | without / with references | `quality`, `size`, `style`, `numImages` |
| dmxapi | `doubao-seedream-4-0` | without / with references | `numImages`, `size` |
| dmxapi | `doubao-seedream-4-5` | without / with references | `numImages`, `size` |
| dmxapi | `doubao-seedream-5.0-lite` | without / with references | `addWatermark`, `maxImages`, `outputFormat`, `sequentialImageGeneration`, `seed`, `size` |
| dmxapi | `gemini-2.5-flash-image` | without / with references | `aspectRatio`, `numImages` |
| dmxapi | `gemini-3.1-flash-image-preview` | without / with references | `aspectRatio`, `imageResolution` |
| dmxapi | `gpt-image-1.5` | without / with references | `background`, `moderation`, `numImages`, `outputFormat`, `quality`, `size` |
| dmxapi | `musesteamer-air-image` | without / with references | `numImages`, `size` |
| dmxapi | `nano-banana` | without / with references | `aspectRatio`, `numImages` |
| dmxapi | `nano-banana-2` | references only | `aspectRatio`, `numImages` |
| dmxapi | `qwen-image` | without / with references | `numImages`, `size` |
| dmxapi | `wan2.6-t2i` | without / with references | `addWatermark`, `negativePrompt`, `promptExtend`, `seed`, `numImages`, `size` |
| gateway | `google/gemini-2.5-flash-image` | without / with references | `aspectRatio` |
| gateway | `google/gemini-3.1-flash-image` | without / with references | `aspectRatio`, `imageResolution` |
| gateway | `google/gemini-3.1-flash-image-preview` | without / with references | `aspectRatio`, `imageResolution` |
| gateway | `google/gemini-3-pro-image` | without / with references | `aspectRatio`, `imageResolution` |
| gateway | `openai/gpt-image-1` | without / with references | `background`, `moderation`, `numImages`, `quality`, `size` |
| gateway | `openai/gpt-image-1-mini` | without / with references | `background`, `moderation`, `numImages`, `quality`, `size` |
| gateway | `openai/gpt-image-2` | without / with references | `background`, `numImages`, `quality`, `size` |
| minimax | `image-01` | without / with references | `addWatermark`, `aspectRatio`, `customSize`, `numImages`, `outputFormat`, `promptEnhancement`, `seed`, `size` |
| minimax | `image-01-live` | without / with references | `addWatermark`, `aspectRatio`, `numImages`, `outputFormat`, `promptEnhancement`, `seed` |
| minimax-global | `image-01` | without / with references | `addWatermark`, `aspectRatio`, `customSize`, `numImages`, `outputFormat`, `promptEnhancement`, `seed`, `size` |
| minimax-global | `image-01-live` | without / with references | `addWatermark`, `aspectRatio`, `numImages`, `outputFormat`, `promptEnhancement`, `seed` |
| nvidia | `qwen/qwen-image` | without / with references | `numImages`, `size` |
| nvidia | `qwen/qwen-image-edit` | references only | `addWatermark`, `outputFormat`, `seed` |
| ollama | `x/flux2-klein` | without / with references | `seed`, `size` |
| ollama | `x/z-image-turbo` | without / with references | `numInferenceSteps`, `seed`, `size` |
| openrouter | `black-forest-labs/flux.2-flex` | without / with references | `aspectRatio`, `safetyTolerance`, `seed`, `numImages`, `outputFormat` |
| openrouter | `black-forest-labs/flux.2-klein-4b` | without / with references | `aspectRatio`, `numImages`, `outputFormat`, `seed` |
| openrouter | `black-forest-labs/flux.2-max` | without / with references | `aspectRatio`, `numImages`, `outputFormat`, `seed` |
| openrouter | `black-forest-labs/flux.2-pro` | without / with references | `aspectRatio`, `safetyTolerance`, `seed`, `numImages`, `outputFormat` |
| openrouter | `google/gemini-2.5-flash-image` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `google/gemini-3.1-flash-image` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `google/gemini-3.1-flash-image-preview` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `google/gemini-3.1-flash-lite-image` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `google/gemini-3-pro-image` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `google/gemini-3-pro-image-preview` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `openai/gpt-5.4-image-2` | without / with references | `aspectRatio`, `background`, `numImages`, `quality` |
| openrouter | `openai/gpt-5-image` | without / with references | `aspectRatio`, `background`, `numImages`, `quality` |
| openrouter | `openai/gpt-5-image-mini` | without / with references | `aspectRatio`, `background`, `numImages`, `quality` |
| openrouter | `openai/gpt-image-1` | without / with references | `background`, `moderation`, `numImages`, `quality`, `size`, `aspectRatio` |
| openrouter | `openai/gpt-image-1-mini` | without / with references | `background`, `moderation`, `numImages`, `quality`, `size`, `aspectRatio` |
| openrouter | `openai/gpt-image-2` | without / with references | `background`, `numImages`, `quality`, `size`, `aspectRatio` |
| openrouter | `openai/gpt-image-2.5-flare` | without / with references | `aspectRatio`, `background`, `numImages`, `quality` |
| openrouter | `openai/gpt-image-2.5-sunburst` | without / with references | `aspectRatio`, `background`, `numImages`, `quality` |
| openrouter | `x-ai/grok-imagine-image-2.0` | without / with references | `aspectRatio`, `numImages`, `quality`, `resolution` |
| openrouter | `x-ai/grok-imagine-image-quality` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `krea/krea-2-large` | without / with references | `aspectRatio`, `resolution`, `seed` |
| openrouter | `krea/krea-2-medium` | without / with references | `aspectRatio`, `resolution`, `seed` |
| openrouter | `krea/krea-2-medium-turbo` | without / with references | `aspectRatio`, `resolution`, `seed` |
| openrouter | `microsoft/mai-image-2.5` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `microsoft/mai-image-2.5-pro` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `microsoft/mai-image-2.6` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `microsoft/mai-image-2.6-flash` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `meta/muse-image` | without / with references |  |
| openrouter | `qwen/qwen-image-3` | without / with references | `aspectRatio`, `numImages`, `resolution`, `seed` |
| openrouter | `qwen/qwen-image-3-pro` | without / with references | `aspectRatio`, `numImages`, `resolution`, `seed` |
| openrouter | `recraft/recraft-v3` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4.1` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4.1-pro` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4.1-pro-vector` | without / with references | `aspectRatio`, `numImages`, `outputFormat` |
| openrouter | `recraft/recraft-v4.1-utility` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4.1-utility-pro` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4.1-vector` | without / with references | `aspectRatio`, `numImages`, `outputFormat` |
| openrouter | `recraft/recraft-v4-pro` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4-pro-vector` | without / with references | `aspectRatio`, `numImages`, `outputFormat` |
| openrouter | `recraft/recraft-v4-styles` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4-styles-pro` | without / with references | `aspectRatio`, `numImages` |
| openrouter | `recraft/recraft-v4-styles-pro-vector` | without / with references | `aspectRatio`, `numImages`, `outputFormat` |
| openrouter | `recraft/recraft-v4-styles-vector` | without / with references | `aspectRatio`, `numImages`, `outputFormat` |
| openrouter | `recraft/recraft-v4-vector` | without / with references | `aspectRatio`, `numImages`, `outputFormat` |
| openrouter | `sourceful/riverflow-v2.5-fast` | without / with references | `aspectRatio`, `background`, `numImages`, `outputFormat`, `resolution` |
| openrouter | `sourceful/riverflow-v2.5-pro` | without / with references | `aspectRatio`, `background`, `numImages`, `outputFormat`, `resolution` |
| openrouter | `sourceful/riverflow-v2-fast` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `sourceful/riverflow-v2-pro` | without / with references | `aspectRatio`, `numImages`, `resolution` |
| openrouter | `bytedance-seed/seedream-4.5` | without / with references | `aspectRatio`, `numImages`, `resolution`, `seed` |
| openrouter | `bytedance-seed/seedream-5-0-lite` | without / with references | `aspectRatio`, `numImages`, `resolution`, `seed` |
| openrouter | `bytedance-seed/seedream-5-0-pro` | without / with references | `aspectRatio`, `numImages`, `resolution`, `seed` |
| ppio | `glm-image` | without / with references | `addWatermark`, `size` |
| ppio | `hunyuan-image-3` | without / with references | `addWatermark`, `seed`, `size` |
| ppio | `jimeng-txt2img-v3.0` | without / with references | `addWatermark`, `promptEnhancement`, `seed`, `size` |
| ppio | `jimeng-txt2img-v3.1` | without / with references | `addWatermark`, `promptEnhancement`, `seed`, `size` |
| ppio | `qwen-image-txt2img` | without / with references | `size`, `addWatermark` |
| ppio | `qwen-image-edit` | references only | `addWatermark`, `outputFormat`, `seed` |
| ppio | `seedream-4-0` | without / with references | `addWatermark`, `size` |
| ppio | `seedream-4-5` | without / with references | `addWatermark`, `size` |
| ppio | `seedream-5-0-lite` | without / with references | `addWatermark`, `size` |
| ppio | `z-image-turbo` | without / with references | `seed`, `size` |
| ppio | `z-image-turbo-lora` | without / with references | `seed`, `size` |
| tokenhub | `seedream-image-v5.0-lite` | without / with references | `addWatermark`, `imageResolution`, `maxImages`, `outputFormat`, `sequentialImageGeneration` |
| tokenhub | `seedream-image-v5.0-pro` | without / with references | `addWatermark`, `imageResolution`, `outputFormat` |
| tokenhub | `hy-image-v3` | without / with references | `seed`, `customSize`, `promptEnhancement`, `size` |
| tokenhub | `vidu-image-q2` | without / with references | `aspectRatio`, `resolution`, `seed` |
| vertexai | `gemini-2.5-flash-image` | without / with references | `aspectRatio` |
| vertexai | `gemini-3.1-flash-image` | without / with references | `aspectRatio`, `imageResolution` |
| vertexai | `gemini-3-pro-image` | without / with references | `aspectRatio`, `imageResolution` |
| zhipu | `cogview-4` | without / with references | `customSize`, `numImages`, `quality`, `size`, `addWatermark` |
| zhipu | `glm-image` | without / with references | `addWatermark`, `size`, `customSize`, `numImages`, `quality` |

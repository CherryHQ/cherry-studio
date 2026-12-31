# @cherrystudio/provider-registry

## 0.14.0

### Minor Changes

- [#29955](https://github.com/CherryHQ/cherry-studio/pull/29955) [`ffc53e2`](https://github.com/CherryHQ/cherry-studio/commit/ffc53e252a9ae8315c85a63120f6938fd2a7c1eb) Thanks [@1lck](https://github.com/1lck)! - Add the `redaction` model task and the pinned AstrLink Guard INT8 assets for local detection of sensitive data.

## 0.13.9

### Patch Changes

- [#31086](https://github.com/CherryHQ/cherry-studio/pull/31086) [`979fc30`](https://github.com/CherryHQ/cherry-studio/commit/979fc301ef5ee50b282ff75acfb4528349ac254d) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Pair Anthropic always-on and between-tools adaptive thinking default mode with resolved `effort` so default-tier requests emit `output_config.effort` alongside `thinking.type="adaptive"`.

## 0.13.8

### Patch Changes

- [#30461](https://github.com/CherryHQ/cherry-studio/pull/30461) [`149d860`](https://github.com/CherryHQ/cherry-studio/commit/149d8603224f04733c81a23c3b2f2eba49d37c94) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Send `reasoning_effort: "off"` when reasoning is disabled on Command Code Chat Completions to prevent HTTP 400 errors.

- [#30733](https://github.com/CherryHQ/cherry-studio/pull/30733) [`4d22871`](https://github.com/CherryHQ/cherry-studio/commit/4d228719cc8a1e01ba2c40f1a330392dec916f1f) Thanks [@yanglqangela](https://github.com/yanglqangela)! - Recognize `Qwen/Qwen3-VL-Reranker-8B` as a reranking model during model sync.

## 0.13.7

### Patch Changes

- [#30443](https://github.com/CherryHQ/cherry-studio/pull/30443) [`f6894dc`](https://github.com/CherryHQ/cherry-studio/commit/f6894dc7417d2e6e1f6ad6fbdbb366ed450ff27d) Thanks [@tommyzhang100504](https://github.com/tommyzhang100504)! - Enable native Gemini search and URL context for Gemini 4 Carbon and Helium, including alongside function tools, and resolve the AI Studio `gemini-4-helium` alias to `gemini-helium`.

## 0.13.6

### Patch Changes

- [#30442](https://github.com/CherryHQ/cherry-studio/pull/30442) [`be2a2ec`](https://github.com/CherryHQ/cherry-studio/commit/be2a2ec871b598ef57fd5ad5c5d898a89e3b2b24) Thanks [@tommyzhang100504](https://github.com/tommyzhang100504)! - Enable native search for Claude 5 models on Anthropic, Vertex AI, AiHubMix and Claude Code, and send the Vertex web-search beta header for Claude 5 requests.

## 0.13.5

### Patch Changes

- [#30055](https://github.com/CherryHQ/cherry-studio/pull/30055) [`c30b0ea`](https://github.com/CherryHQ/cherry-studio/commit/c30b0ea429199921faa17a9873bd4108fec3b9a1) Thanks [@DeJeune](https://github.com/DeJeune)! - Add local model browser display metadata and mirror fields to the local model catalog schema and generated data.

## 0.13.4

### Patch Changes

- [#30132](https://github.com/CherryHQ/cherry-studio/pull/30132) [`56f0d71`](https://github.com/CherryHQ/cherry-studio/commit/56f0d716e93761924297da9d8bb9d2e55964022b) Thanks [@DeJeune](https://github.com/DeJeune)! - Default standard GGUF releases to llama-server and remove the unused node-llama-cpp runtime archives and binding option.

## 0.13.3

### Patch Changes

- [#30006](https://github.com/CherryHQ/cherry-studio/pull/30006) [`7e55255`](https://github.com/CherryHQ/cherry-studio/commit/7e55255d40a3b4f5391c410bcd8f567e3fb491da) Thanks [@1lck](https://github.com/1lck)! - Update desktop model recommendations for AMD and NVIDIA hardware, pin the CUDA packages for llama-server, and use llama-server for new text-only LFM, GPT-OSS and Qwen3 Instruct installations.

## 0.13.2

### Patch Changes

- [#30106](https://github.com/CherryHQ/cherry-studio/pull/30106) [`d9480b3`](https://github.com/CherryHQ/cherry-studio/commit/d9480b3afc719eaf287f58681b84aa794802e337) Thanks [@ousugo](https://github.com/ousugo)! - Use the Vercel AI Gateway native endpoint for AI SDK 6 in the bundled provider preset.

## 0.13.1

### Patch Changes

- [#30072](https://github.com/CherryHQ/cherry-studio/pull/30072) [`b69b06c`](https://github.com/CherryHQ/cherry-studio/commit/b69b06c7378cf2eef551e7d9e450b35be6fd231e) Thanks [@1lck](https://github.com/1lck)! - Add official Apple Silicon local model recommendation profiles across 8 GB–192 GB+ unified memory tiers and add the `qwen4-35b-a3b-ud-iq4_xs` variant for 48 GB Macs.

## 0.13.0

### Minor Changes

- [#30011](https://github.com/CherryHQ/cherry-studio/pull/30011) [`865eca5`](https://github.com/CherryHQ/cherry-studio/commit/865eca5e6e0e25ecf1ba04b4c40720d8234d7632) Thanks [@DeJeune](https://github.com/DeJeune)! - Support optional platform-specific Ryzen Hybrid Bridge releases in the local model catalog.

## 0.12.1

### Patch Changes

- [#29904](https://github.com/CherryHQ/cherry-studio/pull/29904) [`13f23f6`](https://github.com/CherryHQ/cherry-studio/commit/13f23f6a35976030e5fc5fba43f1579e0ac1c8ea) Thanks [@1lck](https://github.com/1lck)! - Match Linux x64 Radeon 890M (48–95 GB RAM) hosts to the `amd-890m-64g` local model profile.

- [#29906](https://github.com/CherryHQ/cherry-studio/pull/29906) [`7bf3ee7`](https://github.com/CherryHQ/cherry-studio/commit/7bf3ee713d844589258f98506cd1ea6c919949dd) Thanks [@ousugo](https://github.com/ousugo)! - Add Hunyuan 4.1 Flash to the OpenRouter model catalog with vision, tool calling, structured output, and high or disabled reasoning.

- [#29891](https://github.com/CherryHQ/cherry-studio/pull/29891) [`80e91d5`](https://github.com/CherryHQ/cherry-studio/commit/80e91d519b0a5ce61add1721dffce2307974725f) Thanks [@1lck](https://github.com/1lck)! - Ignore inherited property names when resolving image parameter overrides.

## 0.12.0

### Minor Changes

- [#29761](https://github.com/CherryHQ/cherry-studio/pull/29761) [`e9506bd`](https://github.com/CherryHQ/cherry-studio/commit/e9506bde77f6609bd3a3376feccf1043f6ec8a3e) Thanks [@1lck](https://github.com/1lck)! - Publish a separate local GGUF release catalog with offline lookup, validated download metadata and hardware recommendations. Export bundled embedding, OCR, ASR and TTS files through the data entry.

## 0.11.5

### Patch Changes

- [#29555](https://github.com/CherryHQ/cherry-studio/pull/29555) [`475e94d`](https://github.com/CherryHQ/cherry-studio/commit/475e94d51cd014a758ef2b5f33a27c6bfaf43df4) Thanks [@1lck](https://github.com/1lck)! - Normalize listing suffixes such as `:free` when matching reasoning-family controls, wire dialects, and toggle policies.

## 0.11.4

### Patch Changes

- [#28827](https://github.com/CherryHQ/cherry-studio/pull/28827) [`5e630b0`](https://github.com/CherryHQ/cherry-studio/commit/5e630b06a55f53dee829fc2315c20bf748cc3431) Thanks [@ousugo](https://github.com/ousugo)! - Add Gemini Helium for the native Gemini API and retain its OpenRouter catalog offer.

## 0.11.3

### Patch Changes

- [#23261](https://github.com/CherryHQ/cherry-studio/pull/23261) [`de00286`](https://github.com/CherryHQ/cherry-studio/commit/de00286b96fa88895cc2f52e1afc4b22d3cb1b87) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Add the Qwen Token Plan built-in provider preset with OpenAI-, Responses- and Anthropic-compatible endpoints.

## 0.11.2

### Patch Changes

- [#29636](https://github.com/CherryHQ/cherry-studio/pull/29636) [`03f3d58`](https://github.com/CherryHQ/cherry-studio/commit/03f3d58ca5983d40950665b51f0b2b96e30ec41e) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Claude Opus 5.6 and Sonnet 5.6 to the model catalog with pricing, native tools and always-on adaptive thinking.

## 0.11.1

### Patch Changes

- [#29581](https://github.com/CherryHQ/cherry-studio/pull/29581) [`07db14c`](https://github.com/CherryHQ/cherry-studio/commit/07db14c389598bbfd2c41a50078a75ca721eda97) Thanks [@ousugo](https://github.com/ousugo)! - Add Kimi Code K3.2 Flash model capabilities and reasoning levels.

## 0.11.0

### Minor Changes

- [#26493](https://github.com/CherryHQ/cherry-studio/pull/26493) [`27390b3`](https://github.com/CherryHQ/cherry-studio/commit/27390b36e6ffbd38091521d9af5f13d6d470cd25) Thanks [@matrived](https://github.com/matrived)! - Add AMD Token Lab as a built-in OpenAI-compatible model provider (`https://api.tokenlab.amd.com/v1`), with its provider icon.

### Patch Changes

- [#25817](https://github.com/CherryHQ/cherry-studio/pull/25817) [`c4cba2a`](https://github.com/CherryHQ/cherry-studio/commit/c4cba2a037316abf08016bdf09fc18eedc05fcad) Thanks [@LWWZH](https://github.com/LWWZH)! - Declare the BigModel native web-search server tool for the zai provider so GLM models (including GLM-5.3 Flash) resolve provider-native search eligibility just like on zhipu.

## 0.10.4

### Patch Changes

- [#28206](https://github.com/CherryHQ/cherry-studio/pull/28206) [`dd8f705`](https://github.com/CherryHQ/cherry-studio/commit/dd8f705c7ec7e785ad10e13a4d2c047acf69ac81) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Register eight NVIDIA and Snowflake embedding models (`nvidia/embed-qa-4`, `nvidia/nv-embedqa-mistral-7b-v2`, `snowflake/arctic-embed-l`, `nvidia/llama-3.2-nv-embedqa-1b-v1`, `nvidia/nemotron-3.5-embed-1b`, `nvidia/nemotron-3.5-embed-8b`, `nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1`, and `nvidia/nvclip`) in the model catalog with embedding capabilities, vector output, and multimodal image input for Nemotron 3.5 Embed, NeMo Retriever VLM Embed, and NVCLIP.

## 0.10.3

### Patch Changes

- [#27270](https://github.com/CherryHQ/cherry-studio/pull/27270) [`f40d9ba`](https://github.com/CherryHQ/cherry-studio/commit/f40d9ba33ac719d4459b19398466e1a83172971e) Thanks [@ousugo](https://github.com/ousugo)! - Add GPT-6.3 Astra to OpenAI and OpenAI Codex with fixed reasoning efforts and provider-specific context limits. Include standard OpenAI API pricing, OpenAI web search, and Codex Fast mode.

- [#27380](https://github.com/CherryHQ/cherry-studio/pull/27380) [`6991c1e`](https://github.com/CherryHQ/cherry-studio/commit/6991c1e1cc24587daf21320916a2622eb94c02db) Thanks [@DeJeune](https://github.com/DeJeune)! - Declare GPT-6.3 Astra native audio/video input while preserving Codex subscription input restrictions.

- [#27394](https://github.com/CherryHQ/cherry-studio/pull/27394) [`67cfd6d`](https://github.com/CherryHQ/cherry-studio/commit/67cfd6d1f303ccd0d47f5c36083e634beaa66bd2) Thanks [@EurFelux](https://github.com/EurFelux)! - List OpenAI Codex models from the backend instead of the bundled catalog. The catalog still supplies their metadata.

- [#27583](https://github.com/CherryHQ/cherry-studio/pull/27583) [`3cffea3`](https://github.com/CherryHQ/cherry-studio/commit/3cffea390b5ee1f8b65423c7c514ef263bae523e) Thanks [@EurFelux](https://github.com/EurFelux)! - Stop listing DeepSeek Flash for DeepSeek's built-in web search. The Responses API ignores `web_search` for Flash, so only DeepSeek V4 Pro keeps it.

- [#27844](https://github.com/CherryHQ/cherry-studio/pull/27844) [`c1be61f`](https://github.com/CherryHQ/cherry-studio/commit/c1be61f7c57fc05a5322467504844ca921ba18d9) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Restore the Off option for DeepSeek-Flash reasoning on MiniMax and MiniMax Global.

- [#27572](https://github.com/CherryHQ/cherry-studio/pull/27572) [`a79db4c`](https://github.com/CherryHQ/cherry-studio/commit/a79db4c9c5ccaecf69d643c8ead463cc3011014a) Thanks [@SaladDay](https://github.com/SaladDay)! - Add DeepSeek-Flash to the MiniMax catalogs.

- [#27834](https://github.com/CherryHQ/cherry-studio/pull/27834) [`d75bfeb`](https://github.com/CherryHQ/cherry-studio/commit/d75bfebff2506c779db60a607e8b45e151d37696) Thanks [@1lck](https://github.com/1lck)! - Remove the 32768 minimum thinking_budget floor from SiliconFlow chat reasoning contracts so lower effort levels are preserved.

- [#24571](https://github.com/CherryHQ/cherry-studio/pull/24571) [`1fa4611`](https://github.com/CherryHQ/cherry-studio/commit/1fa4611dbb5ad63a71de45b3086f9963d8ec29a0) Thanks [@kangfenmao](https://github.com/kangfenmao)! - Keep exact paid and free provider offers separate and refresh the verified Qwen4 Max and Nemotron 3.5 Lightning catalog entries.
  
  Add verified CherryIN prices, model endpoints, and limits, including exact free routes and per-image billing.
  
  Use the published CherryIN fixed and context-tier prices for their exact routes. Preserve image usage metadata per provider call and include Gemini tool prompt tokens in the input count. Route Gemini chat and image generation with their exact CherryIN IDs.

- [#27626](https://github.com/CherryHQ/cherry-studio/pull/27626) [`ae88b21`](https://github.com/CherryHQ/cherry-studio/commit/ae88b21e859fe2284bf99cb969d8199274860bfe) Thanks [@ZKunZhang](https://github.com/ZKunZhang)! - Declare the image generation endpoint for ZhiPu GLM-Image and CogView-4.

## 0.10.2

### Patch Changes

- [#26944](https://github.com/CherryHQ/cherry-studio/pull/26944) [`f2f3188`](https://github.com/CherryHQ/cherry-studio/commit/f2f3188b0227311fa7d748f89d2bd05501ee7de6) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Google Nano Banana 3 (`gemini-nano-banana-3`) with generate, edit and prompt-free upscale image modes, 8K resolution, background and SVG output controls, and Google Search grounding on Gemini, Vertex AI, CherryIN, AiHubMix, New API and Poe.

## 0.10.1

### Patch Changes

- [#26854](https://github.com/CherryHQ/cherry-studio/pull/26854) [`dad6ff5`](https://github.com/CherryHQ/cherry-studio/commit/dad6ff57e7609ddfe1cda2677743fb7304100994) Thanks [@JoursBleu](https://github.com/JoursBleu)! - Point the AMD GPU Cloud API key and model list links at AMD's sign-in page with the Cherry Studio channel code, so new accounts are attributed to Cherry Studio.

- [#26873](https://github.com/CherryHQ/cherry-studio/pull/26873) [`ef03304`](https://github.com/CherryHQ/cherry-studio/commit/ef033047ef4793510d921b3bb6fb7f922c712abc) Thanks [@JoursBleu](https://github.com/JoursBleu)! - Describe AMD GPU Cloud models by the context windows, output limits and input types of AMD's deployments, add Qwen4 35B-A3B and three MiniCPM models, and drop mappings for models AMD no longer serves.

## 0.10.0

### Minor Changes

- [#26633](https://github.com/CherryHQ/cherry-studio/pull/26633) [`b012955`](https://github.com/CherryHQ/cherry-studio/commit/b012955e17052abdf9dc611c670909ea67d2d77a) Thanks [@ZhouYinLong-lab](https://github.com/ZhouYinLong-lab)! - Add StepFun `step-5` GA model with 5-level reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`).

## 0.9.1

### Patch Changes

- [#26376](https://github.com/CherryHQ/cherry-studio/pull/26376) [`57af997`](https://github.com/CherryHQ/cherry-studio/commit/57af9974d28215bab8ebdd12fef0a48afe031f1f) Thanks [@ousugo](https://github.com/ousugo)! - Add MiniMax-M4 to the official MiniMax catalogs with model limits, regional pricing, and five reasoning levels.

- [#24136](https://github.com/CherryHQ/cherry-studio/pull/24136) [`000996b`](https://github.com/CherryHQ/cherry-studio/commit/000996bb282af4684c23aa6b4f5279cf1d8ab3e3) Thanks [@SaladDay](https://github.com/SaladDay)! - Add MiniMax-H3-Image to the MiniMax catalog on the OpenAI image generation and edit endpoints.

- [#26421](https://github.com/CherryHQ/cherry-studio/pull/26421) [`24af639`](https://github.com/CherryHQ/cherry-studio/commit/24af6393955be460954873877a4f14e2d83ba41e) Thanks [@VIOLETee0](https://github.com/VIOLETee0)! - Register GLM-5.4 with always-on low/high/max reasoning controls and its Zhipu/Z.ai effort wire contract so requests never send `thinking.type: "disabled"`.

## 0.9.0

### Minor Changes

- [#25802](https://github.com/CherryHQ/cherry-studio/pull/25802) [`7ce629f`](https://github.com/CherryHQ/cherry-studio/commit/7ce629fac577a57b962aeb546c75414eb604a863) Thanks [@LWWZH](https://github.com/LWWZH)! - Add Command Code as a built-in model provider (OpenAI Chat Completions, Responses and Anthropic Messages via `https://api.commandcode.ai/provider/v1`), with its provider icon.

## 0.8.4

### Patch Changes

- [#25510](https://github.com/CherryHQ/cherry-studio/pull/25510) [`26977f6`](https://github.com/CherryHQ/cherry-studio/commit/26977f616c428205453ef197f04981471cde36e3) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Register missing Alibaba Qwen Image (`qwen-image-max`, `qwen-image-plus`, `qwen-image-2.0`, `qwen-image-2.0-pro`, `qwen-image-2.1-pro`, `qwen-image-2.1-turbo`, `qwen-image-edit-max`, `qwen-image-edit-plus`) and `z-image-turbo` image-generation models in the Alibaba creator catalog and DashScope provider overrides.

- [#25539](https://github.com/CherryHQ/cherry-studio/pull/25539) [`68a0f22`](https://github.com/CherryHQ/cherry-studio/commit/68a0f2285d6a8a0de5b49044894a89417f08e384) Thanks [@DeJeune](https://github.com/DeJeune)! - Recognize reasoning effort controls for SWE-2, Flint, Beam, Fugu, and Namazu models added through custom providers.

## 0.8.3

### Patch Changes

- [`973740c`](https://github.com/CherryHQ/cherry-studio/commit/973740ce1636e01839849049e20a24ab844d1466) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Cursor Composer 2.5 and Cognition SWE model metadata. Resolve the Grok CLI Composer route to the Cursor model entry.

- [`199e811`](https://github.com/CherryHQ/cherry-studio/commit/199e8113e5ca5d495c2b5cec3bc978b0427a392e) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Inkling 2 Mini, Inkling 2 Small, MAI Image 2.7, and MAI Image 2.7 Flash model metadata. Attribute the Inkling family to Thinking Machines Lab.
  
  Attribute Muse Image to Meta and add OpenRouter reference-image editing capabilities.
  
  Add Vercel AI Gateway model metadata for Recursive Flint, Reflection Beam, Sakana Fugu and Namazu, and ScaleDown Extract and Summarize.

- [#25464](https://github.com/CherryHQ/cherry-studio/pull/25464) [`28d12fa`](https://github.com/CherryHQ/cherry-studio/commit/28d12fa39846a1decc61c3ab77b44f84df832e48) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Serve the catalog that is compiled into the package when a registry file on disk cannot be read, and report the fallback with a bounded cause instead of failing every lookup. A fallback expires after the idle TTL so a repaired file is picked up, and `models`/`provider-models` always come from a single snapshot.

## 0.8.2

### Patch Changes

- [#25206](https://github.com/CherryHQ/cherry-studio/pull/25206) [`2bd7725`](https://github.com/CherryHQ/cherry-studio/commit/2bd772550b6d16825687853f3d35f63fd018028a) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Default Ollama chat to its native endpoint so disabling reasoning sends the correct request option.

## 0.8.1

### Patch Changes

- [#25094](https://github.com/CherryHQ/cherry-studio/pull/25094) [`78d3d5c`](https://github.com/CherryHQ/cherry-studio/commit/78d3d5c2b3a7cdda708b5dc66f5ba96f292e1367) Thanks [@LWWZH](https://github.com/LWWZH)! - Enable AiHubMix native web search and URL context for Gemini 4 Hydrogen, Carbon and Neon models.

- [#25193](https://github.com/CherryHQ/cherry-studio/pull/25193) [`fcbe28a`](https://github.com/CherryHQ/cherry-studio/commit/fcbe28a0f466a6517afb44c7cad032cf4ecc27b6) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Claude Fable 5.2 model limits and reasoning controls, along with its CherryIN model ID and supported endpoints.

- [#25090](https://github.com/CherryHQ/cherry-studio/pull/25090) [`b37ce6f`](https://github.com/CherryHQ/cherry-studio/commit/b37ce6fa174cbee26ec2abbde8e5ded9598b2ff3) Thanks [@LWWZH](https://github.com/LWWZH)! - Sync the Tencent Cloud TokenHub model list to the latest served models (GLM-5.3 series, Kimi K3/K2.8, DeepSeek V4.1/V4-Pro-0813, MiniMax M3.1-Flash, MiMo, Step-5-Preview, Hy3, Hunyuan-Role-Latest).

## 0.8.0

### Minor Changes

- [#24429](https://github.com/CherryHQ/cherry-studio/pull/24429) [`f309588`](https://github.com/CherryHQ/cherry-studio/commit/f309588a91210158dc1ba0ab83b71b7675ccd71a) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Add Seedream 5.5 image generation support.

## 0.7.1

### Patch Changes

- [#24874](https://github.com/CherryHQ/cherry-studio/pull/24874) [`9c6a014`](https://github.com/CherryHQ/cherry-studio/commit/9c6a0146a6bf30a68719b74af0667e852f875403) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Gemini 4 Neon model metadata, four reasoning levels, and native search and URL context eligibility for Gemini and Vertex AI.

- [#24849](https://github.com/CherryHQ/cherry-studio/pull/24849) [`84a8fc6`](https://github.com/CherryHQ/cherry-studio/commit/84a8fc615806b4271d27e6ecef338e70ae62b914) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Enable Vertex native web search and URL context for Gemini 4 Hydrogen and Carbon models.

## 0.7.0

### Minor Changes

- [#23236](https://github.com/CherryHQ/cherry-studio/pull/23236) [`4dac4a0`](https://github.com/CherryHQ/cherry-studio/commit/4dac4a0fc63903a10082b57807c41bd682c65150) Thanks [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)! - Expose native Mistral Large 4 low/medium/high reasoning controls while keeping OpenRouter reasoning support provider-specific.

## 0.6.4

### Patch Changes

- [#24776](https://github.com/CherryHQ/cherry-studio/pull/24776) [`2e3424b`](https://github.com/CherryHQ/cherry-studio/commit/2e3424be3be4229195cd05cc5604dd6313e261f9) Thanks [@DeJeune](https://github.com/DeJeune)! - Correct sampling support for GPT 5.6 Luna, Kimi K3, and MiniMax M3 models, and declare official GLM 5-series sampling ranges.

## 0.6.3

### Patch Changes

- [#24749](https://github.com/CherryHQ/cherry-studio/pull/24749) [`442ccc5`](https://github.com/CherryHQ/cherry-studio/commit/442ccc59195cc4cc070da9770c79b9ed65ceddb3) Thanks [@DeJeune](https://github.com/DeJeune)! - Add GPT-6.2 Astra and Sol with API pricing, reasoning controls, web search, and Codex model offers.

## 0.6.2

### Patch Changes

- [#24624](https://github.com/CherryHQ/cherry-studio/pull/24624) [`0e75713`](https://github.com/CherryHQ/cherry-studio/commit/0e757139a979cf8f9b059066406d3cb56df7d40b) Thanks [@Contentment003111](https://github.com/Contentment003111)! - Add Tencent Hunyuan 4 Flash model metadata and the TokenHub model mapping.

## 0.6.1

### Patch Changes

- [#24527](https://github.com/CherryHQ/cherry-studio/pull/24527) [`9f853cd`](https://github.com/CherryHQ/cherry-studio/commit/9f853cd5073a366c1beafc058b012cea17211c90) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Use current Flash peak token prices for DeepSeek's retired Flash API aliases without changing third-party provider prices.

## 0.6.0

### Minor Changes

- [#24517](https://github.com/CherryHQ/cherry-studio/pull/24517) [`5db46f5`](https://github.com/CherryHQ/cherry-studio/commit/5db46f59b909f21bee6496816f078da83b220965) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Gemini 4 Hydrogen with low, medium, high, and xhigh reasoning levels. Update Google SDK support and the Pi adapter patch so all four levels reach the provider.

### Patch Changes

- [#24476](https://github.com/CherryHQ/cherry-studio/pull/24476) [`f62d636`](https://github.com/CherryHQ/cherry-studio/commit/f62d636d5b1e75378ae6ba848456cebd2e73a6b8) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Add Gemini 4 Carbon to the model catalog with low/medium/high reasoning effort, and recognize the id on custom providers.

## 0.5.2

### Patch Changes

- [#23402](https://github.com/CherryHQ/cherry-studio/pull/23402) [`5ed9f0c`](https://github.com/CherryHQ/cherry-studio/commit/5ed9f0c7068eae541ac9897ce7c75a2b446a3578) Thanks [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)! - Route Claude Opus 5.5 Bedrock requests through the adaptive reasoning wire contract.

## 0.5.1

### Patch Changes

- [#24343](https://github.com/CherryHQ/cherry-studio/pull/24343) [`6cfe3be`](https://github.com/CherryHQ/cherry-studio/commit/6cfe3be3e9e87b5f74ab907fe75b49426c1598ea) Thanks [@DeJeune](https://github.com/DeJeune)! - Share the documented DeepSeek V4.1 Flash capacity across its model IDs so versioned IDs resolve the output token limit correctly.

## 0.5.0

### Minor Changes

- [#23363](https://github.com/CherryHQ/cherry-studio/pull/23363) [`c53a5e0`](https://github.com/CherryHQ/cherry-studio/commit/c53a5e02941bc2f35d3270dc73a33b13da82df15) Thanks [@raullenchai](https://github.com/raullenchai)! - Add Rapid-MLX as a keyless local provider, with its provider icon.

## 0.4.0

### Minor Changes

- [#23684](https://github.com/CherryHQ/cherry-studio/pull/23684) [`7a3bb0b`](https://github.com/CherryHQ/cherry-studio/commit/7a3bb0b7af2ebe9a2a468edab2c018ebbbeba65f) Thanks [@ousugo](https://github.com/ousugo)! - Add GPT Image 2.6 scene complexity and animated GIF generation parameters, with a new catalog publication stream for compatible Desktop clients.

## 0.3.6

### Patch Changes

- [#23535](https://github.com/CherryHQ/cherry-studio/pull/23535) [`4fb6b8a`](https://github.com/CherryHQ/cherry-studio/commit/4fb6b8a5dc954baf7a42020ac9bd8fe5c89989bb) Thanks [@Contentment003111](https://github.com/Contentment003111)! - Add the stable Hunyuan 4 model to the Tencent catalog and TokenHub with image input support.

## 0.3.5

### Patch Changes

- [#23648](https://github.com/CherryHQ/cherry-studio/pull/23648) [`52aecc0`](https://github.com/CherryHQ/cherry-studio/commit/52aecc057f6140b279d6bc4d9872f0197574e99e) Thanks [@ousugo](https://github.com/ousugo)! - Add GPT Image 2.6 Sunburst and Flare with official image API IDs, generation and editing support, and supported painting controls.

## 0.3.4

### Patch Changes

- [#23471](https://github.com/CherryHQ/cherry-studio/pull/23471) [`e19a772`](https://github.com/CherryHQ/cherry-studio/commit/e19a772a0620902507fd844f163b122c93512a48) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Discover OpenRouter reranking models and rerank through the OpenRouter provider: the model list now reads the rerank catalog (`?output_modalities=rerank`) and marks those models as rerank-capable, and the OpenRouter extension now provides a reranking model so the connection check reaches `POST /api/v1/rerank` instead of failing with `No such rerankingModel`.

## 0.3.3

### Patch Changes

- [#23425](https://github.com/CherryHQ/cherry-studio/pull/23425) [`6466ef9`](https://github.com/CherryHQ/cherry-studio/commit/6466ef98b47f902fdee26b11fdccd23757a7adc5) Thanks [@ousugo](https://github.com/ousugo)! - Add the stable LongCat-2.5 model with multimodal capabilities, documented token limits, and endpoint-specific reasoning controls.

- [#23393](https://github.com/CherryHQ/cherry-studio/pull/23393) [`befc2f5`](https://github.com/CherryHQ/cherry-studio/commit/befc2f5cb5d31b5c5310f68702660c0ffc659c5c) Thanks [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)! - Expose reasoning-effort controls for Qwen 3.8 Flash Next and other compatible Alibaba providers.

## 0.3.2

### Patch Changes

- [#22768](https://github.com/CherryHQ/cherry-studio/pull/22768) [`7f18ffb`](https://github.com/CherryHQ/cherry-studio/commit/7f18ffb7d8afbe4f0be48dc714854e5180729a90) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Correct Xiaomi MiMo catalog API model IDs to use the dotted version spelling required by the official endpoint.

## 0.3.1

### Patch Changes

- [#23050](https://github.com/CherryHQ/cherry-studio/pull/23050) [`70677d0`](https://github.com/CherryHQ/cherry-studio/commit/70677d07a720ec48d30501018a8a3605c1601954) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Declare Grok Imagine aspect-ratio controls for image generation and editing on the xAI creator, and route the native Grok image endpoint through the xAI adapter so the selected ratio reaches the wire as `aspect_ratio`.

## 0.3.0

### Minor Changes

- [#19811](https://github.com/CherryHQ/cherry-studio/pull/19811) [`4134610`](https://github.com/CherryHQ/cherry-studio/commit/41346103c62917a01785733d00d39ae43039fcf0) Thanks [@GeorgeDong32](https://github.com/GeorgeDong32)! - Rebrand the DashScope provider as Qwen AI Platform with updated default API endpoints, links, pricing pages, and localized labels. User-saved endpoint overrides are preserved.

- [#19810](https://github.com/CherryHQ/cherry-studio/pull/19810) [`6c19eae`](https://github.com/CherryHQ/cherry-studio/commit/6c19eae14e32ef7b73e4d64a253a4b2320bff7bf) Thanks [@GeorgeDong32](https://github.com/GeorgeDong32)! - Add the QwenCloud provider (DashScope international endpoint) with its chat and image models, endpoint-aware web-search eligibility, and reasoning/sampling contracts.
  
  Enable documented Anthropic web search and fetch on QwenCloud and Qwen AI Platform, including the required system identifier and paired search/fetch routing.

## 0.2.9

### Patch Changes

- [#21869](https://github.com/CherryHQ/cherry-studio/pull/21869) [`27f1231`](https://github.com/CherryHQ/cherry-studio/commit/27f123168ac36d5b116a9458598557af61f85985) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Infer low, medium, and high reasoning effort controls for manually added StepFun step-5-preview models.

## 0.2.8

### Patch Changes

- [#22711](https://github.com/CherryHQ/cherry-studio/pull/22711) [`c43e512`](https://github.com/CherryHQ/cherry-studio/commit/c43e512322b7a878dcc828514991da99c393aa50) Thanks [@ousugo](https://github.com/ousugo)! - Add GPT-6.1 Terra with API pricing, long-context tiers, Responses tools, and Codex-specific context and reasoning limits.

## 0.2.7

### Patch Changes

- [#22719](https://github.com/CherryHQ/cherry-studio/pull/22719) [`3c99b48`](https://github.com/CherryHQ/cherry-studio/commit/3c99b4860c33d220f4296c4f37c3f5a63c4e372a) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Narrow DashScope native web search eligibility to supported model families and exact hosted GLM 5.2 and Kimi K3 SKUs.

## 0.2.6

### Patch Changes

- [#22629](https://github.com/CherryHQ/cherry-studio/pull/22629) [`98d3c26`](https://github.com/CherryHQ/cherry-studio/commit/98d3c268a6d3b2296602adfe1da8160965a32708) Thanks [@JuLuogo](https://github.com/JuLuogo)! - Add the DeepSeek V4 Flash reasoning off switch on the official provider (`thinking.type=disabled` / `reasoningEffort=none`) and expose an explicit Off control in the speed popover.

## 0.2.5

### Patch Changes

- [#22575](https://github.com/CherryHQ/cherry-studio/pull/22575) [`ecef6a7`](https://github.com/CherryHQ/cherry-studio/commit/ecef6a7e32cc78a7976f99e1fbac6adee60b467e) Thanks [@ousugo](https://github.com/ousugo)! - Add Kimi K3.1 Pro and its highspeed variant with reasoning controls, fixed sampling constraints, and Moonshot pricing.

## 0.2.4

### Patch Changes

- [#22515](https://github.com/CherryHQ/cherry-studio/pull/22515) [`f740f7d`](https://github.com/CherryHQ/cherry-studio/commit/f740f7d65d130fb27e0ed6fcf6b62dd00e395811) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Add generate-mode quality and size presets for the GPT Image 2.5 Flare and Sunburst models.

## 0.2.3

### Patch Changes

- [#21999](https://github.com/CherryHQ/cherry-studio/pull/21999) [`5967cf3`](https://github.com/CherryHQ/cherry-studio/commit/5967cf357a4f619b6e01b4c21d8e0d024400989c) Thanks [@SaladDay](https://github.com/SaladDay)! - Rename MiniMax-M3.1-Flash-Preview to MiniMax-M3.1-Flash, preserve documented temperature support for MiniMax-M3 and MiniMax-M3.1-Flash, and refresh catalog content versions.

## 0.2.2

### Patch Changes

- [#21776](https://github.com/CherryHQ/cherry-studio/pull/21776) [`14d63eb`](https://github.com/CherryHQ/cherry-studio/commit/14d63eb93a65e0ea03df84722317bd9e6ec97404) Thanks [@ousugo](https://github.com/ousugo)! - Add Muse Spark Open BF16 and NVFP4 model recognition with multimodal capabilities and the official reasoning levels and default.

## 0.2.1

### Patch Changes

- [#21715](https://github.com/CherryHQ/cherry-studio/pull/21715) [`1b0c69f`](https://github.com/CherryHQ/cherry-studio/commit/1b0c69f9d9f086b3aaace631b187b427aac18aaf) Thanks [@1lck](https://github.com/1lck)! - Add widescreen, portrait, 16:10, and 4K size presets for GPT-Image-2 while preserving the existing sizes for GPT-Image-1 models.

## 0.2.0

### Minor Changes

- [#21675](https://github.com/CherryHQ/cherry-studio/pull/21675) [`a6e7c0f`](https://github.com/CherryHQ/cherry-studio/commit/a6e7c0fcdc0fe0f43e3c63702bf18cf56e72a5ae) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Add optional billing URLs to provider website metadata and include billing destinations for OpenAI, Anthropic, CherryIN, and DeepSeek so applications can offer quota-recovery actions.

## 0.1.4

### Patch Changes

- [#19786](https://github.com/CherryHQ/cherry-studio/pull/19786) [`9ef4b13`](https://github.com/CherryHQ/cherry-studio/commit/9ef4b130f343dc4288dbf36dc49d32c35c7ddf15) Thanks [@kennyzheng-builds](https://github.com/kennyzheng-builds)! - Expose the Hugging Face router's Chat Completions endpoint alongside Anthropic Messages and Responses while preserving the default inherited by existing configurations.

## 0.1.3

### Patch Changes

- [#21633](https://github.com/CherryHQ/cherry-studio/pull/21633) [`fda831e`](https://github.com/CherryHQ/cherry-studio/commit/fda831efece6a963c5cdb706cc84767dc1af66dc) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Gemini Embedding 2 Preview, Nano Banana 2.1 and Pro alias metadata, and classify Gemini Omni 1.1 Flash as a video generation model.

## 0.1.2

### Patch Changes

- [#21625](https://github.com/CherryHQ/cherry-studio/pull/21625) [`7a7a424`](https://github.com/CherryHQ/cherry-studio/commit/7a7a4247185a8187e54bb09b77f407bd0c04981c) Thanks [@DeJeune](https://github.com/DeJeune)! - Support Gemini 4 Argon with the updated Google adapter and model catalog. Export context usage helpers that exclude repeated continuation prompts from context occupancy while preserving billed token counts, and allow catalog generation to refresh selected models.

## 0.1.1

### Patch Changes

- [#21547](https://github.com/CherryHQ/cherry-studio/pull/21547) [`cbc8088`](https://github.com/CherryHQ/cherry-studio/commit/cbc8088e51c060c83d129889230dadbed2fde545) Thanks [@pczhao1210](https://github.com/pczhao1210)! - Route New API image generation and editing through the New API adapter so gateway URLs receive the required API version prefix.

## 0.1.0

### Minor Changes

- [#21529](https://github.com/CherryHQ/cherry-studio/pull/21529) [`19309e5`](https://github.com/CherryHQ/cherry-studio/commit/19309e5bef1d89dc479344d844923fb5890eeaa8) Thanks [@DeJeune](https://github.com/DeJeune)! - Publish the cross-platform provider registry with optional bundled catalogs, public JSON exports, portable schemas and snapshot parsing, and shared size-preserving model and provider API ID lookup. Keep Node file loading available through the separate `/node` entry.

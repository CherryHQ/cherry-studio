# Text Chat

Data comes from the model catalog bundled with Cherry Studio ([provider-registry](https://github.com/CherryHQ/cherry-studio/tree/main/packages/provider-registry)), synced automatically with the application repository; a `-` means the source data does not provide that field.

Context length and max output are abbreviated with K / M and rounded (1K is roughly 1,000–1,024 tokens, 1M roughly one million), e.g. 131,072 and 128,000 both read 128K. Hover a value to see the exact number; confirm limits with the model provider.

> **Data updated**: 2026-12-24 15:34:04 UTC / 2026-12-24 23:34:04 CST (Beijing time)

<div data-models-table="num:2,3;sort:1;search:0,1;cap:4:Function calling,Reasoning,Image recognition,Structured output,File input">

| Model | Provider | Context | Max output | Capabilities | Input modalities | Output modalities |
| --- | --- | --- | --- | --- | --- | --- |
| jamba-1-5-large<br><code>jamba-1-5-large</code> | ai21 | - | - | - | - | - |
| jamba-1-5-mini<br><code>jamba-1-5-mini</code> | ai21 | - | - | - | - | - |
| jamba-large-1-7<br><code>jamba-large-1-7</code> | ai21 | - | - | - | - | - |
| jamba-mini-1-7<br><code>jamba-mini-1-7</code> | ai21 | - | - | - | - | - |
| Macaron V1 Tall<br><code>macaron-v1-tall</code> | alibaba | <span title="262,144">256K</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Macaron V1.1 Venti<br><code>macaron-v1-1-venti</code> | alibaba | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Qwen 3 Coder 30B A3B Instruct<br><code>qwen3-coder-30b-a3b</code> | alibaba | <span title="262,144">256K</span> | <span title="131,072">128K</span> | Function calling, Structured output | Text | Text |
| Qwen 3.32B<br><code>qwen-3-32b</code> | alibaba | <span title="128,000">128K</span> | <span title="8,192">8K</span> | Function calling, Reasoning | Text | Text |
| Qwen 3.7 Max<br><code>qwen3-7-max</code> | alibaba | <span title="1,000,000">1M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Qwen Deep Research<br><code>qwen-deep-research</code> | alibaba | <span title="1,000,000">1M</span> | <span title="32,768">32K</span> | Function calling | Text | Text |
| Qwen Doc Turbo<br><code>qwen-doc-turbo</code> | alibaba | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Qwen Flash<br><code>qwen-flash</code> | alibaba | <span title="1,000,000">1M</span> | <span title="32,768">32K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Qwen Flash Character<br><code>qwen-flash-character</code> | alibaba | <span title="32,768">32K</span> | <span title="32,768">32K</span> | - | Text | Text |
| Qwen Long<br><code>qwen-long</code> | alibaba | <span title="10,000,000">10M</span> | <span title="8,192">8K</span> | Structured output | Text | Text |
| Qwen Math Turbo<br><code>qwen-math-turbo</code> | alibaba | <span title="4,096">4K</span> | <span title="3,072">3K</span> | Function calling | Text | Text |
| Qwen Max<br><code>qwen-max</code> | alibaba | <span title="32,768">32K</span> | <span title="8,192">8K</span> | Function calling, Structured output | Text | Text |
| Qwen MT Plus<br><code>qwen-mt-plus</code> | alibaba | <span title="16,384">16K</span> | <span title="8,192">8K</span> | - | Text | Text |
| Qwen Plus<br><code>qwen-plus</code> | alibaba | <span title="1,000,000">1M</span> | <span title="32,768">32K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Qwen Plus Character<br><code>qwen-plus-character</code> | alibaba | <span title="131,072">128K</span> | <span title="32,768">32K</span> | Structured output | Text | Text |
| Qwen Plus Character (Japanese)<br><code>qwen-plus-character-ja</code> | alibaba | <span title="8,192">8K</span> | 512 | - | Text | Text |
| Qwen Turbo<br><code>qwen-turbo</code> | alibaba | <span title="1,000,000">1M</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| Qwen-MT Flash<br><code>qwen-mt-flash</code> | alibaba | <span title="16,384">16K</span> | <span title="8,192">8K</span> | - | Text | Text |
| Qwen-MT Lite<br><code>qwen-mt-lite</code> | alibaba | <span title="16,384">16K</span> | <span title="8,192">8K</span> | - | Text | Text |
| Qwen: Qwen3 14B<br><code>qwen3-14b</code> | alibaba | <span title="40,960">40K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| Qwen: Qwen3 30B A3B<br><code>qwen3-30b-a3b</code> | alibaba | <span title="40,960">40K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| Qwen: Qwen3 30B A3B Instruct 2507<br><code>qwen3-30b-a3b-instruct</code> | alibaba | <span title="262,144">256K</span> | - | Function calling, Structured output | Text | Text |
| Qwen: Qwen3 Coder 30B A3B Instruct<br><code>qwen3-coder-30b-a3b-instruct</code> | alibaba | <span title="262,144">256K</span> | - | Function calling, Structured output | Text | Text |
| Qwen: Qwen3 Coder 480B A35B<br><code>qwen3-coder</code> | alibaba | <span title="262,144">256K</span> | - | Function calling, Structured output | Text | Text |
| Qwen2.5 72B Instruct<br><code>qwen-2-5-72b-instruct</code> | alibaba | <span title="32,768">32K</span> | - | Function calling, Structured output | Text | Text |
| Qwen2.5 72B Instruct<br><code>qwen2-5-72b-instruct</code> | alibaba | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Qwen2.5 7B Instruct<br><code>qwen2-5-7b-instruct</code> | alibaba | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Qwen2.5 Coder 32B Instruct<br><code>qwen-2-5-coder-32b-instruct</code> | alibaba | <span title="32,768">32K</span> | - | Structured output | Text | Text |
| Qwen2.5-Coder 32B Instruct<br><code>qwen2-5-coder-32b-instruct</code> | alibaba | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling, Structured output | Text | Text |
| Qwen3 235B-A22B Instruct 2507<br><code>qwen3-235b-a22b</code> | alibaba | <span title="262,144">256K</span> | <span title="131,072">128K</span> | Function calling, Structured output | Text | Text |
| Qwen3 32B<br><code>qwen3-32b</code> | alibaba | <span title="131,072">128K</span> | <span title="16,384">16K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Qwen3 8B<br><code>qwen3-8b</code> | alibaba | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Qwen3 Coder Flash<br><code>qwen3-coder-flash</code> | alibaba | <span title="1,000,000">1M</span> | <span title="65,536">64K</span> | Function calling, Structured output | Text | Text |
| Qwen3 Coder Next<br><code>qwen3-coder-next</code> | alibaba | <span title="262,144">256K</span> | <span title="65,536">64K</span> | Function calling, Structured output | Text | Text |
| Qwen3 Coder Plus<br><code>qwen3-coder-plus</code> | alibaba | <span title="1,048,576">1.05M</span> | <span title="65,536">64K</span> | Function calling, Structured output | Text | Text |
| Qwen3 Max<br><code>qwen3-max</code> | alibaba | <span title="262,144">256K</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Qwen3 Max Preview<br><code>qwen3-max-preview</code> | alibaba | <span title="262,144">256K</span> | <span title="32,768">32K</span> | Function calling | Text | Text |
| Qwen3 Next 80B A3B Instruct<br><code>qwen3-next-80b-a3b-instruct</code> | alibaba | <span title="262,144">256K</span> | <span title="32,768">32K</span> | Function calling, Structured output | Text | Text |
| Qwen3-14B<br><code>qwen-3-14b</code> | alibaba | <span title="40,960">40K</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| Qwen3-30B-A3B<br><code>qwen-3-30b</code> | alibaba | <span title="40,960">40K</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| Qwen3-Coder 480B-A35B Instruct<br><code>qwen3-coder-480b-a35b</code> | alibaba | <span title="131,072">128K</span> | <span title="65,536">64K</span> | Function calling, Structured output | Text | Text |
| Qwen3-Coder 480B-A35B Instruct<br><code>qwen3-coder-480b-a35b-instruct</code> | alibaba | <span title="262,144">256K</span> | <span title="66,536">66.54K</span> | Function calling | Text | Text |
| Qwen3-Next 80B-A3B Instruct<br><code>qwen3-next-80b-a3b</code> | alibaba | <span title="262,144">256K</span> | <span title="262,000">262K</span> | Function calling, Structured output | Text | Text |
| Qwen3.6 Max Preview<br><code>qwen3-6-max-preview</code> | alibaba | <span title="262,144">256K</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| QwQ 32B<br><code>qwq-32b</code> | alibaba | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling, Reasoning | Text | Text |
| QwQ Plus<br><code>qwq-plus</code> | alibaba | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling, Reasoning | Text | Text |
| Tongyi Intent Detect V3<br><code>tongyi-intent-detect-v3</code> | alibaba | <span title="8,192">8K</span> | <span title="1,024">1K</span> | - | Text | Text |
| Amazon: Nova Micro 1.0<br><code>nova-micro-v1</code> | amazon | <span title="128,000">128K</span> | - | Function calling | Text | Text |
| Ergo 1.0<br><code>ergo-1-0</code> | amazon | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| gpt-oss-120b (GovCloud)<br><code>us-gov-openai-gpt-oss-120b</code> | amazon | <span title="128,000">128K</span> | <span title="16,384">16K</span> | Function calling, Reasoning, Structured output | Text | Text |
| gpt-oss-20b (GovCloud)<br><code>us-gov-openai-gpt-oss-20b</code> | amazon | <span title="128,000">128K</span> | <span title="16,384">16K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Nova Micro<br><code>nova-micro</code> | amazon | <span title="128,000">128K</span> | <span title="10,000">10K</span> | Function calling, Structured output | Text | Text |
| Baidu: ERNIE-5.5-Flash-Preview<br><code>ernie-5-5-flash-preview</code> | baidu | <span title="1,024,000">1.02M</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| Baidu: ERNIE-Light-DT-1.0<br><code>ernie-light-dt-1-0-intl</code> | baidu | <span title="1,024,000">1.02M</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| ERNIE 3.5 128K<br><code>ernie-3-5-128k</code> | baidu | <span title="131,072">128K</span> | - | Function calling | - | - |
| ERNIE 3.5 8K<br><code>ernie-3-5-8k</code> | baidu | <span title="8,192">8K</span> | - | Function calling | - | - |
| ERNIE 4.0 8K<br><code>ernie-4-0-8k</code> | baidu | <span title="8,192">8K</span> | - | Function calling | - | - |
| ERNIE 4.0 Turbo 128K<br><code>ernie-4-0-turbo-128k</code> | baidu | <span title="131,072">128K</span> | - | Function calling | - | - |
| ERNIE 4.0 Turbo 8K<br><code>ernie-4-0-turbo-8k</code> | baidu | <span title="8,192">8K</span> | - | Function calling | - | - |
| ERNIE 4.5<br><code>ernie-4-5</code> | baidu | <span title="123,904">121K</span> | - | Function calling | - | - |
| ERNIE 4.5 A3B<br><code>ernie-4-5-a3b</code> | baidu | <span title="131,072">128K</span> | - | Function calling | - | - |
| ERNIE 4.5 A47B<br><code>ernie-4-5-a47b</code> | baidu | <span title="131,072">128K</span> | - | Function calling | - | - |
| ERNIE 4.5 Turbo<br><code>ernie-4-5-turbo</code> | baidu | <span title="131,072">128K</span> | - | Function calling | - | - |
| ERNIE 5.0<br><code>ernie-5-0</code> | baidu | <span title="131,072">128K</span> | - | Reasoning, Function calling | - | - |
| ERNIE Character 8K<br><code>ernie-character-8k</code> | baidu | <span title="8,192">8K</span> | - | - | - | - |
| ERNIE Lite 8K<br><code>ernie-lite-8k</code> | baidu | <span title="8,192">8K</span> | - | - | - | - |
| ERNIE Speed 128K<br><code>ernie-speed-128k</code> | baidu | <span title="131,072">128K</span> | - | - | - | - |
| ERNIE Tiny 8K<br><code>ernie-tiny-8k</code> | baidu | <span title="8,192">8K</span> | - | - | - | - |
| ERNIE X1 Turbo<br><code>ernie-x1-turbo</code> | baidu | <span title="32,768">32K</span> | - | Reasoning, Function calling | - | - |
| ERNIE X1.1 Preview<br><code>ernie-x1-1-preview</code> | baidu | <span title="32,768">32K</span> | - | Reasoning, Function calling | - | - |
| Ling 3.0 Flash<br><code>ling-3-0-flash</code> | bailing | <span title="262,144">256K</span> | <span title="32,768">32K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Ling 3.0 Flash Fin<br><code>ling-3-0-flash-fin</code> | bailing | <span title="256,000">256K</span> | <span title="32,000">32K</span> | Function calling, Reasoning | Text | Text |
| Ling 3.0 Flash Sante<br><code>ling-3-0-flash-sante</code> | bailing | <span title="256,000">256K</span> | <span title="32,000">32K</span> | Function calling, Reasoning | Text | Text |
| Ling 3.0 Tiny<br><code>ling-3-0-tiny</code> | bailing | <span title="131,072">128K</span> | <span title="32,768">32K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Ling 3.1 Flash<br><code>ling-3-1-flash</code> | bailing | <span title="1,048,576">1.05M</span> | <span title="262,144">256K</span> | Function calling, Reasoning, Structured output | Text | Text |
| ByteDance-Seed/Seed-OSS-36B-Instruct<br><code>seed-oss-36b-instruct</code> | bytedance | <span title="262,000">262K</span> | <span title="262,000">262K</span> | Function calling, Structured output | Text | Text |
| Doubao 1.5 Lite 32k<br><code>doubao-1-5-lite-32k</code> | bytedance | <span title="32,768">32K</span> | <span title="12,288">12K</span> | Function calling | Text | Text |
| Doubao 1.5 Pro 256k<br><code>doubao-1-5-pro-256k</code> | bytedance | <span title="262,144">256K</span> | - | Function calling | Text | Text |
| Doubao 1.5 Pro 32k<br><code>doubao-1-5-pro-32k</code> | bytedance | <span title="131,072">128K</span> | <span title="16,384">16K</span> | Function calling | Text | Text |
| Doubao 1.5 Thinking Pro<br><code>doubao-1-5-thinking-pro</code> | bytedance | <span title="131,072">128K</span> | <span title="16,384">16K</span> | Reasoning, Function calling | Text | Text |
| Doubao 1.5 Thinking Pro M<br><code>doubao-1-5-thinking-pro-m</code> | bytedance | <span title="131,072">128K</span> | <span title="16,384">16K</span> | Reasoning, Function calling | Text | Text |
| Doubao Seed Translation<br><code>doubao-seed-translation</code> | bytedance | <span title="4,096">4K</span> | <span title="3,072">3K</span> | - | Text | Text |
| doubao-seed-1-8<br><code>doubao-seed-1-8</code> | bytedance | - | - | - | - | - |
| SWE-1.6<br><code>swe-1-6</code> | cognition | - | - | Function calling, Reasoning | Text | Text |
| SWE-1.7<br><code>swe-1-7</code> | cognition | - | - | Function calling, Reasoning | Text | Text |
| SWE-2<br><code>swe-2</code> | cognition | - | - | Function calling, Reasoning | Text | Text |
| SWE-2 Flash<br><code>swe-2-flash</code> | cognition | - | - | Function calling, Reasoning | Text | Text |
| SWE-2.1<br><code>swe-2-1</code> | cognition | - | - | Function calling, Reasoning | Text | Text |
| SWE-2.1 Ultrafast<br><code>swe-2-1-ultrafast</code> | cognition | - | - | Function calling, Reasoning | Text | Text |
| Aya Expanse 32B<br><code>c4ai-aya-expanse-32b</code> | cohere | <span title="131,072">128K</span> | <span title="4,096">4K</span> | Function calling | Text | Text |
| Aya Expanse 8B<br><code>c4ai-aya-expanse-8b</code> | cohere | <span title="8,192">8K</span> | <span title="4,096">4K</span> | Function calling | - | - |
| Command<br><code>command</code> | cohere | <span title="4,096">4K</span> | <span title="4,096">4K</span> | Function calling | - | - |
| Command A<br><code>command-a</code> | cohere | <span title="262,144">256K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Command A<br><code>command-a-03-2025</code> | cohere | <span title="262,144">256K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Command A Reasoning<br><code>command-a-reasoning-08-2025</code> | cohere | <span title="262,144">256K</span> | <span title="32,768">32K</span> | Function calling, Reasoning | Text | Text |
| Command A Translate<br><code>command-a-translate-08-2025</code> | cohere | <span title="8,192">8K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Command Light<br><code>command-light</code> | cohere | <span title="4,096">4K</span> | <span title="4,096">4K</span> | Function calling | - | - |
| Command R<br><code>command-r</code> | cohere | <span title="131,072">128K</span> | <span title="4,096">4K</span> | Function calling | - | - |
| Command R (08-2024)<br><code>command-r-08-2024</code> | cohere | <span title="131,072">128K</span> | <span title="4,096">4K</span> | Function calling | Text | Text |
| Command R+<br><code>command-r-plus</code> | cohere | <span title="131,072">128K</span> | <span title="4,096">4K</span> | Function calling | - | - |
| Command R+ (08-2024)<br><code>command-r-plus-08-2024</code> | cohere | <span title="131,072">128K</span> | <span title="4,096">4K</span> | Function calling | Text | Text |
| Command R7B<br><code>command-r7b-12-2024</code> | cohere | <span title="131,072">128K</span> | <span title="4,096">4K</span> | Function calling | Text | Text |
| Command R7B Arabic<br><code>command-r7b-arabic-02-2025</code> | cohere | <span title="128,000">128K</span> | <span title="4,000">4K</span> | Function calling, Structured output | Text | Text |
| North Mini Code<br><code>north-mini-code</code> | cohere | <span title="131,072">128K</span> | - | Function calling | - | - |
| North Mini Code 1.0<br><code>north-mini-code-1-0</code> | cohere | <span title="131,072">128K</span> | <span title="64,000">64K</span> | Function calling | Text | Text |
| North Small Translate<br><code>north-small-translate-09-2026</code> | cohere | <span title="32,768">32K</span> | <span title="16,000">16K</span> | - | Text | Text |
| North Small Translate<br><code>north-small-translate-1-0</code> | cohere | <span title="32,768">32K</span> | <span title="16,000">16K</span> | - | Text | Text |
| Tiny Aya Earth<br><code>tiny-aya-earth</code> | cohere | <span title="8,192">8K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Tiny Aya Fire<br><code>tiny-aya-fire</code> | cohere | <span title="8,192">8K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Tiny Aya Global<br><code>tiny-aya-global</code> | cohere | <span title="8,192">8K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Tiny Aya Water<br><code>tiny-aya-water</code> | cohere | <span title="8,192">8K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Composer 2.5<br><code>composer-2-5</code> | cursor | <span title="200,000">200K</span> | - | Function calling | Text | Text |
| Composer 2.5 Fast<br><code>composer-2-5-fast</code> | cursor | <span title="200,000">200K</span> | - | Function calling | Text | Text |
| DeepSeek R1 Distill Llama 70B<br><code>deepseek-r1-distill-llama-70b</code> | deepseek | <span title="32,768">32K</span> | <span title="16,384">16K</span> | Reasoning | Text | Text |
| DeepSeek R1 Distill Llama 8B<br><code>deepseek-r1-distill-llama-8b</code> | deepseek | <span title="32,768">32K</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| DeepSeek R1 Distill Qwen 1.5B<br><code>deepseek-r1-distill-qwen-1-5b</code> | deepseek | <span title="32,768">32K</span> | <span title="16,384">16K</span> | Reasoning | Text | Text |
| DeepSeek R1 Distill Qwen 14B<br><code>deepseek-r1-distill-qwen-14b</code> | deepseek | <span title="32,768">32K</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| DeepSeek R1 Distill Qwen 32B<br><code>deepseek-r1-distill-qwen-32b</code> | deepseek | <span title="32,768">32K</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| DeepSeek R1 Distill Qwen 7B<br><code>deepseek-r1-distill-qwen-7b</code> | deepseek | <span title="32,768">32K</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| DeepSeek V3.2<br><code>deepseek-v3-2</code> | deepseek | <span title="163,840">160K</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| DeepSeek V4 Flash<br><code>deepseek-v4-flash</code> | deepseek | <span title="1,048,576">1.05M</span> | <span title="393,216">384K</span> | Function calling, Reasoning, Structured output | Text | Text |
| DeepSeek V4 Pro<br><code>deepseek-v4-pro</code> | deepseek | <span title="1,048,576">1.05M</span> | <span title="393,216">384K</span> | Function calling, Reasoning, Structured output | Text | Text |
| DeepSeek-R1<br><code>deepseek-r1</code> | deepseek | <span title="163,840">160K</span> | <span title="32,768">32K</span> | Function calling, Reasoning, Structured output | Text | Text |
| DeepSeek-V3.1<br><code>deepseek-v3-1</code> | deepseek | <span title="163,840">160K</span> | <span title="128,000">128K</span> | Function calling, Reasoning | Text | Text |
| DeepSeek: DeepSeek Pro Latest<br><code>deepseek-pro-latest</code> | deepseek | <span title="1,048,576">1.05M</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| DeepSeek: DeepSeek V3<br><code>deepseek-chat</code> | deepseek | <span title="163,840">160K</span> | - | Function calling, Structured output | Text | Text |
| DeepSeek: DeepSeek V3 0324<br><code>deepseek-chat-v3</code> | deepseek | <span title="163,840">160K</span> | - | Function calling, Structured output | Text | Text |
| DeepSeek: DeepSeek V3.1<br><code>deepseek-chat-v3-1</code> | deepseek | <span title="163,840">160K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| DeepSeek: DeepSeek V3.2 Exp<br><code>deepseek-v3-2-exp</code> | deepseek | <span title="163,840">160K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| siliconflow/deepseek-v3-0324<br><code>deepseek-v3</code> | deepseek | <span title="163,840">160K</span> | <span title="163,840">160K</span> | Function calling, Structured output | Text | Text |
| siliconflow/deepseek-v3.1-terminus<br><code>deepseek-v3-1-terminus</code> | deepseek | <span title="163,840">160K</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| TNG: DeepSeek R1T2 Chimera<br><code>deepseek-r1t2-chimera</code> | deepseek | <span title="131,072">128K</span> | - | Reasoning | Text | Text |
| Google: Gemma 2 27B<br><code>gemma-2-27b-it</code> | google | <span title="8,192">8K</span> | - | Structured output | Text | Text |
| Mercury 2<br><code>mercury-2</code> | inception | <span title="128,000">128K</span> | <span title="50,000">50K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Mercury 2.5<br><code>mercury-2-5</code> | inception | <span title="260,000">260K</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Mercury 3<br><code>mercury-3</code> | inception | <span title="1,000,000">1M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Mercury Edit 2<br><code>mercury-edit-2</code> | inception | <span title="32,000">32K</span> | <span title="8,192">8K</span> | - | Text | Text |
| LFM2.5-24B-A2B<br><code>lfm2-5-24b-a2b</code> | liquidai | <span title="128,000">128K</span> | <span title="8,200">8.2K</span> | Function calling, Reasoning | Text | Text |
| LiquidAI: LFM2.5-24B-A2B<br><code>lfm-2-5-24b-a2b</code> | liquidai | <span title="128,000">128K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| LiquidAI: LFM3-1.7B<br><code>lfm-3-1-7b</code> | liquidai | <span title="262,144">256K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| LongCat-2.0<br><code>longcat-2-0</code> | meituan | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| Llama 3.1 70B Instruct<br><code>llama-3-1-70b</code> | meta | <span title="128,000">128K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Llama 3.1 70B Instruct (US)<br><code>llama3-1-70b-instruct</code> | meta | <span title="128,000">128K</span> | <span title="4,096">4K</span> | Function calling | Text | Text |
| Llama 3.1 8B Instruct<br><code>llama-3-1-8b</code> | meta | <span title="128,000">128K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Llama 3.1 8B Instruct<br><code>llama3-1-8b-instruct</code> | meta | <span title="128,000">128K</span> | <span title="4,096">4K</span> | Function calling | Text | Text |
| Llama 3.3 70B Instruct (US)<br><code>llama3-3-70b-instruct</code> | meta | <span title="128,000">128K</span> | <span title="4,096">4K</span> | Function calling | Text | Text |
| Llama-3.3-70B-Instruct<br><code>llama-3-3-70b</code> | meta | <span title="128,000">128K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Meta: Llama 3.1 70B Instruct<br><code>llama-3-1-70b-instruct</code> | meta | <span title="131,072">128K</span> | - | Function calling | Text | Text |
| Meta: Llama 3.1 8B Instruct<br><code>llama-3-1-8b-instruct</code> | meta | <span title="131,072">128K</span> | - | Function calling, Structured output | Text | Text |
| Meta: Llama 3.2 3B Instruct<br><code>llama-3-2-3b-instruct</code> | meta | <span title="131,072">128K</span> | - | Structured output | Text | Text |
| Meta: Llama 3.3 70B Instruct<br><code>llama-3-3-70b-instruct</code> | meta | <span title="131,072">128K</span> | - | Function calling, Structured output | Text | Text |
| Microsoft: Phi 4<br><code>phi-4</code> | microsoft | <span title="16,384">16K</span> | - | Structured output | Text | Text |
| MiniMax-M2<br><code>minimax-m2</code> | minimax | <span title="204,800">200K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| MiniMax-M2.1<br><code>minimax-m2-1</code> | minimax | <span title="204,800">200K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| MiniMax-M2.5<br><code>minimax-m2-5</code> | minimax | <span title="1,000,000">1M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| MiniMax-M2.5-highspeed<br><code>minimax-m2-5-highspeed</code> | minimax | <span title="204,800">200K</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| MiniMax-M2.7<br><code>minimax-m2-7</code> | minimax | <span title="204,800">200K</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| MiniMax-M2.7-highspeed<br><code>minimax-m2-7-highspeed</code> | minimax | <span title="204,800">200K</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| MiniMax: MiniMax M1<br><code>minimax-m1</code> | minimax | <span title="1,000,000">1M</span> | - | Function calling, Reasoning | Text | Text |
| Codestral (latest)<br><code>codestral-latest</code> | mistral | <span title="256,000">256K</span> | <span title="4,096">4K</span> | Function calling, Structured output, File input | Text | Text |
| Codestral 2<br><code>codestral-2</code> | mistral | <span title="128,000">128K</span> | <span title="8,192">8K</span> | Function calling, Structured output | Text | Text |
| Codestral 25.08<br><code>codestral</code> | mistral | <span title="256,000">256K</span> | <span title="8,192">8K</span> | Function calling, Structured output, File input | Text | Text |
| Devstral 2 123B<br><code>devstral-2-123b</code> | mistral | <span title="262,144">256K</span> | <span title="8,192">8K</span> | Function calling, Structured output | Text | Text |
| Mistral Nemo<br><code>mistral-nemo</code> | mistral | <span title="131,072">128K</span> | <span title="128,000">128K</span> | Function calling, Structured output | Text | Text |
| Mistral: Devstral 2 2512<br><code>devstral</code> | mistral | <span title="262,144">256K</span> | - | Function calling, Structured output, File input | Text | Text |
| Mistral: Mistral Small 3<br><code>mistral-small-24b-instruct</code> | mistral | <span title="32,768">32K</span> | - | Structured output | Text | Text |
| Kimi K2 0905<br><code>kimi-k2-instruct</code> | moonshot | <span title="262,144">256K</span> | <span title="262,144">256K</span> | Function calling | Text | Text |
| Kimi K2 Instruct<br><code>kimi-k2</code> | moonshot | <span title="262,144">256K</span> | <span title="98,304">96K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Moonshot Kimi K2 Instruct<br><code>moonshot-kimi-k2-instruct</code> | moonshot | <span title="131,072">128K</span> | <span title="8,192">8K</span> | Function calling | Text | Text |
| Nous: Hermes 4 405B<br><code>hermes-4-405b</code> | nousresearch | <span title="131,072">128K</span> | - | Reasoning, Structured output | Text | Text |
| Laguna XS 2.1<br><code>laguna-xs-2-1</code> | nvidia | <span title="262,144">256K</span> | <span title="16,384">16K</span> | Function calling, Reasoning | Text | Text |
| llama-3.1-nemotron-safety-guard-8b-v3<br><code>llama-3-1-nemotron-safety-guard-8b-v3</code> | nvidia | <span title="128,000">128K</span> | <span title="4,096">4K</span> | - | Text | Text |
| Mistral: Mixtral 8x22B Instruct<br><code>mixtral-8x22b-instruct</code> | nvidia | <span title="65,536">64K</span> | <span title="13,108">12.8K</span> | Function calling, Structured output, File input | Text | Text |
| Nemotron 3 Ultra<br><code>nemotron-3-ultra-550b-a55b</code> | nvidia | <span title="1,000,000">1M</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Nemotron 3.5 Bolt E4B<br><code>nemotron-3-5-bolt-e4b</code> | nvidia | <span title="65,536">64K</span> | <span title="65,536">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Nemotron 3.5 Lightning 30B<br><code>nemotron-3-5-lightning</code> | nvidia | <span title="1,000,000">1M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Nemotron 3.5 Lightning 30B A3B<br><code>nemotron-3-5-lightning-30b-a3b</code> | nvidia | <span title="262,144">256K</span> | <span title="262,144">256K</span> | Function calling, Reasoning, Structured output | Text | Text |
| NVIDIA Nemotron 3 Super 120B A12B<br><code>nemotron-3-super-120b-a12b</code> | nvidia | <span title="262,144">256K</span> | <span title="32,000">32K</span> | Function calling, Reasoning, Structured output | Text | Text |
| NVIDIA Nemotron 3 Super 120B A12B<br><code>nemotron-super-3-120b</code> | nvidia | <span title="262,144">256K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| NVIDIA Nemotron Nano 3 30B<br><code>nemotron-nano-3-30b</code> | nvidia | <span title="262,144">256K</span> | <span title="8,192">8K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Nvidia Nemotron Nano 9B V2<br><code>nemotron-nano-9b-v2</code> | nvidia | <span title="131,072">128K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| NVIDIA: Nemotron 3 Nano 30B A3B<br><code>nemotron-3-nano-30b-a3b</code> | nvidia | <span title="262,144">256K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| Riva Translate 4B Instruct v2<br><code>riva-translate-4b-instruct-v2</code> | nvidia | <span title="8,192">8K</span> | <span title="4,096">4K</span> | - | Text | Text |
| GPT OSS 120B<br><code>gpt-oss-120b</code> | openai | <span title="131,072">128K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GPT OSS 120B<br><code>gpt-oss-120b-maas</code> | openai | <span title="131,072">128K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GPT OSS 20B<br><code>gpt-oss-20b</code> | openai | <span title="131,072">128K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GPT OSS Safeguard 120B<br><code>gpt-oss-safeguard-120b</code> | openai | <span title="128,000">128K</span> | <span title="16,384">16K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GPT-5 Chat<br><code>gpt-5-chat</code> | openai | - | - | Function calling, Reasoning, Image recognition, Structured output, File input | - | Text |
| gpt-oss-safeguard-20b<br><code>gpt-oss-safeguard-20b</code> | openai | <span title="131,072">128K</span> | <span title="16,384">16K</span> | Function calling, Reasoning, Structured output | Text | Text |
| o3-mini<br><code>o3-mini</code> | openai | <span title="200,000">200K</span> | <span title="100,000">100K</span> | Function calling, Reasoning, Structured output | Text | Text |
| OpenAI: GPT-3.5 Turbo (older v0613)<br><code>gpt-3-5-turbo</code> | openai | <span title="4,095">4K</span> | - | Function calling, Structured output | Text | Text |
| OpenAI: GPT-4<br><code>gpt-4</code> | openai | <span title="8,191">8K</span> | - | Function calling, Structured output | Text | Text |
| Perplexity Sonar Deep Research<br><code>sonar-deep-research</code> | perplexity | <span title="128,000">128K</span> | <span title="32,768">32K</span> | Reasoning | Text | Text |
| Flint<br><code>flint-v1-0</code> | recursive | <span title="262,144">256K</span> | <span title="262,144">256K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Flint v1.1<br><code>flint-v1-1</code> | recursive | <span title="262,144">256K</span> | <span title="262,144">256K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Recursive: Flint Latest (free)<br><code>flint-latest</code> | recursive | <span title="262,144">256K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| Beam 1.0<br><code>beam</code> | reflection | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Beam 1.0 Contributor<br><code>beam-contributor</code> | reflection | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| Reflection: Beam 1.0 501B A23B<br><code>beam-1-0-501b-a23b</code> | reflection | <span title="1,048,576">1.05M</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| Reka Flash 3<br><code>reka-flash-3</code> | reka | <span title="65,536">64K</span> | - | Reasoning, Structured output | Text | Text |
| Extract-1<br><code>scaledown-extract-1</code> | scaledown | <span title="1,000,000">1M</span> | <span title="1,000,000">1M</span> | Structured output | Text | Text |
| Summarize-1<br><code>scaledown-summarize-1</code> | scaledown | <span title="1,000,000">1M</span> | <span title="1,000">1K</span> | - | Text | Text |
| Step 3.5 Flash<br><code>step-3-5-flash</code> | stepfun | <span title="256,000">256K</span> | <span title="256,000">256K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Hunyuan 2.0 Instruct<br><code>hunyuan-2-0-instruct</code> | tencent | <span title="147,456">144K</span> | <span title="16,384">16K</span> | Function calling | - | - |
| Hunyuan 2.0 Thinking<br><code>hunyuan-2-0</code> | tencent | <span title="196,608">192K</span> | <span title="65,536">64K</span> | Reasoning, Function calling | - | - |
| Hunyuan 3<br><code>hy3</code> | tencent | <span title="262,144">256K</span> | <span title="131,072">128K</span> | Reasoning, Function calling | Text | Text |
| Hunyuan 3 Preview<br><code>hy3-preview</code> | tencent | <span title="262,144">256K</span> | <span title="131,072">128K</span> | Reasoning, Function calling | - | - |
| Hunyuan 4 Preview<br><code>hy4-preview</code> | tencent | <span title="1,048,576">1.05M</span> | <span title="65,536">64K</span> | Reasoning, Function calling, Structured output | Text | Text |
| Hunyuan A13B Instruct<br><code>hunyuan-a13b-instruct</code> | tencent | <span title="262,144">256K</span> | <span title="32,768">32K</span> | Reasoning, Function calling | - | - |
| Hunyuan MT2 Lite<br><code>hy-mt2-lite</code> | tencent | <span title="8,192">8K</span> | <span title="4,096">4K</span> | - | Text | Text |
| Hunyuan MT2 Plus<br><code>hy-mt2-plus</code> | tencent | <span title="8,192">8K</span> | <span title="4,096">4K</span> | - | Text | Text |
| Hunyuan MT2 Pro<br><code>hy-mt2-pro</code> | tencent | <span title="8,192">8K</span> | <span title="4,096">4K</span> | - | Text | Text |
| Hunyuan Role<br><code>hy-role</code> | tencent | <span title="32,768">32K</span> | <span title="4,096">4K</span> | - | - | - |
| Hunyuan Role Latest<br><code>hunyuan-role-latest</code> | tencent | <span title="32,768">32K</span> | <span title="4,096">4K</span> | - | - | - |
| Hunyuan T1<br><code>hunyuan-t1</code> | tencent | - | - | Reasoning, Function calling | - | - |
| Hunyuan TurboS<br><code>hunyuan-turbos</code> | tencent | - | - | Function calling | - | - |
| Tencent Code<br><code>tc-code</code> | tencent | - | - | Function calling | - | - |
| Tencent: Hy-MT2-1.8B<br><code>hy-mt2-1-8b</code> | tencent | <span title="8,192">8K</span> | - | - | Text | Text |
| Tencent: Hy-MT2-30B-A3B<br><code>hy-mt2-30b-a3b</code> | tencent | <span title="8,192">8K</span> | - | Structured output | Text | Text |
| Tencent: Hy-MT2-7B<br><code>hy-mt2-7b</code> | tencent | <span title="8,192">8K</span> | - | Structured output | Text | Text |
| Solar Mini 4<br><code>solar-mini4</code> | upstage | <span title="524,288">512K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Solar Mini 4.5<br><code>solar-mini-4-5</code> | upstage | <span title="524,288">512K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Solar Pro 4<br><code>solar-pro4</code> | upstage | <span title="524,288">512K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| Upstage: Solar Pro 4 Contributor<br><code>solar-pro-4-contributor</code> | upstage | <span title="524,288">512K</span> | - | Function calling, Reasoning, Structured output | Text | Text |
| Ampersand v0.1<br><code>ampersand-v0-1</code> | vercel | <span title="1,000,000">1M</span> | <span title="32,768">32K</span> | Function calling, Reasoning | Text | Text |
| Glyph Cluster<br><code>glyph-cluster</code> | vercel | <span title="256,000">256K</span> | <span title="256,000">256K</span> | Function calling, Reasoning | Text | Text |
| Morph V3 Fast<br><code>morph-v3-fast</code> | vercel | <span title="262,144">256K</span> | <span title="16,384">16K</span> | Structured output | Text | Text |
| Morph V3 Large<br><code>morph-v3-large</code> | vercel | <span title="262,144">256K</span> | <span title="16,384">16K</span> | Structured output | Text | Text |
| Schematron V2 Small<br><code>schematron-v2-small</code> | vercel | <span title="128,000">128K</span> | <span title="4,096">4K</span> | Structured output | Text | Text |
| Schematron V2 Turbo<br><code>schematron-v2-turbo</code> | vercel | <span title="128,000">128K</span> | <span title="8,192">8K</span> | Structured output | Text | Text |
| Toast 1<br><code>toast-1</code> | vercel | <span title="131,000">131K</span> | <span title="4,000">4K</span> | Function calling | Text | Text |
| Toolcall<br><code>toolcall</code> | vercel | <span title="1,000,000">1M</span> | - | Function calling | Text | Text |
| Palmyra X4<br><code>palmyra-x4</code> | writer | <span title="122,880">120K</span> | <span title="8,192">8K</span> | Function calling, Reasoning | Text | Text |
| Palmyra X5<br><code>palmyra-x5</code> | writer | <span title="1,040,000">1.04M</span> | <span title="8,192">8K</span> | Function calling, Reasoning | Text | Text |
| Grok 2<br><code>grok-2</code> | xai | <span title="131,072">128K</span> | - | Function calling | - | - |
| Grok 3<br><code>grok-3</code> | xai | <span title="131,072">128K</span> | - | Function calling | - | - |
| Grok 3 Fast<br><code>grok-3-fast</code> | xai | <span title="131,072">128K</span> | - | Function calling | - | - |
| Grok 3 Mini<br><code>grok-3-mini</code> | xai | <span title="131,072">128K</span> | - | Reasoning, Function calling | - | - |
| Grok 3 Mini Fast<br><code>grok-3-mini-fast</code> | xai | <span title="131,072">128K</span> | - | Reasoning, Function calling | - | - |
| Grok 4<br><code>grok-4</code> | xai | <span title="256,000">256K</span> | - | Reasoning, Function calling, Image recognition | - | - |
| Grok 4 Fast<br><code>grok-4-fast</code> | xai | <span title="2,000,000">2M</span> | - | Reasoning, Function calling | - | - |
| Grok 4.1<br><code>grok-4-1</code> | xai | <span title="256,000">256K</span> | - | Reasoning, Function calling | - | - |
| Grok Beta<br><code>grok-beta</code> | xai | <span title="131,072">128K</span> | - | Function calling | - | - |
| Grok Code Fast 1<br><code>grok-code-fast-1</code> | xai | <span title="256,000">256K</span> | - | Function calling | - | - |
| MiMo-V2-Flash<br><code>mimo-v2-flash</code> | xiaomi | <span title="262,144">256K</span> | <span title="65,536">64K</span> | Function calling, Reasoning | Text | Text |
| MiMo-V2-Pro<br><code>mimo-v2-pro</code> | xiaomi | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| MiMo-V2.5-Pro<br><code>mimo-v2-5-pro</code> | xiaomi | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| MiMo-V2.5-Pro-UltraSpeed<br><code>mimo-v2-5-pro-ultraspeed</code> | xiaomi | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| GLM 5 Turbo<br><code>glm-5-turbo</code> | zhipu | <span title="202,800">202.8K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM 5.2 Fast<br><code>glm-5-2-fast</code> | zhipu | <span title="1,000,000">1M</span> | <span title="128,000">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM 5.3<br><code>glm-5-3</code> | zhipu | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM 5.3 Fast<br><code>glm-5-3-fast</code> | zhipu | <span title="1,048,576">1.05M</span> | <span title="262,144">256K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-3-Turbo<br><code>glm-3-turbo</code> | zhipu | <span title="131,072">128K</span> | - | Function calling | - | - |
| GLM-4<br><code>glm-4</code> | zhipu | <span title="131,072">128K</span> | - | Function calling | - | - |
| GLM-4-32B-0414-128K<br><code>glm-4-32b-0414-128k</code> | zhipu | <span title="128,000">128K</span> | <span title="16,384">16K</span> | Function calling, Structured output | Text | Text |
| GLM-4-Air<br><code>glm-4-air</code> | zhipu | <span title="131,072">128K</span> | - | Function calling | - | - |
| GLM-4-AirX<br><code>glm-4-airx</code> | zhipu | <span title="8,192">8K</span> | - | Function calling | - | - |
| GLM-4-Flash<br><code>glm-4-flash</code> | zhipu | <span title="131,072">128K</span> | - | Function calling | - | - |
| GLM-4-FlashX<br><code>glm-4-flashx</code> | zhipu | <span title="131,072">128K</span> | - | Function calling | - | - |
| GLM-4-Long<br><code>glm-4-long</code> | zhipu | <span title="1,024,000">1.02M</span> | - | Function calling | - | - |
| GLM-4-Plus<br><code>glm-4-plus</code> | zhipu | <span title="131,072">128K</span> | - | Function calling | - | - |
| GLM-4.5<br><code>glm-4-5</code> | zhipu | <span title="131,072">128K</span> | <span title="98,304">96K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-4.5-Air<br><code>glm-4-5-air</code> | zhipu | <span title="131,072">128K</span> | <span title="98,304">96K</span> | Function calling, Reasoning | Text | Text |
| GLM-4.5-Flash<br><code>glm-4-5-flash</code> | zhipu | <span title="131,072">128K</span> | <span title="98,304">96K</span> | Function calling, Reasoning | Text | Text |
| GLM-4.6<br><code>glm-4-6</code> | zhipu | <span title="202,752">198K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-4.7<br><code>glm-4-7</code> | zhipu | <span title="202,752">198K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-4.7-Flash<br><code>glm-4-7-flash</code> | zhipu | <span title="202,752">198K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-4.7-FlashX<br><code>glm-4-7-flashx</code> | zhipu | <span title="202,752">198K</span> | <span title="131,072">128K</span> | Function calling, Reasoning | Text | Text |
| GLM-5<br><code>glm-5</code> | zhipu | <span title="204,800">200K</span> | <span title="131,100">131.1K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-5.1<br><code>glm-5-1</code> | zhipu | <span title="204,800">200K</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-5.2<br><code>glm-5-2</code> | zhipu | <span title="1,048,576">1.05M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-5.2<br><code>glm-5-2-maas</code> | zhipu | <span title="1,000,000">1M</span> | <span title="64,000">64K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-5.3 Prime<br><code>glm-5-3-prime</code> | zhipu | <span title="1,000,000">1M</span> | <span title="131,072">128K</span> | Function calling, Reasoning, Structured output | Text | Text |
| GLM-Z1<br><code>glm-z1</code> | zhipu | <span title="131,072">128K</span> | - | Reasoning | - | - |
| GLM-Z1-Air<br><code>glm-z1-air</code> | zhipu | <span title="131,072">128K</span> | - | Reasoning | - | - |
| GLM-Z1-AirX<br><code>glm-z1-airx</code> | zhipu | <span title="131,072">128K</span> | - | Reasoning | - | - |
| GLM-Z1-Flash<br><code>glm-z1-flash</code> | zhipu | <span title="131,072">128K</span> | - | Reasoning | - | - |

</div>

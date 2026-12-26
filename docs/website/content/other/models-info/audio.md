# 语音

数据来自 Cherry Studio 内置模型目录（[provider-registry](https://github.com/CherryHQ/cherry-studio/tree/main/packages/provider-registry)），随应用仓库自动同步；表中 `-` 表示数据源未提供该字段。

上下文长度与最大输出以 K / M 缩写并四舍五入（1K 约为 1,000～1,024 tokens，1M 约为 100 万 tokens），例如 131,072 与 128,000 均写作 128K。悬停可查看完整数值，精确限制请以模型服务商为准。

> **数据更新时间**: 2026-12-24 15:34:04 UTC / 2026-12-24 23:34:04 CST (北京时间)

<div data-models-table="num:2,3;sort:1;search:0,1;cap:4:函数调用,推理,识图,语音识别,语音生成,视频理解,结构化输出,文件输入;in:5:文本输入=文本,图片输入=图片,音频输入=音频,视频输入=视频;out:6:文本输出=文本,音频输出=音频">

| 模型名称 | 服务商 | 上下文长度 | 最大输出 | 能力 | 输入模态 | 输出模态 |
| --- | --- | --- | --- | --- | --- | --- |
| Qwen Audio 3.0 ASR Flash<br><code>qwen-audio-3-0-asr-flash</code> | alibaba | - | - | 语音识别、audio-transcript | 音频 | 文本 |
| Qwen Audio 3.0 Realtime Plus<br><code>qwen-audio-3-0-realtime-plus</code> | alibaba | - | - | 语音识别、语音生成 | 音频 | 音频 |
| Qwen Audio 3.0 TTS Plus<br><code>qwen-audio-3-0-tts-plus</code> | alibaba | - | - | 语音生成 | 文本 | 音频 |
| Qwen-Omni Turbo<br><code>qwen-omni-turbo</code> | alibaba | <span title="32,768">32K</span> | <span title="2,048">2K</span> | 函数调用、识图、语音识别、语音生成、视频理解 | 文本、图片、音频、视频 | 文本、音频 |
| Qwen3-ASR Flash<br><code>qwen3-asr-flash</code> | alibaba | <span title="53,248">52K</span> | <span title="4,096">4K</span> | 语音识别、文件输入 | 音频 | 文本 |
| Qwen3-Omni Flash<br><code>qwen3-omni-flash</code> | alibaba | <span title="65,536">64K</span> | <span title="16,384">16K</span> | 函数调用、推理、识图、语音识别、语音生成、视频理解、文件输入 | 文本、图片、音频、视频 | 文本、音频 |
| Qwen3.5 Omni Flash<br><code>qwen3-5-omni-flash</code> | alibaba | <span title="262,144">256K</span> | <span title="65,536">64K</span> | 函数调用、识图、语音识别、语音生成、视频理解、文件输入 | 文本、图片、音频、视频 | 文本、音频 |
| Qwen3.5 Omni Plus<br><code>qwen3-5-omni-plus</code> | alibaba | <span title="262,144">256K</span> | <span title="65,536">64K</span> | 函数调用、识图、语音识别、语音生成、视频理解、结构化输出、文件输入 | 文本、图片、音频、视频 | 文本、音频 |
| ElevenLabs Music<br><code>elevenlabs-music</code> | elevenlabs | - | - | 语音生成 | 文本 | 音频 |
| ElevenLabs v2.5 Turbo<br><code>elevenlabs-v2-5-turbo</code> | elevenlabs | - | - | 语音生成 | 文本 | 音频 |
| ElevenLabs v3<br><code>elevenlabs-v3</code> | elevenlabs | - | - | 语音生成 | 文本 | 音频 |
| Gemini 2.5 Flash Preview TTS<br><code>gemini-2-5-flash-preview-tts</code> | google | <span title="8,192">8K</span> | - | 语音生成 | 文本 | 音频 |
| Gemini 2.5 Flash TTS<br><code>gemini-2-5-flash-tts</code> | google | <span title="32,768">32K</span> | <span title="16,384">16K</span> | 语音生成 | 文本 | 音频 |
| Gemini 2.5 Pro Preview TTS<br><code>gemini-2-5-pro-preview-tts</code> | google | <span title="8,192">8K</span> | - | 语音生成 | 文本 | 音频 |
| Gemini 2.5 Pro TTS<br><code>gemini-2-5-pro-tts</code> | google | <span title="32,768">32K</span> | <span title="16,384">16K</span> | 语音生成 | 文本 | 音频 |
| Gemini 3.1 Flash Live Preview<br><code>gemini-3-1-flash-live-preview</code> | google | <span title="131,072">128K</span> | <span title="65,536">64K</span> | 函数调用、推理、识图、语音识别、语音生成、视频理解、文件输入 | 文本、图片、音频、视频 | 文本、音频 |
| Gemini 3.1 Flash TTS Preview<br><code>gemini-3-1-flash-tts-preview</code> | google | <span title="8,192">8K</span> | - | 推理、语音生成 | 文本 | 音频 |
| Gemini 3.5 Live Translate Preview<br><code>gemini-3-5-live-translate-preview</code> | google | <span title="16,384">16K</span> | <span title="16,384">16K</span> | 语音识别、语音生成、文件输入 | 音频 | 文本、音频 |
| Gemini 3.5 Transcribe<br><code>gemini-3-5-transcribe</code> | google | <span title="98,304">96K</span> | <span title="32,768">32K</span> | 语音识别、文件输入 | 音频 | 文本 |
| Gemini 3.5 Transcribe Live<br><code>gemini-3-5-transcribe-live</code> | google | - | - | 语音识别、文件输入 | 音频 | 文本 |
| Gemini 3.8 Flash TTS<br><code>gemini-3-8-flash-tts</code> | google | <span title="8,192">8K</span> | - | 语音生成 | 文本 | 音频 |
| Gemini 3.8 Flash-Lite TTS<br><code>gemini-3-8-flash-lite-tts</code> | google | <span title="8,192">8K</span> | - | 语音生成 | 文本 | 音频 |
| Gemini 3.8 Live<br><code>gemini-3-8-live</code> | google | <span title="131,072">128K</span> | <span title="65,536">64K</span> | 函数调用、语音识别、语音生成、文件输入 | 文本、音频 | 文本、音频 |
| Gemini 3.8 Live Extended Thinking<br><code>gemini-3-8-live-extended</code> | google | <span title="131,072">128K</span> | <span title="65,536">64K</span> | 函数调用、语音识别、语音生成、文件输入 | 文本、音频 | 文本、音频 |
| Lyria 3 Clip Preview<br><code>lyria-3-clip-preview</code> | google | <span title="1,048,576">1.05M</span> | <span title="65,536">64K</span> | 识图、语音生成、结构化输出、文件输入 | 文本、图片 | 文本、音频 |
| Lyria 3 Pro Preview<br><code>lyria-3-pro-preview</code> | google | <span title="1,048,576">1.05M</span> | <span title="65,536">64K</span> | 识图、语音生成、结构化输出、文件输入 | 文本、图片 | 文本、音频 |
| MAI-Transcribe 2<br><code>mai-transcribe-2</code> | microsoft | - | - | 语音识别、文件输入 | 音频 | 文本 |
| MAI-Transcribe-2-Streaming<br><code>mai-transcribe-2-streaming</code> | microsoft | - | - | 语音识别、文件输入 | 音频 | 文本 |
| MAI-Voice-2<br><code>mai-voice-2</code> | microsoft | - | - | 语音生成 | 文本 | 音频 |
| MAI-Voice-2-Flash<br><code>mai-voice-2-flash</code> | microsoft | - | - | 语音生成 | 文本 | 音频 |
| MAI-Voice-2.1<br><code>mai-voice-2-1</code> | microsoft | - | - | 语音生成 | 文本 | 音频 |
| MAI-Voice-2.1-Flash<br><code>mai-voice-2-1-flash</code> | microsoft | - | - | 语音生成 | 文本 | 音频 |
| Voxtral Mini (latest)<br><code>voxtral-mini-latest</code> | mistral | - | - | 语音识别、文件输入 | 音频 | 文本 |
| Voxtral Mini Transcribe 3<br><code>voxtral-mini-transcribe-3</code> | mistral | - | - | 语音识别、文件输入 | 音频 | 文本 |
| Voxtral Mini TTS (latest)<br><code>voxtral-mini-tts-latest</code> | mistral | - | - | 语音生成 | 文本 | 音频 |
| Voxtral Small Transcribe 3<br><code>voxtral-small-transcribe-3</code> | mistral | - | - | 语音识别、文件输入 | 音频 | 文本 |
| Voxtral TTS 3<br><code>voxtral-mini-tts-3</code> | mistral | - | - | 语音生成 | 文本 | 音频 |
| magpie-tts-zeroshot<br><code>magpie-tts-zeroshot</code> | nvidia | - | <span title="4,096">4K</span> | 语音识别、语音生成、文件输入 | 文本、音频 | 音频 |
| studiovoice<br><code>studiovoice</code> | nvidia | - | - | 语音识别、语音生成、文件输入 | 音频 | 音频 |
| Whisper Large v3<br><code>whisper-large-v3</code> | nvidia | 448 | 448 | 语音识别、文件输入 | 音频 | 文本 |
| GPT-4o mini Transcribe<br><code>gpt-4o-mini-transcribe</code> | openai | <span title="16,000">16K</span> | <span title="2,000">2K</span> | 语音识别、文件输入 | 音频 | 文本 |
| GPT-4o Transcribe<br><code>gpt-4o-transcribe</code> | openai | <span title="16,000">16K</span> | <span title="2,000">2K</span> | 语音识别、文件输入 | 音频 | 文本 |
| GPT-Live 1<br><code>gpt-live-1</code> | openai | - | - | 函数调用、语音识别、语音生成、文件输入 | 文本、音频 | 文本、音频 |
| GPT-Realtime mini<br><code>gpt-realtime-mini</code> | openai | <span title="32,000">32K</span> | <span title="4,096">4K</span> | 函数调用、语音识别、语音生成、文件输入 | 文本、音频 | 文本、音频 |
| GPT-Realtime-1.5<br><code>gpt-realtime-1-5</code> | openai | <span title="32,000">32K</span> | <span title="4,096">4K</span> | 函数调用、语音识别、语音生成、文件输入 | 文本、音频 | 文本、音频 |
| gpt-realtime-2<br><code>gpt-realtime-2</code> | openai | <span title="128,000">128K</span> | <span title="32,000">32K</span> | 函数调用、语音识别、语音生成、文件输入 | 文本、音频 | 文本、音频 |
| gpt-realtime-2.1<br><code>gpt-realtime-2-1</code> | openai | <span title="128,000">128K</span> | <span title="32,000">32K</span> | 函数调用、推理、语音识别、语音生成、文件输入 | 文本、音频 | 文本、音频 |
| gpt-realtime-whisper<br><code>gpt-realtime-whisper</code> | openai | <span title="16,000">16K</span> | <span title="2,000">2K</span> | 语音识别、文件输入 | 音频 | 文本 |
| OpenAI: GPT Audio<br><code>gpt-audio</code> | openai | <span title="128,000">128K</span> | - | 函数调用、语音识别、语音生成、结构化输出 | 文本、音频 | 文本、音频 |
| OpenAI: GPT Audio Mini<br><code>gpt-audio-mini</code> | openai | <span title="128,000">128K</span> | - | 函数调用、语音识别、语音生成、结构化输出 | 文本、音频 | 文本、音频 |
| Step TTS 2<br><code>step-tts-2</code> | stepfun | - | - | 语音生成 | 文本 | 音频 |
| StepAudio 2.5 ASR<br><code>stepaudio-2-5-asr</code> | stepfun | - | - | 语音识别、文件输入 | 音频 | 文本 |
| StepAudio 2.5 TTS<br><code>stepaudio-2-5-tts</code> | stepfun | - | - | 语音生成 | 文本 | 音频 |
| Suno v3<br><code>suno-v3</code> | suno | - | - | 语音生成 | 文本 | 音频 |
| Suno v3.5<br><code>suno-v3-5</code> | suno | - | - | 语音生成 | 文本 | 音频 |
| Suno v4<br><code>suno-v4</code> | suno | - | - | 语音生成 | 文本 | 音频 |
| Suno v4.5<br><code>suno-v4-5</code> | suno | - | - | 语音生成 | 文本 | 音频 |
| Drama 3<br><code>drama-3</code> | vercel | - | - | 语音生成 | 文本 | 音频 |
| S1<br><code>s1</code> | vercel | - | - | 语音生成 | 文本 | 音频 |
| S2 Pro<br><code>s2-pro</code> | vercel | - | - | 语音生成 | 文本 | 音频 |
| S2.1 Pro<br><code>s2-1-pro</code> | vercel | - | - | 语音生成 | 文本 | 音频 |
| Transcribe-1<br><code>transcribe-1</code> | vercel | - | - | 语音识别、文件输入 | 音频 | 文本 |
| TTS-1<br><code>tts-1</code> | vercel | - | - | 语音生成 | 文本 | 音频 |
| TTS-1 HD<br><code>tts-1-hd</code> | vercel | - | - | 语音生成 | 文本 | 音频 |
| Whisper<br><code>whisper-1</code> | vercel | - | - | 语音识别、文件输入 | 音频 | 文本 |
| Grok STT<br><code>grok-stt</code> | xai | - | - | 语音识别、文件输入 | 音频 | 文本 |
| Grok TTS<br><code>grok-tts</code> | xai | <span title="15,000">15K</span> | <span title="15,000">15K</span> | 语音生成 | 文本 | 音频 |

</div>

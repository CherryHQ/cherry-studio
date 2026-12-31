# Agent Note: Local recognition and translation models for live interpretation

Status: proposed

English | [中文](2026-12-30-local-interpretation-models.zh.md)

## Problem

Offline live interpretation needs two local models at the same time: one that recognises speech while people talk, and one that translates. The local model catalog has neither. Its recognisers either wait for the end of a recording or stop after five minutes, and it has no translation model.

Three more things are missing around them. A caller cannot ask whether a model suits live use and get a reason if it does not. Only one local language model stays loaded, so a translator in that place would push out the user's chat model, or be pushed out by it. And a model that is working can be deleted.

This note covers the models and what is needed to run them side by side. The engine that joins recognition and translation, its settings, microphone capture and cloud services are separate work.

## Current behavior and evidence

- `bundledModelAssets` holds the pinned files, checksums, sources and licences of models that ship with the client. Its speech recognisers are FunASR Nano and Qwen3-ASR. The published chat catalog holds language models only.
- `AsrInferenceService.stream()` accepts only the MLX engine, so live recognition with a downloaded model exists only on Apple silicon with macOS 26.2 or later. Its worker refuses more than 300 seconds of audio. Apple's system recogniser can also stream from macOS 26, in one language at a time.
- Voice adapters declare typed operations, and `voiceCapabilities` is derived from them. Nothing states languages or the longest stream.
- Each inference task runs in its own utility process with one resident model. `LlmInferenceService` replaces its resident model when another one is requested and releases it after an idle time.
- `LocalModelService.remove()` asks a task for a removal guard. Only embedding has one. For every other task, removal stops the worker and cuts off the request in progress.

A trial on an Apple M5 Mac with 32 GB measured both models with the runtimes Cherry already ships:

| Question | Result |
| --- | --- |
| Delay from the end of a phrase to its translation, median | 1.21 s Chinese to English, 1.38 s English to Chinese |
| One hour without a break | 1,103 phrases, none lost, no memory growth, no network connection |
| Memory, both models | About 2.2 GB, of which Hy-MT3 takes 1.64 GB |
| Memory with a new native stream per stretch of speech | Grows, because the garbage collector cannot see native memory. One reused stream does not grow. |
| Longest stretch of speech without a cap | 382 s in one meeting. A 15-second limit cost 0.1 to 0.4 points of accuracy. |

## Bounded context and domain model

- **Live recogniser** — a speech model that returns text while the person is still speaking. Any other recogniser returns text only after a segment has ended.
- **Stretch** — speech between two pauses, as voice detection sees it. It becomes one recognition segment.
- **Recognition segment** — the text of one stretch with the start time of every word. It is open while the person speaks and final afterwards.
- **Translation session** — a period during which one translation model is held in memory, from `openSession` to `close`.
- **Suitability** — the answer to "can this model do this job on this computer?": suitable, or unsuitable with every reason that applies.
- **Removal blocker** — the reason why a model cannot be deleted now.

For example, an engine asks whether Qwen3-ASR suits a live session of two hours in Chinese. The answer is unsuitable, because a stream ends after five minutes. X-ASR is suitable. The same question for Japanese makes X-ASR unsuitable because of the language.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Files, checksums, sources and licences | `bundledModelAssets` in Provider Registry | Both models ship with the client. The published chat catalog does not change. |
| Live recognition | `AsrInferenceService` and the `inference.asr` worker | Returns segments with word times. Does not split sentences or translate. |
| Dictation with X-ASR | A local voice adapter | Turns segments into the existing full-text revisions |
| Translation | `TranslationInferenceService` and a new `inference.translation` worker | Holds one model for one session. Chat never sees it. |
| Languages, live use, longest stream | Shared model facts, with live use derived from the declared operations | A pure function gives the answer. It does not check whether the model is installed. |
| Refusing removal | The task's hooks, asked by `LocalModelService` | Returns a blocker. Settings translate it into text. |

## Invariants

- A translation session and the chat model never unload each other.
- While a session is open its model stays loaded, however long nobody speaks. When it ends, its process ends.
- A translation model never appears in the chat model picker.
- A recognition stream has no length limit, and its memory does not depend on its length.
- The words of a segment, joined together, are exactly its text.
- The final version of a segment is its last version.
- A model never becomes the user's recogniser while another one is ready, unless the user picks it.
- A model that is in use is not deleted, and the caller is told why. An idle model can be deleted even if it is loaded.
- Logs contain no recognised or translated text.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| Open a session when the model is missing or the computer is unsupported | Refused with a reason | Install the model, or choose another |
| Open a session with too little free memory | Refused with a reason. The chat model stays loaded. | Free memory, or unload the chat model |
| Open a session while another one is open | Refused as busy | Close the first one |
| Nobody speaks for an hour | The model stays loaded | None needed |
| The translation worker crashes | The current translation fails. Its memory is freed. | The next translation loads the model again |
| Close, abort, or application quit | Running translations stop and the process ends | Open a new session |
| A stretch reaches 15 seconds | It ends at the next short pause, and after 30 seconds at any point | None needed. Recognition continues in a new segment. |
| The caller pauses | It can ask for the open segment to be finished and keep the stream | Send audio again |
| Delete a model during recognition, a translation session or a chat answer | Refused with the blocker | Finish first, then delete |
| Update the shared `llama-server` during a translation session | Refused with a reason | Close the session, then update |

## Falsifiable assumptions and revisit conditions

- **A second `llama-server` process is affordable.** It costs the memory of one small model. Revisit if two processes on one GPU slow down chat or translation noticeably.
- **One translation session is enough.** Interpretation allows one session at a time. Revisit if another feature needs the model at the same time.
- **Word times are good enough to split sentences.** They run 0.2 to 0.3 seconds late. Revisit if something needs exact times.
- **Chinese and English are enough for live recognition.** Revisit when a live model for other languages is added.
- **Personal repositories stay available.** The single-file copies of X-ASR belong to individuals. Revisit before a release, or as soon as one of them disappears.

## Alternatives considered

- **Load the translator as a second model in the chat process.** It would share one queue, one idle timer and one crash with chat, and need rules for which model may stay. A separate process already gives those guarantees.
- **Add Hy-MT3 to the published chat catalog.** It would appear in the chat model picker, where a model that only translates gives poor answers, and older clients would be offered it too.
- **Extend `transcribe` with segments.** Its revisions carry the whole text, which grows without end in a long session and has no word times. Live segments are a second stream, and dictation folds them into revisions.
- **Use the 480 ms model.** It answers about 0.15 seconds earlier, but makes more errors and needs more computing. Both meet the delay target.
- **Unpack the official X-ASR archive.** It is one `.tar.bz2` file, which the installer cannot unpack. Single-file copies with matching checksums need no new code.
- **Stop the work and delete the model anyway.** That is what happens today. It ends a session in the middle without an explanation.

## Proposal

1. **Catalog.** Add X-ASR-zh-en (960 ms, int8) with its voice detection file, and Hy-MT3-1.8B (Q4_K_M), with pinned revisions, sizes, SHA-256 digests and licences. Both are Apache-2.0. Voice detection is MIT.
2. **Live recognition.** Run X-ASR in the existing recognition worker with the `sherpa-onnx` runtime that Cherry already downloads. `AsrInferenceService.recognize()` returns segments. A voice adapter offers X-ASR for dictation as well.
3. **Suitability.** State languages and the longest stream for Apple, Windows, FunASR, Qwen3-ASR and X-ASR. One function combines them with the platform check and the declared operations. The reasons are: unknown model, unsupported platform, architecture or system version, only after a segment, language, unknown languages, and session too long.
4. **Translation.** Add the model task `translation` and `TranslationInferenceService.openSession()`, which returns `translate()` and `close()`. It reuses the `llama-server` engine and its memory planning with a context of 2,048 tokens. The same kind of check answers for translation directions and says which of them were measured.
5. **Protection.** Recognition, translation and chat tell `LocalModelService` when a model is in use. `local_model.remove` keeps `removed: false` and adds the reason. Settings show it.

## Compatibility and migration

Existing installations, model IDs and preferences stay valid. `local_model.remove` gains an optional field. Deleting a chat model while it is answering is now refused, where it used to cut the answer off. The published registry format does not change, so older clients are not affected.

## Acceptance criteria

- AC1 — The catalog offers both models with pinned revisions, sizes, SHA-256 digests and licences, and the installer installs them from their declared sources. (verification: unit, catalog; integration, real installer)
- AC2 — While a person speaks, X-ASR returns segments with word times, ends a stretch after the limit, and accepts a stream longer than five minutes. (verification: unit, recognition worker)
- AC3 — Dictation works with X-ASR through live revisions and through a finished recording, and automatic selection prefers every other ready recogniser. (verification: unit, voice adapter)
- AC4 — For Apple, Windows, FunASR, Qwen3-ASR and X-ASR the check answers suitable or unsuitable with every reason, and for Hy-MT3 it does so per direction. (verification: unit, model facts)
- AC5 — A chat model and a translation session are loaded together, neither unloads the other, and the translator stays loaded through silence. (verification: unit, inference services)
- AC6 — Close, abort and application stop end the translation process, and after a crash the next translation works. (verification: unit, inference service)
- AC7 — With too little memory, opening a session fails with a reason and the chat model stays loaded. (verification: unit, inference service)
- AC8 — Deleting a model during recognition, a translation session or a chat answer is refused with a reason that settings show, and an idle model is deleted. (verification: unit, model service; renderer)
- AC9 — Updating the shared runtime during a translation session is refused with a reason. (verification: unit, model service)
- AC10 — Both models are installed by the real installer and run side by side with a chat model on macOS, with the memory of every process recorded. (verification: integration, recorded run)

## Risks

- Windows, Linux and Intel Macs run the same code but were not measured. A slow computer may not keep up.
- The owners of the X-ASR copies can delete them. Checksums prevent changed files, not missing ones. A copy in the project's own repositories would remove this risk.
- X-ASR describes its training data only as open-source and collected speech. Its licence allows commercial use, but the sources cannot be checked.
- On a computer with 8 GB of memory, a chat model and a translation session often will not fit together. The refusal explains this, but does not solve it.

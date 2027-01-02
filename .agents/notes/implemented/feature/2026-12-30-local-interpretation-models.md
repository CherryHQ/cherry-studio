# Agent Note: Local recognition and translation models for live interpretation

Status: implemented

English | [中文](2026-12-30-local-interpretation-models.zh.md)

## Problem

Offline live interpretation needs two local models at the same time: one that recognises speech while people talk, and one that translates. The local model catalog had neither. Its recognisers either waited for the end of a recording or stopped after five minutes, and it had no translation model.

Three more things were missing around them. A caller could not ask whether a model suits live use and get a reason if it does not. Only one local language model stayed loaded, so a translator in that place would have pushed out the user's chat model, or been pushed out by it. And a model could be deleted while it was working.

This note covers the models and what is needed to run them side by side. The engine that joins recognition and translation, its settings, microphone capture and cloud services are separate work.

## Current behavior and evidence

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
- **Stop the work and delete the model anyway.** That is what happened before. It ends a session in the middle without an explanation.

## Decision

1. **Catalog.** `bundledModelAssets` holds X-ASR-zh-en (960 ms, int8) with its voice detection file, and Hy-MT3-1.8B (Q4_K_M), with pinned revisions, sizes, SHA-256 digests and licences. Both are Apache-2.0. Voice detection is MIT.
2. **Live recognition.** X-ASR runs in the existing recognition worker with the `sherpa-onnx` runtime. `AsrInferenceService.recognize()` returns segments. The `xAsr` voice adapter offers it for dictation as well.
3. **Suitability.** `checkTranscriptionModel()` combines languages, the longest stream, the platform check and the declared operations for Apple, Windows, FunASR, Qwen3-ASR and X-ASR. The reasons are: unknown model, unsupported platform, architecture or system version, only after a segment, language, unknown languages, and session too long.
4. **Translation.** The model task `translation` has its own service, `TranslationInferenceService`. `openSession()` returns `translate()` and `close()`. It reuses the `llama-server` engine and its memory planning with a context of 2,048 tokens. `checkModel()` answers for a direction and says whether it was measured.
5. **Protection.** `InferenceServiceBase` counts the work of each model from the moment it is accepted. Recognition, translation and chat refuse a deletion while there is any, and an open translation session counts even in silence. `local_model.remove` returns `removed: false` and a `reason`, which settings shows.

## Compatibility and migration

Existing installations, model IDs and preferences stay valid. `local_model.remove` and `ai.voice.model.remove` add a `reason` when a model is kept. The published registry format does not change, so older clients are not affected.

## Consequences

- Chat and translation can be loaded at the same time, at the price of a second `llama-server` process. On an Apple M5 Mac with 32 GB, recognition took 0.3 to 0.5 GB, translation 1.6 GB, and the stand-in for the chat model 5.5 GB (a second Hy-MT3 with a context of 32,768 tokens).
- On a computer with 8 GB of memory, a chat model and a translation session often do not fit together. Opening the session then fails with a reason.
- Deleting a chat model while it answers is refused. It used to cut the answer off. Speech synthesis, OCR and redaction still stop when their model is deleted.
- The single-file copies of X-ASR belong to two individuals who can delete them. Checksums prevent changed files, not missing ones. Voice detection has no ModelScope copy.
- X-ASR describes its training data only as open-source and collected speech. Its licence allows commercial use, but the sources cannot be checked.
- Windows, Linux and Intel Macs run the same code but were not measured.

## Verification

- AC1 — `modelBundles.test.ts`, `BundleInstaller.test.ts` and a recorded run: the installer put both models in place and checked every digest; the files came from local copies, and every declared address reported the expected size
- AC2 — `inferenceEntryStreamingAsr.test.ts`, `recognize.test.ts`, `recognizedText.test.ts`: word times, the limit of a stretch, one reused stream, and more than five minutes of audio
- AC3 — `xAsr.test.ts`, `localAdapters.test.ts`, `voiceConfiguration.test.ts`: dictation in both ways, and the place at the end of automatic selection
- AC4 — `modelSuitability.test.ts`, `localTranslation.test.ts`: every reason for the five recognisers, the directions of Hy-MT3, and which of them were measured
- AC5 — `TranslationInferenceService.test.ts` and the recorded run: chat and translation stay loaded beside each other, also through silence
- AC6 — `TranslationInferenceService.test.ts`: close, abort, application stop and a crash
- AC7 — `TranslationInferenceService.test.ts`: too little memory gives a reason and leaves the chat model loaded
- AC8 — `InferenceServiceBase.test.ts`, `LlmInferenceService.test.ts`, `LocalModelService.test.ts`, `LocalModelsSection.test.tsx`: refusals with their reasons, and deletion of an idle model
- AC9 — `LocalModelService.test.ts`, `LocalModelsSection.test.tsx`: the shared server is not updated during a session, and settings says why
- AC10 — a recorded run of the production worker bundles in plain Node on macOS: 65 seconds of synthetic speech were recognised and translated while a second Hy-MT3 in the chat service gave 33 answers; no process was replaced, deletion was refused, and closing the session ended the translation process

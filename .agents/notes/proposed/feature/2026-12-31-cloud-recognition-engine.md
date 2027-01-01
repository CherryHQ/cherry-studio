# Agent Note: Cloud recognition with the user's translation model

Status: proposed

English | [中文](2026-12-31-cloud-recognition-engine.zh.md)

## Problem

The [first cloud engine](2026-12-31-cloud-interpretation-engine.md) hears and translates in one model. People cannot choose who translates, both directions need two connections and cost twice, and a term that the model gets wrong stays wrong.

Many people have already chosen a translation model in Cherry, with a prompt of their own. A service that only recognises speech can pass its text on to that model. This note covers such an engine: recognition by Alibaba's `qwen-audio-4-asr-streaming`, translation by the model that Cherry uses for translation.

It brings a question that no engine had before: audio goes to one service and text to another. People have to see both.

Spoken translation, a list of special words and other recognition services are separate work.

## Current behavior and evidence

- The shared part of the first engine keeps connections alive, holds sound and reports gaps. It does not know a protocol, but expects one target language for each connection and translations from the service.
- The [local engine](../../implemented/feature/2026-12-31-local-interpretation-engine.md) turns recognised words into clauses, translates one after another and writes captions. Its rules only know Chinese and English.
- `translateService` finds the translation model, its prompt and its settings. It sends the answer to a window. In the main process, `AiService.generateText` answers directly. Without `maxRetries: 0`, it may try another key or another model that the user has set as a fallback for chats.
- Cherry sends Qwen-MT models no target language ([#19701](https://github.com/CherryHQ/cherry-studio/issues/19701)), so they cannot interpret yet.
- The open pull requests [#27119](https://github.com/CherryHQ/cherry-studio/pull/27119) to [#27124](https://github.com/CherryHQ/cherry-studio/pull/27124) bring cloud voice: conversations, speech output and the recognition of finished recordings. They have no live recognition and no Alibaba provider. Their WebSocket helper drops sound on a slow line and reports every refusal as a network error, which is right for a conversation and not for captions.

The documentation of `qwen-audio-4-asr-streaming` was read on 2026-12-31: the [connection](https://platform.qianwenai.com/docs/api-reference/speech-recognition/qwen-audio-asr-streaming/websocket-api), [client events](https://platform.qianwenai.com/docs/api-reference/speech-recognition/qwen-audio-asr-streaming/client-events), [server events](https://platform.qianwenai.com/docs/api-reference/speech-recognition/qwen-audio-asr-streaming/server-events), [models](https://platform.qianwenai.com/docs/developer-guides/speech/speech-to-text-models), [prices](https://platform.qianwenai.com/docs/developer-guides/getting-started/model-prices) and [limits](https://platform.qianwenai.com/docs/developer-guides/administration/rate-limits). Nothing has been tried against the service yet.

| Question | What the documentation says |
| --- | --- |
| Connection | `wss://<host>/api-ws/v1/inference`, with the same key and host as the first engine. `run-task`, then `task-started`, then sound as binary messages. |
| Regions | Beijing and Singapore |
| Languages | 153 are recognised. 30 of them can be named in advance. |
| Text while someone speaks | For Chinese, English, Japanese, Korean, Portuguese, Spanish and Indonesian. If another language is named, only finished sentences arrive. |
| Revisions | The text of an open sentence can change. Each word says whether it is fixed. |
| Language | Named at the end of a sentence, if the service is sure |
| Times | Start and end of each sentence and each word, from the first sound of the task |
| Speakers | By invitation only |
| End of a sentence | After 0.8 seconds of silence; 0.2 to 6 seconds can be set |
| Long silence | The connection stays open if `heartbeat` is set and sound keeps coming |
| End | `finish-task` completes what is open, then `task-finished` arrives |
| Refusals | `task-failed` with a code and a message |
| Price | By time, from the first sound to the end of the last sentence, silence in between included: ¥0.00025 a second in Beijing, ¥0.000365 in Singapore |

An hour costs about ¥0.90 in Beijing for both directions together, and the translation model in addition. A clause needs about 200 tokens with Cherry's own prompt, and an hour of speech has about 600 clauses. Both numbers are assumptions.

## Bounded context and domain model

The terms of the first engine stay. New are:

- **Recogniser** — a service that writes down what it hears and does not translate. Here Alibaba Cloud in one region.
- **Translator** — the model that is set for translation in Cherry, with its provider. It receives text and no sound.
- **Fixed word** — a recognised word that the service will not change any more.
- **Clause** — a piece of a sentence that is long enough to translate. A clause is one caption segment, as in the local engine.

For example, a session interprets between Chinese and English. One connection hears everybody. Lin says a long Chinese sentence. As soon as its first clause is fixed, it goes to the translator, and its translation appears while Lin goes on. Then Tom answers in English, on the same connection, and his clauses are translated into Chinese.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Connection, held sound, reconnecting, gaps of recognition | The shared part in `cloudEngine`, with one lane for the whole session | Gets its sentences without a translation |
| Messages and refusals of the recogniser | A link of its own in `cloudEngine/qwen` | Reports utterances with their words. Never reconnects by itself. |
| From words to captions: clauses, direction, order of translations, segments, gaps of translation | A part that both engines share, outside of both | Knows neither a service nor a model |
| Which model translates, its prompt and settings | `translateService` | Read once, when a session starts |
| The request to the model | `AiService.generateText` | No window takes part |
| Showing who receives audio and text | The caption window and the plugin's pages | The engine only reports both |

### What the local engine has to open up

| Part | Today | Needed for both |
| --- | --- | --- |
| `clauses.ts`: `SpokenLanguage`, `spokenLanguage()` | Chinese or English, judged by the letters | The language comes from outside, as a BCP 47 tag |
| `clauses.ts`: `LIMITS`, `isComplete()` | One limit for Chinese in characters, one for English in words | One limit for scripts that put no spaces between words, such as Chinese, Japanese and Thai, and one for all others |
| `clauses.ts`: marks that end a clause | Chinese and English punctuation | The sentence and clause marks of every script, such as `؟`, `।` and `،` |
| `clauses.ts`: `FILLERS` | "um" and its Chinese relatives | May stay: a filler in another language is translated |
| `clauses.ts`: `TimedWord` | Start only, so a clause ends where its last word begins | An optional end |
| `recognizedText.ts`: `speechSeparator()` | No space between Chinese and Japanese letters | Also none for Thai, Lao, Khmer and Burmese |
| `TranslationQueue.ts`: session and errors | The local model and its `TranslationError` | A function that translates one text, and a rule from outside that says whether a failure skips the clause, is tried again or ends the session |
| `TranslationQueue.ts`: order | One clause at a time | A number that can be two, because a distant model answers more slowly |
| `RestartLimit.ts` | Starts a local model again at most once a minute | Stays with the local engine |
| `LocalEngineRun.ts`: `showRest`, `close`, `complete`, `revise`, `direction`, `reportGap` | Inside the local run | A class of its own that turns clauses into segments. Waiting for silence stays in the local run, because a cloud service ends sentences by itself. |

All of it moves to one folder beside the two engines. With Chinese and English, the local engine has to behave as before.

## Invariants

Those of the first engine hold here as well. In addition:

- Sound goes only to the recogniser, and recognised text only to the translator.
- A session keeps its translator until it ends, even if somebody chooses another one in the settings meanwhile. No failure leads to another model, another key or another provider, also not to a fallback that is set for chats.
- Both names are known before the first sound is sent, and are in each `state` event.
- A caption that was sent to the translator does not change its original any more.

## Lifecycle, failure, and recovery

Everything about the connection is as in the first engine. What differs:

| Event | Result | Recovery |
| --- | --- | --- |
| No usable translation model: none set, its provider switched off, a Qwen-MT model, or one that passes requests on to other models | Status `needs-translation-model` and, at a start, `translation_model_required` | Cherry's settings for default models |
| Both the key and the translation model are missing | `needs-key` first | One after the other |
| The translator refuses the key, the account or the model | `failed` with `translation_refused`. The originals stay, and the open clauses become a `not-translated` gap. | The settings of the translator's provider |
| The translator is busy, slow or cannot be reached | The clause is tried once more after two seconds. Then it stays without a translation, as a `not-translated` gap. | Automatic |
| No clause could be translated for one minute | `failed` with `translation_unavailable`, because the audio would be paid for and sent without a use | Start again |
| More than ten clauses wait | The oldest stay without a translation, as a `not-translated` gap | Automatic |
| The answer is empty or much longer than a translation can be | The clause counts as not translated | Automatic |
| The connection breaks within a sentence | Fixed words stay and are translated. The rest is sent again. | Automatic |
| Silence for hours | The connection stays open | None needed |
| Pause or a new direction | The recogniser completes the open sentence, and its clauses are still translated | None needed |
| Stop | The same, within 4.5 seconds. What is not translated by then is a `not-translated` gap. | None needed |

## Falsifiable assumptions and revisit conditions

- **Words become fixed while somebody is still speaking.** Otherwise a clause can only be cut at the end of a sentence, and captions wait as long as people talk without a pause. Revisit the length of silence, or translate text that may still change.
- **Naming both languages makes the recogniser choose between them**, and does not force a third language into one of them without a sign.
- **A clause by itself is enough to translate well.** The translator sees no earlier sentences. Revisit if names and pronouns go wrong in the comparison with the first engine.
- **The usual translation model answers within a second or two.** Nobody has measured it. Revisit if the delay from the end of a clause to its translation is over four seconds in one of ten cases; then show the translation as it is written.
- **The free model that Cherry sets for new users allows 600 requests an hour.** If not, the engine has to say so before a session starts.

## Alternatives considered

- **OpenAI's `gpt-realtime-translate` first.** It needs another key and a connection for each direction, always returns speech, names neither speakers nor languages, and translates into 13 languages only. It stays the next engine after this one.
- **A translation model of its own for interpretation.** A second setting for the same thing. People who want another model can change Cherry's.
- **Send the text through the stream that windows use.** The engine runs without a window.
- **Translate whole sentences only.** Better translations, but a speaker who does not pause has no captions for half a minute.
- **Translate unfixed text again and again.** Faster, but every revision costs a request, and captions would change after they were read.
- **Copy the clause rules from the local engine.** The two would drift apart with every correction.
- **Build on the open voice pull requests.** They are not merged, and have no live recognition. Once they are, this engine can use their list of models and their way from a model to its address and key.
- **`fun-asr-realtime` or `qwen3-asr-flash-realtime`.** The first costs more and knows fewer languages, the second has no times.
- **Let the recogniser polish the text.** It removes repetitions, but also changes what was said, and cannot be combined with speakers later.

## Proposal

1. **Captions from words.** The shared part from the table above, first without any change for the local engine, then with more languages.
2. **One lane without a target.** A link may leave the translation to others. The shared part of the first engine then uses one lane for the whole session and passes its utterances to part 1.
3. **Recognition link.** The protocol above, with `heartbeat`, both languages of the session in `language_hints`, and the far-field setting that the service uses by default. Fixed words are settled text, others tentative.
4. **Translator.** `translateService` says which model, prompt and settings apply, for a caller without a window. The request goes out with `maxRetries: 0`, and without reasoning if the model allows that.
5. **Two engines**, for Beijing and Singapore, with the rules of the first engine for the key and the address. They are named after both models, for example "Qwen Audio ASR + DeepSeek Chat".
6. **Languages.** The 30 that can be named in advance, each into each. The direction follows from the language of a clause: by its script after four words or characters, otherwise when the service names it at the end of the sentence. What is already in the target language is its own translation. For languages without text during speech, the tooltip for languages with the same script applies as well.
7. **Contract.** A cloud engine can have a `translator`: the name of the model, the name of its provider, its `providerId`, and whether it runs on this computer. The status gains `needs-translation-model`. Reasons gain `translation_model_required`, `translation_refused` and `translation_unavailable`, each with a text in every language.
8. **What the mark in the caption window needs.** Today the [mark](2026-12-30-interpretation-caption-window.md) names one service. With a `translator` it has to:
   - name both, the recogniser first: "Alibaba Cloud (Beijing) + DeepSeek" beside the captions, and as a sentence, "Audio is sent to Alibaba Cloud (Beijing), text to DeepSeek";
   - name one service once if it receives both: "Audio and text are sent to …";
   - say that the text stays on this computer if the translator runs here. Only Ollama, LM Studio and OpenVINO Model Server count, with an address on this computer and no model that Ollama runs on its own servers. Any other program here may pass text on, so its name is shown;
   - keep both names readable in a narrow window. If there is no room, they go below each other. Neither may be cut off completely;
   - say while paused that no audio is being sent, as today. The last clauses may still be translated then, and this stays true;
   - give screen readers the full sentence;
   - lead from `translation_refused` to the provider of the translator, not to the one of the recogniser, and from `translation_model_required` to the settings for default models.

   This engine should not reach people before the mark can do this.
9. **What the plugin's pages need.** The engine's card names both services in its privacy row, and the translation model with a link that changes it. Its cost row says that the recognition and the model are charged separately. The status is read again when the translation model changes.

## Compatibility and migration

No preference is added. An engine without a `translator` looks the same as before. The translation model, its prompt and its settings stay where they are and are only read.

## Acceptance criteria

- AC1 — The local engine makes the same captions from Chinese and English as before the shared part existed. (verification: its existing unit tests, unchanged)
- AC2 — Clauses are cut in scripts with and without spaces and at the marks of their own script, and a clause has the end of its last word. (verification: unit)
- AC3 — One connection serves both directions. Each clause is translated into the other language once its own is known, and what is already in the target language is not sent to the translator. (verification: unit)
- AC4 — Words that are not fixed are shown as tentative and never translated, and the original of a clause that was sent does not change. (verification: unit)
- AC5 — Without a usable translation model the engine reports `needs-translation-model`, and neither sound nor text is sent. (verification: unit)
- AC6 — A session uses the model and prompt from its start until its end, with one request for each attempt, and never a fallback or another key. (verification: unit)
- AC7 — A refusal of the translator ends the session with `translation_refused`; a passing failure is tried once more and then leaves a `not-translated` gap; one minute without any translation ends it with `translation_unavailable`. (verification: unit)
- AC8 — After a lost connection, fixed words are translated, the rest is sent again or reported as a gap, and no clause appears twice. (verification: unit)
- AC9 — Pausing, changing the direction and stopping complete the open sentence and its translations, and stopping ends within five seconds. (verification: unit)
- AC10 — Each `state` event of a session names the recogniser, the translator and the providers of both. (verification: unit)
- AC11 — Logs and errors of the engine contain neither a key nor any caption text. (verification: unit)
- AC12 — The mark and the engine's card name both services as described, and a failure leads to the settings that can put it right. (verification: renderer)
- AC13 — A recorded run against the real service shows that the protocol and the assumptions hold, and compares delay, errors and cost with the first engine and the local one. (verification: recorded run)

## Risks

Nothing was tried with a real key. The quality depends on a model that we do not choose, and a model that thinks before it answers can be too slow for captions. Text goes to a second company, which people may not expect from an engine that they chose for its recognition; the mark and the card are there for that. Most languages have no text while somebody speaks, so for them this engine is slower than the first one. Without speakers, the captions of a meeting do not say who spoke. Moving rules out of the local engine can change it by mistake, which AC1 has to catch.

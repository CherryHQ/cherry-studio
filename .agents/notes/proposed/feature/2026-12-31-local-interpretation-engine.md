# Agent Note: Local engine for live interpretation

Status: proposed

English | [中文](2026-12-31-local-interpretation-engine.zh.md)

## Problem

A live interpretation session has a contract for engines, a caption window and, soon, a microphone. Its only engines replay invented conversations. The two local models that could do the work, X-ASR for recognition and Hy-MT3 for translation, can run side by side, but nothing joins them.

Joining them is more than passing text along. Recognised text has to be cut into pieces that are worth translating, and the pauses that voice detection finds are poor places to cut. A meeting lasts for hours, so a model can fail, fall behind or run out of memory in the middle. And a caption that is silently incomplete is worse than none.

This note covers the engine, the settings it reads and the query that settings pages need. The settings page, the caption window, microphone capture and cloud engines are separate work.

## Current behavior and evidence

- `InterpretationEngine` is the contract from the [session decision](2026-12-30-live-interpretation-session.md): `write`, `pause`, `resume`, `stop` and optionally `setDirections`. The service owns states and transcript; the engine owns buffering and recovery.
- `AsrInferenceService.recognize()` and `TranslationInferenceService.openSession()` come from the [local models decision](../../implemented/feature/2026-12-30-local-interpretation-models.md). The recogniser has its own voice detection. Its text only grows, and it reports when each word was spoken.
- An engine is `ready`, `needs-download`, `needs-key` or `unsupported`. Nothing says that a model is being installed or that memory is short.

A trial on an Apple M5 Mac measured the same two models in a separate script:

| Question | Result |
| --- | --- |
| Delay from the end of a phrase to its complete translation, median | 1.36 s Chinese to English, 1.45 s English to Chinese |
| Error rate in three Chinese meetings from a room microphone | 15.3% where one person speaks, 30.8% with every speaker |
| Stretches of speech whose text ends with a sentence mark | 0% to 29%, depending on the recording |
| Unfinished stretches that continue within 1.5 s of the last word | 35 of 39 long and 5 of 9 short ones with headsets, 15 of 15 and 2 of 2 in a Chinese meeting |
| Sentence starts cut or lost with a room microphone and the recogniser's own voice detection | 4.1 of 100 with 0.5 s of look-back, 1.7 with 1 s |
| Time in pauses that still goes to the recogniser with these settings | 86% |

## Bounded context and domain model

- **Stretch** — speech between two pauses, as the recogniser's voice detection sees it.
- **Look-back** — audio from before a stretch was noticed that the recogniser still receives, so that the first syllable is not lost.
- **Clause** — a piece of the original worth translating: a sentence, a long enough part of one, or what is left when nobody goes on. A clause is one caption segment.
- **Rest** — words after the last clause that do not form one yet. It is shown while it grows.
- **Audio time** — the position in the sound that the recogniser has reached. Every wait is measured in it, not on a clock.
- **Role** — the part a model plays in the engine: `recognition` or `translation`.

For example, someone says "Now we are developing a remote", hesitates for a second, and continues "that people like." The recogniser returns two stretches. The first has no sentence mark, so it stays a rest. The second arrives before the wait is over and completes it. One clause is translated, not two halves.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Joining recognition and translation, clauses, waiting audio, gaps, restarting a model | The local engine in `src/main/ai/interpretation/localEngine` | Emits events only. Holds nothing while no session runs. |
| Speech detection, look-back, words and their times | `AsrInferenceService` and its worker | Reports text, progress and the end of a stretch. Decides nothing about sentences. |
| Holding the translation model | `TranslationInferenceService` | One session, closed by the engine |
| Whether a model suits this computer and these languages | The shared suitability checks | The engine asks and passes the reasons on |
| Installation, progress, removal | `LocalModelService` and `local_model.*` | The engine only reads the status |
| Which models are used | Two preferences | Read when a session starts. Changing them does not touch a running session. |

The engine needs no separate speech detector. It expects continuous sound. The recogniser brings the detector it was measured with, which only decides what to listen to, and clauses end by their text. The shared detector serves the listening state that windows show.

## Invariants

- Sound and text stay on this computer. No failure leads to a cloud service or to another model.
- The end of a stretch does not end a sentence. A clause ends at a punctuation mark, at a length limit, or when no new word follows.
- No sound is recognised twice, whatever the look-back is.
- Every clause gets a translation or belongs to a gap. Sound that never reached the recogniser belongs to a gap.
- The settled original of an open clause only grows.
- Waiting audio and waiting clauses are limited. Memory does not depend on how long a session is.
- Both models are out of memory after the session ends, for whatever reason it ends.
- A preference keeps its value when its model is deleted.
- Logs contain no recognised or translated text.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| Start while a model is missing, is being installed, or does not suit the computer | Refused as `model_required`, `model_installing` or `unsupported` | Install, wait, or choose another model |
| Start with too little free memory | `failed` with `insufficient_memory`. Neither model stays loaded. | Free memory, then start again |
| Someone hesitates in the middle of a sentence | The rest waits for 0.8 s of silence, or 2 s while voice detection hears something, and is joined with what follows | None needed |
| Nobody goes on | The rest becomes a clause and is translated | None needed |
| Pause | The open clause is finished and translated | Resume |
| Audio jumps, or none arrives for two seconds | The open clause is finished, and times continue at the new position | None needed |
| The direction changes | The open clause is finished in the old direction. Audio that arrives meanwhile waits and is then recognised. | None needed |
| The recogniser fails | What was recognised is translated. Sound that the failed process had not answered yet is a `not-recognized` gap. It is loaded again while new audio waits. | Automatic |
| The recogniser falls 30 s behind | The waiting audio is dropped as a `not-recognized` gap. If it has not answered for 10 s, it counts as failed. | Automatic |
| A translation fails | It is tried once more, which loads the model again if its process is gone | Automatic |
| More than ten clauses wait for a translation, or a clause is too long | The oldest ones keep their original only, with a `not-translated` gap | Automatic |
| The same model fails twice within a minute, or the same clause twice | What was not recognised or translated becomes a gap, then `failed` with a reason. The captions stay. | Start again |
| Stop | Everything heard is recognised and translated. What is not ready after 4.5 s becomes a gap, because the service waits for five. | None needed |
| The session ends in any way | Both models are released at once | None needed |

A stretch in which voice detection heard something but the recogniser wrote nothing is not reported: it is noise far more often than speech.

## Falsifiable assumptions and revisit conditions

- **Word limits from the trial suit other speakers.** Clauses may end at a comma after six Chinese characters or five English words, and must end after 32 or 22. Revisit with recordings of fast speakers.
- **Waiting 0.8 s joins what belongs together.** The wait begins when the last word is written, about 0.9 s after it was spoken, so it covers the 1.5 s in the table. With 1.5 s instead, half of the English translations came 0.2 s later in a four-minute recording, and no sentence was cut better. Waiting less than 2 s while something is still heard cut sentences in the middle. Revisit with speakers who hesitate more.
- **One second of look-back is worth sending more of each pause.** Without it, more than twice as many sentence starts are cut. It is a setting of the call. Revisit when the recogniser gets a newer voice detector: with Silero v6.3 the trial lost 0.3 of 100 starts with half a second.
- **Counting characters tells Chinese from English.** Revisit when a third language is added.
- **One restart a minute is enough.** Revisit if a computer recovers from repeated failures.

## Alternatives considered

- **Cut at every pause.** Simplest, and what voice detection suggests. In the trial it cut most stretches in the middle of a sentence, and half sentences are what the translator gets wrong.
- **Wait for a sentence mark only.** Speakers who hesitate would wait for a long time, and the recogniser often leaves the last mark out.
- **Use the shared speech detector for cutting.** It would be a second opinion on the same sound, with settings that nobody measured together with this recogniser.
- **Wait for the engine's work in `pause` and `setDirections`.** The service lets a stop wait for them and ends the session after five seconds, so a slow recogniser could hide what is missing. Both return at once, and the work keeps its order, so the contract lets an engine resolve before the open segment is settled.
- **Measure waiting on a clock.** On a slow computer the recogniser lags behind, and sentences would be cut because text is late, not because the speaker stopped.
- **Translate while a sentence is still open.** The translation would appear sooner and then change. The recogniser is stable but the translation of half a sentence is not.
- **Replay the last seconds after a failure.** It could recover some words, but might write others twice. A reported gap is honest and simple.
- **One preference for the pair.** Settings would have to know every combination. Two roles can be changed one at a time.

## Proposal

1. **Recognition.** `recognize()` takes the detection threshold and the look-back as options. The defaults stay at 0.2 and 0.5 s for dictation; the engine asks for 1 s. Besides segments it reports how far it has listened, whether someone is speaking, and when a `settle()` is done.
2. **Engine.** `local` registers in `InterpretationSessionService`. It cuts clauses, translates them one after another, and emits one segment per clause: first the growing original, then the translation. In a session with one direction, speech that is already in the target language appears unchanged as its own translation.
3. **Contract.** Engines gain the status `installing`; errors gain `model_installing` and `insufficient_memory`; gaps gain `not-recognized` and `not-translated`. The caption window has a text for each.
4. **Preferences.** `feature.interpretation.local.recognition_model` and `feature.interpretation.local.translation_model` start with X-ASR and Hy-MT3.
5. **Query.** `ai.interpretation.engine.list_models` returns the installable models for each role: name, languages, whether it is selected, recommended and measured, and every reason why it cannot be used. Recognisers of the operating system are left out, because the engine cannot use them. Installation state stays in `local_model.statuses`.

## Compatibility and migration

Two preferences are added, nothing is renamed. Dictation with X-ASR keeps its settings and results. Scripted engines are not affected.

## Acceptance criteria

- AC1 — Speech in either language, or in both during one session, becomes captions: the original grows while someone speaks and its translation follows clause by clause. (verification: unit)
- AC2 — The engine says that a model is missing, being installed or unsuitable, or that memory is short, and never offers another engine or model instead. (verification: unit)
- AC3 — An unfinished sentence is joined with the words that follow in time and translated on its own otherwise. In silence they have 0.8 seconds after its last word was written. While voice detection keeps hearing something they have 2 seconds after that word, and when it hears something again, 2 seconds from then. (verification: unit)
- AC4 — The look-back and the threshold can be set for each stream, and no sound is recognised twice. (verification: unit)
- AC5 — Sound that is not recognised and clauses that are not translated are reported as gaps, and waiting audio and clauses are limited. (verification: unit)
- AC6 — A model that fails is loaded again once, no sound that arrives meanwhile is lost, and what the failed process had not answered is reported; a second failure within a minute ends the session with a reason. (verification: unit)
- AC7 — Pausing and stopping finish the open clause, and changing the direction loses no sound. (verification: unit)
- AC8 — Both models leave memory when the session ends by a stop, a failure, an abort or application quit. (verification: unit; integration, recorded run)
- AC9 — The two preferences choose the models and keep their value when a model is deleted, and the query lists every installable model of each role with its languages and the reasons against it. (verification: unit)
- AC10 — The caption window says in every language why speech is missing and why a session could not start. (verification: renderer)
- AC11 — With recorded public speech at normal speed, half of the translations are complete within 2 seconds and 90% within 4 seconds in each direction, and the error rate is within one point of the trial. (verification: integration, recorded run)
- AC12 — An hour of recorded speech runs without a lost clause and without growing memory. (verification: integration, recorded run)

## Risks

- While a session runs, any other local speech recognition waits for it, because all recognisers share one process.
- Each restart costs the time to load a model: one to three seconds on the computer that was measured, 13 on the first start after an installation, and more on others. Captions are late by that time. Beyond 30 seconds sound is lost, which is reported.
- Languages other than Chinese and English, music, and people who talk over each other are not handled. The recogniser writes one voice at a time.
- Windows, Linux and computers without a GPU run the same code but are not measured here.

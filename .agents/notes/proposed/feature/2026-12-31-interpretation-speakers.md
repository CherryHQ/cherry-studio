# Agent Note: Telling speakers apart in live interpretation

Status: proposed

English | [中文](2026-12-31-interpretation-speakers.zh.md)

## Problem

In a conversation, captions without names are hard to follow: nobody can see who asked and who agreed. The caption window, the transcript and copied text can already show a speaker, but nothing finds out who is speaking. Only an engine may set the speaker of a caption, and only together with its text. The local engine cannot do that, and it cuts captions by their words, so one caption can hold two people.

This note covers numbering the voices of a session, naming a number, and ending a caption where the voice changes. It works with every engine.

What a voice sounds like stays in the memory of one process and is gone when the session ends. The Spec leaves out everything that recognises a person: enrolling people, storing what a voice sounds like, and finding someone again in a later session. That is sensitive personal data. It needs a legal check first and a decision of its own.

## Current behavior and evidence

- `CaptionSegment.speaker` exists in the [session contract](2026-12-30-live-interpretation-session.md), with an ID, an optional name and how certain the match is. Windows number speakers in the order of their captions.
- A published caption only changes when the engine sends a higher revision. The [caption window](2026-12-30-interpretation-caption-window.md) leaves a finished caption on the screen as it is.
- All sound passes through `InterpretationSessionService.writeAudio()`, and only the engine receives it.
- The [local engine](../../implemented/feature/2026-12-31-local-interpretation-engine.md) ends a clause at a punctuation mark, at a length limit, or when nobody goes on.

Two models were compared on public meeting recordings with exact speaker labels, on an Apple M5 computer. Both received the sound piece by piece, as in a session.

| | CAM++ | Nemotron 3 Diarization |
| --- | --- | --- |
| What it does | Describes one piece of speech as numbers. Comparing and counting voices is left to the application. | Says every 10 ms which of up to eight voices speak, also several at once |
| Licence | Apache-2.0 | [OpenMDW-1.1](https://openmdw.ai/license/1-1/): any use, and whoever distributes copies includes the agreement and the notices of origin |
| Download | 28 MB | 83 MB |
| Time with a wrong, missing or invented speaker, first ten minutes of a room microphone | 24.7%, although it was told where speech begins and ends | 8.2% |
| People found in that recording, of four | 7 to 8 | 4 |

Nemotron was then measured on seven whole meetings of two to four people, five in Chinese from AliMeeting and two in English from AMI. The numbers are the share of speech with a wrong, missing or invented speaker:

| Recording, people | Headsets, all speech | Room, all speech | Room, one person speaking | Room, several at once | Room, wrong person |
| --- | --- | --- | --- | --- | --- |
| R8001, 4 | 7.4% | 11.1% | 5.1% | 13.9% | 0.6% |
| R8003, 4 | not measured | 11% | 4.9% | 14.9% | 0.8% |
| R8007, 4 | not measured | 14.7% | 8.7% | 16.1% | 1.7% |
| R8008, 3 | 5% | 13.2% | 7.8% | 18.3% | 2.6% |
| R8009, 2 | 4.7% | 16.9% | 8.6% | 29.2% | 0.5% |
| ES2004a, 4 | 9.4% | 18.8% | 13% | 22.9% | 4.6% |
| IS1009a, 4 | 20.2% | 14.6% | 8.6% | 18.2% | 2.6% |

The number of people was right in six of the seven rooms and in all five headset recordings. Only a small part of these numbers is a wrong person. The largest part is speech that got no speaker, above all when several people talk at once.

Three of these meetings, recorded with the room microphone, then ran through the local engine, the model and the rules below:

| Question | Result |
| --- | --- |
| Captions with the right speaker, a wrong one, none | 87.4%, 2.3%, 10.3% |
| When the final label is known, measured from the complete caption, at normal speed | Usually before that; 95% within 0.7 s, all within 1.1 s |
| Captions with at least three words of a second person, without and with cuts | 6.7%, 1.5% |
| Load of the speaker model | With WebGPU 0.09 s for each second of sound, 0.03 of a processor core and 250 MB of memory. Without it 0.7 of a core. |

The first row was counted again from the recorded labels, with every early label taken back that the complete caption did not confirm. That concerned three captions, two right ones and a wrong one.

## Bounded context and domain model

- **Voice** — one of up to eight sources of speech that the model keeps apart. It is a position, not a description of a person.
- **Voice activity** — for every 10 ms, which voices speak. This is all that leaves the model's process.
- **Voice features** — what the model remembers in order to know a voice again within the session. They stay in its process.
- **Speaker** — a voice that has a caption. It has an ID, a number that never changes and perhaps a name.
- **Label** — the link from a caption to a speaker. It can come after the caption, and it can be corrected or taken back.
- **Change of voice** — the session time at which someone else begins to speak for longer than a short "mm-hm".

For example, caption `s7` appears without a speaker. A moment later its voice is clear, and the service publishes that `s7` belongs to speaker 2. Someone types "Anna" for speaker 2, and every caption of speaker 2 shows "Anna", including the ones that follow.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Speakers of a session: IDs, numbers, names and labels | `InterpretationSessionService` and its transcript | The only place that publishes them. Keeps them through later revisions of a caption. Publishes `stopped` or `failed` after confirming speaker inference has ended and its process has exited. |
| Voice activity | `DiarizationInferenceService` and its own process | Receives sound, returns activity. Knows nothing about captions. |
| From activity to labels and changes of voice | `InterpretationSpeakerService` | Listens to the sound and captions of the session service and reports back. Does not touch the engine. |
| Where a caption ends | The engine | Is told about changes of voice and decides what to do with them |
| Installation, sources, removal | `LocalModelService` and `local_model.*` | The same as for other models |
| Whether voices are told apart | The preference `feature.interpretation.speakers.enabled` | Off until somebody switches it on |
| How speakers look and where people type a name | The caption window | Reads the snapshot and events |

The recognisers share one process, which works on one thing at a time. The speaker model has its own, so neither waits for the other.

### What windows, settings and transcripts use

| Part | Uses |
| --- | --- |
| Caption window | `speaker` of a caption: missing, or `id`, `number`, `name` and `match`. It shows the name if there is one, otherwise the number, and nothing while `speaker` is missing. `match` is `none` for a voice that was told apart and `manual` once somebody typed a name. The event `speaker` changes captions that were shown before, and removes their speaker if it carries none. |
| Settings page | The preference above as a switch. The model is installed through `local_model.download`, like every other, and `local_model.statuses` says whether it is there. Switching on without the model leads to its download. |
| Kept transcripts | The ID, number and name of the speaker of each caption, and later changes from `speaker` events. Nothing about voices. |

### Licence and notices

The installer of the app does not contain the model. Each computer downloads it, pinned and checked, from Hugging Face or ModelScope, where the same converted copy is published. So the app itself distributes no copy today. It still keeps what the licence asks for:

- The model card is installed beside the model. It names NVIDIA as the origin, and the licence.
- A notice file holds the full agreement and the origin of the model, and every installer of the app contains it. It also credits sherpa-onnx (Apache-2.0), which the glue code follows.
- The settings show the name of the licence.

Whoever puts the model on a server of ours or into an installer later has to include the agreement and the model card there.

## Invariants

- Voice features exist only in the memory of the speaker model's process. They are never written to disk or a log, or sent to another process. The process must exit before the session enters `stopped` or `failed`.
- Sound for the speaker model is discarded after processing. Before either terminal state, cancel queued and in-flight speaker work and discard all remaining speaker audio. After the transition, automatic speaker updates are limited to labels already determined and retractions of unconfirmed labels.
- The number of a speaker never changes within a session.
- A caption only gets a speaker when one voice is clear. If in doubt it has none, because a wrong speaker is worse than no speaker. An early label is a first guess and only stays if the complete caption confirms it. A change that labels more captions may not raise the share of wrong ones.
- Labels change neither the text nor the revision of a caption.
- An engine that labels speakers keeps its labels, and the speaker model does not start.
- Speaker labels are an addition: whatever happens to them, the session and its captions go on.
- No label leads to another engine or a cloud service.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| A session starts, the switch is on and the model is installed | The model loads beside the engine. Sound waits for it, for up to 30 s. | None needed |
| On Apple Silicon, the WebGPU process exits unexpectedly before the model is ready | Once the process has exited, try starting once in a fresh CPU process if the session still needs it. Later sessions use the CPU until the application restarts. | The CPU has its own failure budget. If repeated CPU failures open the circuit, the settings show that the model is unavailable and direct the user to remove and download it again. |
| The switch is off, or the model is missing or does not suit the computer | Captions without speakers, as today | Switch it on or install it before the next session |
| The switch is turned off during a session | The process ends at once. Labels of complete captions stay. An early one is taken back, because nothing can confirm it any more. | The next session |
| Two people talk at once in one caption | The caption belongs to the one who speaks more, or to nobody if it is close | None needed |
| The beginning of a caption is clear, but the complete caption leaves it open who spoke | Its early label is taken back | None needed |
| The model loses track of a voice | One person gets a second number, or two people share one | Giving both numbers the same name repairs the first case. Nothing repairs the second. |
| A ninth person speaks | The model puts them with one of the eight voices | None |
| Pause | Everything up to the pause is labelled, and the voices stay known | Resume |
| Sound was lost | Labels go on at the new position | None needed |
| The model fails, or falls 30 s behind | No more labels in this session. Those of complete captions stay, early ones are taken back. | The next session loads it again |
| Stop | While `stopping`, the model can finish labels using audio already accepted, within the existing stop window. The remaining work is cancelled when that window closes. | None needed |
| The session ends in any way | Cancel remaining speaker work and confirm the process has exited before publishing `stopped` or `failed`. On failure, cancel immediately. Confirmed labels stay and unconfirmed labels are taken back. | None needed |
| The text of a session is deleted, or a new session starts | Names, numbers and labels are gone with it | None |

After a failure the voices heard so far are unknown. A new start would give a second number to the same person, so there is none.

## Falsifiable assumptions and revisit conditions

- **Eight voices are enough.** Revisit for panels or classes.
- **Two to four people are typical.** More were not measured here. Revisit with a call between two people and with eight in a room.
- **A caption belongs to a voice that has at least 55% of its voice activity.** With 50% twice as many captions got a wrong speaker; with 60% a third more got none. Revisit if people miss labels more than they mind wrong ones.
- **6.4 seconds of recent sound keep voices apart.** The model looks at them besides the voices it remembers. With 3.2 seconds, two people in ES2004a shared a number for about two minutes. With 6.4 they did not, but one person in R8008 got a second number near the end. That is the milder mistake, because both numbers can get the same name. Revisit with more recordings.
- **0.6 seconds of another voice are a change.** With 0.4 s more captions were cut without need; with 1 s more were cut too late.
- **A cut does not have to wait for the model.** It usually knows a voice before the recogniser has written the words. Waiting up to 0.8 s longer would lower the captions with two people only from 1.5% to 1.0%.
- **A supported WebGPU adapter is available on some Macs with Apple chips.** Revisit platform support when there are measurements for other computers. The CPU handles inference when acceleration is disabled or the process exits unexpectedly before the model is ready.

## Alternatives considered

- **CAM++ with counting of our own.** It is a third of the size. But it hears one voice at a time, needs to be told where speech is, and with the best setting for each recording it still split four people into seven or eight.
- **The offline speaker separation that sherpa-onnx ships.** It needs the whole recording, so names would appear after the meeting.
- **Nemotron inside sherpa-onnx.** Support was added after the version that ships here and is not offered to Node. The model runs in the ONNX runtime that is already installed.
- **Labels from the engine only.** Some cloud services have them. Local recognition does not, and each engine would count in its own way.
- **Raise the revision of a caption for each label.** The engine owns revisions. Two writers could make a window drop newer text.
- **One event for each caption of a renamed speaker.** A long meeting would send a thousand events at once. One event names all captions it applies to.
- **Keep numbering in the windows.** A label that arrives late for an early caption would shift all numbers.
- **Separate two people who speak at once into two captions.** The recogniser writes one voice. That needs another recogniser.
- **Start the model again after a failure and continue with new numbers.** One person would appear as two.

## Proposal

1. **Speaker event.** The session service can label captions and name a speaker, during the session and until its text is deleted. A new session event `speaker` carries one speaker, or none, and the captions it applies to. `ai.interpretation.session.rename_speaker` gives a name or takes it away. Numbers are part of `CaptionSpeaker`. A finished caption on the screen shows a label that comes late.
2. **Speaker model.** A new task `diarization` with `nemotron-3-diarization-q4` in the model catalog, from Hugging Face and ModelScope. `DiarizationInferenceService` opens one stream at a time. The glue between the pieces of sound follows the one in sherpa-onnx.
3. **Numbers.** The session service offers its sound and captions to further listeners. `InterpretationSpeakerService` runs the model, labels a caption as soon as one voice is clear for a second, and checks it again when the caption is complete. If no voice is clear then, or the model can no longer check it, the early label is taken back, also in stored and copied text. The preference belongs to this step.
4. **Cuts.** An engine may offer `beginTurn()`, which tells it when another voice began. The local engine then ends its clause at the nearest word. An engine without it is not told.

The switch is off at first, because telling voices apart is a choice that people should make themselves. Until the settings page has it, nothing changes for anybody.

## Compatibility and migration

One preference is added, and no stored data changes. `CaptionSpeaker` gains a number, which the session service sets, so engines stay as they are. Windows that ignore the new event show what they show today. Whoever keeps transcripts has to take over the event as well, and stores numbers and names but nothing about voices.

## Acceptance criteria

- AC1 — A caption that was already shown can get a speaker, another one or none again without a new revision, and a later revision keeps it; a window that opens in the middle ends with the same speakers as one that listened from the start. (verification: unit)
- AC2 — Speakers are numbered in the order they were first told apart, and no number changes when an earlier caption gets its label later. (verification: unit; renderer)
- AC3 — A name applies to all captions of a speaker, also to later ones and after the end, and is part of copied text; taking it away brings back what was known before, which is the engine's name for them if there is one and otherwise the number, and another session's speakers are refused. (verification: unit; renderer)
- AC4 — A finished caption that is still on the screen shows a label that comes late. (verification: renderer)
- AC5 — The model and its card are installed, updated and deleted like the others. It runs beside recognition and translation in its own process and cannot be deleted while a session uses it. (verification: unit)
- AC6 — With the switch on and the model installed, captions of an engine without speaker labels get a number, a caption without a clear voice has none in the end, also if it had an early label, and an engine with labels keeps its own. With the switch off, the model does not start, and switching it off ends it. (verification: unit)
- AC7 — A missing, failing or slow speaker model does not interrupt interpretation or delay captions. Session teardown waits for the process exit required by AC8. (verification: unit)
- AC8 — For both `stopped` and `failed`, the speaker process has exited when the terminal state is published, even with queued audio or inference in flight. No audio, flush or inference work follows the transition. Any later automatic speaker event only publishes a label already determined or retracts an unconfirmed one. Only voice activity leaves the model process. Sound and activity are neither logged nor stored. (verification: unit; integration, recorded run)
- AC9 — A clause of the local engine ends where the voice changes, a short interjection does not cut it, and no word is lost or written twice. (verification: unit)
- AC10 — In the three recorded meetings with captions, at most 2.5% of the captions name a wrong person, at least 80% name the right one, and 95% of the labels are known within one second after the caption is complete. (verification: integration, recorded run)
- AC11 — An unexpected WebGPU process exit before the model is ready triggers one fresh CPU attempt if the opening is still active. Later sessions use the CPU until restart. Once the model is ready, a failure ends its work for the session. If the CPU circuit opens, settings show the recovery action and removing and downloading the model again allows the next session to use it. (verification: unit; integration; renderer)

## Risks

Known limits, from the measurements:

- **One person can get two numbers.** In R8008, one of three people got a second number near the end. Giving both the same name repairs it.
- **Headsets do not prevent mistakes.** In IS1009a, 8.7% of the speech went to a wrong number with headsets, more than in the same room with one microphone (2.6%). In the other four headset recordings it was at most 0.8%.
- **Difficult rooms mix voices up more often.** 4.6% of the speech in ES2004a and 2.6% in IS1009a and R8008 went to a wrong number.

Further risks:

- The model was trained on other meetings of the same two collections, so results elsewhere can be worse.
- In a room, people far from the microphone are missed more often, and when several people speak at once the quieter one often gets no caption of their own.
- Without a GPU the model needs about 0.7 of a processor core all the time, next to the recogniser. A slow computer may fall behind and then has no labels.
- Two similar voices can share a number. People can give a number a name, but cannot move a single caption to someone else.
- A name that people type is part of the text of the session. Where transcripts are kept, it is kept with them.

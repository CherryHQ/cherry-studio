# Agent Note: Spoken translation for live interpretation

Status: proposed

English | [中文](2026-12-31-spoken-translation.zh.md)

## Problem

Live interpretation shows its translations only as captions. Someone who looks at a speaker, a slide or the person across the table cannot read at the same time, and two people who share one computer both have to look at the screen.

Reading the translations aloud solves that and brings two dangers. The voice can fall behind people who keep talking. And it can hear itself: what it says comes back through the microphone, or through the system sound of the computer, and is interpreted again.

## Current behavior and evidence

- The [session decision](2026-12-30-live-interpretation-session.md) gives every sentence one segment with an ID, its session time and the mark `final`. A later final revision may still correct it.
- It also makes read-aloud, dictation and interpretation exclude each other. `VoiceSessionService` therefore refuses `ai.speech.generate` during a session.
- The layer below that service, `startSpeech` in `src/main/ai/voice/execution.ts`, turns text into sound with the voices of macOS and Windows, Kokoro and Qwen3-TTS. All four run on this computer. There is no cloud voice yet.
- The local engine shows speech that is already in the wanted language as its own translation. Read aloud, it would repeat the speaker.
- The [microphone decision](2026-12-30-interpretation-microphone.md) keeps the browser's echo cancellation off, because recognition was measured without it. The caption window captures the microphone, and the main process places each chunk in session time.
- System sound becomes a second source in a [separate Spec](https://github.com/CherryHQ/cherry-studio/pull/31599). On macOS 14.2 and later and on Windows 11, Chromium should be able to leave Cherry Studio's own sound out of it (`restrictOwnAudio`). That is known only from its source and has not been tried. On Windows 10 it is not possible. The state of that source says whether it is left out.

## Bounded context and domain model

- **Reading** — one finished translation that is spoken once. It belongs to one segment.
- **Waiting sentence** — a finished translation that has not been read yet. Its age counts from the moment it was finished.
- **Span of a reading** — the session time in which it may be heard. It begins just before the sound and ends half a second after it.
- **Source** — where the session's sound comes from: the microphone or system sound. A session can use both.
- **Own voice** — a reading that a source hears.
- **Headphones** — an output device that a person has marked as such.

For example, someone finishes a sentence at 10:00 of session time. Its translation is final at 10:02. Through loudspeakers, the voice waits until nobody has spoken for a second, and begins at 10:04. The reading lasts three seconds, so its span is 10:04 to 10:07.5. The engine gets silence for that time. The next sentence finished at 10:03 and is four seconds old at 10:07, so it is read a quarter faster.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| What is read, when, how fast, in which voice, and the span of each reading | `SpokenTranslationService` in the main process | Follows the session; never changes its engine, directions or captions |
| Turning text into sound | The existing voice adapters, through `startSpeech` | The same adapters that read messages aloud; no second system |
| Playing the sound, its volume and its output device | The caption window, which is open during every session | Plays what it is given and reports the end; decides nothing |
| Whether a source can hear the voice | One rule in the main process | Each source says what it is; none decides for itself |
| Refusing to read in a session that hears system sound with Cherry Studio in it | `SpokenTranslationService` | The session starts and shows its captions; system sound is not refused |
| Replacing sound with silence | Whoever captures the source, before the sound reaches the engine | Engines need no rule of their own |
| Voices, speed, volume, device, headphones | Preference | The plugin's page for spoken translation edits them; a running session follows |

## Invariants

- Nothing is read until someone turns reading on.
- Only finished translations are read, and each segment at most once. A later correction changes the caption and is not read.
- Speech that was not translated is not read.
- Two readings never overlap, and a reading is not cut short to catch up.
- Pausing, stopping, a failure, a change of language, turning off reading or the plugin, and closing the window end the reading at once and empty the queue. Nothing of it is read later.
- No source that can hear a reading passes it on. Where that is not known, the source counts as one that can.
- Nothing is read while a session hears system sound that contains Cherry Studio's own sound.
- The engine gets continuous sound in the meantime, as silence.
- Silence never outlasts its reading, also when the window does not answer.
- The sound is played inside Cherry Studio, never by another program.
- A missing voice or output device is an error. No other one takes its place, and Cherry Studio never changes between a local and a cloud voice by itself.
- Translations are not written to logs, and their sound is not kept.

## The rule for the own voice

| Source | Can hear a reading | While it is read |
| --- | --- | --- |
| Microphone, output not marked as headphones, or unknown | Yes | Silence |
| Microphone, output marked as headphones | No | It keeps listening |
| System sound, and its state says that Cherry Studio is left out | No | It keeps listening |
| System sound, otherwise | Yes, also with headphones | Nothing is read |

With both sources, each one follows its own row. Through loudspeakers the microphone is silent, and system sound goes on.

A silent microphone loses what people say in that time. So if it can hear a reading, the voice also waits until nobody has spoken for a second. It then behaves like an interpreter who speaks in the pauses. Someone who begins to speak during a reading is not heard until it ends. After each reading it listens for that second again, so that someone who waited gets a word in.

With both sources it waits at most until the oldest waiting sentence is four seconds old. Speech is detected in the mix of both, and a call may never pause for a second. The other side of the call is still heard through system sound. Only what people in the room say during the reading is lost. If someone there is still speaking when such a reading begins, it cuts them off. The session then gets a gap for the time of that reading. The captions tell it, and the transcript keeps it.

One such reading would often follow the next, and people in the room would hardly be heard. After each reading with both sources, the microphone therefore stays open for at least three seconds, unless nobody has spoken for a second. Then the next one may begin.

As long as reading is on and the output is not marked as headphones, this stands next to the switch, not in a tooltip:

> While a translation is read aloud, the microphone is silent, and what people say then is lost. With headphones it keeps listening.

If the microphone and system sound are also chosen together, this follows, also before a session starts:

> Headphones are recommended while the microphone and system sound are used together. Through loudspeakers, much of what people in the room say is lost. Put them on and mark them below.

The silence of a reading that begins in a pause is not reported as a gap. A gap says that something is missing, and one for every sentence would bury the real ones. Instead, the caption window says in words that the microphone is silent, for as long as it is. That is a calm note and not a warning. Screen readers do not announce it, because they would talk over the voice. It is not reported as a microphone without signal either, and the automatic gain does not learn from it.

Spoken translation and system sound do not run together where the last row applies, as on Windows 10. Silence would stop the loop there too, but it would cut the other side of a call out of the captions, also for people with headphones. `SpokenTranslationService` refuses to read, and the session goes on with its captions. The switch stays on, and the next session with only the microphone is read aloud. The page shows this text next to the switch, also before a session starts, as soon as reading is on and system sound is chosen:

> Translations can't be read aloud together with system sound on this computer. The voice would be captured and translated again. To hear translations, choose only the microphone.

The mark belongs to the device, not to the session. When headphones are unplugged, the system moves to its loudspeakers, which are not marked. The reading that was going on stops, and the rule applies to the new device. The same holds if system sound says during a session that it does contain Cherry Studio.

## Falling behind

A switch decides whether the voice catches up. It is on at first.

| Age of the oldest waiting sentence | What happens |
| --- | --- |
| 0 to 4 seconds | The voice speeds up evenly from the chosen speed to 1.25 times that speed |
| 4 to 8 seconds | 1.25 times the chosen speed, and at most twice the normal speed |
| More than 8 seconds | Only the newest sentence is read; the older ones stay in the captions |

Waiting sentences are ordered by when they began. When two people overlap, the first sentence can be finished last. It is still read, after the one that is being read.

With the switch off, every sentence is read at the chosen speed. Nothing is skipped, and the voice falls further and further behind people who keep talking.

The same rules hold while the voice waits for a pause. During a long speech into the microphone alone, nothing is read through loudspeakers until the pause comes. When the voice catches up, it then reads the newest sentence. With both sources the wait ends after four seconds, so the voice goes on beside a call that never pauses. The three seconds between two readings cost time as well, so it skips part of a lively call.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| A translation is finished | It waits, is turned into sound, and is read when the one before it has ended | None needed |
| This computer has no voice for a language, or the chosen one is gone | That sentence is left out; captions go on. The page names the language, says how to install a voice in the system, and opens the system's page for it | Install or choose a voice; the next sentence tries again |
| People speak without a pause, and the microphone can hear the voice | Nothing is read. After about four seconds, the button in the toolbar shows calmly that the voice is waiting | The next pause, or an output that is marked as headphones |
| A voice fails | That sentence is left out and the page names the problem; captions go on | The next sentence tries again |
| The chosen output device is missing | Nothing is read, and the page says so | Connect it or choose another |
| A session hears system sound that contains Cherry Studio's own sound | Nothing is read, and the page shows the text above; captions go on | Choose only the microphone, then start again |
| System sound says during a session that it does or does not contain Cherry Studio after all | The rule follows at once: a reading stops, or the text goes away | None needed |
| The output changes during a reading | The reading stops; the next sentence uses the new device and its mark | None needed |
| The window does not report the end | Three seconds after the sound should have ended, the reading counts as failed and its silence ends. Nothing more is read until the window connects again or a setting of the output changes | Start again, or change the output |
| The window closes or its page reloads | The reading ends | The page connects again after a reload |
| The connection of the engine is lost | What was already translated is still read | None needed |
| A sample is asked for while a source listens | Refused, because the sample would be interpreted | Pause or stop first |
| A sample is asked for during dictation | Refused as busy | Finish the dictation |

## Falsifiable assumptions and revisit conditions

- **Half a second covers the echo of a room and the delay of an output.** Revisit if a trial with wireless loudspeakers still recognises the end of a reading.
- **A second without speech is a pause.** Revisit if the voice often begins while someone only takes a breath. A shorter time hardly helps in a lively meeting: in the one under Risks, half a second would have added about two sentences.
- **Four seconds are long enough to wait for a pause beside a call.** Revisit if the voice often cuts off people in the room, or still skips much of a call.
- **Three seconds between two readings let people in the room be heard.** Three in four clauses of the recorded meeting are shorter. Revisit if answers from the room are still lost, or if people miss too much of the call. Under Risks are the numbers for other lengths.
- **1.25 times and 8 seconds suit a conversation.** They come from the product design and have not been measured.
- **A sentence can be turned into sound quickly enough as a whole.** Revisit if a local model often needs more than a second before it speaks. Its sound could then be played while it is made.
- **A change of the output device is announced.** Some computers use one device for a built-in loudspeaker and its headphone socket and announce nothing. Revisit if people mark such a device as headphones and then unplug them.
- **The state of system sound is right when it says that Cherry Studio is left out.** Its own Spec tries this in packaged builds. Without that statement nothing is read.

## Alternatives considered

- **Only warn about loudspeakers.** One person without headphones would start a loop that fills the transcript.
- **Replace system sound with silence during a reading.** Both could then run together on Windows 10, but every reading would cut a part of the call out of the captions.
- **Refuse system sound instead of the voice.** A session without the other side of a call is worth less than one without a voice.
- **Refuse loudspeakers.** Safe, but two people at one computer could not use it, and they need it most.
- **Remove the echo with the browser's echo cancellation.** Listening could go on while the voice speaks. It changes the sound that recognition gets, and has to be measured with a real microphone first. It is the next step for loudspeakers.
- **Recognise the own voice by its text.** A recogniser rarely writes back exactly what was read, and a person who repeats the sentence would be dropped.
- **Guess headphones from the name of a device.** Names are free text in many languages. A wrong guess starts a loop.
- **Use `ai.speech.generate`, which reads messages aloud.** It is refused while a session holds the audio, and its own session ends with one result and belongs to one window.
- **Play in the main window or in a hidden one.** The main window can be closed during a session, and a hidden one costs another process. The caption window is always there.
- **Play through the system's own speech command.** Chromium could not leave another program's sound out of the capture, and volume, device and stopping would differ on each system.
- **Read while the translation is still changing.** The voice would start about a second earlier, but it cannot take back a word.
- **Skip single old sentences instead of jumping to the newest.** It loses less at first, but the voice stays eight seconds behind for as long as people talk.

## Proposal

1. Add `SpokenTranslationService`. It follows the state and the finished segments of `InterpretationSessionService`, keeps the queue, and asks the voice adapters for the sound of one sentence at a time.
2. Publish one state for the main process and every window: the latest reading with its session, segment, start and, once it has ended, its end, all in session time, the current problem, and whether the voice has been waiting for a pause for about four seconds. A capture or an engine can use it to ignore that time.
3. Apply the rule for the own voice where the microphone's chunks are placed in session time, before gain and speech detection. With a second source, apply it to the microphone alone before both are mixed. Refuse to read when the state of system sound does not say that Cherry Studio is left out.
4. Play in the caption window with Web Audio, which sets the volume during a sentence and accepts an output device. The page reports the device that is really in use, also when it follows the system.
5. Add a page of its own to the plugin, after the one for captions, as in the product design: on or off, a voice for each language of the session, a sample of it, speed, volume, output device, whether that device is a pair of headphones, and whether the voice catches up. A language can also be left unread, for example the one that the person wearing the headphones speaks.
6. Add a button to the caption toolbar that turns reading on and off during a session. It also shows when reading is on and nothing can be read, and when the voice is waiting for a pause. Voices, volume and the rest stay on the page. The toolbar has no room for the warning about loudspeakers, so the note about the silent microphone takes its place there.

| Preference | Default | Meaning |
| --- | --- | --- |
| `feature.interpretation.spoken.enabled` | `false` | Whether translations are read aloud |
| `feature.interpretation.spoken.voices` | `{}` | For each language a model and its voice, or `null` to leave it unread. Without an entry it is the system's voice for that language |
| `feature.interpretation.spoken.speed` | `1` | Speed before catching up, from 0.5 to 2 |
| `feature.interpretation.spoken.catch_up` | `true` | Whether the voice speeds up and skips when it falls behind |
| `feature.interpretation.spoken.volume` | `80` | Volume in percent |
| `feature.interpretation.spoken.device_id` | `null` | Output device; `null` follows the system |
| `feature.interpretation.spoken.headphones` | `[]` | Output devices that are headphones |

**Voices in the cloud.** Every voice that is offered today runs on this computer. When Cherry Studio gets cloud voices, the list of voices has to name the service that receives the text next to each of them, before anyone chooses it. The default stays local.

**Engines that return speech.** A cloud engine may deliver the spoken translation itself. Its sound takes the place of step 1's sound for the same segment and then goes the same way: the same queue, player, span, rule and stop. Such an engine must say so in `speech` of its information, and its voice would be offered as a cloud voice of its service. None of this is built here.

A mark on the caption that is being read and lowering the sound of other applications stay out of this change.

## Compatibility and migration

Seven preferences are added with defaults. No stored data changes. Sessions without reading behave as before, and so do dictation and reading messages aloud.

## Acceptance criteria

- AC1 — Finished translations are read one after another in the order in which they began, each segment once. Corrections, empty translations, untranslated speech and languages that are left unread are not read. (verification: unit)
- AC2 — The voice speeds up with the age of the oldest waiting sentence to at most 1.25 times the chosen speed, goes on with the newest sentence after 8 seconds, and never cuts a sentence short to catch up. With the switch off it keeps the chosen speed and skips nothing. (verification: unit)
- AC3 — Pausing, stopping, a failure, a change of language, turning off reading or the plugin, and closing the window silence the voice at once, and nothing that waited is read later. (verification: unit, renderer)
- AC4 — With loudspeakers or an unknown output, nothing that the microphone hears during a span reaches the engine, and what it heard before or after does. With marked headphones the microphone keeps listening. (verification: unit)
- AC5 — In a session that hears system sound, translations are read only if its state says that Cherry Studio is left out. Otherwise nothing is read, also with headphones, captions go on, and the page gives the reason. (verification: unit, renderer)
- AC6 — While a source can hear the voice, a reading begins only in a pause, or with both sources once the oldest waiting sentence is four seconds old and the microphone has been open for three seconds since the last reading. If it then cuts off someone in the room, the captions and the transcript show a gap. Silence ends even if the window never answers, and is not shown as a microphone without signal. (verification: unit)
- AC7 — The main process and every window can see which segment is being read, and its start and end in session time. (verification: unit)
- AC8 — A change of the output during a reading stops it and applies the mark of the new device. A missing voice or device is shown and never replaced. (verification: unit, renderer)
- AC9 — The page changes the switch, the voice of each language, speed, volume, output device, the headphones mark and catching up, and a running session follows. Explanations sit behind info icons. States and errors are visible, and so is the warning about loudspeakers next to the switch. With both sources it also recommends headphones. A language without a voice comes with the way to install one. (verification: renderer)
- AC10 — A sample plays with the chosen voice, speed, volume and device, and is refused while a source listens or a dictation runs. (verification: unit, renderer)
- AC11 — In the running application, a session with recorded speech reads its translations in order, does not interpret itself, and follows every setting. (verification: Electron)
- AC12 — The button in the caption toolbar turns reading on and off during a session and shows when nothing can be read. When the voice has waited about four seconds for a pause, the button shows that without a warning. Its tooltip and the explanation of the headphones mark say that the voice does not wait with headphones. While the microphone is silent, the caption window says so. It does not look like a fault, and screen readers do not announce it. (verification: renderer, Electron)

## Risks

Through loudspeakers, people who talk over the voice are not heard, and Cherry Studio can only say so. When people hardly pause, little is read through them: in two minutes of a lively recorded meeting, 2 of 37 sentences. With headphones, all sentences of another part of that recording were read, 17 in 48 seconds. With only the microphone, the voice still waits for as long as it takes, because words that are lost are worse than a voice that waits. The button in the toolbar says so, so that it does not look broken.

With both sources and loudspeakers, somebody in the room who talks for longer than four seconds can be cut off. The gap is shown, and headphones avoid it. The microphone hears the call as well, so a voice in the room is only recognised while the computer is quiet for a moment. If both talk at once without such a moment, the gap is not shown.

The more of a call is read through loudspeakers, the less of the room is heard. In a run of the application without the three seconds, the microphone was silent for about 20 of 29 seconds. A simulation shows what the open time changes. It used the real service, a call without any pause, and 138 sentences with their times from three runs of the recorded meeting, and readings as long as the system's voices need on average. "Heard" is the share of clauses that get through whole if the person waits for the voice to end:

| Open between two readings | Sentences read | Microphone silent | Clauses heard |
| --- | --- | --- | --- |
| Not at all | 94 of 138 | 74% | 32% |
| 1 second | 77 | 62% | 51% |
| 2 seconds | 68 | 57% | 58% |
| **3 seconds** | **60** | **48%** | **68%** |
| 4 seconds | 52 | 43% | 76% |

From two to three seconds, the share of three-second clauses that get through nearly doubles, from 33% to 64%. A fourth second adds little to that, and costs as many sentences again. With headphones none of this is needed.

A device that is wrongly marked as headphones can start a loop, which the order of readings cannot stop. The voice, recognition and translation share one processor, so a slow computer reads later or skips more. If the state of system sound wrongly says that Cherry Studio is left out, the voice is interpreted again.

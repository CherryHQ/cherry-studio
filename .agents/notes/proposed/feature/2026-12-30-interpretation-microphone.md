# Agent Note: Microphone for live interpretation

Status: proposed

English | [中文](2026-12-30-interpretation-microphone.zh.md)

## Problem

A live interpretation session has states, captions and a window, but no sound: only scripted engines feed it. It needs speech from a microphone for as long as a meeting lasts, and it has to say so when sound is missing. A caption that is silently incomplete is worse than none.

Dictation already captures the microphone, but its rules are the opposite of what a meeting needs. It ends after five minutes, treats waiting audio as a failure, and belongs to one input.

## Current behavior and evidence

- `InterpretationSessionService.writeAudio()` accepts mono 16 kHz audio while a session is `running`, `reconnecting` or `switching`, and ignores it otherwise. Nothing calls it.
- `src/renderer/services/voice/pcmCaptureProcessor.ts` stops after 300 seconds and fails when two seconds of audio are unacknowledged.
- `VoiceSessionService` answers every microphone request of the application. It allows only the window that holds a dictation, so an interpretation session cannot open the microphone.
- The [session decision](2026-12-30-live-interpretation-session.md) makes dictation, read-aloud and interpretation exclude each other, and pauses a session on a locked screen and system sleep.
- The [caption window decision](2026-12-30-interpretation-caption-window.md) guarantees that a listening session has a visible window. Closing it stops the session, and hiding it pauses the session.
- In a local trial with eight recorded Chinese meetings from a room microphone, a causal automatic gain with a speech threshold of 0.2 lowered the error rate for one voice from 14.9% to 10.8%. Ten minutes of noise produced no text. The gain built into the browser was not measured.
- When the composer refuses a dictation because audio is reserved, it says only that the operation failed.

## Bounded context and domain model

- **Capture** — one opening of one microphone, with an ID made by the main process. A session has many: each resume and each change of device begins another.
- **Selection** — the microphone the user chose, or the system default. It is a preference, not the device in use.
- **Session frame** — a position in session time at 16 frames per millisecond. A capture counts its own frames from zero; the main process places them in session time.
- **Lost audio** — session time in which the microphone should have been heard and was not. It becomes a gap.
- **Listening state** — what is heard now: speech, noise, silence or no signal at all.

For example, a session runs on the system default. At 10:00 of session time someone plugs in a headset and the system makes it the default. The caption window reports the change, the main process asks for a new capture, and its first audio arrives at 10:00.6. The transcript gets a gap from 10:00 to 10:00.5, because that audio is 100 milliseconds long and began at 10:00.5.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| When the microphone is open, permission, retries, gain, level, placing audio in session time | `InterpretationMicrophoneService` in the main process | Follows the session; never changes its engine or directions |
| Opening the device, resampling, noticing that it went away | The caption window | Captures only what it is asked for; decides nothing |
| Who may open the microphone | `VoiceSessionService` | While audio is reserved, only the window that the reservation's holder names |
| States, transcript and gaps | `InterpretationSessionService` | Waits for the audio source before it starts the engine |
| Telling speech from other sound | A shared speech detector in the main process | Listens along to the audio after gain and never holds any of it back; a threshold is chosen by the caller |
| Device, gain and sensitivity | Preference | Read by the main process, also in the middle of a session |

## Invariants

- The microphone is open only while a session listens and its clock runs. Pausing, stopping, failing, a locked screen and system sleep release it, and only the user's resume opens it again. Changing the direction of a paused session keeps it closed.
- A session uses the microphone that was selected. When it is unavailable the session pauses; it never moves to another one by itself. A session that follows the system default moves with it.
- Lost audio is always reported as a gap, and session frames never go backwards.
- The engine receives continuous audio, silence included.
- One kind of sound is replaced by silence and is not a gap: a [translation that is read aloud](2026-12-31-spoken-translation.md), while the microphone can hear it.
- Every engine gets the microphone unless it declares that it does not use one, so a real engine cannot lose its sound by an omission.
- Audio that waits is limited. Beyond the limit audio is dropped and reported, and the session goes on.
- Capture sets no limit on session length.
- Audio of a capture that was replaced or ended is refused.
- Audio is neither stored nor written to logs.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| A session starts and the system has not asked for permission yet | The system asks while the session is `starting`; the engine starts after the answer | None needed |
| Permission is denied | `failed` with reason `microphone_permission`; no engine starts | Open the system settings, then start again |
| The session listens | A capture opens; its first audio is placed at the current session time | None needed |
| Opening takes longer than a second | Reported as a gap | None needed |
| The system default changes while the session follows it | A new capture opens on the new default, with a gap between them | None needed |
| The selected device or the gain is changed in a session | The device changes at once, with a gap; the gain changes without one | None needed |
| The device disappears, cannot be opened, or delivers nothing for three seconds | The same selection is opened again for about three seconds, then `paused` with reason `microphone-unavailable` | Connect it or choose another, then resume |
| The caption window cannot keep up | Up to ten seconds of audio wait; more is dropped and reported as a gap | None needed |
| Listening ends while audio still waits | Every piece that did not arrive is reported as a gap, also a short one. After a resume, the window mentions only a second or more | None needed |
| Audio waits because the main process is busy | It keeps the session time at which it was captured | None needed |
| The page reloads, or its audio engine stands still | The time without audio is reported as a gap; after a reload or three seconds without audio a new capture opens | None needed |
| The main process was blocked | Audio that waited meanwhile is still taken before the device counts as silent | None needed |
| The speech detector fails | It is switched off and the session goes on; a notice that nobody speaks disappears | None needed |
| The caption window stops answering | After 15 seconds it counts as an unavailable device | Resume |
| Pause, stop, failure, a locked screen, system sleep, or the window closes | The device is released at once, also while it is still opening or the direction is changing | Resume, or start again |
| Interpretation starts during dictation, or the other way round | The second is refused, and the person is told that the microphone is in use | Finish the first one |

## Falsifiable assumptions and revisit conditions

- **A visible window is not throttled while it captures.** Revisit if the one-hour run in the real application loses audio while the window is covered or idle; a dedicated hidden window would then own the capture.
- **The browser resamples between two device clocks without losing more than it hides.** The two clocks may drift by about a second in three hours, which moves captions but loses nothing. Revisit if the real run shows a larger difference between captured and elapsed time.
- **A changed default device is announced.** Revisit if a platform changes the default without a `devicechange` event.
- **The gain that was measured suits other microphones.** Revisit with recordings from laptops and headsets, or if the browser's own gain proves better on the same recordings.
- **The sensitivity levels only set the listening state.** They were measured on 11 recordings of Mandarin meetings and 50 minutes of noise. Without speech, no level reported speech for longer than 0.6 seconds, and medium and noise-resistant never did. With a room microphone, noise-resistant cut the start of 4.3 out of 100 sentences, where 2 was the target, so no audio may be cut with it. Revisit with recordings in English and with noise that starts right after speech, which were not measured.
- **Three seconds are enough for a device to return.** Revisit if wireless headsets often need longer.

## Alternatives considered

- **Lift the limits of the dictation capture.** One capture less, but dictation needs both the limit and the failure, and each option would have to be tested for both uses.
- **Capture in a hidden window.** Independent of the caption window, but it costs another renderer process and could listen with nothing on the screen.
- **Capture in the main process.** Needs a native module on every platform.
- **Let the caption window follow the session and decide by itself.** Fewer messages, but a page that misses an event would keep the microphone open. With the decision in the main process, the reply to every chunk also says whether it is still wanted.
- **Use the browser's automatic gain.** No code of our own, but it was not measured, may move the system's input volume, and can only be switched by opening the device again. Its noise suppression and echo cancellation stay off for the same reason: the measurements ran without them.
- **Move to the system default when the chosen device disappears.** Captions would go on, but people would be recorded by a microphone nobody chose, perhaps in another room.
- **End the session when the device disappears.** Simpler, but a loose cable would end a meeting's captions.
- **Let the speech detector hold back silence.** Less work for an engine, but a sentence that the detector misses would be lost without a gap, and engines place captions by continuous audio.
- **Ask for permission before the session exists.** Nothing on the screen could then explain the refusal.

## Proposal

1. Add `InterpretationMicrophoneService`. It asks the caption window for captures and takes audio, places it in session time, applies gain, measures the level, and retries.
2. Let `InterpretationSessionService` wait for an audio source before it starts the engine. Add the pause reason `microphone-unavailable`, the gap reason `audio-lost` and the error `microphone_permission`.
3. Let the holder of an audio reservation name one window that may open the microphone. Dictation keeps its own rule.
4. Capture in the caption window with a worklet that has no time limit and drops what exceeds ten seconds of waiting audio.
5. Add preferences for the device, which is the system default at first, for automatic gain, which is on at first, and for the sensitivity of speech detection: sensitive at first, for quiet or distant voices; medium; or noise-resistant, for a headset with other people talking nearby.
6. Offer other windows the permission, the device in use, its level, and a way to the system settings.
7. Define one connection for the speech detector. Derive the listening state from its answer, whether someone speaks, and from the level before gain. Without a detector no listening state is reported.
8. Say in the composer that audio is in use when a dictation is refused.

The settings page, the levels of several microphones, system sound, recordings and speaker labels stay out of this change.

The [system sound decision](2026-12-31-interpretation-system-sound.md) adds a second source. It replaces two rules of this note: that the microphone is the only source, and that its permission is always asked for. Everything else here stays in force.

## Compatibility and migration

Three preferences are added with defaults. No stored data changes. Dictation captures as before. Scripted engines, which make up their captions, never open the microphone.

## Acceptance criteria

- AC1 — A capture of several hours arrives as continuous session frames, without a time limit and without memory that grows with its length. (verification: unit, renderer)
- AC2 — Audio that was dropped, or that is missing between two captures, is reported as a gap at its session time, and later audio keeps its place. (verification: unit, renderer)
- AC3 — A session asks for permission before its engine starts; a refusal ends it with its own reason, and the window offers the system settings. (verification: unit, renderer)
- AC4 — A session opens the selected microphone or the system default, and one that follows the default moves when the default changes. (verification: unit, renderer)
- AC5 — A microphone that disappears or falls silent as a stream is opened again, and if that fails the session pauses with its own reason and opens no other device. (verification: unit, renderer)
- AC6 — Pause, stop, failure, a locked screen, system sleep and closing the window release the microphone, and only a resume opens it again. (verification: unit, renderer)
- AC7 — Gain is on by default, lifts quiet speech without distorting loud speech, leaves noise without speech alone, and can be switched in a session without opening the device again. (verification: unit)
- AC8 — Only the caption window may open the microphone during a session, only while a capture is wanted, and audio of an ended capture is refused. (verification: unit)
- AC9 — Dictation is refused during a session and a session during dictation, and in both cases the person is told that the microphone is in use. (verification: unit, renderer)
- AC10 — Any window can read the permission, the device in use and its level, and a changed preference applies to a running session. (verification: unit)
- AC11 — With a speech detector, speech, noise, silence and a missing signal are told apart; its threshold comes from the caller. (verification: unit)
- AC12 — In the running application the system's microphone indicator goes off on pause and stop, and one hour of real capture loses nothing that is not reported. (verification: Electron)

## Risks

The capture shares a page with the captions, so a page that hangs delays audio; ten seconds of it wait before any is lost. A second worklet repeats part of dictation's. The reservation can now grant the microphone, so a leaked grant would let the caption page listen; it ends with the capture, and a reservation that has ended grants nothing. Session time and the device's clock differ slightly in long sessions, so late captions can carry times that are about a second off.

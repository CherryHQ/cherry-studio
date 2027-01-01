# Agent Note: System sound for live interpretation

Status: proposed

English | [中文](2026-12-31-interpretation-system-sound.zh.md)

## Problem

In an online call with a headset, the microphone hears only the person at the computer. The other side plays in the headset, so a live interpretation session shows captions for one half of the conversation. A video or a talk that plays on the computer has no captions at all.

## Current behavior and evidence

- The [microphone decision](2026-12-30-interpretation-microphone.md) gives a session one audio source, the microphone, and leaves system sound out.
- `InterpretationSessionService.registerAudioSource()` accepts one source, and `writeAudio()` takes one mono 16 kHz stream.
- `InterpretationMicrophoneService.prepareAudio()` always asks for the microphone permission.
- `VoiceSessionService` allows `display-capture`, the permission for the screen and system sound, to every window of the application. No handler answers such a request yet, so none succeeds.
- `electron-builder.yml` has no `NSAudioCaptureUsageDescription`, which macOS requires for system sound.
- The [documentation of Electron 45](https://github.com/electron/electron/blob/v45.8.2/docs/api/desktop-capturer.md#macos-versions-142-or-higher) describes system sound on macOS 14.2 and later. Without permission it delivers a track that has already ended, and no error.
- Only the source of Electron 45.8.2 and its Chromium shows the following, and nothing of it has been run: sound can be requested without video and without a click; `restrictOwnAudio` leaves out the application's own sound; an unanswered permission question blocks all audio of the application after 60 seconds, until its audio process restarts.
- In the same source, a stream that delivers nothing reaches the audio graph as silence. Arriving audio therefore does not prove that every source still works.

## Bounded context and domain model

- **Source** — the microphone or system sound.
- **Source choice** — what a session listens to: microphone, system sound, or both. It is a preference, read when a session starts.
- **System sound** — what the computer plays on its default output, without Cherry Studio's own sound where the system can leave it out.
- **Capture** — one opening of all chosen sources together, in one audio graph with one frame count.
- **Mix** — the one stream that the engine and the speech detector hear: each source after its own gain, added up and limited.
- **Check** — a short opening of system sound that keeps nothing and only finds out whether the system allows it.

For example, someone joins a call with a headset and chooses both. The session checks system sound while it is `starting`, and then opens one capture with two sources. Each chunk carries 100 milliseconds of both, from the same moment. At 10:00 of session time the headset loses its connection, and the system makes the loudspeakers the default output and another microphone the default input. The window reports it, a new capture opens with both sources, and one gap covers the time between.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Source choice, permissions, retries, gain of each source, the mix, placing audio in session time | `InterpretationMicrophoneService`, renamed to `InterpretationAudioService` | The only audio source of a session |
| Opening the sources, one clock for both, noticing that one of them stopped | The caption window | Captures only what it is asked for; does not mix or decide |
| Who may open system sound | `VoiceSessionService` | Only the window that the reservation's holder names, as with the microphone |
| Answering the request for system sound | `InterpretationAudioService` | Grants sound only, never a picture |
| Choosing the source, starting a check, explaining the result | The settings | Keeps no audio |
| Engine, captions and gaps | `InterpretationSessionService` | Does not know which sources are in the mix |

## Invariants

- Every chosen source is required. If one cannot be heard, the session says which one and pauses; it never goes on with the rest as if nothing was missing.
- A working source never hides that another one stopped.
- System sound alone neither asks for the microphone nor opens it.
- The sources are open only while a session listens and its clock runs, and only in the caption window. A check is the one exception, and it keeps no audio.
- The system never asks for a permission while the session clock runs.
- Only one window at a time may open system sound, only when the main process expects it, and it never receives a picture of the screen.
- A session keeps the source choice it started with.
- The gain of one source does not depend on the other.
- A gap means that at least one chosen source was not heard.
- Audio is neither stored nor written to logs.

All other rules of the microphone decision stay as they are and apply to both sources.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| System sound is chosen in the settings | A check runs, and macOS asks if it has not asked before | None needed |
| A check is started during a session or a dictation | It is refused, and the person is told that audio is in use. Read-aloud stops, as it does when a session starts | Finish the other one |
| A session with system sound starts, and no check has succeeded since the application started | The same check runs while the session is `starting`, before the engine and the clock | None needed |
| System sound is denied | `failed` with reason `system_sound_permission`; no engine starts | Open the system settings, then check again |
| Nobody answers the question for 60 seconds | The check ends as denied, and the audio process restarts | Check again |
| System sound is not supported | The settings say so; a start with it is refused as `unsupported` | Choose the microphone |
| The default output or the microphone changes | A new capture opens with every source, with one gap | None needed |
| One source ends, or delivers no frames for three seconds | All sources are opened again for about three seconds, then `paused` with reason `microphone-unavailable` or `system-sound-unavailable`. The gap begins where the source stopped, even if the other one was heard | Repair it or choose another source, then resume or start again |
| Nothing plays on the computer | Silence, not an error | None needed |
| The source choice changes during a session | It applies to the next session | Stop and start |
| Pause, stop, failure, a locked screen, system sleep, or the window closes | Every source is released at once | Resume, or start again |

## Falsifiable assumptions and revisit conditions

- **A track that is still live a second after opening means that the system allows system sound.** macOS offers no documented way to ask. Revisit if a packaged build gets a live track without permission.
- **System sound delivers frames while nothing plays.** The Windows source does this on purpose; for macOS it is not confirmed. If it is wrong, silence would pause sessions, and only an ended track may count as a stop.
- **Two sources in one audio graph stay together.** The browser buffers each stream and drops or fills what its clock is ahead or behind, so their distance stays limited instead of growing. Revisit if they are more than 100 milliseconds further apart after an hour.
- **Sound can be requested without video, and then needs no screen recording permission.** Revisit if macOS asks for it.
- **Opening both sources again is quick.** Changing the microphone alone lost 0.1 seconds in a trial. Revisit if system sound takes more than a second.
- **The gain measured for the microphone suits system sound.** Revisit with recordings of calls, or if it lifts music or notification sounds so far that engines make up words.
- **Recognition copes with both sides speaking at once.** It was not measured for a mix. Revisit with recorded calls; separate streams would then be the next step.

## Alternatives considered

- **Two streams to the engine.** Each side could be recognised and named separately, but every engine would work twice and its contract takes one stream. The mix is made in one place, so this stays possible.
- **Two captures, each with its own timeline.** A new microphone would not interrupt the call. But two device clocks would have to be aligned by our own code, and a gap could no longer be placed for the session as a whole.
- **Mix in the caption window.** Less data between processes, but gain and level are made in the main process and need each source on its own.
- **One gain after mixing.** Simpler, but a quiet microphone would push up the call, and a loud call would push down the microphone.
- **Go on with the source that still works.** Captions would continue, but half of a conversation would be missing while the window looks healthy.
- **Remove the echo of loudspeakers in the browser.** It can only be switched for the microphone as a whole, and the recognition measurements ran without it. "Both" is recommended with a headset until it is measured.
- **Lower the microphone while the call speaks.** It hides the echo, and with it everyone who interrupts.
- **Choose a single application.** Electron offers no way to do it today.
- **A native module for system sound.** It could read the permission and choose an application, but it needs code for each platform for what the browser already does.
- **macOS 13.0 to 14.1.** They need the screen recording permission and another path in the browser.

## Proposal

1. Add the preference `feature.interpretation.audio_source` with `microphone`, `system` and `both`. It is `microphone` at first.
2. Rename `InterpretationMicrophoneService` to `InterpretationAudioService`. Ask only for the permissions of the chosen sources.
3. Let the caption window open all chosen sources in one audio graph. Each chunk carries the samples of each source under one start frame.
4. Apply gain to each source, add them up, and limit the sum as the gain already does. The preference for automatic gain applies to both.
5. Compare the frames that each track has delivered once a second. Report the source that ended or stands still. This also finds a microphone that goes quiet without ending, which looks like silence today.
6. Add the pause reason `system-sound-unavailable` and the error `system_sound_permission`.
7. Let `VoiceSessionService` allow `display-capture` only to the window that the reservation's holder names. Answer its request with system sound and without a picture.
8. Ask for system sound without the application's own sound. Say in the state whether the system can do that. Where it cannot, a spoken translation must not play in a session that hears system sound, because the session would interpret itself.
9. Offer other windows the state of system sound, its level, a check, and a way to the system settings. The state says whether the system supports it, what the last check found, and whether a session hears it.
10. Let the speech detector listen to the mix. Report a missing signal only for the microphone, because a computer that plays nothing is normal.
11. Add `NSAudioCaptureUsageDescription`. Turn on the browser's restart of the audio process after an unanswered question.
12. Recommend "both" only with a headset, next to the choice.

Telling the two sides apart, a single application, echo removal and recordings stay out of this change.

## Compatibility and migration

One preference is added, and its default keeps today's behavior. No stored data changes. System sound needs macOS 14.2 or Windows 10; Linux and older versions offer the microphone only. On Windows 10 Cherry Studio's own sound cannot be left out. Engines need no change. `usesMicrophone: false` keeps every source closed.

## Acceptance criteria

- AC1 — A session with the microphone behaves as before and never requests system sound. (verification: unit, renderer)
- AC2 — A session with system sound alone neither asks for the microphone nor opens it. (verification: unit, renderer)
- AC3 — With both, the engine receives one continuous stream in which both sources sound from the same moment. (verification: unit, renderer)
- AC4 — A quiet microphone does not change the loudness of the call in the mix, and a loud call does not change that of the microphone; the sum never exceeds full scale. (verification: unit)
- AC5 — A source that ends or stands still is named while the other one works; it is opened again, and if that fails the session pauses with the reason of that source. (verification: unit, renderer)
- AC6 — The time in which one source was missing is reported as a gap. (verification: unit)
- AC7 — A check tells allowed from denied, releases system sound at once, and is refused during a session or a dictation. (verification: unit, renderer)
- AC8 — No permission question appears while the session clock runs, and a refusal ends the start with its own reason and a way to the system settings. (verification: unit, renderer)
- AC9 — Only the named window may open system sound, only while it is expected, and a request for a picture is refused. (verification: unit)
- AC10 — A computer that plays nothing neither pauses a session nor shows a notice about a missing signal. (verification: unit)
- AC11 — Pause, stop, a locked screen, sleep and closing the window release every source. (verification: unit, renderer)
- AC12 — The settings offer the three choices, say what the system does not support, and recommend a headset for both. (verification: renderer)
- AC13 — In a packaged build on macOS, the question appears, system sound arrives, Cherry Studio's own sound does not, a refusal is noticed, and a change of output is followed. (verification: packaged artifact)
- AC14 — In a packaged build on Windows, system sound arrives and a change of output is followed. (verification: packaged artifact)
- AC15 — In an hour with both sources, their distance changes by less than 100 milliseconds and nothing is lost without a report. (verification: packaged artifact)

## Risks

Much of this rests on source code that nobody has run here, so a try in a packaged build comes before review. With loudspeakers, the microphone hears the call a second time, and sentences may appear twice. System sound includes everything that plays, such as notifications and music, and people in a call may not expect to be captioned; the caption window therefore stays visible for as long as it listens. Opening every source again makes a change of microphone interrupt the call's captions for a moment. Development runs get the macOS permission from the terminal, so they cannot prove it.

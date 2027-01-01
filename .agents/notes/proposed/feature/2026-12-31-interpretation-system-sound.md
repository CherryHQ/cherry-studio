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
- In the same source, an opened track says in its settings whether the application's own sound is left out. The browser answers yes only if it was asked and the system can do it. It does not measure the sound.
- In the same source, a stream that delivers nothing reaches the audio graph as silence. Arriving audio therefore does not prove that every source still works.

## Bounded context and domain model

- **Source** — the microphone or system sound.
- **Source choice** — what a session listens to: microphone, system sound, or both. It is a preference, read when a session starts.
- **System sound** — what the computer plays on its default output, without Cherry Studio's own sound where the system can leave it out.
- **Capture** — one opening of one source. Each source has its own captures, retries and lost audio, as the microphone has today.
- **Mix** — the one stream that the engine and the speech detector hear: each source after its own gain, added up at its place in session time and limited.
- **Lost source** — a chosen source that could not be opened again within three seconds, while the other one is still heard.
- **One-sided gap** — session time in which one of two sources was not heard. It names the source.
- **Check** — a short opening of system sound that keeps nothing and only finds out whether the system allows it.

For example, someone joins a call with a headset and chooses both. The session checks system sound while it is `starting`, and then opens one capture for each source. At 10:00 of session time the chosen headset loses its connection. The microphone is gone, but the call goes on, and so do its captions. After three seconds the window says that only the computer is heard. At 10:20 the headset returns, the microphone opens by itself, the notice disappears, and the transcript has a gap of 20 seconds for the microphone only.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Source choice, permissions, retries, gain of each source, the mix, placing audio in session time | `InterpretationMicrophoneService` | Stays the only audio source that a session knows |
| Opening a source, noticing that it stopped | The caption window | Captures only what it is asked for; does not mix or decide |
| Who may open system sound, and answering the request | `VoiceSessionService` | Only the window that the reservation's holder names, as with the microphone; sound only, never a picture |
| Choosing the source, starting a check, explaining the result | The settings | Keeps no audio |
| Engine, captions and gaps | `InterpretationSessionService` | Does not know which sources are in the mix |

## Invariants

- Losing one source never interrupts the other. The session pauses only when no source is left.
- A working source never hides that another one is lost: the window names it for as long as it is lost, and the transcript marks the time.
- A lost source is opened again without anyone doing something.
- System sound alone neither asks for the microphone nor opens it.
- The sources are open only while a session listens and its clock runs, and only in the caption window. A check is the one exception, and it keeps no audio.
- The system never asks for a permission while the session clock runs.
- Only one window at a time may open system sound, only when the main process expects it, and it never receives a picture of the screen.
- A session keeps the source choice it started with.
- The gain of one source does not depend on the other.
- A gap without a named source means that nothing was heard. Where the gaps of both sources overlap, nothing was heard either.
- The state says that Cherry Studio's own sound is left out only after an opened source has said so. Until then it is `unknown`, which counts as not left out. Every opening renews the answer, before a session and during it.
- Audio is neither stored nor written to logs.

All other rules of the microphone decision stay as they are and apply to both sources.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| System sound is chosen in the settings | A check runs, and macOS asks if it has not asked before | None needed |
| A check is started during a session or a dictation | It is refused, and the person is told that audio is in use. Read-aloud stops, as it does when a session starts | Finish the other one |
| A session with system sound starts, and no check has succeeded since the application started, also where nobody has to be asked | The same check runs while the session is `starting`, before the engine and the clock | None needed |
| System sound is denied | `failed` with reason `system_sound_permission`; no engine starts | Open the system settings, then check again |
| Nobody answers the question for 60 seconds | The check fails without an answer, and a start fails with it. The source code suggests that no sound works in the application until its audio process restarts | Check again; if that fails, restart the application |
| System sound is not supported | The settings say so; a start with it fails with reason `system_sound_unsupported` | Choose the microphone |
| The default output or the microphone changes | A new capture of that source opens, with a one-sided gap; the other source is not touched | None needed |
| One of two sources ends, or the microphone delivers no frames for three seconds | The other one goes on. The source is opened again for about three seconds; after that it counts as lost, the window names it, and it is tried every three seconds | It returns by itself; the notice disappears and the one-sided gap is recorded |
| The last source is lost | `paused` with reason `microphone-unavailable`, `system-sound-unavailable`, or `sound-unavailable` if both were chosen | Repair one, then resume |
| One of two sources loses its permission during a session | It counts as lost | Open the system settings |
| The audio of one source arrives more than a second behind the other | The mix goes on without it, and what arrives too late is reported as a one-sided gap | None needed |
| Nothing plays on the computer | Silence, not an error | None needed |
| The source choice changes during a session | It applies to the next session | Stop and start |
| Pause, stop, failure, a locked screen, system sleep, or the window closes | Every source is released at once, and a lost one is no longer tried | Resume, or start again |

## Falsifiable assumptions and revisit conditions

- **A track that delivers frames, or is still live five seconds after opening, means that the system allows system sound.** In the source, opening returns only after the question was answered. macOS offers no documented way to ask. Revisit if a packaged build gets a live track without permission.
- **The browser is right when it says that own sound is left out.** The packaged builds of AC13 and AC14 play a sound in Cherry Studio and look for it in the capture. Revisit if it is there.
- **System sound delivers frames while nothing plays.** The Windows source does this on purpose; for macOS it is not confirmed. Until a packaged build confirms it, only an ended track counts as a stop of system sound, and not missing frames.
- **The two sources stay together.** Both audio graphs run on the clock of the output device, and the browser drops or fills what a source is ahead or behind. Revisit if their distance changes by more than 200 milliseconds in an hour. A source that is opened again is placed by the session clock, which may be about a second away after three hours.
- **Sound can be requested without video, and then needs no screen recording permission.** Revisit if macOS asks for it.
- **The gain measured for the microphone suits system sound.** Revisit with recordings of calls, or if it lifts music or notification sounds so far that engines make up words.
- **Recognition copes with both sides speaking at once.** It was not measured for a mix. Revisit with recorded calls; separate streams would then be the next step.

## Alternatives considered

- **Two streams to the engine.** Each side could be recognised and named separately, but every engine would work twice and its contract takes one stream. The mix is made in one place, so this stays possible.
- **One capture with both sources in one audio graph.** They would share one frame count and need no alignment. But a source that is opened again would interrupt the other one, and a lost headset must not cost the captions of the call.
- **Mix in the caption window.** Less data between processes, but gain and level are made in the main process and need each source on its own.
- **One gain after mixing.** Simpler, but a quiet microphone would push up the call, and a loud call would push down the microphone.
- **Pause the session when one of two sources is lost.** Nothing would be half captioned, but a headset that is unplugged for a moment would cost the whole meeting. The notice and the one-sided gap say what is missing instead.
- **Rename `InterpretationMicrophoneService` now.** Its name becomes too narrow, but it is in review. The rename follows in a commit of its own once those pull requests are merged.
- **Turn on the browser's restart of the audio process now.** `MacCatapRestartAudioProcessOnTimeout` is off in Chromium. In the source it takes effect in one place: when macOS has not answered for 59 seconds while system sound is being opened, the audio process ends itself and is started again. Nothing else reads it in the files that were read. But that process plays and records all sound of the application, so read-aloud, videos in mini apps and calls in web pages would break off with it. By the same source they get no sound then anyway. It stays off unless the packaged build shows that sound does not come back without it.
- **Remove the echo of loudspeakers in the browser.** It can only be switched for the microphone as a whole, and the recognition measurements ran without it. "Both" is recommended with a headset until it is measured.
- **Lower the microphone while the call speaks.** It hides the echo, and with it everyone who interrupts.
- **Choose a single application.** Electron offers no way to do it today.
- **A native module for system sound.** It could read the permission and choose an application, but it needs code for each platform for what the browser already does.
- **macOS 13.0 to 14.1.** They need the screen recording permission and another path in the browser.

## Proposal

1. Add the preference `feature.interpretation.audio_source` with `microphone`, `system` and `both`. It is `microphone` at first.
2. Ask only for the permissions of the chosen sources.
3. Give each source its own captures, with the retries, the placing in session time and the gain that the microphone has. Tell the caption window the full set of captures that are wanted.
4. Add the sources up by session time and limit the sum as the gain already does. Wait at most a second for a source that is behind. The preference for automatic gain applies to both.
5. Compare the frames that the microphone's track has delivered once a second, and open it again when they stand still. Today a microphone that goes quiet without ending looks like silence, also without system sound.
6. Add the capture state `lost`, the field `missing` of a gap, the pause reasons `system-sound-unavailable` and `sound-unavailable`, and the errors `system_sound_permission` and `system_sound_unsupported`.
7. Let `VoiceSessionService` allow `display-capture` only to the window that the reservation's holder names, and answer its request with system sound and without a picture.
8. Ask for system sound without the application's own sound. Say in the state (`ownSound`: `unknown`, `excluded` or `included`) what the opened source answered, not what was asked for. Unless it is `excluded`, a spoken translation must not play in a session that hears system sound, because the session would interpret itself.
9. Offer other windows the state of system sound, its level, a check, and a way to the system settings. The state says whether the system supports it, what the last check found, and whether a session hears it.
10. Let the speech detector listen to the mix. Report a missing signal only for the microphone, because a computer that plays nothing is normal.
11. Add `NSAudioCaptureUsageDescription`.
12. Recommend "both" only with a headset, next to the choice.

Telling the two sides apart, a single application, echo removal and recordings stay out of this change.

## Compatibility and migration

One preference is added, and its default keeps today's behavior. No stored data changes. System sound needs macOS 14.2 or Windows 10; Linux and older versions offer the microphone only. On Windows 10 Cherry Studio's own sound cannot be left out. Engines need no change. `usesMicrophone: false` keeps every source closed.

## Acceptance criteria

- AC1 — A session with the microphone behaves as before and never requests system sound. (verification: unit, renderer)
- AC2 — A session with system sound alone neither asks for the microphone nor opens it. (verification: unit, renderer)
- AC3 — With both, the engine receives one continuous stream in which each source is at its place in session time. (verification: unit)
- AC4 — A quiet microphone does not change the loudness of the call in the mix, and a loud call does not change that of the microphone; the sum never exceeds full scale. (verification: unit)
- AC5 — When one of two sources is lost, the other goes on without interruption, a notice names the lost one until it is heard again, and it is opened again by itself. The session pauses only when none is left, with its own reason. (verification: unit, renderer)
- AC6 — The time in which one of two sources was missing is reported as a gap that names it. (verification: unit, renderer)
- AC7 — A check tells allowed from denied, releases system sound at once, and is refused during a session or a dictation. (verification: unit, renderer)
- AC8 — No permission question appears while the session clock runs, and a refusal ends the start with its own reason and a way to the system settings. (verification: unit, renderer)
- AC9 — Only the named window may open system sound, only while it is expected, and a request for a picture is refused. (verification: unit)
- AC10 — A computer that plays nothing neither pauses a session nor shows a notice about a missing signal. (verification: unit)
- AC11 — Pause, stop, a locked screen, sleep and closing the window release every source. (verification: unit, renderer)
- AC12 — The settings offer the three choices, say what the system does not support, and recommend a headset for both. (verification: renderer)
- AC13 — In a packaged build on macOS, the question appears, system sound arrives, Cherry Studio's own sound does not, a refusal is noticed, and a change of output is followed. (verification: packaged artifact)
- AC14 — In a packaged build on Windows, system sound arrives and a change of output is followed. On Windows 11 Cherry Studio's own sound does not arrive, and on Windows 10 the state says that it is included. (verification: packaged artifact)
- AC15 — In an hour with both sources, their distance changes by less than 200 milliseconds and nothing is lost without a report. (verification: packaged artifact)
- AC16 — A microphone that stops delivering without ending is opened again, also in a session without system sound, and the time is reported as a gap. (verification: unit, renderer)
- AC17 — The state says that own sound is left out only after an opened source said so, and follows the answer of every later opening. (verification: unit, renderer)

## Risks

Much of this rests on source code that nobody has run here, so a try in a packaged build comes before review. With loudspeakers, the microphone hears the call a second time, and sentences may appear twice. System sound includes everything that plays, such as notifications and music, and people in a call may not expect to be captioned; the caption window therefore stays visible for as long as it listens. While one source is lost, captions show half of a conversation; people who miss the notice may take it for the whole. Development runs get the macOS permission from the terminal, so they cannot prove it.

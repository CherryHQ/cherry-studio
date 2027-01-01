# Live interpretation sessions

`InterpretationSessionService` runs one session at a time, records its captions and broadcasts
them to every window. The [session Spec](../../../../.agents/notes/proposed/feature/2026-12-30-live-interpretation-session.md)
owns the decisions and invariants, and the
[caption window Spec](../../../../.agents/notes/proposed/feature/2026-12-30-interpretation-caption-window.md) those on
changing direction, engine names and elapsed time. This file says how to build on them.

Shared types are in `src/shared/ai/interpretation.ts`, routes in
`src/shared/ipc/schemas/interpretation.ts`, error codes in `src/shared/ipc/errors/interpretation.ts`.

## Show captions

1. Subscribe to `ai.interpretation.session_event`, then request `ai.interpretation.session.get_snapshot`.
2. Drop every event whose `sequence` is not above the snapshot's.
3. Replace a segment by `id` with each `segment` event. A `starting` state begins a new transcript.

`start` resolves in phase `starting`. Later outcomes, including a failure, arrive only as `state` events.
Draw from the events, not from a command's response: the `running` event can arrive before the response.

A `paused` state has a `reason`: `user`, `screen-locked` or `system-sleep`. Nothing resumes by itself, so say
why captions stopped and offer to continue. The reason stays until the session is resumed: a session the user
paused still says `user` after the screen locks.

A `switching` state means the direction is changing. The session, its captions and its sequence carry on, and
`directions` already holds the new ones. The next state is what the session returns to.

`state.engine` names the engine and, when its `kind` is `cloud`, the `service` that receives the audio. Always
show which one it is.

The snapshot and every `state` event carry a `clock`. While `clock.running`, count on from `elapsedMs` with your
own timer, starting when you received it. Do not add up the time between events: pauses are already left out.

Settled text of an open segment never changes, so only `tentative` needs redrawing. A segment may
receive another `final` revision later; whether to redraw it is the window's choice. Segments of
two people overlap: a translation is often still running when the next person starts. After a
failure or a stop that timed out, the last segment may not be `final`.

## The caption window

`InterpretationCaptionWindowService` opens the window when a session starts, so whoever starts one does not open
anything. It ties the two together: closing the window or losing its page stops the session, and hiding it pauses
the session. Nothing else may close it to tidy up while a session is active.

The service owns where the window is; the page only says how high its captions are and how much room it needs
beside them (`caption_window.set_layout`). The answer, and the `caption_window.placed` event after a move, say on
which side that room is. Captions keep their place on the screen when the room grows, so ask for more before
opening something in it. `captionWindowBounds.ts` holds the arithmetic.

The page is in [`src/renderer/windows/interpretationCaption`](../../../renderer/windows/interpretationCaption):
`captionSession.ts` follows the events, `captionStage.ts` decides which utterances are on the screen and for how
long, and `captionNotice.ts` what is said about the state.

`captionStyle.ts` turns the `feature.interpretation.caption.*` preferences into colours and sizes and keeps them
readable. `CaptionToolbar.tsx` offers the commands that fit the current state. A new command belongs there; one
that opens a panel also needs a `CaptionPanel` value, so that the window grows before the panel opens.

## Supply audio

`InterpretationMicrophoneService` owns what every session hears: the microphone, system sound (what the computer
plays), or both as one stream. `feature.interpretation.audio_source` chooses (`microphone` by default) and is read
when a session starts. The [system sound Spec](../../../../.agents/notes/proposed/feature/2026-12-31-interpretation-system-sound.md)
owns the decisions. The service coordinates with the caption window (`useInterpretationCapture` and `InterpretationCapture`), which runs an unlimited-duration
16 kHz mono AudioWorklet and drops chunks beyond ten seconds of unacknowledged audio while keeping frame
counters moving so lost audio is reported as an `audio-lost` gap.

- Each source is open only while the phase is `running`, `reconnecting`, or `switching` **and** the clock from
  `getClock(sessionId)` runs. A paused session that changes direction is `switching` with a stopped clock, and a
  locked screen during a change reports `switching` again with a stopped clock.
- While an engine restarts to change direction, `writeAudio` returns false and records that audio as a gap, so do
  not send it again.
- `startFrame` counts captured frames on the main-process `CaptureTimeline`, continuing monotonically after
  pauses and device replacements because `startFrame / 16` is the session time that captions refer to.
- Preferences: `feature.interpretation.microphone.device_id` (`null` follows the system default) and
  `feature.interpretation.microphone.auto_gain` (`true` by default). Both apply to a running session.
- `SourceCapture` opens one source, opens it again when it is lost, and places its chunks in session time before
  gain. Whatever has to change the sound of one source alone belongs in its `take`, between the two.
- Translations that are read aloud come back through loudspeakers. `connectOwnVoice` replaces them with silence in
  the microphone alone, and such a chunk skips the gain, which would take the silence for the floor of the room.
  `getSources` says what a session hears, and whether its system sound is known to leave the voice out.
- Beside system sound, a reading may begin while somebody in the room speaks. `CutOffSpeech` notices that, and the
  session gets a gap with the reason `reading-aloud`. The microphone hears a call as well, so only what was heard while
  the computer was quiet tells whether the room speaks.
- `SourceMixer` adds both sources up by session frame and waits at most a second for the one behind. A session with
  one source does not use it.
- When one of two sources is lost, the session goes on with the other. The state of the lost one is `lost` until it is
  heard again, it is tried every three seconds, and its gaps carry `missing`. The session pauses only when none is left.
- System sound: `ai.interpretation.system_sound.get_state`, `open_settings`, `state_changed` and `level`. Before a
  session, `checkSystemSound()` of `@renderer/services/voice` finds out what the system allows. A starting session
  does the same in the caption window (`check_requested`), so that macOS never asks while the clock runs.
- Only macOS can refuse system sound. On Windows a check that fails leaves `permission` at `unknown`, never `denied`,
  and a session pauses as for a lost device.
- `ownSound` in that state is `excluded` only after an opened source said so, and every opening renews it. Treat
  `unknown` like `included`. It is the browser's answer, not a measurement of the sound.
- Automatic gain (`AutomaticGain`) runs causally in the main process with browser AGC, noise suppression, and
  echo cancellation disabled.
- Routes and events: `ai.interpretation.microphone.get_state`, `open_settings`, `state_changed`, `level`
  (pre-gain, 0–1), and caption-window-only `ai.interpretation.capture.attach`, `report`, `write`, `requested`.
- `VoiceSessionService.grantReservedMicrophone(webContents)` and `grantReservedSystemSound(webContents)` authorize only
  the named window while audio is reserved for interpretation, and never a picture of the screen; dictation's lease rules and `PcmCapture` stay unchanged.
- `reportGap` and `getClock` also accept the session that ended last, so audio that never arrived before a stop or
  a failure is still reported.
- `InterpretationSpeechDetectionService` connects the shared voice activity detector with `connectSpeechDetector` for
  the length of a session. It gets the same chunks as the engine, in session frames, and only listens along. The
  `listening` state comes from its `reading.speaking` and the level before gain. When it cannot be loaded or throws,
  the session goes on without a `listening` state. A silenced microphone has no part in it, so it never counts as one
  without signal.
- `feature.interpretation.microphone.sensitivity` (`sensitive` by default, `medium`, `noise-resistant`) picks its
  values from `SPEECH_THRESHOLDS`. They only suit the listening state: `noise-resistant` misses sentence starts. A change applies to a running session without opening the device again.
- Every engine gets continuous audio, silence included. Never hold audio back because nobody seems to speak.

## React in the main process

`onStateChanged` fires with every state that windows receive. It carries no captions.

## Add an engine

Implement `InterpretationEngine` and pass it to `registerEngine`. Beyond the types:

- Segment IDs stay unique for the whole run, including after a reconnect. The service keeps them unique when it
  restarts the engine.
- Implement `setDirections` only if the engine can change direction without losing audio. Otherwise leave it out:
  the service lets the run finish its utterance and calls `start` again on the same engine.
- Hold text back as `tentative` until it is stable. A revision that rewrites settled text of an open
  segment is dropped until the final one arrives.
- Reconnect inside the engine: emit `connection: false`, then the `gap`, then `connection: true`.
  Emit `failed` to give up.
- When `stop` is called while disconnected, emit the `gap` so far.
- Release everything when the signal aborts, and never log caption text.

## Scripted engines

Development builds register `scripted-local` (corrections, changes of speaker, silence, noise, no
signal; changes direction in place), `scripted-cloud` (adds a connection gap; restarts to change direction) and
`scripted-failure`. They repeat until stopped and never open the microphone, because they set
`usesMicrophone: false`. An engine without that flag always gets the microphone. A production build drops the module because it is imported behind
`import.meta.env.DEV`. From the DevTools console of a development window:

```js
await window.api.ipcApi.request('ai.interpretation.session.start', {
  engineId: 'scripted-local',
  directions: [{ source: 'zh', target: 'en' }, { source: 'en', target: 'zh' }]
})
```

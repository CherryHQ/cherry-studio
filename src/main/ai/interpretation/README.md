# Live interpretation sessions

`InterpretationSessionService` runs one session at a time, records its captions and broadcasts
them to every window. The [session Spec](../../../../.agents/notes/proposed/feature/2026-12-30-live-interpretation-session.md)
owns the decisions and invariants, and the
[caption window Spec](../../../../.agents/notes/proposed/feature/2026-12-30-interpretation-caption-window.md) those on
changing direction, engine names and elapsed time. This file says how to build on them.

Shared types are in `src/shared/ai/interpretation.ts`, routes in
`src/shared/ipc/schemas/interpretation.ts`, error codes in `src/shared/ipc/errors/interpretation.ts`.

## The plugin that switches it on

Live interpretation is the built-in plugin `cherry.live-interpreter`, and `feature.interpretation.enabled` is its
switch. While it is off, `start` is refused with `plugin_disabled`, and switching it off ends the session and closes
the caption window. The command context of the same name keeps its shortcuts quiet. Its pages are in
[`liveInterpreter`](../../../renderer/pages/extensions/plugins/liveInterpreter).

`toggle` and `togglePause` serve the shortcuts. `toggle` starts with the saved engine and languages, and opens the
plugin's page if the start is refused, because nobody sees an error without a window.

## Show captions

1. Subscribe to `ai.interpretation.session_event`, then request `ai.interpretation.session.get_snapshot`.
2. Drop every event whose `sequence` is not above the snapshot's.
3. Replace a segment by `id` with each `segment` event. A `starting` state begins a new transcript, and `cleared`
   empties the one of a session that has ended.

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
opening something in it. `captionWindowBounds.ts` holds the arithmetic of that room, and
`src/shared/utils/interpretationCaption.ts` that of the captions, which the settings page needs as well.

`caption_window.get_place` and `set_place` serve the settings page, with or without an open window. The reset in the
style panel uses `set_place` as well. Every move, also one made on the screen, sends `caption_window.place_changed`.

That room is mostly empty, so clicks go to the application behind wherever nothing is visible
(`caption_window.pass_clicks`). `useClickThrough.ts` decides that from the element under the pointer. Give an
element that only arranges others the `SEE_THROUGH` attribute, or it will swallow clicks without being seen. Linux
does not report the pointer to a window that lets clicks through, so nothing passes there, and the window is only as
wide as the transcript while that is open.

The page is in [`src/renderer/windows/interpretationCaption`](../../../renderer/windows/interpretationCaption):
`captionNotice.ts` decides what is said about the state. `AudioMark` names the service of a cloud engine for as long
as the session lasts, and the closing card leads to the settings of `engine.providerId` for the reasons in
`PROVIDER_REASONS`: add a new reason there if these settings can solve it. What the settings page shares with it is in
[`src/renderer/components/interpretation`](../../../renderer/components/interpretation): `captionSession.ts` follows
the events, and `captionStage.ts` decides which utterances are on the screen and for how long.

`captionStyle.ts` turns the `feature.interpretation.caption.*` preferences into colours and sizes and keeps them
readable. `CaptionToolbar.tsx` offers the commands that fit the current state. A new command belongs there; one
that opens a panel also needs a `CaptionPanel` value, so that the window grows before the panel opens.

`CaptionTranscript.tsx` lists the finished utterances and the gaps of the session; `transcript.ts` puts them in
order and turns them into plain text. Unlike a menu it stays open while people work in other windows, and after the
session has ended.

## Delete what was said

The service keeps the text of the last session in memory only, also after the caption window has been closed. The
next session replaces it, and switching the plugin off deletes it. `session.clear_transcript` with the `sessionId` of
`state` deletes it earlier; main-process code calls `clearTranscript(sessionId)`. Both are refused with
`invalid_request` until that session has ended, so offer them only in phase `stopped` or `failed`. Phase, failure
reason and clock stay, because they hold no text.

## Supply audio

`InterpretationMicrophoneService` owns live microphone capture for every session. It coordinates with the
caption window (`useInterpretationCapture` and `InterpretationCapture`), which runs an unlimited-duration
16 kHz mono AudioWorklet and drops chunks beyond ten seconds of unacknowledged audio while keeping frame
counters moving so lost audio is reported as an `audio-lost` gap.

- The microphone is open only while the phase is `running`, `reconnecting`, or `switching` **and** the clock from
  `getClock(sessionId)` runs. A paused session that changes direction is `switching` with a stopped clock, and a
  locked screen during a change reports `switching` again with a stopped clock.
- While an engine restarts to change direction, `writeAudio` returns false and records that audio as a gap, so do
  not send it again.
- `startFrame` counts captured frames on the main-process `CaptureTimeline`, continuing monotonically after
  pauses and device replacements because `startFrame / 16` is the session time that captions refer to.
- Preferences: `feature.interpretation.microphone.device_id` (`null` follows the system default) and
  `feature.interpretation.microphone.auto_gain` (`true` by default). Both apply to a running session.
- Automatic gain (`AutomaticGain`) runs causally in the main process with browser AGC, noise suppression, and
  echo cancellation disabled.
- Routes and events: `ai.interpretation.microphone.get_state`, `open_settings`, `state_changed`, `level`
  (pre-gain, 0–1), and caption-window-only `ai.interpretation.capture.attach`, `report`, `write`, `requested`.
- `VoiceSessionService.grantReservedMicrophone(webContents)` authorizes only the caption window while audio is
  reserved for interpretation; dictation's lease rules and `PcmCapture` stay unchanged.
- `reportGap` and `getClock` also accept the session that ended last, so audio that never arrived before a stop or
  a failure is still reported.
- `InterpretationSpeechDetectionService` connects the shared voice activity detector with `connectSpeechDetector` for
  the length of a session. It gets the same chunks as the engine, in session frames, and only listens along. The
  `listening` state comes from its `reading.speaking` and the level before gain. When it cannot be loaded or throws,
  the session goes on without a `listening` state.
- `feature.interpretation.microphone.sensitivity` (`sensitive` by default, `medium`, `noise-resistant`) picks its
  values from `SPEECH_THRESHOLDS`. They only suit the listening state: `noise-resistant` misses sentence starts. A change applies to a running session without opening the device again.
- Every engine gets continuous audio, silence included. Never hold audio back because nobody seems to speak.
  The local engine ends a sentence wherever frames are missing.

## React in the main process

`onStateChanged` fires with every state that windows receive. It carries no captions. `onSessionEvent` fires with everything that
windows receive, captions included.

## Read translations aloud

`SpokenTranslationService` reads finished translations while `feature.interpretation.spoken.enabled` is on. The
[spoken translation Spec](../../../../.agents/notes/proposed/feature/2026-12-31-spoken-translation.md) owns the rules.

| File in `spokenTranslation/` | Does |
| --- | --- |
| `ReadingQueue.ts` | Orders the sentences that wait, speeds up, and skips to the newest |
| `spokenVoices.ts` | Finds the chosen voice or that of the system, and never replaces a missing one |
| `ownVoiceRule.ts` | Decides what keeps a session from interpreting its own voice, and remembers when the microphone has to be silent |
| `SpokenTranslationService.ts` | Follows the session, makes the sound of one sentence at a time, and gives it to the window |

- It follows the session through `onSessionEvent` and never changes it. An engine needs to do nothing for it, except
  to mark speech that was not translated by the same `lang` on both sides.
- The caption window plays, through `useSpokenTranslation` in `src/renderer/components/interpretation/spoken/`. It
  sends `spoken.report` with its output device when it is ready and after every change, with `ended` or `failed`
  after each reading, and with `closed` when something takes its place, such as an error page. `spoken.requested`
  carries a WAV file, or null for silence at once. The sound never leaves the application for another program, so that
  a capture of system sound can leave it out.
- `getState()` and `spoken.state_changed` say what is being read. `reading.fromMs` and `toMs` are session time, like
  the captions, and `toMs` is absent while it may still be heard. `reading.microphoneSilent` says whether the session
  gets silence from the microphone until then. The caption window shows that as a note, never as a fault.
  `waitingForPause` says that a sentence has waited for some seconds because people speak without a pause. The button
  in the caption toolbar shows it, and it is no problem either.
- The plugin's page for spoken translation edits `feature.interpretation.spoken.*`. `spoken.list_voices` gives it the
  installed voices of a language, and the one that reads without a choice.
- The microphone is silent while it can hear a reading. `connectOwnVoice` of `InterpretationMicrophoneService` puts
  silence into the chunks by their session time, before gain and speech detection, so a chunk that comes late is
  treated correctly. Nothing else may decide whether a source can hear the voice.
- A second source joins through `getSources`. Say `ownSoundLeftOut: true` only if its capture is known to leave out
  Cherry Studio. Otherwise nothing is read in that session.
- Beside system sound, a reading waits for a pause only until the oldest sentence is four seconds old. Speech is
  detected in the mix, and a call may never pause. Between two readings the microphone stays open for three seconds,
  so that people in the room are heard as well. `hearsRoomAndCall` in the state says that a session listens to both,
  and the plugin's page then recommends headphones.
- An engine that returns speech itself would supply its sound where `synthesize` does now. Everything after that stays.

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
- Never make a call wait for work that can take seconds: a `stop` runs after the calls before it, and the service
  gives up on all of them together after five seconds.
- An engine whose models people can choose lists them with `listModels`.

## The local engine

`localEngine/` recognises with X-ASR and translates with Hy-MT3 on this computer. The
[engine decision](../../../../.agents/notes/implemented/feature/2026-12-31-local-interpretation-engine.md) explains why.

| File | Does |
| --- | --- |
| `localModels.ts` | Reads the two preferences, says whether both models can run and are installed, and lists the choices |
| `localEngine.ts` | Loads both models and maps their failures to reasons |
| `RecognitionFeed.ts` | Holds audio back, gives it to the recogniser, restarts it, and accounts for what was lost |
| `clauses.ts` | Cuts recognised words into clauses |
| `TranslationQueue.ts` | Translates one clause after another and tries once more after a failure |
| `LocalEngineRun.ts` | Ties these together and turns clauses into segments |

- It needs continuous audio and no host voice detection. The recogniser brings its own, which only decides what to
  listen to. Clauses end by their text, or when no new word follows.
- Measure every wait in the time that recognition has reached, not on a clock. A slow computer would otherwise cut
  sentences.
- A new model needs an entry in the shared model facts, not a branch here. `ai.interpretation.engine.list_models`
  then offers it, with the reasons if it does not fit. `local_model.*` installs it and reports its progress.
- Neither a missing model nor a failure may lead to another model or to a cloud service.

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

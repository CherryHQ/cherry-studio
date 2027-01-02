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
plugin's page if the start is refused, because nobody sees an error without a window. The tray menu and the icon in
Launchpad start the same way. The icon calls `caption_window.open_session`, which only shows the captions while a
session is active.

## Show captions

1. Subscribe to `ai.interpretation.session_event`, then request `ai.interpretation.session.get_snapshot`.
2. Drop every event whose `sequence` is not above the snapshot's.
3. Replace a segment by `id` with each `segment` event. A `starting` state begins a new transcript, and `cleared`
   empties the one of a session that has ended.
4. Set the speaker of every segment that a `speaker` event names, or remove it if the event has no `speaker`. It can
   come after a segment is final and after the session has ended, and it changes neither text nor revision.

`start` resolves in phase `starting`. Later outcomes, including a failure, arrive only as `state` events.
Draw from the events, not from a command's response: the `running` event can arrive before the response.

A `paused` state has a `reason`: `user`, `screen-locked` or `system-sleep`. Nothing resumes by itself, so say
why captions stopped and offer to continue. The reason stays until the session is resumed: a session the user
paused still says `user` after the screen locks.

A `switching` state means the direction is changing. The session, its captions and its sequence carry on, and
`directions` already holds the new ones. The next state is what the session returns to.

`state.engine` names the engine and, when its `kind` is `cloud`, the `service` that receives the audio. Always
show which one it is. `providerId` leads to the settings with the key: offer them for the reasons `key_required`,
`key_invalid` and `provider_unsupported`.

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
`CaptionSides.tsx` changes the width on the screen (`caption_window.drag_side` and `widen_by`). It saves to the same
preference as the settings page and follows the same rule, `pullCaptionBoxSide`: centred captions stay centred, and
otherwise the other side stays where it is.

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

## Speakers

The [decision](../../../../.agents/notes/implemented/feature/2026-12-31-interpretation-speakers.md) explains the model,
its limits and why no voice is stored.

`speaker.number` counts speakers in the order they were first told apart and never changes, so show it as it is
instead of counting. A caption without a `speaker` is one where nobody knows who spoke: say nothing rather than guess.

`session.rename_speaker` names a speaker in all captions, also in later ones, until the text is deleted. An empty name
brings back what was known before: the engine's name for them, or else the number. Main-process code that finds out who
speaks calls `labelSpeaker(sessionId, segmentId, speakerId)`; the service numbers new speakers and keeps the label when
the engine corrects the text. Without a `speakerId` the call takes the label back.

`InterpretationSpeakerService` does that for engines whose `getInfo().speakers` is false, if
`feature.interpretation.speakers.enabled` is on and the speaker model is installed when the session starts. The switch
is off at first; turning it off forgets the voices at once. `SpeakerRun` gives the sound to the model and
labels a caption when one voice is clear. It can do so early and checks that when the caption is complete.
It takes back any unconfirmed label when the run ends. While the engine is taking audio, the service
also reports speaker changes so the engine can split a caption at the next voice.

Once a session is `stopping`, the speaker model can finish labels from audio it already received within
the same five-second window as the interpretation engine. When the window ends, or immediately on failure,
the session cancels outstanding speaker work. It waits for the
[model process](../../../../docs/dev/references/ai/local-models.md#telling-speakers-apart-with-nemotron-3-diarization)
to exit before publishing `stopped` or `failed`. Only confirmed labels are kept. The next session can
start after cleanup.

## Delete what was said

`InterpretationSessionService` keeps the text of the last session in memory only, also after the caption window has
been closed. The next session replaces it, and switching the plugin off deletes it. `onTextDropped` names a session
once its text has left the memory.

To delete what was said, use `InterpretationTranscriptService.delete(sessionId)`, or `ai.interpretation.transcript.delete`
in a window. It removes the text from the disk, from memory and from every window, and is refused with
`invalid_request` until that session has ended, so offer it only in phase `stopped` or `failed`. Phase, failure
reason and clock stay, because they hold no text. `InterpretationSessionService.clearTranscript`
alone would leave the file on the disk.

## Kept transcripts

`InterpretationTranscriptService` stores what was said once the preference `feature.interpretation.transcript.keep` is
`on`, and nothing before. The [transcripts Spec](../../../../.agents/notes/proposed/feature/2026-12-31-interpretation-transcripts.md)
owns the rules. Each session has a folder named by its ID, outside everything that Cherry Studio backs up.

- `list()` gives the heads of all sessions that have ended, latest first, and `read(sessionId)` the whole text with
  IDs and revisions unchanged. `read` throws a `TranscriptReadError`: `transcript_not_found` or `transcript_unreadable`.
  Windows use `ai.interpretation.transcript.list` and `read`, and list again after `transcript.changed`.
- `onDeleted` names sessions whose text is gone for good, neither on the disk nor in memory. Stop what still works with
  it. A kept session that only leaves the memory is not named.
- What is made from a transcript lies beside it, in `directoryOf(sessionId)`. Never create that folder: it is missing
  when the transcript is not kept or was deleted, and then nothing may be stored.
- Quitting stores what has been recognized so far and waits for no translation, because a service has only five seconds
  to stop.
- When the file of a session cannot be removed after the consent was withdrawn, the service tries again once a minute
  and when quitting. Until then the session stays in the list, but the shared result no longer says that it is kept.
- The last gap of a session can become known a moment after its end, even when the next session has started. The
  service stores it at once (`onLateGap`) and sends `transcript.changed` again, so what was read right after the end
  may lack it.
- `interpretation.transcript.result` in the shared cache says whether the last session could be stored. After a problem,
  `transcript.retry` tries again; so does the service, once a minute. `useTranscriptKeeping` turns it, together with
  the preference, into what the closing card and the transcript page say.
- The text of a kept transcript never goes into a cache of a window, because it has to be gone once it is deleted.
  `transcriptExport.ts` writes subtitles and Markdown from the same entries that the windows show.
- A gap is read whatever its reason is, and windows show a reason that they do not know as an ordinary gap. So a new
  reason needs no change of the format, but other new values do.
- Everything that touches the files goes through one queue. Keep it that way: a late write would bring back what was
  deleted. An error of the parser quotes the text, so log its name only.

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
- To show what would count as speech without a session, call `testInterpretationMicrophone()` of
  `@renderer/services/interpretation`. `InterpretationMicrophoneTestService` judges the sound with the same gain and the
  same detector, and answers only the window that captures. It reserves audio, so it is refused during a session or a
  dictation and the other way round, and it ends when the screen locks or its window closes.
- Every engine gets continuous audio, silence included. Never hold audio back because nobody seems to speak.
  The local engine ends a sentence wherever frames are missing.

## React in the main process

`onStateChanged` fires with every state that windows receive. It carries no captions. `onTextDropped` names a session
once its text is gone from memory, because it was cleared or the next session began. Whatever was made from that text
has to go as well.
`onSessionEvent` fires with everything that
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
- The plugin's page for spoken translation edits `feature.interpretation.spoken.*`. `spoken.list_voices` gives it the
  installed voices of a language, and the one that reads without a choice.
- The microphone is silent while it can hear a reading. `connectOwnVoice` of `InterpretationMicrophoneService` puts
  silence into the chunks by their session time, before gain and speech detection, so a chunk that comes late is
  treated correctly. Nothing else may decide whether a source can hear the voice.
- A second source joins through `getSources`. Say `ownSoundLeftOut: true` only if its capture is known to leave out
  Cherry Studio. Otherwise nothing is read in that session.
- Beside system sound, a reading waits for a pause only until the oldest sentence is four seconds old. Speech is
  detected in the mix, and a call may never pause.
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
- Implement `beginTurn` if the engine cuts captions itself but cannot hear who speaks. It names a moment that is a second
  or more in the past. Cut at the nearest word if those words are still open, and otherwise do nothing.
- An engine whose models people can choose lists them with `listModels`.

## Captions from recognised words

An engine that recognises speech and has its text translated by something else uses `captions/`. Nothing in there knows
a model, a service or a pair of languages.

| File | Does |
| --- | --- |
| `clauses.ts` | `ClauseSplitter` cuts recognised words into clauses that are worth translating |
| `CaptionWriter.ts` | Shows the words after the last clause, turns clauses into segments, and has them translated |
| `TranslationQueue.ts` | Keeps the order of translations and applies what the engine decides after a failure |

- Give `take()` all words of a stretch each time there are more. A cut is final, so leave out words that may still
  change, and pass those to `show()` as `changing`. Call `flush()` where nobody goes on, and `beginTurn()` where another
  voice began.
- The engine says which language a clause is in, with the same tag as the `source` of a direction. Any other language is
  shown as it is. Until the language is certain, keep the words from `take()` and show all of them as `changing`.
- A `ClauseTranslator` makes one attempt and brings its own time limit. `afterFailure` answers `retry`, `skip` or
  `end`, and may wait first. The queue logs nothing, because an error can repeat the text.
- The length limits were measured with Chinese and English. Those for other scripts are estimates.

## The local engine

`localEngine/` recognises with X-ASR and translates with Hy-MT3 on this computer. The
[engine decision](../../../../.agents/notes/implemented/feature/2026-12-31-local-interpretation-engine.md) explains why.

| File | Does |
| --- | --- |
| `localModels.ts` | Reads the two preferences, says whether both models can run and are installed, and lists the choices |
| `localEngine.ts` | Loads both models and maps their failures to reasons |
| `RecognitionFeed.ts` | Holds audio back, gives it to the recogniser, restarts it, and accounts for what was lost |
| `spokenLanguage.ts` | Tells Chinese from English by the letters |
| `localTranslator.ts` | Translates one clause with the local model and decides what follows a failure |
| `LocalEngineRun.ts` | Ties these to `captions/` and ends a sentence when nobody goes on |

- It needs continuous audio and no host voice detection. The recogniser brings its own, which only decides what to
  listen to. Clauses end by their text, or when no new word follows.
- Measure every wait in the time that recognition has reached, not on a clock. A slow computer would otherwise cut
  sentences.
- A change of voice also ends a clause, at the word nearest to it. Words of a clause that is complete already stay there.
- A new model needs an entry in the shared model facts, not a branch here. `ai.interpretation.engine.list_models`
  then offers it, with the reasons if it does not fit. `local_model.*` installs it and reports its progress.
- Neither a missing model nor a failure may lead to another model or to a cloud service.

## Cloud engines

`cloudEngine/` interprets with a service that recognises and translates on its own. The
[cloud engine Spec](../../../../.agents/notes/proposed/feature/2026-12-31-cloud-interpretation-engine.md) explains why.

| File | Does |
| --- | --- |
| `cloudLink.ts` | What a connection to any service has to report |
| `CloudLane.ts` | Keeps one target language going: holds sound, connects again, accounts for what was lost |
| `UtteranceRouter.ts`, `scriptLanguage.ts` | With two directions, decide which lane shows an utterance |
| `SegmentWriter.ts` | Turns utterances into segments |
| `CloudStretch.ts` | The lanes between two pauses or changes of direction, and one gap for what they all missed |
| `CloudEngineRun.ts` | Begins and ends stretches |
| `qwen/` | The protocol of Qwen LiveTranslate, its errors, and the two engines |

- Another service needs an `OpenLink` and an engine that reads its address and key. Nothing above `qwen/` may know a
  protocol. A link reports that it ended and leaves connecting again to its lane.
- An engine reads address and key from `ProviderService` when a session starts, and accepts only addresses that it
  knows: the name of the receiver has to be right.
- Log codes, never messages. A service may repeat the key or what was said.
- Sound that no connection took is either sent to the next one or reported. Do not drop it silently.
- Tests speak to `__tests__/qwenStandIn.ts`, which follows the documented protocol. What the real service does
  differently belongs there first.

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

## Minutes of a session

`InterpretationMinutesService` turns the text of a session that has ended into minutes. The
[minutes Spec](../../../../.agents/notes/proposed/feature/2026-12-31-smart-minutes.md) owns the rules. Types are in
`src/shared/ai/interpretationMinutes.ts`. Windows follow these steps through the `ai.interpretation.minutes.*` routes, and
ask again after `ai.interpretation.minutes.changed`, which carries nothing.

1. Show `getReceiver()` before the first run: the model, the service, its address, and whether the text leaves this
   computer.
2. Call `start` with the ID of the session, the options and the `id` of that receiver. Set `confirm` only if the
   person has just agreed. A run that does not begin throws a `MinutesRefusedError`, and nothing was sent.
3. Follow `onStateChanged`. `failed` and `cancelled` can have `minutes` as well. Name their `missing` stretches, and
   offer `retry`, which sends only those.

The service reads the text itself and never takes it from a caller: from memory while it is there, and otherwise with
`InterpretationTranscriptService.read`. At `stopped` or `failed`, minutes use the confirmed speaker labels already
in the transcript. Finished minutes are read with `readMinutes`. [`MinutesStore`](minutes/MinutesStore.ts)
keeps them, and those they replaced, as `minutes.json` in the folder of their transcript. It never creates that folder.
Without it, minutes stay in memory until the transcript is stored or its text is gone.

`editPoint` changes one point of the version that the person sees, and refuses with `minutes_replaced` if there is a newer
one. To have minutes written differently, call `start` with the person's words in `options.changes`. The model then also
gets the minutes before, and every point is checked against the text again. `restorePrevious` swaps the two versions.

Automatic minutes are off until `allowAutomatic` is called with a receiver that the person has agreed to. They turn off
by themselves when the text would go to a service that nobody has agreed to.

`InterpretationTranscriptService.onDeleted` is the only signal that a text is gone. It stops a run for it and deletes its
minutes. Switching the plugin off stops a run as well, but leaves what is kept.

The page is in `src/renderer/pages/extensions/plugins/liveInterpreter/minutes`: `MinutesPanel` beside a transcript that has
ended, and `MinutesTopic` for the settings. Only `withConsent` sends `confirm`. Call it from a button or a question that
names the service, and from nowhere else. Like transcripts, minutes stay out of every cache, so that deleting them is enough.

Everything in [`minutes`](minutes) that writes and checks is a plain function. `writeMinutes.ts` leads through it:
`planParts` splits, `minutesRequest` asks, `readAnswer` reads, `checkPoints` checks, `correctLines` asks once more, and
`mergeParts` joins. Only `minutesModel.ts` reaches a model. Its requests keep `maxRetries: 0`, because any other number
lets a failed request move on to a fallback model of another service.

A new rule for what a point may say belongs into `checkPoints.ts`, so that corrected and merged points follow it, too.
Errors of a request can hold its text, so never log one; log its reason.

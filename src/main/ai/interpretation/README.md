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

`start` resolves in phase `starting`. Later outcomes, including a failure, arrive only as `state` events.
Draw from the events, not from a command's response: the `running` event can arrive before the response.

A `paused` state has a `reason`: `user`, `screen-locked` or `system-sleep`. Nothing resumes by itself, so say
why captions stopped and offer to continue. The reason stays until the session is resumed: a session the user
paused still says `user` after the screen locks.

A `switching` state means the direction is changing. The session, its captions and its sequence carry on, and
`directions` already holds the new ones. The next state is what the session returns to.

`state.engine` names the engine and, when its `kind` is `cloud`, the `service` that receives the audio. With a
`translator`, recognised text goes there as well. Always show both: `receiversText` and `receiverNames` in
`receivers.ts` put it into words, also when one service gets both or the text stays on this computer. `settingsFor` in
`captionErrors.ts` knows which settings can solve a reason, those of the recogniser, of the translator or of Cherry's
translation model.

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
`captionNotice.ts` decides what is said about the state. `AudioMark` names who receives audio and text for as
long as the session lasts, and the closing card leads to the settings from `settingsFor`: add a new reason there if
settings can solve it. What the settings page shares with it is in
[`src/renderer/components/interpretation`](../../../renderer/components/interpretation): `captionSession.ts` follows
the events, and `captionStage.ts` decides which utterances are on the screen and for how long.

`captionStyle.ts` turns the `feature.interpretation.caption.*` preferences into colours and sizes and keeps them
readable. `CaptionToolbar.tsx` offers the commands that fit the current state. A new command belongs there; one
that opens a panel also needs a `CaptionPanel` value, so that the window grows before the panel opens.

`CaptionTranscript.tsx` lists the finished utterances and the gaps of the session; `transcript.ts` puts them in
order and turns them into plain text. Unlike a menu it stays open while people work in other windows, and after the
session has ended.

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
  and when quitting. Until then the session stays in the list.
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
- Never make a call wait for work that can take seconds: a `stop` runs after the calls before it, and the service
  gives up on all of them together after five seconds.
- A local engine lists compatible bundles with `listModels`. The plugin offers installed bundles and links to Local Models settings for installation and removal.

## Captions from recognised words

An engine that recognises speech and has its text translated by something else uses `captions/`. Nothing in there knows
a model, a service or a pair of languages.

| File | Does |
| --- | --- |
| `clauses.ts` | `ClauseSplitter` cuts recognised words into clauses that are worth translating |
| `CaptionWriter.ts` | Shows the words after the last clause, turns clauses into segments, and has them translated |
| `TranslationQueue.ts` | Keeps the order of translations and applies what the engine decides after a failure |

- Give `take()` all words of a stretch each time there are more. A cut is final, so leave out words that may still
  change, and pass those to `show()` as `changing`. Call `flush()` where nobody goes on.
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
- A new model needs an entry in the shared model facts, not a branch here. `ai.interpretation.engine.list_models`
  then offers it, with the reasons if it does not fit. `local_model.*` installs it and reports its progress.
- Neither a missing model nor a failure may lead to another model or to a cloud service.

## Cloud engines

`cloudEngine/` interprets with a service over a WebSocket. Either the service also translates, or it only recognises and
Cherry's translation model does the rest. The Specs for
[the first kind](../../../../.agents/notes/proposed/feature/2026-12-31-cloud-interpretation-engine.md) and
[the second](../../../../.agents/notes/proposed/feature/2026-12-31-cloud-recognition-engine.md) explain why.

| File | Does |
| --- | --- |
| `cloudLink.ts` | What a connection to any service has to report |
| `CloudLane.ts` | Keeps one connection going: holds sound, connects again, accounts for what was lost |
| `UtteranceRouter.ts`, `scriptLanguage.ts` | With two directions, decide which lane shows an utterance |
| `SegmentWriter.ts` | Turns utterances that come with a translation into segments |
| `RecognizedCaptions.ts` | Turns recognised sentences into clauses for `captions/`, and decides which language each is in |
| `translator.ts` | Finds the model that translates in Cherry, and asks it for one translation |
| `cloudTranslator.ts` | Decides what follows when a translation fails |
| `CloudStretch.ts` | The lanes between two pauses or changes of direction, and one gap for what they all missed |
| `CloudEngineRun.ts` | Begins and ends stretches |
| `qwen/` | The protocols of Qwen LiveTranslate and Qwen Audio ASR, their errors, and the engines: each model in two regions |

- Another service needs an `OpenLink` and an engine that reads its address and key. Nothing above `qwen/` may know a
  protocol. A link reports that it ended and leaves connecting again to its lane.
- An engine reads address and key from `ProviderService` when a session starts, and accepts only addresses that it
  knows: the name of the receiver has to be right.
- `getInfo` reports the protocol's fixed realtime model and the role it serves. When text translation is separate,
  the plugin edits Cherry's translation model using the same compatibility rules as the session.
- Log codes, never messages. A service may repeat the key or what was said.
- Sound that no connection took is either sent to the next one or reported. Do not drop it silently.
- Tests speak to `__tests__/qwenStandIn.ts` and `__tests__/qwenAsrStandIn.ts`, which follow the documented protocols.
  What the real services do differently belongs there first.

For a service that only recognises:

- Give `CloudService` a `translator`. One lane then hears both directions, and its utterances need `words`. Only words
  that the service calls fixed are translated. After a broken connection they stay, and the rest is sent again.
- Name the translator in `getInfo`. Text goes to a second company, and every `state` event has to say so.
- `findTranslator` is read once, when a session starts. A failure never leads to another model, key or provider.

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

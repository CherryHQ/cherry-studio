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
opening something in it. `captionWindowBounds.ts` holds the arithmetic.

The page is in [`src/renderer/windows/interpretationCaption`](../../../renderer/windows/interpretationCaption):
`captionSession.ts` follows the events, `captionStage.ts` decides which utterances are on the screen and for how
long, and `captionNotice.ts` what is said about the state.

`captionStyle.ts` turns the `feature.interpretation.caption.*` preferences into colours and sizes and keeps them
readable. `CaptionToolbar.tsx` offers the commands that fit the current state. A new command belongs there; one
that opens a panel also needs a `CaptionPanel` value, so that the window grows before the panel opens.

## Supply audio

Call `writeAudio(sessionId, chunk)` with mono 16 kHz `SpeechPcmChunk` values and
`reportListening(sessionId, state)` with voice detection results. No IPC route exposes them yet;
the capture layer adds its own.

- Start capturing when the phase becomes `running`, and stop when it becomes `paused`, `stopping`, `stopped` or
  `failed`. Carry on through `reconnecting` and `switching`. Audio sent in any other phase is ignored, and
  `writeAudio` returns false.
- While an engine restarts to change direction, `writeAudio` also returns false. The service records that audio as
  a gap, so do not send it again.
- `startFrame` counts captured frames. It continues where it stopped after a pause, because
  `startFrame / 16` is the session time that captions refer to.
- Send continuous audio, silence included. A cloud engine expects it, and the local engine ends a sentence
  wherever frames are missing.
- `VoiceSessionService` grants the microphone only to a dictation today.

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
`scripted-failure`. They ignore audio and
repeat until stopped. A production build drops the module because it is imported behind
`import.meta.env.DEV`. From the DevTools console of a development window:

```js
await window.api.ipcApi.request('ai.interpretation.session.start', {
  engineId: 'scripted-local',
  directions: [{ source: 'zh', target: 'en' }, { source: 'en', target: 'zh' }]
})
```

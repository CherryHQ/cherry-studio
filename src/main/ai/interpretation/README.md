# Live interpretation sessions

`InterpretationSessionService` runs one session at a time, records its captions and broadcasts
them to every window. The [Spec](../../../../.agents/notes/proposed/feature/2026-12-30-live-interpretation-session.md)
owns the decisions and invariants. This file says how to build on it.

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

Settled text of an open segment never changes, so only `tentative` needs redrawing. A segment may
receive another `final` revision later; whether to redraw it is the window's choice. Segments of
two people overlap: a translation is often still running when the next person starts. After a
failure or a stop that timed out, the last segment may not be `final`.

## Supply audio

Call `writeAudio(sessionId, chunk)` with mono 16 kHz `SpeechPcmChunk` values and
`reportListening(sessionId, state)` with voice detection results. No IPC route exposes them yet;
the capture layer adds its own.

- Start capturing when the phase becomes `running`. Audio sent in any phase other than `running` or
  `reconnecting` is ignored, and `writeAudio` returns false.
- `startFrame` counts captured frames. It continues where it stopped after a pause, because
  `startFrame / 16` is the session time that captions refer to.
- A cloud engine expects continuous audio, silence included. Voice detection may hold back silence
  only for a `local` engine, and must keep `startFrame` on the captured timeline.
- `VoiceSessionService` grants the microphone only to a dictation today.

## Add an engine

Implement `InterpretationEngine` and pass it to `registerEngine`. Beyond the types:

- Segment IDs stay unique for the whole session, including after a reconnect.
- Hold text back as `tentative` until it is stable. A revision that rewrites settled text of an open
  segment is dropped until the final one arrives.
- Reconnect inside the engine: emit `connection: false`, then the `gap`, then `connection: true`.
  Emit `failed` to give up.
- Release everything when the signal aborts, and never log caption text.

## Scripted engines

Development builds register `scripted-local` (corrections, changes of speaker, silence, noise, no
signal), `scripted-cloud` (adds a connection gap) and `scripted-failure`. They ignore audio and
repeat until stopped. A production build drops the module because it is imported behind
`import.meta.env.DEV`. From the DevTools console of a development window:

```js
await window.api.ipcApi.request('ai.interpretation.session.start', {
  engineId: 'scripted-local',
  directions: [{ source: 'zh', target: 'en' }, { source: 'en', target: 'zh' }]
})
```

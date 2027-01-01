# Agent Note: Live interpretation sessions and caption events

Status: proposed

English | [中文](2026-12-30-live-interpretation-session.zh.md)

## Problem

Cherry Studio can transcribe a short dictation and read text aloud, but it cannot follow a conversation and show it in another language while people speak. That needs a session that outlives one utterance, belongs to no single input, and carries two texts for every sentence.

A caption window, microphone capture, settings and real engines are separate pieces of work. Without an agreed session contract, each would invent its own states and caption format, and local and cloud engines would need different consumers.

## Current behavior and evidence

- `VoiceSessionService` owns dictation and read-aloud. A session belongs to one window, ends with one result, and is closed when that window navigates away.
- Dictation is capped at five minutes by the recording and input-frame limits in `src/shared/ipc/schemas/voice.ts` and by `VoiceInputStream`. `VoiceSessionService` also ends a streaming transcription after seven minutes.
- `TranscriptRevision` already describes one changing transcript: a `revision` number, the full `text`, the `provisionalStart` offset and `final`. It has no translation, speaker or time.
- Dictation stops read-aloud and refuses a second dictation. That rule lives inside `VoiceSessionService`, so a capture owned elsewhere cannot take part in it.
- The [unified voice execution decision](../../implemented/architecture/2026-10-18-unified-voice-execution.md) keeps window ownership, admission and execution of voice sessions in that service. This note leaves those rules in place and adds one way to reserve audio from outside.

## Bounded context and domain model

- **Engine** — turns audio into captions. It is `local` or `cloud`, and states its language directions, capabilities and readiness. A local engine may be recognition followed by translation; a cloud engine may do both at once. Consumers cannot tell the difference.
- **Direction** — one source language and one target language. Two-way interpretation is two directions in the same session.
- **Session** — one continuous run of one engine, from start to stop or failure. It has an ID made by the main process.
- **Segment** — one sentence or clause by one speaker. Its original and its translation share one ID. The [speakers note](../../implemented/feature/2026-12-31-interpretation-speakers.md) decides how a segment gets its speaker after it was published, without a new revision.
- **Settled and tentative text** — each side of a segment is split in two. Settled text no longer changes while the person speaks; tentative text may be replaced by any later revision.
- **Transcript** — the latest revision of every segment, in the order the segments first appeared, plus the gaps.
- **Gap** — a stretch of session time without captions, for example while a connection was down.
- **Session time** — milliseconds of captured audio since the start. It does not advance while the session is paused.

Audio goes to the engine, the engine emits segment revisions, the session service checks and records them, and every window receives the same events. For example, an engine emits revision 3 of segment `s7` with `"We should"` settled and `" sheep"` tentative. Revision 4 carries `"We should ship"` settled. The record keeps revision 4. If revision 3 arrives again it is dropped.

A segment's text maps directly to a `TranscriptRevision`: `settled` is `text` before `provisionalStart`, `tentative` is the rest, and `revision` and `final` mean the same.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Session state, transcript, admission and cleanup | `InterpretationSessionService` in the main process | One session at a time; not tied to a window |
| Recognition, translation, segmentation, reconnecting | The engine | Emits events only; never chooses another engine |
| Shared types, routes and error codes | `src/shared/ai/interpretation.ts` and the `interpretation` files under `src/shared/ipc` | The same shape for local and cloud engines |
| Mutual exclusion of audio | `VoiceSessionService` | Offers one reservation; does not know who holds it |
| Microphone capture and voice detection | A later layer | Passes audio and detection results to the session service |
| How captions look, move and persist | A later layer | Reads the snapshot and events; the service stores nothing on disk |

## Invariants

- At most one interpretation session is active.
- A session uses the engine named when it was started, until it ends. Neither the service nor an engine replaces it, so audio never starts leaving the computer without the user choosing a cloud engine.
- Every event has a sequence number that only increases while the application runs. A snapshot states the last sequence it contains.
- A segment's revision only increases. An older or repeated revision is not published.
- While a segment is open, settled text only grows at its end. A final revision may correct it, and only another final revision may follow.
- An engine that has ended or been aborted cannot change the transcript.
- Dictation, read-aloud and interpretation never run together. A paused interpretation still counts as running.
- The service sets no limit on session length.
- The computer is kept awake from the start of a session to its end, except while the session is paused.
- Logs contain no caption text.

## Lifecycle, failure, and recovery

A session is `starting`, `running`, `paused`, `reconnecting` or `stopping`, and ends as `stopped` or `failed`. The service is `idle` before the first session.

| Event | Result | Recovery |
| --- | --- | --- |
| Start with an unknown or unready engine, or an unsupported direction | Refused with a reason; the previous transcript stays | Prepare the engine or choose another |
| Start while dictating, or while another interpretation is active | Refused as busy | Finish the other one first |
| Start while text is being read aloud | Read-aloud stops, then the session starts | Start read-aloud again later |
| Pause | `paused` with reason `user`; audio is no longer accepted; the engine finishes the open segment | Resume |
| The engine loses its connection | `reconnecting`; when the engine returns it reports the gap, then `running` | Automatic, or stop |
| The engine fails or gives up | `failed` with a reason; the transcript stays | Start again, with the same or another engine |
| Stop | The engine settles its last segment, then `stopped`; an engine that takes longer than five seconds is aborted | None needed |
| The system sleeps or the screen locks | `paused` with reason `system-sleep` or `screen-locked` | Resume; it never resumes by itself |
| A window opens in the middle of a session | It reads the snapshot and applies events with a higher sequence | None needed |
| The application quits | The engine is aborted and the transcript is lost | None in this layer |

The reason names what paused the session, so a window can say why captions stopped and offer to continue. It stays until the session is resumed: when the user pauses and the screen then locks, the reason is still `user`.

The transcript stays in memory after a session ends so it can be read and copied. It goes when the next session starts, someone clears it, the plugin is switched off or the application quits. The [caption controls note](2026-12-31-interpretation-caption-controls.md) decides on clearing and switching off; this service deletes the text. The [transcripts proposal](2026-12-31-interpretation-transcripts.md) adds a copy on the disk for people who agreed to it; the session itself still stores nothing.

## Falsifiable assumptions and revisit conditions

- **Engines can give the original and translation one ID.** Revisit if a chosen engine reports them separately with no reliable way to pair them.
- **Settled text can be append-only.** Revisit if a chosen engine often rewrites text it had already committed.
- **One session is enough.** Revisit if people need two languages or two audio sources at the same time.
- **Broadcasting to every window is cheap enough.** Captions arrive a few times a second. Revisit once a caption window type exists or if profiling shows a cost.
- **A transcript fits in memory.** A long meeting is a few thousand short segments. Revisit if sessions run for a whole day.

## Alternatives considered

- **Extend `VoiceSessionService` with an interpretation kind.** Its sessions belong to a window and end with one result. Interpretation would need exceptions to ownership, navigation, deadlines and completion. A reservation keeps the shared rule without mixing the two lifecycles.
- **Reuse `TranscriptRevision` for each side.** Two revisions with separate counters could show an original next to the translation of an older one. A single segment revision updates both together.
- **Send full snapshots only.** Simple for consumers, but the payload grows with the meeting and is resent for every word.
- **Send the original and the translation as separate events.** Every consumer would have to pair them again, and could attach a translation to the wrong speaker.
- **Fall back to another engine when one fails.** It would keep captions running, but could send meeting audio to a cloud service without the user's knowledge.
- **Keep the transcript in shared cache.** Each word would copy the whole value to every window.

## Proposal

1. Add shared types for engine information, segments, gaps, session state, events and the snapshot.
2. Add `InterpretationSessionService` with routes to list engines, start, pause, resume, stop and read the snapshot, and one broadcast event.
3. Add an engine interface in the main process. Engines register with the service. An engine starts with its directions and an abort signal, emits events, and returns controls to write audio, pause, resume and stop.
4. Add one audio reservation to `VoiceSessionService`. It stops read-aloud, refuses while any other voice session exists, and blocks new voice sessions until released.
5. Define the audio boundary for the capture layer: mono 16 kHz `SpeechPcmChunk` values and a detection state of `speech`, `noise`, `silence` or `no-signal`. No capture is added.
6. Add scripted engines that replay invented conversations with realistic timing, for development only. They let the caption window be built without a model.

## Compatibility and migration

No stored data, preference or existing route changes. Dictation and read-aloud behave as before unless an interpretation session is active, when they report the existing busy error. No user can reach the feature from this layer alone.

## Acceptance criteria

- AC1 — Starting, pausing, resuming, reconnecting, stopping and failing move a session through the states above, and a command that does not fit the current state or session is refused without changing it. (verification: unit)
- AC2 — Each published segment carries its original and translation under one ID; repeated or older revisions and rewrites of settled text in an open segment are not published, and a final correction is. (verification: unit)
- AC3 — A consumer that reads the snapshot in the middle of a session and applies later events by sequence ends with the same transcript as one that listened from the start. (verification: unit)
- AC4 — Starting stops read-aloud and is refused during dictation; while a session is active or paused, dictation and read-aloud are refused as busy; both work again after a stop, a failure or a service shutdown. (verification: unit)
- AC5 — A session continues past five minutes of audio and captions. (verification: unit)
- AC6 — An engine that is unready, lacks the direction, or fails produces a reason, and no other engine is started. (verification: unit)
- AC7 — Stopping settles the last segment before the session ends; an engine that does not finish is aborted, and nothing it emits afterwards changes the transcript. (verification: unit)
- AC8 — System sleep or a locked screen pauses the session until someone resumes it, and the computer is kept awake only while the session is working. (verification: unit)
- AC9 — In development the scripted engines replay corrected words, a change of speaker, silence, a connection gap and an error; a packaged application contains no scripted engine. (verification: packaged artifact)
- AC10 — In the running application, two windows hold the same transcript for one session, including a window opened after it started. Which finished captions a window keeps on the screen is its own choice. (verification: Electron)
- AC11 — A paused session and its snapshot say whether the user, a locked screen or system sleep paused it, and a later cause does not replace that reason before the session is resumed. (verification: unit)

## Risks

An engine may pair or settle text less cleanly than this contract expects; its adapter then has to hold text back until it is stable, which adds delay. Broadcasting captions to every window exposes them to all application windows, which are trusted but do not all need them. The reservation is a new way for read-aloud and dictation to be refused, so a leaked reservation would block both; every exit path releases it and is tested. The transcript is lost if the application quits.

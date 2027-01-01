# Agent Note: Interpretation caption window and session controls

Status: proposed

English | [中文](2026-12-30-interpretation-caption-window.zh.md)

## Problem

A live interpretation session produces captions, but nobody can see them. People need the captions above whatever they are looking at, with the original and the translation of one person kept together, and they need to pause, stop or change language without leaving the meeting.

Building that window showed three things the session contract cannot express. The language can only be changed by ending the session, which discards its captions. Nothing names the engine or the service that receives the audio. A window that opens in the middle of a session cannot tell how long it has been running.

## Current behavior and evidence

- The [session decision](2026-12-30-live-interpretation-session.md) owns sessions, segments, sequence numbers, pausing and failure. A session has fixed directions, and its state carries only `engineId` and `engineKind`. Everything in it stays valid; this note adds to it.
- `InterpretationSessionService` broadcasts events to renderers only. Nothing in the main process can react to a session.
- A session belongs to no window, so today it can listen with nothing on the screen.
- `SelectionToolbar` in `src/main/core/window/windowRegistry.ts` is a transparent, always-on-top panel that stays above full-screen applications without taking focus.
- `rememberBounds` stores the bounds of the native window. The caption window also contains a transparent strip for its toolbar, which changes sides, so its native bounds do not say where the captions were.
- Areas marked as a system drag region receive no pointer events, so hovering over them cannot reveal anything.

## Bounded context and domain model

- **Run** — one start of an engine inside a session. A session usually has one run; changing the direction may replace it with another run of the same engine.
- **Session clock** — the elapsed session time and whether it is advancing. It advances while the session listens and stands still while it is paused.
- **Caption box** — the visible rectangle with the captions. Its position is what the user chose and what is remembered.
- **Strip** — the transparent area beside the caption box that holds the toolbar or a short notice, and the mark. It is above the box, or below it when there is more room there.
- **Mark** — a small sign at the end of the strip that names the service receiving the audio. Only a cloud engine has one.
- **Group** — one utterance on the screen: speaker, original and translation. It appears, moves and leaves as one unit; only its original may leave earlier, to make room for newer words.
- **Complete** — a group whose final text is on the screen.

For example, Lin speaks while the previous group is still being translated. Lin's words collect unseen. The translation completes; if showing Lin's group would push the previous one out, it stays until there was time to read it, at most three seconds, or for half that time if Lin's words have already waited for 0.7 seconds. Then Lin's group appears at the bottom with everything collected so far, and the previous one moves up or leaves whole.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Direction changes, runs, the clock and lost audio | `InterpretationSessionService` | Tells the main process about each state through an event |
| Switching in place | The engine | Optional; without it the service replaces the run |
| Opening, placing, moving and closing the window | `InterpretationCaptionWindowService` in the main process | Knows the session's state, never its captions |
| What is on the screen and for how long | The caption window's renderer | Reads the snapshot and events; stores nothing |
| Position of the caption box | Main-process persist cache | Disposable: losing it returns the window to its default place |
| Look and content of the captions | Preference | Read by the window; a settings page can edit the same keys later |

## Invariants

- No session listens without a visible caption window. The window opens when a session starts, closing it stops the session, and hiding it pauses the session.
- A direction change keeps the session's ID, captions and sequence. It never changes the engine or the service that receives the audio.
- Segment IDs are unique within a session across runs. A replaced run cannot change the transcript.
- Audio that no run received is recorded as a gap. A direction change that loses none records none.
- A paused session never takes audio because its direction changed.
- The caption box lies inside the work area of a connected display, and does not change height while people speak.
- A group is never cut off beside another one, and its number of lines never shrinks, except when its whole original leaves early.
- While a cloud engine can receive audio, its service is named on the screen. This does not depend on the toolbar, the pointer or the time.
- Caption text is at least 50% opaque, and its larger line at least 16 pixels high.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| Change direction while listening | `switching`; the open utterance finishes; the engine switches in place or is restarted; then listening continues | None needed |
| The engine does not finish the open utterance in five seconds | Its run is aborted and the next one starts | None needed |
| Change to a direction the engine lacks, or while the engine is not ready | Refused with a reason; the session carries on unchanged | Choose another direction |
| Change direction while paused | `switching`, then `paused` with the same reason | Resume |
| The screen locks or the system sleeps while switching | Audio is refused at once; `paused` when the switch is done | Resume |
| Stop while switching | The session stops; no new run starts | Start again |
| The engine cannot restart | `failed` with a reason; the captions stay | Start again |
| The window is closed or its renderer crashes | An active session stops and its last utterance is settled | Start again |
| The window is hidden, for example with the whole application | The session pauses with reason `user`; if it cannot be paused yet, it stops | Resume |
| A display is unplugged or changes size | The caption box moves into the nearest work area | Drag it elsewhere |
| A translation never completes | The next group waits at most three seconds | None needed |
| Nobody speaks for ten seconds | A notice tells silence, noise and a missing signal apart | Check the microphone |
| A cloud engine is used | The mark names the service from the start to the end of the session. While paused, it says that no audio is being sent | None needed |
| A cloud engine fails because its provider is not set up, for example without a key | The closing card gives the reason | The card opens the settings of this provider in the main window |
| A gap is recorded | From one second on, a notice gives the reason and the length, rounded to the nearest second; a shorter gap stays in the record without a notice | None needed |

## Falsifiable assumptions and revisit conditions

- **Losing the audio of a restart is acceptable when it is marked.** Revisit if a chosen engine takes longer than a second or two to restart; the service could then hold the audio back and replay it.
- **One strip is enough.** The toolbar shows the state in words, so a notice and the toolbar never need to be visible together. Revisit if a notice needs more than one line.
- **A gap below one second needs no notice.** It costs a word or two, and the notice takes longer to read than the gap lasted. Revisit if an engine loses speech in many short pieces, which nobody would then be told about.
- **Seventeen letters a second are read comfortably.** Subtitles go by about this speed; a Chinese, Japanese or Korean character counts as two letters. Revisit when people say that captions leave too early or lag behind.
- **Once a translation is on the screen, its original may go.** The original shows that the captions keep up; what people read is the translation. An older group therefore gives up its original, half a second after its translation appeared at the earliest, and only when newer words have no room otherwise. Revisit when people who follow both languages miss it.
- **The name of the service is enough to know where the audio goes.** The mark is on the screen for hours, so it is short: a cloud and the name. Together with the toolbar, at the start and on hover, it becomes a whole sentence, and screen readers always get that sentence. For a local engine it is enough that the toolbar says that the audio stays. Revisit if people with a cloud engine do not know what the mark means.
- **The strip may block clicks.** Clicks beside the toolbar do not reach the application below. Revisit with click-through, which needs the same mechanism. The [controls proposal](2026-12-31-interpretation-caption-controls.md) replaces this on macOS and Windows, where clicks will pass wherever the window shows nothing; on Linux it stays.
- **Captions on the screen need no correction after they are final.** Revisit when an engine often corrects finished utterances; the record already keeps the correction. The [speakers note](../../implemented/feature/2026-12-31-interpretation-speakers.md) makes one exception: a speaker that becomes known late appears on finished captions.

## Alternatives considered

- **End the session and start another one to change the language.** Needs no new contract, but discards the captions and the elapsed time of the meeting.
- **Let the window merge two sessions.** Every consumer would have to do the same, and captions, gaps and time would still belong to two sessions.
- **Always restart the engine.** One path less, but an engine that can switch in place would lose audio for no reason.
- **Send a start time and the paused time.** The window would subtract wall-clock times, which jump when the computer's clock is corrected. A duration measured in the main process needs no shared clock.
- **Let whoever starts a session open the window.** Each entry point could forget, and the session would then listen unseen.
- **Always leave captions until they have been read.** In fast speech one sentence in twenty then appears at least 1.6 seconds late and some more than three, and the captions seem to be stuck. The empty line of a translation that is still to come would take even more room, so it is left out.
- **Never take an original off.** Groups then have to leave sooner instead: in fast speech almost twice as many translations are gone before they could be read, and some new sentences still appear two seconds late.
- **Add a row while people speak fast.** Nothing would have to wait, but the box would grow and shrink about five times a minute.
- **Scroll the original and the translation separately.** Each uses the space better, but at a change of speaker the screen shows one person's words above another person's translation.
- **Use a system drag region.** Dragging would be free, but the toolbar could not appear on hover.
- **Show the destination only in the toolbar, also for a cloud engine.** The toolbar hides after a few seconds, and nothing would then say that the audio leaves the computer.
- **Put the mark into the caption box.** It would cover words or make the box higher, and it would be hard to read on a faint background.
- **Let the toolbar repeat what the mark says.** Both would stand side by side, and while paused one would name the service and the other would say that nothing is sent.
- **Reserve room for the open style panel all the time.** The window would never change size, but a large invisible area would block clicks permanently.
- **Remember the native window's bounds.** Reuses `rememberBounds`, but the captions would shift by the height of the strip whenever it changes sides.

## Proposal

1. Add `set_directions` to the session routes, a `switching` phase, and a `direction-change` gap. Engines may implement switching in place; otherwise the service finishes the current run and starts the same engine again.
2. Give engines a display name, and cloud engines the name of the service that receives the audio. Repeat both in the session state.
3. Add the session clock to the snapshot and to each `state` event.
4. Tell the main process about session states, and add a caption window that opens, stops and pauses with the session.
5. Show captions in groups with fixed height, steady lines and the waiting rules above. Show starting, listening, switching, paused, reconnecting, failed and stopped, each with its next step.
6. Add a toolbar that shows on hover, on keyboard focus and while the session is paused, with pause, resume, stop, language, content and style. Offer presets, size, text opacity and background opacity within the readable limits, and outline the text when the background is faint.
7. For a cloud engine, show the mark in the strip. It has a background of its own, and clicks on it reach the application behind. If the window is narrow, it keeps its width and the toolbar gives way. The plugin's preview shows it as well. Cloud engines can name their provider, so that the closing card leads to its settings.

Click-through, locking, export, saving and viewing the transcript, and settings stay out of this change.

## Compatibility and migration

The session types change shape before anything outside their own layer uses them. New preferences have defaults, and the remembered position is disposable. No stored data changes.

## Acceptance criteria

- AC1 — Changing direction keeps the session, its captions and rising sequence numbers, and returns to the state before it; a direction the engine lacks or an engine that is not ready is refused and the session carries on. (verification: unit)
- AC2 — The open utterance is finished before the direction changes; only the same engine is restarted; captions of the new run never replace earlier ones, and the replaced run changes nothing afterwards. (verification: unit)
- AC3 — Audio that no run received during a direction change is recorded as one gap, and a change that loses no audio records none. (verification: unit)
- AC4 — During a direction change, a paused session stays paused with its reason, a locked screen pauses it, a stop ends it, and a failed restart keeps the captions. (verification: unit)
- AC5 — Engine information and session state name the engine and, for a cloud engine, the service that receives the audio. (verification: unit)
- AC6 — A window that opens late shows the same elapsed time as one that was there from the start, and the time stands still while paused and after the end. (verification: unit)
- AC7 — The caption window opens with a session; closing it or losing its renderer stops an active session, and hiding it pauses the session. (verification: unit)
- AC8 — The caption box opens where it was left, stays inside a connected display when displays change, and keeps its nearest screen edge in place when its height changes. (verification: unit)
- AC9 — In the running application the window is transparent, stays above full-screen applications, opens without taking focus, and moves with the pointer and the arrow keys. (verification: Electron)
- AC10 — A window that reads the snapshot in the middle of a session shows the captions, state and gaps that later events lead to, and ignores events the snapshot already contains. (verification: renderer)
- AC11 — Speaker, original and translation appear, move and leave as one group; when the next group has no room, complete older groups first give up their originals, oldest first and only as many as needed, at least half a second after their translation appeared. The next group waits for the previous translation, but no longer than three seconds if it does not come, and pushes out a complete group only after the time it takes to read it, at least one and at most three seconds, or after half that reading time once it has waited for 0.7 seconds. A new line of the current group only waits for that half. The empty line of a translation that is still to come pushes out nobody who has not stayed that long. (verification: renderer)
- AC12 — The caption area keeps its height while text arrives; a long utterance keeps its last lines, lines never shrink except when a whole original leaves early, and tentative text looks different from settled text. (verification: renderer)
- AC13 — Starting, listening without speech, switching, each pause reason, reconnecting, a gap of one second or longer, failure and stopped are each shown with their next step; a gap's length is rounded to the nearest second, and a shorter gap is not mentioned. (verification: renderer)
- AC14 — The toolbar appears on hover and keyboard focus, stays while the session is paused, offers only commands that fit the current state, and says that the audio stays on this computer if it does. (verification: renderer)
- AC15 — Presets, size and both opacities stay within their limits and survive a restart, and text on a faint background is outlined. (verification: renderer)
- AC16 — With reduced motion nothing slides, and the toolbar, notices and cards follow the light and dark themes. (verification: renderer)
- AC17 — With a cloud engine, the service is named outside the toolbar from the start to the end of the session, however long it takes and whether or not the toolbar shows. While paused, it says instead that no audio is being sent. Once the session has ended, and with a local engine, there is no mark. (verification: renderer)
- AC18 — After a failure that the settings of the provider can put right, the closing card opens them; it does not offer this for any other reason or for an engine without a provider. (verification: renderer)

## Risks

A transparent window that grows for the style panel may show one stretched frame on some systems; the window then has to reserve the room instead. Dragging from a script sends the pointer's movement through the main process, so a busy main process makes it lag. Stopping a session when its window closes ends a meeting's captions after an accidental close; the alternative is listening unseen. Restarting an engine loses speech for as long as the restart takes. Waiting for the previous translation adds up to six seconds to the delay people notice, which latency measurements have to include.

# Agent Note: Send a dictated message when the speaker stops

Status: implemented

English | [中文](2026-12-31-dictation-auto-send.zh.md)

## Problem

Dictating a chat message takes the hands twice: once to stop the recording and once to send the text. People who dictate because their hands are busy, or because they want a spoken exchange, asked for the message to go out when they stop speaking (#30200).

Sending is not reversible, so the opposite mistake matters as much. A message that leaves during a thinking pause, or that takes along text the user was still editing, is worse than one more click.

## Current behavior and evidence

- A dictation ends when the user stops it, or after five minutes. `DictationService` then inserts the final text once, and the user sends it.
- Recognisers cannot say when the speaker has finished. Apple's `isFinal` marks finished text, not finished speech, and Windows System ASR and FunASR Nano hear nothing until the recording is over.
- The [shared voice activity detector](../architecture/2026-12-31-voice-activity-detector.md) reports, for any PCM audio in the main process, whether speech was heard and how long ago voice last stopped.

### Threshold measurement

The shipped Silero v6.3 network was run once over recorded Mandarin speech, and the detector's rules were replayed over its output for a 1.5 second pause.

- **Headset**: 65 turns of at least 6 seconds from 8 speakers, brought to -20 dBFS, with thinking pauses set to 1.0 or 1.3 seconds. Each turn was tried in quiet and with recorded fan, keyboard, movement and paper noise at -48 and -38 dBFS (585 trials per pause length).
- **Room**: 96 turn ends from 8 meetings recorded with one distant microphone, each followed by 8 seconds of the same room's background, untouched and with gain (192 trials).

"Too early" means the message would leave during a pause shorter than the setting. "Too late" means it would not leave within 4.5 seconds of the last word.

| Start / end threshold | Headset, 1.0 s pause: early / late | Headset, 1.3 s pause: early / late | Room: early / late |
| --- | --- | --- | --- |
| 0.2 / 0.05 | 5.8% / 2.4% | 6.0% / 1.5% | 4.2% / 15.1% |
| 0.2 / 0.2 | 6.3% / 1.0% | 6.8% / 0.3% | 4.7% / 14.1% |
| **0.3 / 0.15** | **7.0% / 0.3%** | **8.7% / 0.2%** | **6.3% / 10.9%** |
| 0.3 / 0.3 | 6.8% / 0.3% | 11.3% / 0.2% | 7.3% / 10.4% |
| 0.5 / 0.35 | 9.2% / 0.0% | 14.5% / 0.0% | 9.9% / 8.9% |
| 0.5 / 0.5 | 9.1% / 0.0% | 15.2% / 0.0% | 10.9% / 8.3% |

At 0.3 the median headset message leaves 1.6 seconds after the last word, and 95% leave within 2.8 seconds. In quiet, three of 65 turns with a 1.0 second pause still end early, all from one faint speaker whose word endings the network does not hear.

An end threshold above the detector's default (0.15 below the start) hardly makes messages leave sooner and sends more of them during a pause, so the default is kept. Counting only voice that lasts 96 ms or more as an interruption of the pause made early sends more frequent and is not used.

### Noise that starts right after speech

The same 65 headset turns were followed by recorded noise that starts 0 or 0.4 seconds after the last word, at a 1.5 second pause and 0.3 / 0.15. Without noise, every message left within 4.5 seconds. The table counts those that did not.

| Noise after the last word | -48 dBFS | -38 dBFS | -30 dBFS |
| --- | --- | --- | --- |
| Fan, keyboard, office, street | 0 / 520 | 0 / 520 | 0 / 520 |
| Footsteps and movement | 0 / 130 | 0 / 130 | 8 / 130 (6.2%) |
| Paper | 0 / 130 | 1 / 130 (0.8%) | 4 / 130 (3.1%) |
| Café with other people talking | 15 / 130 (11.5%) | 65 / 130 (50.0%) | 117 / 130 (90.0%) |

Ordinary noise hardly matters. People talking nearby do: their voices are speech too. A start threshold of 0.5 would miss 21.5% instead of 50.5% of the café trials, at the price of the early sends in the first table, and a late message can still be sent by hand.

These are recordings, not live use. The browser's noise suppression was not applied. Other languages, other microphones and Windows were not measured.

## Bounded context and domain model

- **Automatic sending** — a setting, off by default, with one parameter: the length of the pause that counts as the end.
- **Pause** — audio time since voice was last heard, counted only after speech was heard at all.
- **Untouched draft** — the composer's text and tokens have not changed since the dictation started. An edit counts even when it is undone, and from the moment it begins: typing inside a prompt-variable or reply chip, and files or MCP content that are still on their way, are not in the draft yet. Only an untouched draft is sent by itself.
- **Submission** — an optional capability of a dictation target: it can identify its current draft and send it the way its send button does. A target without it only receives text.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Hearing speech and pauses | `DictationActivityMonitor` in the main process | One detector per window and dictation session; answers `ai.voice.activity.detect` only while that session is recording |
| Deciding that the speaker is done | [`DictationAutoSend`](../../../../src/renderer/services/voice/DictationAutoSend.ts) | Decides at most once; any doubt leaves the dictation to the user |
| Stopping, final text, and whether to send | `DictationService` | Uses the same stop and insert path as a manual stop |
| Identifying and sending the draft | The composer, through `VoiceTargetManager` | Same path as the send button, including its disabled reasons, queueing and steering rules |
| Setting | `feature.voice.dictation.auto_send_enabled`, `feature.voice.dictation.auto_send_silence_ms` | 1 to 5 seconds, 1.5 by default; stored values are held to that range when read |

`VoiceSessionService`, `PcmCapture` and the recogniser adapters are unchanged.

## Invariants

- While the setting is off, no audio is sent for detection, no second capture is opened, and dictation behaves as before.
- Nothing is sent before speech was heard, or when the final text has no letter or digit.
- The final text is in the draft before the draft is sent, and one dictation sends at most once.
- A draft that changed after the dictation started is never sent by itself. This covers typing, attachments, quotes and IME composition, also when the change is undone.
- A draft is never sent by itself while an edit is unfinished. Whatever changes the draft only later announces it with `beginPendingEdit` of the input adapter.
- A request to send is used once and only for the draft it was made for. Showing a hidden tab again or opening another conversation never sends a draft.
- Turning the setting off also applies to the dictation in progress, until its text is inserted. Turning it on again applies to the next dictation.
- A dictation the user stops, cancels or retries, one that reaches the five-minute limit, and one interrupted by a locked screen is never sent by itself.
- Press-and-hold never sends by itself: letting go already says when the dictation ends.
- Detection never delays or fails the dictation it listens to.

## Lifecycle, failure, and recovery

| Event | Result |
| --- | --- |
| The speaker pauses for half a second | The dictation button says "Sending soon" |
| The speaker goes on | The notice disappears and the pause counts from zero |
| The pause reaches the chosen length | Dictation stops, the final text is inserted, the draft is sent |
| The user types or edits during the dictation | The dictation goes on until the user stops it; its text is inserted, not sent |
| The user opens a prompt-variable or reply chip, or pastes, drops or picks a file | The same as typing, even if nothing is changed in the end |
| The user edits while the final text is being prepared | The text is inserted, not sent |
| The user turns the setting off while recording | The dictation goes on until the user stops it; its text is inserted, not sent |
| The user turns the setting off while the final text is being prepared | The text is inserted, not sent |
| The user presses Stop before the pause is complete | The text is inserted, not sent |
| The user cancels before the text is inserted | The dictation is discarded |
| A press-and-hold dictation becomes hands-free | It may end and send by itself from then on |
| The composer cannot send, or a reply is running | The same outcome as pressing Send: the reason is shown, or the message is queued |
| Transcription fails | Nothing is sent; text from a retry is inserted only |
| Detection fails | A warning is logged and the dictation goes on without automatic sending |

## Falsifiable assumptions and revisit conditions

- **1.5 seconds separates a finished message from a thinking pause.** In the measurement above, thinking pauses of 1.0 and 1.3 seconds were let through in more than nine of ten headset turns. Revisit if people report messages that left too early; the setting goes up to 5 seconds.
- **A speech probability of 0.3 balances the two mistakes.** See the measurement above. Revisit when the detector's model changes, or if people in noisy rooms report that messages do not leave.
- **An edit means the user has taken over.** Revisit if people regularly correct a word while they go on speaking and still expect the message to leave.
- **The notice is enough warning.** It shows for about a second at the default pause. Revisit if messages leave that people wanted to stop.

## Alternatives considered

- **Rely on the recogniser.** Only some report anything while audio arrives, and none reports the end of speech. The result would differ by platform and model.
- **Detect in the renderer.** It would need a second copy of the model in every window, while the main process already has the shared detector.
- **Give `VoiceSessionService` the detector.** Every recording would then carry state that only this setting uses. The session's existing state is enough to check that a recording is open.
- **Send after a visible countdown that starts when the text is ready.** It adds a wait after the pause the user already made. The notice during the pause serves the same purpose.
- **Send the edited draft anyway.** The user may be in the middle of a correction, and a sent message cannot be taken back.
- **Cover every dictation target.** Quick Assistant, Translate, Painting and Notes either have no message to send or run a costly action. They only receive text.

## Decision

1. The renderer sends the dictation's PCM batches to `ai.voice.activity.detect`. A streamed dictation shares its own batches; a recorded one opens a second `PcmCapture` on a copy of the open microphone stream, so the microphone is not requested twice.
2. `DictationActivityMonitor` keeps one detector per window and dictation session at a threshold of 0.3, and answers whether speech was heard and how long the current pause is.
3. `DictationAutoSend` compares that pause with the setting and stops the dictation once. `DictationService` inserts the final text and submits only when every invariant above still holds.
4. The chat and Agent composers offer submission. They are the only targets that send.
5. The setting is in Settings → Voice below the dictation shortcuts.

## Compatibility and migration

Two preference keys are added with defaults, so existing profiles need no migration and keep today's behavior. The IPC route is new. No stored data changes.

## Consequences

- With the setting on, one start is enough: speak, stop, and the message goes out with every recogniser.
- The message leaves after the chosen pause plus the time the recogniser needs for its final text.
- While a dictation with automatic sending is open, the main process runs the detector on it. A recorded dictation also runs a second audio graph in the renderer.
- In a room with a distant microphone and other people, about one message in ten does not leave by itself within 4.5 seconds. The user stops or sends it by hand.
- Voices nearby count as speech, so a message does not leave while someone else keeps talking.

## Verification

- AC1 — `pnpm test:renderer src/renderer/services/voice/__tests__/DictationAutoSend.test.ts`: catches a message sent while the setting is off, before speech, during a shorter pause, twice, without words, after an edit, after the setting is turned off, after a manual stop, cancel, retry or screen lock, or from press-and-hold; and a streamed or recorded dictation that never sends or is stopped by a detection failure.
- AC2 — `pnpm test:main src/main/ai/voice/__tests__/DictationActivityMonitor.test.ts`: runs the real network and catches a threshold that ends a dictation during a 1.2 second pause or never ends it over background noise, and state shared between windows or dictations.
- AC3 — `pnpm test:main src/main/ipc/handlers/__tests__/voice.test.ts`: catches detection outside the window's open recording and a detector kept after its session is discarded.
- AC4 — `pnpm test:renderer src/renderer/components/composer/__tests__/ComposerSurface.coldInput.test.tsx src/renderer/components/composer/__tests__/ComposerSurface.test.tsx src/renderer/components/composer/tools/components/__tests__/AttachmentButton.test.tsx src/renderer/components/composer/tools/definitions/__tests__/mcpPromptTool.test.tsx src/renderer/components/composer/tools/definitions/__tests__/mcpResourceTool.test.tsx`: catches a message sent without the text just inserted, a draft sent when its tab is shown again or another conversation is opened, an undone edit that is forgotten, and a composer that sends by itself while read-only, composing, editing an earlier message or a chip, or while pasted, dropped or picked files or MCP content are still on their way.
- AC5 — `pnpm test:renderer src/renderer/hooks/__tests__/useDictationShortcuts.test.tsx src/renderer/hooks/__tests__/useDictationMouseHold.test.tsx src/renderer/components/composer/tools/definitions/__tests__/dictationTool.test.tsx`: catches press-and-hold that sends, a hands-free promotion that does not, and a missing notice.
- AC6 — `pnpm test:renderer src/renderer/pages/settings/VoiceSettings/__tests__/DictationAutoSendSettings.test.tsx`: catches a setting that ships turned on, a pause outside 1 to 5 seconds, and controls left enabled while recognition is off.
- AC7 — Electron run on macOS 27 with an isolated profile, Apple System ASR for `en-US`, a loopback model, and synthesized speech with a 0.9 second pause played through a stand-in `getUserMedia`: with the setting off, dictation was still recording 5 seconds after speech and only filled in text; with it on, the notice showed about 0.4 seconds after speech, dictation stopped after about 1.6 seconds, and one message was sent, from the chat composer and, with an existing draft, from the agent composer; after typing during dictation nothing was sent; without a model the text stayed in the input. Recorded dictations (FunASR Nano, Windows System ASR, Apple on macOS 13–25) are covered by unit tests only.
- Fault evidence: 45 deliberate faults across these rules each failed at least one of the tests above.

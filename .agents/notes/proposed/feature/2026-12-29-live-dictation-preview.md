# Agent Note: Show live dictation text inside the composer

Status: proposed

English | [中文](2026-12-29-live-dictation-preview.zh.md)

## Problem

A person who dictates into the chat or Agent composer sees nothing in the input until they stop. With Apple System ASR, the default recogniser on macOS, the words appear only after the whole recording has been transcribed. With Qwen3-ASR the words do arrive while speaking, but in a small truncated label beside the microphone button, not where the text will land.

People expect dictated words to appear in the input as they speak, the way system dictation does. Without that they cannot tell whether they are being heard, and they notice a wrong word only after the sentence is over.

## Current behavior and evidence

| Recogniser | Intermediate text today | Where it shows |
| --- | --- | --- |
| Apple System ASR | None. `apple.ts` declares only the finished-recording operation, so the renderer records WebM and transcribes it afterwards. | Nowhere |
| Qwen3-ASR | Full-text revisions from a PCM stream | The `role="status"` label in `ComposerDictationButton`, capped at `max-w-64` |
| Windows System ASR, FunASR Nano | None | Nowhere |

`DictationService.complete()` inserts the final text once through `voiceTargetManager.insert()`. The [unified voice execution decision](../../implemented/architecture/2026-10-18-unified-voice-execution.md) fixes the rules this note keeps: text is inserted exactly once after `completed`, a preview replaces the previous one instead of appending, a failed or cancelled dictation submits no partial text, and a backend without updates must not fabricate them.

The macOS 26 SDK offers `SpeechTranscriber` with the `progressiveTranscription` preset, which reports volatile results while audio is still arriving. The native helper uses the same module today with the `transcription` preset on a finished file.

## Bounded context and domain model

- **Revision** — the whole transcript so far, plus `provisionalStart`, the UTF-16 offset from which the text may still change. It already exists as `TranscriptRevision`.
- **Live text** — the latest revision drawn at the caret of the input that started the dictation. It is display only: it is not part of the draft.
- **Committed text** — the final transcript, inserted once when the dictation completes.
- **Dictation target** — the input a dictation is bound to. A target may or may not be able to draw live text.

A revision flows from the recogniser through `VoiceSessionService` to `DictationService`, which hands it to the bound target. The target draws it or declines; when it declines, the existing label shows it instead.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Producing revisions | The recogniser adapter in the main process. For Apple, the [native helper](../../../../native/system-speech/README.md)'s new `transcribe_stream` command | Emits only what the recogniser reported |
| Which target receives live text | `VoiceTargetManager` | Only the binding that started the dictation; a stale binding receives nothing |
| When live text appears and disappears | `DictationService` | Shows on each revision; clears before the final insert and on every exit path |
| Drawing live text | The composer editor, as a ProseMirror widget decoration | Never a document change; never serialized, sent, saved as a draft or added to undo history |
| The draft and its one committed edit | The composer, as today | Unchanged; see the [composer draft ownership proposal](../architecture/2026-12-27-composer-draft-ownership.md) |

## Invariants

- Live text is never part of the document. Serializing, sending, saving the draft, undo and token parsing see the draft exactly as the user typed it.
- The final text is inserted exactly once, at the caret, through the existing insert path. One undo removes exactly that text.
- Only the binding that started a dictation shows its live text. Rebinding or unmounting a target removes it.
- Every exit removes live text: completion, cancel, failure, timeout, composer unmount and service teardown.
- Live text never appears in a read-only composer or during IME composition.
- A recogniser that reports no revisions shows no live text. Nothing is fabricated from audio level or elapsed time.
- The Apple streaming command never installs a language asset. A missing asset is reported as `asset_required`.
- The helper writes no audio or transcript to disk or logs, and exits before a cancelled or timed-out caller continues.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| A revision arrives | The target replaces its live text with the new revision | None needed |
| The user types or moves the caret while speaking | The draft changes as usual; live text follows the caret | None needed |
| The user stops | Live text is removed, then the final text is inserted once at the caret | Undo removes the dictated text |
| The user cancels, or dictation fails or times out | Live text is removed; the draft is as it was | Start again. A streamed dictation keeps no recording, so there is nothing to transcribe again |
| The target cannot draw live text | The existing label beside the control shows the revision | None needed |
| The composer unmounts or is rebound | Its live text is removed; the existing recovery flow offers the final text | Insert or copy from recovery |
| The language asset is missing | The helper answers `asset_required` before any audio is sent | Install the language from Settings → Voice |
| The helper exits or its output is malformed | The dictation fails with a stable reason; no partial text is committed | Start again |

## Falsifiable assumptions and revisit conditions

- **Drawing at the caret reads as "in the input".** The words appear where they will land, in muted colour until committed. Revisit if users expect to edit the words before they stop speaking.
- **Losing "transcribe again" on macOS 26 is acceptable.** Streaming keeps no recording, as Qwen3-ASR already does. Revisit if failed Apple dictations become common enough that people need the recording back.
- **Revisions about once a second are live enough.** That is the cadence the Apple recogniser showed in a real run. Revisit if it feels laggy next to system dictation.
- **Plain textareas can wait.** Quick Assistant and Translate keep the label. Revisit when either moves to the composer editor or users ask for it there.

## Alternatives considered

- **Insert each revision into the document and replace it on the next one.** The text would be real content: it could be sent or saved mid-sentence, it would fill the undo history, it would fight with typing during dictation, and a cancel would have to undo it. It also contradicts the rule that failed or cancelled dictations submit no partial text.
- **Keep the label and only widen it.** It stays away from where the text lands and does nothing for Apple System ASR.
- **Simulate revisions for recognisers that have none** by transcribing growing slices of the recording. It multiplies recognition cost and breaks the rule against fabricated updates.
- **Use the legacy `SFSpeechRecognizer` partial results for Apple on every macOS version.** It would cover macOS 13–25, but it is a second recogniser with different privacy and authorisation behaviour, and this machine cannot test it. Left as a follow-up.

## Proposal

1. Add an optional preview capability to dictation targets. `VoiceTargetManager.preview(binding, revision | null)` forwards a revision to the bound target and reports `shown` or `unavailable`.
2. Draw the preview in the composer editor with a widget decoration at the caret: the stable part in the normal text colour and the provisional tail muted. Hide the empty-composer placeholder while it shows.
3. `DictationService` forwards every revision to the target, clears the preview before the final insert and in session cleanup, and marks its snapshot when the target shows the transcript, so the label beside the control is kept for assistive technology only.
4. Add a `transcribe_stream` command to the Apple helper on macOS 26 or later. The first stdin line is the request; mono Float32 PCM follows as NDJSON; stdout carries `ready`, a `revision` whenever the transcript changes, then the result.
5. Declare a PCM-stream-to-revisions operation for Apple System ASR on macOS 26 or later. Operation tables become environment-aware so the capability is offered only where it works. The renderer already picks streaming from the capability.

Recogniser coverage after this change: Apple System ASR on macOS 26 or later and Qwen3-ASR show live text. Apple on macOS 13–25, Windows System ASR and FunASR Nano are unchanged. Quick Assistant, Translate and Notes keep the label.

## Compatibility and migration

No stored data, preference or IPC route changes. The helper gains one command; every existing command keeps reading its whole input. On macOS 26 or later Apple dictation becomes a streamed dictation, so it no longer keeps a recording and cannot be transcribed again after a failure.

## Acceptance criteria

- AC1 — While dictating into the chat or Agent composer with a recogniser that reports revisions, the recognised text appears at the caret and follows each revision, and the draft text, selection and undo history stay unchanged until the dictation completes. (verification: renderer)
- AC2 — Completing a dictation removes the live text and inserts the final text exactly once at the caret; text typed before or during the dictation is kept. (verification: renderer)
- AC3 — Cancelling, failing, rebinding or unmounting removes the live text and leaves the draft as it was. (verification: renderer)
- AC4 — A target that cannot draw live text, including a read-only composer, keeps the transcript label beside the dictation control and receives no text before completion. (verification: renderer)
- AC5 — On macOS 26 or later Apple System ASR offers the streaming capability, sends audio only after the helper is ready and relays each revision before the final text; on macOS 13–25 it offers only the finished-recording operation. (verification: unit)
- AC6 — The Apple streaming client reports a missing language asset as `asset_required` without installing it, rejects malformed or out-of-order helper output, keeps the helper's error when its pipe closes, and ends the helper before a cancelled or timed-out caller continues. (verification: unit)
- AC7 — The Apple helper accepts ordered PCM chunks up to the exact frame count, splits requests at LF only, and reports revisions whose stable prefix is measured in UTF-16 units. (verification: unit)
- AC8 — In the running application on macOS 26 or later, speaking into a chat composer that already holds text shows the words at the caret while audio is still arriving; stopping leaves one copy of the final text there, one undo removes it, and cancelling leaves the original text. (verification: Electron)

## Risks

The Apple recogniser may format streamed text slightly differently from a finished recording, for example in punctuation at the end. The final text always comes from the recogniser's finalized results, never from a preview. A decoration that survives an exit path would leave ghost text, so every exit path is tested, and the target manager clears on rebind and unmount as a second guard. Each streamed dictation starts one helper process; the helper is small and the cost was a third of a second in a real run.
